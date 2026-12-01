/**
 * dsh-plugin-orchestrator — lean model/effort/health control plane for DeepSeek Harness 0.2.x.
 *
 * Strictly zero overlap with DSH built-ins (0 custom tools, 0 tool guards, 0 prompt bloat):
 * - Native `/plan` fusion via `planMode` service & `plan/mode` events + pre-step `agent.model.select()`
 * - Step-level Adaptive Reasoning Effort (preserves KV Cache before switching models)
 * - Telemetry-driven Circuit Breaker + Self-Tuning fallback recovery
 * - Native Subagent auto-routing (Explorer / Executor)
 *
 * @module dsh-plugin-orchestrator
 */

import z from '@deepseek-ai/schemastery';

import { createOrchestratorState, resolveEffectiveRules } from './state.js';
import { createStatePersistence, resolveDefaultStatePath } from './persistence.js';
import { createRouter, SYNTHETIC_FALLBACK_PREFIX } from './router.js';
import { mountOrchestratorRoutes } from './routes.js';

export const name = 'orchestrator';

export const Config = z.object({
  enabled: z.boolean().default(true).volatile()
    .description('master switch; effective immediately (总开关，免重启)'),
  executorProvider: z.string().default('').volatile()
    .description('provider id for Execute phase & write subagents (执行模型 Provider)'),
  executorModel: z.string().default('').volatile()
    .description('model id for Execute phase (执行模型 ID)'),
  executorReasoningEffort: z.string().default('auto-low').volatile()
    .description('reasoning effort for Executor (执行模型思考档位)'),
  executorFallbacks: z.array(z.string()).default([]).volatile()
    .description('fallback targets as provider/model or provider/model@effort (降级备选模型列表)'),

  explorerProvider: z.string().default('').volatile()
    .description('optional provider id for read-only subagents (探索模型 Provider，留空回退执行模型)'),
  explorerModel: z.string().default('').volatile()
    .description('optional model id for read-only subagents (探索模型 ID)'),
  explorerReasoningEffort: z.string().default('off').volatile()
    .description('reasoning effort for Explorer (探索模型思考档位)'),

  plannerReasoningEffort: z.string().default('').volatile()
    .description('optional override for Planner reasoning effort (强模型思考档位，留空沿用默认)'),
  adaptiveEffort: z.boolean().default(true).volatile()
    .description('prefer same-model step-level reasoning effort adjustments over cross-model switches (步级自适应思考)'),
  circuitBreaker: z.boolean().default(true).volatile()
    .description('automatically cooldown failing models and skip them during routing/fallback (模型健康熔断器)'),

  routeSubagents: z.boolean().default(true).volatile()
    .description('automatically route native subagents to Explorer/Executor (自动优化原生 Subagent 选模)'),
  overrideExplicitSubagentModel: z.boolean().default(false).volatile()
    .description('override even when caller picked a specific subagent model (覆盖显式指定的子代理模型)'),

  maxExecuteSteps: z.number().step(1).min(1).max(100).default(10).volatile()
    .description('auto-escalate to Planner after N Executor steps (单轮执行步数检查点)'),
  maxConsecutiveErrors: z.number().step(1).min(1).max(20).default(2).volatile()
    .description('auto-escalate after N consecutive tool failures (连续工具报错升级阈值)'),
});

function liveRead(field, fallback) {
  if (field !== null && typeof field === 'object' && typeof field.get === 'function') {
    try {
      const value = field.get();
      return value === undefined || value === null ? fallback : value;
    } catch {
      return fallback;
    }
  }
  return field === undefined || field === null ? fallback : field;
}

function readRawRules(config) {
  return {
    enabled: liveRead(config?.enabled, true),
    executorProvider: liveRead(config?.executorProvider, ''),
    executorModel: liveRead(config?.executorModel, ''),
    executorReasoningEffort: liveRead(config?.executorReasoningEffort, 'auto-low'),
    executorFallbacks: liveRead(config?.executorFallbacks, []),
    explorerProvider: liveRead(config?.explorerProvider, ''),
    explorerModel: liveRead(config?.explorerModel, ''),
    explorerReasoningEffort: liveRead(config?.explorerReasoningEffort, 'off'),
    plannerReasoningEffort: liveRead(config?.plannerReasoningEffort, ''),
    adaptiveEffort: liveRead(config?.adaptiveEffort, true),
    circuitBreaker: liveRead(config?.circuitBreaker, true),
    routeSubagents: liveRead(config?.routeSubagents, true),
    overrideExplicitSubagentModel: liveRead(config?.overrideExplicitSubagentModel, false),
    maxExecuteSteps: liveRead(config?.maxExecuteSteps, 10),
    maxConsecutiveErrors: liveRead(config?.maxConsecutiveErrors, 2),
  };
}

function extractUsageFields(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const promptTokens = Number(usage.inputTokens ?? usage.promptTokens ?? 0) || 0;
  const cachedTokens = Number(usage.cacheReadTokens ?? usage.cachedTokens ?? 0) || 0;
  const outputTokens = Number(usage.outputTokens ?? 0) || 0;
  const reasoningTokens = Number(usage.reasoningTokens ?? 0) || 0;
  if (promptTokens === 0 && cachedTokens === 0 && outputTokens === 0 && reasoningTokens === 0) {
    return null;
  }
  return { promptTokens, cachedTokens, outputTokens, reasoningTokens };
}

/**
 * Tool-result failures that encode a human or policy decision rather than a model
 * mistake: approval answers (`dsh-tools` writes `{name:'ApprovalError', code:'APPROVAL_*'}`
 * onto the durable event), caller cancellation (`AbortError` / `TOOL_ABORTED*`) and
 * sandbox/policy denials. Escalating effort or model cannot fix a "no".
 */
const HUMAN_DECISION_RESULT_CODES = new Set([
  'APPROVAL_REJECTED',
  'APPROVAL_CANCELLED',
  'APPROVAL_UNAVAILABLE',
  'SANDBOX_ESCALATION_REJECTED',
  'SANDBOX_ESCALATION_CANCELLED',
  'TOOL_ABORTED',
  'TOOL_ABORTED_BEFORE_DISPATCH',
  'FS_SANDBOX_DENIED',
]);

function isHumanDecisionResult(data) {
  const error = data?.error;
  if (!error || typeof error !== 'object') return false;
  if (error.name === 'ApprovalError' || error.name === 'AbortError') return true;
  return typeof error.code === 'string' && HUMAN_DECISION_RESULT_CODES.has(error.code);
}

export function isToolResultError(data) {
  if (!data || typeof data !== 'object') return false;
  if (isHumanDecisionResult(data)) return false;
  if (data.error || data.isError || data.message?.isError) return true;
  const block = Array.isArray(data.message?.content) ? data.message.content[0] : null;
  return Boolean(block?.isError);
}

function extractPlainText(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.content === 'string') return message.content.trim();
  if (!Array.isArray(message.content)) return '';
  return message.content
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function isHumanUserMessage(message) {
  if (!message || typeof message !== 'object') return false;
  if (message.role !== 'user') return false;
  const sourceKind = message.source?.kind;
  if (sourceKind && sourceKind !== 'user') return false;
  const text = extractPlainText(message);
  if (text && text.startsWith(SYNTHETIC_FALLBACK_PREFIX)) {
    return false;
  }
  return true;
}

/**
 * Cordis plugin entrypoint.
 */
export function apply(ctx, config) {
  const settingsNs = ctx.fiber?.entry?.options?.id ?? name;
  const persistence = createStatePersistence({
    filePath: resolveDefaultStatePath(),
    logger: ctx.logger,
  });
  const initialSnapshot = persistence.loadSync();
  const state = createOrchestratorState({
    initialSnapshot,
    onChange: () => persistence.scheduleSave(() => state.serialize()),
  });
  const getRules = () => resolveEffectiveRules(readRawRules(config));

  const resolveModelInfo = async (provider, model) => {
    const llm = ctx.get('llm');
    if (!llm || typeof llm.resolveModelInfo !== 'function') return null;
    return llm.resolveModelInfo(provider, model);
  };

  function listLiveAgents() {
    try {
      return ctx.get('agents')?.list?.() ?? [];
    } catch {
      return [];
    }
  }

  function getLiveAgent(sessionId) {
    try {
      return ctx.get('agents')?.get?.(sessionId);
    } catch {
      return undefined;
    }
  }

  function getTokenPressure(agent) {
    try {
      const meter = ctx.get('tokenMeter');
      if (!meter || typeof meter.contextPressure !== 'function' || !agent?.session) return undefined;
      return meter.contextPressure(agent.session)?.pressureTokens;
    } catch {
      return undefined;
    }
  }

  const router = createRouter({
    state,
    getRules,
    logger: ctx.logger,
    resolveModelInfo,
    getLiveAgent,
    getTokenPressure,
  });

  function readNativePlanMode(agent) {
    try {
      const pm = ctx.get('planMode');
      if (pm && typeof pm.get === 'function' && agent) {
        const res = pm.get(agent);
        if (res && typeof res === 'object') {
          if (typeof res.pending === 'boolean') return res.pending;
          if (typeof res.active === 'boolean') return res.active;
        }
      }
    } catch {
      // planMode service not installed or session unavailable
    }
    const session = agent?.id ? state.getSession(agent.id) : undefined;
    return session?.nativePlanActive === true;
  }

  function reconcileNativePlan(sessionId) {
    const sid = sessionId || state.getActiveSessionId() || '';
    if (!sid) return;
    const liveAgent = getLiveAgent(sid);
    if (!liveAgent || liveAgent.session?.header?.origin === 'subagent') return;
    // `execute` always carries an executor target; a planner target there is the
    // fingerprint of an old /plan exit that committed the phase before
    // `model.select()` threw. Repair it instead of trusting a phase the model
    // never matched.
    const session = state.getSession(sid);
    if (session && session.phase === 'execute' && session.activeTarget?.role === 'planner') {
      state.exitNativePlan(sid, { switched: false, reason: 'repair:planner-target-in-execute' });
      ctx.logger.warn(`orchestrator: repaired inconsistent session ${sid} (execute phase with planner target)`);
    }
    try {
      const pm = ctx.get('planMode');
      if (!pm || typeof pm.get !== 'function') return;
      const res = pm.get(liveAgent);
      if (res && typeof res === 'object' && typeof res.active === 'boolean') {
        state.syncNativePlan(sid, res.active);
      }
    } catch {
      // planMode service not installed or session unavailable
    }
  }

  function warmNow() {
    void router.warmConfiguredModels(getRules(), listLiveAgents());
  }

  ctx.inject(['llm'], () => {
    warmNow();
  });

  ctx.on('settings/document-updated', (ns) => {
    if (ns !== settingsNs) return;
    router.invalidateCapabilityCache();
    const r = getRules();
    const agents = listLiveAgents();
    void router.warmConfiguredModels(r, agents).then(() => {
      if (!r.enabled) {
        for (const agent of agents) {
          router.restoreBaselineOnAgent(agent);
        }
      }
    });
    ctx.logger.info(
      `orchestrator: settings updated (enabled=${r.enabled}, executor=${r.executorProvider || '?'}/${r.executorModel || '?'})`,
    );
  });

  ctx.on(
    'agent/created',
    async (payload) => {
      const rules = getRules();
      const agent = payload?.agent;
      if (!agent?.id) return;
      await router.warmConfiguredModels(rules, [agent]);
      if (!rules.enabled) return;
      if (agent?.session?.header?.origin === 'subagent') {
        await router.routeSubagentCreated({ agent });
      } else {
        const nativeActive = readNativePlanMode(agent);
        if (nativeActive) {
          router.onEnterNativePlan({ agent, reason: 'native-plan:created' });
        } else {
          await router.routeSubagentCreated({ agent });
        }
      }
    },
    { global: true },
  );

  ctx.on(
    'agent/inbox/inserted',
    (payload) => {
      const agent = payload?.agent;
      if (!agent?.id) return;
      void router.warmConfiguredModels(getRules(), [agent]);
    },
    { global: true },
  );

  // Synchronous pre-step turn entry: executes inside `this.inbox.claim()` right BEFORE
  // `dsh-agent-loop` reads `this.model.current()` in `preStep()`.
  ctx.on(
    'agent/inbox/claimed',
    (payload) => {
      const rules = getRules();
      const agent = payload?.agent;
      const message = payload?.message;
      if (!rules.enabled || !agent?.id || agent?.session?.header?.origin === 'subagent') return;
      if (!isHumanUserMessage(message)) return;

      const session = state.getOrCreateSession(agent.id, {
        origin: agent.session?.header?.origin,
        parentSession: agent.session?.header?.parentSession,
        agentPreset: agent.session?.header?.agentPreset ?? agent.options?.agentPreset,
      });
      session._lastClaimedTurn = payload?.turn ?? '__claimed__';
      router.onNewUserTurnSync({
        agent,
        messages: [message],
        nativePlanActive: readNativePlanMode(agent),
      });
    },
    { global: true },
  );

  // Fallback turn entry for runtimes that emit `agent/pre-step` without `agent/inbox/claimed`.
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const rules = getRules();
      const agent = payload?.agent;
      const messages = Array.isArray(payload?.messages) ? payload.messages : [];
      if (rules.enabled && agent?.id && messages.length > 0 && agent?.session?.header?.origin !== 'subagent') {
        const session = state.getSession(agent.id);
        const turnKey = payload?.turn ?? '__claimed__';
        if (session?._lastClaimedTurn !== turnKey) {
          const humanMessages = messages.filter(isHumanUserMessage);
          if (humanMessages.length > 0) {
            router.onNewUserTurnSync({
              agent,
              messages: humanMessages,
              nativePlanActive: readNativePlanMode(agent),
            });
            const updated = state.getSession(agent.id);
            if (updated) updated._lastClaimedTurn = turnKey;
          }
        }
      }
      return next();
    },
    { global: true },
  );

  ctx.on(
    'agent/request',
    async (payload, next) => {
      const baseConfig = await next();
      return router.decideRequest({
        agent: payload.agent,
        turn: payload.turn,
        step: payload.step,
        baseConfig,
      });
    },
    { global: true },
  );

  ctx.on(
    'agent/request-error',
    async (payload, next) => {
      const downstream = await next();
      if (downstream?.kind === 'retry') return downstream;
      const recovery = router.decideErrorRecovery({
        agent: payload.agent,
        turn: payload.turn,
        step: payload.step,
        failure: payload.failure,
      });
      if (recovery?.kind === 'retry') return recovery;
      return downstream;
    },
    { global: true },
  );

  const recordedUsageSteps = new Set();

  function recordStepTelemetry(sessionId, turn, step, usage, provider, model, latencyMs) {
    const key = `${sessionId}:${turn ?? '?'}:${step ?? '?'}`;
    if (recordedUsageSteps.has(key)) return;
    recordedUsageSteps.add(key);
    if (recordedUsageSteps.size > 500) {
      const first = recordedUsageSteps.values().next().value;
      recordedUsageSteps.delete(first);
    }
    if (provider && model) {
      state.health.recordSuccess(`${provider}/${model}`, {
        latencyMs,
        inputTokens: usage?.promptTokens ?? 0,
        cachedTokens: usage?.cachedTokens ?? 0,
      });
    }
  }

  /**
   * `Session.append()` publishes `session/event` while the store holds its
   * reentrancy guard (`entry.appending === true`), so `agent.model.select()` —
   * which appends `model/selection` — throws "session append cannot reenter"
   * when called from a listener. Defer the transition to a microtask, i.e. the
   * moment the append returns.
   *
   * The agent loop reads `model.current()` synchronously at the top of the next
   * `preStep()`, before its first await, so a mid-turn transition lands one step
   * later than `onStepEndSync` was originally written for. End-of-turn steps and
   * native `/plan` boundaries (appended from `agent/pre-step`) already behave
   * that way in DSH; closing the gap needs an upstream hook.
   */
  const pendingTransitions = new Map();

  function deferTransition(sessionId, kind, run) {
    let jobs = pendingTransitions.get(sessionId);
    if (!jobs) {
      jobs = new Map();
      pendingTransitions.set(sessionId, jobs);
      queueMicrotask(() => {
        pendingTransitions.delete(sessionId);
        for (const [jobKind, job] of jobs) {
          try {
            job();
          } catch (error) {
            ctx.logger.warn(
              `orchestrator: ${jobKind} transition failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      });
    }
    // Same kind again before the checkpoint (e.g. `/plan on` then `/plan off` in
    // one burst): keep only the latest job, since each re-reads live state.
    jobs.set(kind, run);
  }

  ctx.on(
    'session/event',
    (sessionObj, event) => {
      const sessionId = sessionObj?.id;
      if (!sessionId || !event?.type) return;
      const rules = getRules();
      const session = state.getSession(sessionId);

      // Sync with DSH native `/plan` (`plan/mode` event). Deferred: the event is
      // published inside `Session.append()`, where `agent.model.select()` would
      // re-enter the store and throw.
      if (event.type === 'plan/mode') {
        const active = event.data?.active === true;
        if (session?.isSubagent) return;
        // Snapshot the transition here: a /status reconcile may already have
        // mirrored `planMode` by the time the microtask runs, and re-reading it
        // would then swallow the executor switch.
        const prevActive = session?.nativePlanActive === true;
        const wasPlanPhase = session?.phase === 'plan';
        deferTransition(sessionId, 'plan-mode', () => {
          const current = state.getSession(sessionId);
          if (current?.isSubagent) return;
          const liveAgent = getLiveAgent(sessionId);
          const currentRules = getRules();
          if (active && !prevActive) {
            if (liveAgent && currentRules.enabled) {
              router.onEnterNativePlan({ agent: liveAgent, reason: 'native-plan:event' });
            } else {
              state.enterNativePlan(sessionId, 'native-plan:event');
            }
          } else if (!active && (prevActive || wasPlanPhase)) {
            if (liveAgent && currentRules.enabled) {
              router.onExitNativePlan({ agent: liveAgent, reason: 'native-plan:event-off' });
            } else if (current) {
              state.exitNativePlan(sessionId, { switched: false, reason: 'native-plan:event-off' });
            }
          }
        });
        return;
      }

      // Track manual UI model switches so Planner baseline stays accurate
      if (event.type === 'model/selection') {
        const d = event.data;
        if (d?.provider && d?.model && session && !session._applyingModelSelect && !session.isSubagent) {
          session.baselineTarget = {
            provider: d.provider,
            model: d.model,
            ...(d.reasoningEffort ? { reasoningEffort: d.reasoningEffort } : {}),
          };
          void router.warmModelInfo(d.provider, d.model);
        }
        return;
      }

      if (event.type === 'tool/result') {
        if (!rules.enabled) return;
        state.recordToolOutcome(sessionId, isToolResultError(event.data));
        return;
      }

      // Step-end transitions run right after this append publishes (microtask).
      if (event.type === 'step/end') {
        if (!rules.enabled || !session || session.isSubagent || session.locked) return;
        const turn = typeof event.data?.turn === 'number' ? event.data.turn : undefined;
        if (turn !== undefined) session.lastTurn = turn;
        deferTransition(sessionId, 'step-end', () => {
          const current = state.getSession(sessionId);
          const currentRules = getRules();
          if (!current || current.isSubagent || current.locked || !currentRules.enabled) return;
          const liveAgent = getLiveAgent(sessionId);
          if (!liveAgent) return;
          router.onStepEndSync({
            agent: liveAgent,
            turn,
            nextNativePlanActive: readNativePlanMode(liveAgent),
          });
        });
        return;
      }

      if (event.type === 'turn/end') {
        const turn = typeof event.data?.turn === 'number' ? event.data.turn : undefined;
        if (turn !== undefined && session) session.lastTurn = turn;
        if (rules.enabled) {
          router.onTurnEndSync({
            sessionId,
            reasonKind: event.data?.reason?.kind,
            turn,
          });
        }
        return;
      }

      if (event.type === 'assistant/chunk' && event.data?.chunk?.type === 'usage') {
        const usage = extractUsageFields(event.data.chunk.usage);
        if (!usage) return;
        const provider = session?.activeTarget?.provider || '';
        const model = session?.activeTarget?.model || '';
        const latencyMs = session?.stepStartedAt > 0 ? Math.max(0, Date.now() - session.stepStartedAt) : 0;
        recordStepTelemetry(sessionId, event.data.turn, event.data.step, usage, provider, model, latencyMs);
        return;
      }

      if (event.type === 'assistant/message') {
        if (session) session.fallbackAttemptsThisTurn = 0;
        const usage = extractUsageFields(event.data?.usage);
        const msg = event.data?.message;
        const provider = msg?.source?.provider || session?.activeTarget?.provider || '';
        const model = msg?.source?.model || session?.activeTarget?.model || '';
        const latencyMs = session?.stepStartedAt > 0 ? Math.max(0, Date.now() - session.stepStartedAt) : 0;
        if (usage || (provider && model)) {
          recordStepTelemetry(sessionId, event.data.turn, event.data.step, usage, provider, model, latencyMs);
        }
      }
    },
    { global: true },
  );

  ctx.on(
    'agent/disposed',
    (payload) => {
      if (payload?.agent?.id) state.disposeSession(payload.agent.id);
    },
    { global: true },
  );

  ctx.on(
    'session/flush',
    () => {
      persistence.flushSync(() => state.serialize());
    },
    { global: true },
  );

  ctx.inject(['webServer'], (hostCtx) => {
    hostCtx.effect(
      () => mountOrchestratorRoutes(hostCtx.webServer, {
        state,
        getRules,
        getLlm: () => ctx.get('llm'),
        getLiveAgent,
        flushNow: () => persistence.flushSync(() => state.serialize()),
        onBeforeStatus: (sessionId) => reconcileNativePlan(sessionId),
        onSessionLock: (sessionId, locked) => {
          reconcileNativePlan(sessionId);
          if (locked) {
            const liveAgent = getLiveAgent(sessionId);
            if (liveAgent) router.restoreBaselineOnAgent(liveAgent);
          }
        },
        onTogglePlanMode: (sessionId, active) => {
          const liveAgent = getLiveAgent(sessionId);
          const pm = ctx.get('planMode');
          if (!liveAgent || !pm || typeof pm.set !== 'function') {
            return { ok: false, error: 'DSH planMode service or live agent unavailable' };
          }
          const desired = Boolean(active);
          const outcome = pm.set(liveAgent, desired);
          const rules = getRules();
          const sess = state.getSession(sessionId);
          if (outcome === 'committed' || outcome === 'noop') {
            if (desired && sess?.nativePlanActive !== true) {
              if (rules.enabled) router.onEnterNativePlan({ agent: liveAgent, reason: 'native-plan:dock-toggle' });
              else state.enterNativePlan(sessionId, 'native-plan:dock-toggle');
            } else if (!desired && sess?.nativePlanActive === true) {
              if (rules.enabled) router.onExitNativePlan({ agent: liveAgent, reason: 'native-plan:dock-toggle' });
              else state.exitNativePlan(sessionId, { switched: false, reason: 'native-plan:dock-toggle' });
            }
          }
          return { ok: true, outcome };
        },
      }),
      'orchestrator: http routes',
    );
  });

  ctx.effect(() => () => {
    persistence.dispose(() => state.serialize());
    ctx.logger.info('orchestrator: stopped');
  });

  warmNow();
  const initial = getRules();
  ctx.logger.info(
    `orchestrator: active (enabled=${initial.enabled}, adaptiveEffort=${initial.adaptiveEffort}, `
    + `circuitBreaker=${initial.circuitBreaker}, executor=${initial.executorProvider || 'unset'}/${initial.executorModel || 'unset'})`,
  );
}
