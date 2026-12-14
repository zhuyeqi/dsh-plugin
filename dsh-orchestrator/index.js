/**
 * dsh-orchestrator — unified orchestration control plane for DeepSeek Harness 0.2.x / 0.3.x.
 *
 * Focused capabilities:
 * - Deterministic `/plan` fusion: Strong model inside `/plan`, Executor outside `/plan`
 * - Optional Subagent-based Advisor escalation (Amp Oracle pattern) with consecutive-error nudge
 * - 3-tier Native Subagent auto-routing (Explorer / Executor / Strong Advisor)
 *
 * @module dsh-orchestrator
 */

import z from '@deepseek-ai/schemastery';

import { createOrchestratorState, resolveEffectiveRules } from './state.js';
import { createStatePersistence, resolveDefaultStatePath } from './persistence.js';
import { createRouter, findSessionEvent } from './router.js';
import { createAdviseController, isToolResultError } from './advise.js';
import { CONSULT_TOOL_NAME, createConsultTool } from './consult.js';
import { mountOrchestratorRoutes } from './routes.js';

export { isToolResultError };
export const name = 'orchestrator';

export const Config = z.object({
  enabled: z.boolean().default(true).volatile()
    .description('master switch; effective immediately (总开关，免重启)'),
  adviseEnabled: z.boolean().default(true).volatile()
    .description('enable senior advisor escalation via native subagent during Execute phase (启用强模型子代理顾问协作)'),

  plannerProvider: z.string().default('').volatile()
    .description('optional strong Planner/Advisor provider id; empty inherits session baseline (强模型 Provider，留空继承主模型)'),
  plannerModel: z.string().default('').volatile()
    .description('optional strong Planner/Advisor model id (强模型 ID，留空继承主模型)'),
  plannerReasoningEffort: z.string().default('').volatile()
    .description('optional override for Strong Planner/Advisor reasoning effort (强模型思考档位，留空默认 auto-high)'),

  executorProvider: z.string().default('').volatile()
    .description('provider id for Execute phase & implementation subagents (执行模型 Provider)'),
  executorModel: z.string().default('').volatile()
    .description('model id for Execute phase (执行模型 ID)'),
  executorReasoningEffort: z.string().default('auto-low').volatile()
    .description('reasoning effort for Executor (执行模型思考档位)'),

  explorerProvider: z.string().default('').volatile()
    .description('optional provider id for read-only search subagents (探索模型 Provider，留空回退执行模型)'),
  explorerModel: z.string().default('').volatile()
    .description('optional model id for read-only search subagents (探索模型 ID)'),
  explorerReasoningEffort: z.string().default('off').volatile()
    .description('reasoning effort for Explorer (探索模型思考档位)'),

  routeSubagents: z.boolean().default(true).volatile()
    .description('guide main model via prompt to pick Explorer/Executor/Strong subagent tier (引导模型自主选择 Subagent 档位)'),
  periodicReviewSteps: z.number().default(0).volatile()
    .description('optional execute-phase step interval for periodic read-only advisor review nudge; 0 disables (定期审查步数间隔，0 为关闭)'),
  advisorMaxCallsPerSession: z.number().default(0).volatile()
    .description('optional soft cap on advisor subagent dispatches per session; 0 disables (单会话顾问调用次数软上限，0 为不限)'),
  advisorBudgetTokens: z.number().default(0).volatile()
    .description('optional soft token budget for advisor subagents per session; 0 disables (单会话顾问 Token 软上限，0 为不限)'),
  advisorConsultTool: z.boolean().default(true).volatile()
    .description('register synchronous ask_advisor tool for well-defined questions without subagent round-trip (注册同步顾问咨询工具 ask_advisor)'),
  advisorConsultMaxTokens: z.number().default(4096).volatile()
    .description('max output tokens for synchronous ask_advisor replies (同步咨询输出 Token 上限)'),
  advisorConsultContextTokens: z.number().default(60000).volatile()
    .description('max estimated transcript tokens forwarded to ask_advisor before truncating older turns (同步咨询上下文截断阈值)'),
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
    adviseEnabled: liveRead(config?.adviseEnabled, undefined),
    defaultMode: liveRead(config?.defaultMode, undefined),
    plannerProvider: liveRead(config?.plannerProvider, ''),
    plannerModel: liveRead(config?.plannerModel, ''),
    plannerReasoningEffort: liveRead(config?.plannerReasoningEffort, ''),
    executorProvider: liveRead(config?.executorProvider, ''),
    executorModel: liveRead(config?.executorModel, ''),
    executorReasoningEffort: liveRead(config?.executorReasoningEffort, 'auto-low'),
    explorerProvider: liveRead(config?.explorerProvider, ''),
    explorerModel: liveRead(config?.explorerModel, ''),
    explorerReasoningEffort: liveRead(config?.explorerReasoningEffort, 'off'),
    routeSubagents: liveRead(config?.routeSubagents, true),
    periodicReviewSteps: liveRead(config?.periodicReviewSteps, 0),
    advisorMaxCallsPerSession: liveRead(config?.advisorMaxCallsPerSession, 0),
    advisorBudgetTokens: liveRead(config?.advisorBudgetTokens, 0),
    advisorConsultTool: liveRead(config?.advisorConsultTool, true),
    advisorConsultMaxTokens: liveRead(config?.advisorConsultMaxTokens, 4096),
    advisorConsultContextTokens: liveRead(config?.advisorConsultContextTokens, 60000),
  };
}

/**
 * A prompt the human typed or attached. DSH stamps every such message with `source.kind: 'user'`
 * whatever front-end submitted it; an attachments-only prompt carries no text but still opens a turn.
 */
function isHumanUserMessage(message) {
  if (!message || typeof message !== 'object' || message.role !== 'user') return false;
  const sourceKind = message.source?.kind;
  return sourceKind === undefined || sourceKind === 'user';
}

// Mirrors DSH's AgentToolRegistry so ctx.tools.include() exposes ask_advisor per Agent
// while keeping the unscoped view populated for conflict checks.
function createConsultToolRegistry(tool) {
  const admitted = new WeakSet();
  return {
    get(toolName, scope) {
      if (toolName !== tool.name) return undefined;
      if (scope !== undefined && !admitted.has(scope)) return undefined;
      return tool;
    },
    getAll(scope) {
      if (scope === undefined) return [tool];
      return admitted.has(scope) ? [tool] : [];
    },
    set(agent, active) {
      if (!agent || typeof agent !== 'object') return;
      if (active) admitted.add(agent);
      else admitted.delete(agent);
    },
    delete(agent) {
      if (agent && typeof agent === 'object') admitted.delete(agent);
    },
  };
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
    const session = agent?.session;
    if (!session) return undefined;
    try {
      const projections = ctx.get('sessionProjections');
      if (projections) {
        const snap = typeof projections.getProjections === 'function'
          ? projections.getProjections(session, ['contextPressure'])
          : (typeof projections.snapshot === 'function'
            ? projections.snapshot(session, ['contextPressure'])
            : undefined);
        const cp = snap && snap.error === undefined && !snap.meta?.contextPressure?.error
          ? snap.values?.contextPressure
          : undefined;
        const projected = cp?.projectedTokens ?? cp?.pressureTokens;
        if (typeof projected === 'number' && Number.isFinite(projected)) {
          return projected;
        }
      }
    } catch {
      // fall back to tokenMeter
    }
    try {
      const meter = ctx.get('tokenMeter');
      if (!meter || typeof meter.contextPressure !== 'function') return undefined;
      const cp = meter.contextPressure(session);
      return cp?.projectedTokens ?? cp?.pressureTokens;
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

  /**
   * Routes each Session may name explicitly for a child, keyed by Session id.
   * `null` caches "no policy recorded" (explicit selection is limited to the parent route);
   * an array caches the exact allowlist. The durable policy event is appended once, when the
   * Session is created, so one read per Session lifetime is enough.
   */
  const sessionSubagentRoutes = new Map();

  function normalizeAllowedRoutes(list) {
    if (!Array.isArray(list)) return null;
    const routes = [];
    for (const route of list) {
      if (route && typeof route.provider === 'string' && route.provider
        && typeof route.model === 'string' && route.model) {
        routes.push({ provider: route.provider, model: route.model });
      }
    }
    return routes.length > 0 ? routes : null;
  }

  /**
   * Read the Session's durable `subagent/model-selection-policy` — the same log-only event
   * `@deepseek-ai/dsh-tool-subagent` folds to authorize explicit child routes. DSH's
   * `subagentModelSelectionProjectionDefinition` keeps the first recorded policy across the full
   * Session log (including fork-inherited events), so scan forward via `snapshotEvents()`.
   *
   * @returns the exact allowed routes, or `undefined` when the Session has no policy.
   */
  function readSessionSubagentRoutes(agent) {
    const sessionId = agent?.id;
    if (!sessionId) return undefined;
    if (sessionSubagentRoutes.has(sessionId)) {
      const cached = sessionSubagentRoutes.get(sessionId);
      return cached === null ? undefined : cached;
    }

    const event = findSessionEvent(agent?.session, 'subagent/model-selection-policy');
    const routes = event ? normalizeAllowedRoutes(event.data?.allowedModels) : null;

    sessionSubagentRoutes.set(sessionId, routes);
    return routes === null ? undefined : routes;
  }

  let consultToolRegistered = false;
  let consultRegistry = null;
  const openStepSessions = new Set();

  const advise = createAdviseController({
    state,
    getRules,
    getTools: () => ctx.get('tools'),
    getSubagents: () => ctx.get('subagents'),
    getLlm: () => ctx.get('llm'),
    isConsultToolRegistered: () => consultToolRegistered,
    isConsultToolAdmitted: (agent) => (
      consultRegistry ? Boolean(consultRegistry.get(CONSULT_TOOL_NAME, agent)) : consultToolRegistered
    ),
    getSubagentAllowedRoutes: readSessionSubagentRoutes,
    hasModelInfo: router.hasModelInfoSync,
    resolveConcreteEffort: router.resolveConcreteEffort,
    getTokenPressure,
  });

  function syncConsultToolForAgent(agent, { deferWhileStepOpen = false } = {}) {
    if (!consultRegistry || !agent) return;
    if (deferWhileStepOpen && agent.id && openStepSessions.has(agent.id)) return;
    consultRegistry.set(agent, advise.shouldAdmitConsultTool(agent));
  }

  function syncConsultToolForAllAgents(options = undefined) {
    if (!consultRegistry) return;
    for (const agent of listLiveAgents()) {
      syncConsultToolForAgent(agent, options);
    }
  }

  function getPlanModeService(agent) {
    const scoped = agent ? ctx.get('agentPresets')?.serviceFor?.(agent, 'planMode') : undefined;
    return scoped ?? ctx.get('planMode');
  }

  /**
   * The plan mode DSH has committed. `planMode.get()` also reports a selection the user queued while
   * a turn was open (`pending`); DSH logs it at the next pre-step, and that `plan/mode` event switches
   * the model. Acting on the pending value asserted a plan the user could still cancel without any
   * event, which left the session on the Strong model outside `/plan`.
   */
  function readNativePlanMode(agent) {
    try {
      const pm = getPlanModeService(agent);
      if (pm && typeof pm.get === 'function' && agent) {
        const res = pm.get(agent);
        if (res && typeof res === 'object' && typeof res.active === 'boolean') return res.active;
      }
    } catch {
      // planMode service not installed or session unavailable
    }
    try {
      const projections = ctx.get('sessionProjections');
      if (agent?.session && typeof projections?.getProjections === 'function') {
        const snap = projections.getProjections(agent.session, ['plan']);
        if (snap && snap.error === undefined && !snap.meta?.plan?.error && typeof snap.values?.plan?.active === 'boolean') {
          return snap.values.plan.active;
        }
      }
    } catch {
      // plan projection unavailable
    }
    const session = agent?.id ? state.getSession(agent.id) : undefined;
    return session?.nativePlanActive === true;
  }

  function reconcileNativePlan(sessionId) {
    const sid = sessionId || state.getActiveSessionId() || '';
    if (!sid) return;
    const liveAgent = getLiveAgent(sid);
    if (!liveAgent || liveAgent.session?.header?.origin === 'subagent') return;
    try {
      const pm = getPlanModeService(liveAgent);
      if (!pm || typeof pm.get !== 'function') return;
      const res = pm.get(liveAgent);
      if (res && typeof res === 'object' && typeof res.active === 'boolean') {
        state.syncNativePlan(sid, res.active);
        syncConsultToolForAgent(liveAgent, { deferWhileStepOpen: true });
      }
    } catch {
      // planMode service not installed or session unavailable
    }
  }

  function warmNow() {
    void router.warmConfiguredModels(getRules(), listLiveAgents())
      .then(() => syncConsultToolForAllAgents({ deferWhileStepOpen: true }))
      .catch(() => {});
  }

  ctx.inject(['llm'], () => {
    warmNow();
  });

  ctx.inject(['tools', 'systemPrompt'], (toolCtx) => {
    // Prefer `systemPrompt.context()` (runtime-context snapshot appended to message history on
    // change) over `systemPrompt.section()` (node 0) so mid-session advisor toggles and phase
    // transitions never rewrite the leading system prompt and bust the Executor's Prompt Cache.
    const promptDescriptor = {
      name: 'orchestrator:advise-guidance',
      order: 550,
      required: true,
      text: (asmCtx) => advise.renderSection(asmCtx?.agent, asmCtx),
    };
    toolCtx.effect(
      () => (typeof toolCtx.systemPrompt.context === 'function'
        ? toolCtx.systemPrompt.context(promptDescriptor)
        : toolCtx.systemPrompt.section(promptDescriptor)),
      'orchestrator: advise prompt',
    );
    toolCtx.on(
      'tools/post-execute',
      (exec, result, next) => advise.onPostExecute(exec, result, next),
      { global: true },
    );
  });

  ctx.inject(['tools', 'llm'], (toolLlmCtx) => {
    const hasInclude = typeof toolLlmCtx?.tools?.include === 'function';
    const hasRegister = typeof toolLlmCtx?.tools?.register === 'function';
    if (!hasInclude && !hasRegister) return;
    const consultTool = createConsultTool({
      getLlm: () => ctx.get('llm'),
      advise,
      state,
      getRules,
      getModelContextWindow: router.getModelContextWindowSync,
      logger: ctx.logger,
    });
    toolLlmCtx.effect(() => {
      try {
        if (hasInclude) {
          const registry = createConsultToolRegistry(consultTool);
          consultRegistry = registry;
          consultToolRegistered = true;
          for (const agent of listLiveAgents()) {
            if (agent?.id) reconcileNativePlan(agent.id);
          }
          syncConsultToolForAllAgents();
          const unregister = toolLlmCtx.tools.include(registry);
          return () => {
            consultRegistry = null;
            consultToolRegistered = false;
            if (typeof unregister === 'function') unregister();
          };
        }
        const unregister = toolLlmCtx.tools.register(consultTool, {
          when: ({ agent }) => advise.shouldAdmitConsultTool(agent),
        });
        consultToolRegistered = true;
        return () => {
          consultToolRegistered = false;
          if (typeof unregister === 'function') unregister();
        };
      } catch (error) {
        consultRegistry = null;
        consultToolRegistered = false;
        ctx.logger.warn(
          `orchestrator: failed to register ask_advisor tool: ${error instanceof Error ? error.message : String(error)}`,
        );
        return () => {};
      }
    }, 'orchestrator: ask_advisor tool');
  });

  ctx.on('settings/document-updated', (ns) => {
    if (ns !== settingsNs) return;
    reconcileSettingsUpdate();
  });

  ctx.on('loader/volatile-update', () => {
    reconcileSettingsUpdate();
  });

  function reconcileSettingsUpdate() {
    router.invalidateCapabilityCache();
    const r = getRules();
    const agents = listLiveAgents();
    if (!r.enabled || !r.advisorConsultTool || !r.executorProvider || !r.executorModel) {
      syncConsultToolForAllAgents();
    }
    void router.warmConfiguredModels(r, agents).then(() => {
      for (const agent of agents) {
        if (!r.enabled) {
          router.restoreBaselineOnAgent(agent);
        } else if (agent?.session?.header?.origin !== 'subagent') {
          router.reconcileMainAgent({
            agent,
            nativePlanActive: readNativePlanMode(agent),
            reason: 'settings:updated',
          });
        }
        syncConsultToolForAgent(agent, { deferWhileStepOpen: true });
      }
    }).catch((error) => {
      ctx.logger.warn(
        `orchestrator: settings reconcile failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    ctx.logger.info(
      `orchestrator: settings updated (enabled=${r.enabled}, advise=${r.adviseEnabled}, executor=${r.executorProvider || '?'}/${r.executorModel || '?'})`,
    );
  }

  // `agent/created` is dispatched serially and a rejecting listener fails the creation itself, so a
  // routing fault must never escape this handler.
  ctx.on(
    'agent/created',
    async (payload) => {
      const rules = getRules();
      const agent = payload?.agent;
      if (!agent?.id) return;
      try {
        await router.warmConfiguredModels(rules, [agent]);
        if (!rules.enabled) return;
        if (agent?.session?.header?.origin === 'subagent') {
          await router.routeSubagentCreated({ agent });
        } else {
          const nativeActive = readNativePlanMode(agent);
          router.reconcileMainAgent({
            agent,
            nativePlanActive: nativeActive,
            reason: nativeActive ? 'native-plan:created' : 'created:execute',
            action: nativeActive ? 'native-plan-enter' : 'execute-switch',
          });
        }
        syncConsultToolForAgent(agent);
      } catch (error) {
        ctx.logger.warn(
          `orchestrator: agent/created routing failed for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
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
      });
      session._lastClaimedTurn = payload?.turn ?? '__claimed__';
      router.onNewUserTurnSync({
        agent,
        messages: [message],
        nativePlanActive: readNativePlanMode(agent),
      });
      syncConsultToolForAgent(agent);
    },
    { global: true },
  );

  // Turn entry for a runtime that opens a turn without `agent/inbox/claimed`. It runs after the loop
  // captured this step's model selection, so a switch here only lands from the next step; what it can
  // still do for this step is open the turn (per-turn counters).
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
            // A throw here would fail the step, so a routing fault is only logged.
            try {
              router.onNewUserTurnSync({
                agent,
                messages: humanMessages,
                nativePlanActive: readNativePlanMode(agent),
              });
              const updated = state.getSession(agent.id);
              if (updated) updated._lastClaimedTurn = turnKey;
              syncConsultToolForAgent(agent);
            } catch (error) {
              ctx.logger.warn(
                `orchestrator: pre-step turn entry failed for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        }
      }
      if (agent?.id) openStepSessions.add(agent.id);
      return next();
    },
    { global: true },
  );

  ctx.on(
    'agent/request',
    async (payload, next) => {
      const baseConfig = await next();
      const decided = await router.decideRequest({
        agent: payload.agent,
        baseConfig,
      });
      syncConsultToolForAgent(payload.agent, { deferWhileStepOpen: true });
      return decided;
    },
    { global: true },
  );

  /**
   * `Session.append()` publishes `session/event` while holding its reentrancy guard,
   * so `agent.model.select()` (which appends `model/selection`) must run in a microtask.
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
    jobs.set(kind, run);
  }

  ctx.on(
    'session/event',
    (sessionObj, event) => {
      const sessionId = sessionObj?.id;
      if (!sessionId || !event?.type) return;
      const rules = getRules();
      const session = state.getSession(sessionId);

      // A read may land while the Session is still being created, before the host appended its
      // policy; drop the cached answer so the next read sees the recorded allowlist.
      if (event.type === 'subagent/model-selection-policy') {
        sessionSubagentRoutes.delete(sessionId);
        return;
      }

      if (event.type === 'agent-preset/selected') {
        const presetId = typeof event.data?.agentPreset === 'string' ? event.data.agentPreset.trim() : '';
        if (!presetId || session?.isSubagent) return;
        deferTransition(sessionId, 'agent-preset', () => {
          const current = state.getSession(sessionId);
          if (current?.isSubagent) return;
          state.setSessionPreset(sessionId, presetId);
          const liveAgent = getLiveAgent(sessionId);
          if (liveAgent && getRules().enabled) {
            router.reconcileMainAgent({
              agent: liveAgent,
              nativePlanActive: readNativePlanMode(liveAgent),
              reason: 'preset:selected',
            });
          }
          if (liveAgent) syncConsultToolForAgent(liveAgent);
        });
        return;
      }

      if (event.type === 'plan/mode') {
        const active = event.data?.active === true;
        if (session?.isSubagent) return;
        const prevActive = session?.nativePlanActive === true;
        const wasPlanPhase = session?.phase === 'plan';
        deferTransition(sessionId, 'plan-mode', () => {
          const current = state.getSession(sessionId);
          if (current?.isSubagent) return;
          const liveAgent = getLiveAgent(sessionId);
          const currentRules = getRules();
          if (active && !prevActive) {
            advise.clearSessionState(sessionId);
            if (liveAgent && currentRules.enabled) {
              router.onEnterNativePlan({ agent: liveAgent, reason: 'native-plan:event' });
            } else {
              state.enterNativePlan(sessionId, 'native-plan:event');
            }
          } else if (!active && (prevActive || wasPlanPhase)) {
            advise.clearSessionState(sessionId);
            if (liveAgent && currentRules.enabled) {
              router.onExitNativePlan({ agent: liveAgent, reason: 'native-plan:event-off' });
            } else if (current) {
              state.exitNativePlan(sessionId, { switched: false, reason: 'native-plan:event-off' });
            }
          }
          if (liveAgent) syncConsultToolForAgent(liveAgent, { deferWhileStepOpen: true });
        });
        return;
      }

      if (event.type === 'model/selection') {
        const d = event.data;
        if (d?.provider && d?.model && session && !session._applyingModelSelect && !session.isSubagent) {
          state.setBaselineTarget(sessionId, d);
          const liveAgent = getLiveAgent(sessionId);
          if (liveAgent) syncConsultToolForAgent(liveAgent, { deferWhileStepOpen: true });
          void router.warmModelInfo(d.provider, d.model)
            .then(() => {
              const latest = getLiveAgent(sessionId);
              if (latest) syncConsultToolForAgent(latest, { deferWhileStepOpen: true });
            })
            .catch(() => {});
        }
        return;
      }

      if (event.type === 'assistant/message') {
        if (event.data?.usage && session) {
          const role = session.activeTarget?.role
            || (session.isSubagent ? 'executor' : (session.phase === 'plan' ? 'planner' : 'baseline'));
          state.recordRoleUsage(sessionId, role, event.data.usage);
        }
        return;
      }

      if (event.type === 'step/end') {
        openStepSessions.delete(sessionId);
        if (!rules.enabled || !session || session.isSubagent || session.locked) {
          const liveOnEnd = getLiveAgent(sessionId);
          if (liveOnEnd) syncConsultToolForAgent(liveOnEnd);
          return;
        }
        deferTransition(sessionId, 'step-end', () => {
          const current = state.getSession(sessionId);
          const currentRules = getRules();
          if (!current || current.isSubagent || current.locked || !currentRules.enabled) return;
          const liveAgent = getLiveAgent(sessionId);
          if (!liveAgent) return;
          router.onStepEndSync({
            agent: liveAgent,
            nextNativePlanActive: readNativePlanMode(liveAgent),
          });
          syncConsultToolForAgent(liveAgent);
        });
      }
      if (event.type === 'step/start') {
        openStepSessions.add(sessionId);
      }
    },
    { global: true },
  );

  ctx.on(
    'agent/error',
    (payload) => {
      const agent = payload?.agent;
      if (agent?.id) {
        openStepSessions.delete(agent.id);
        syncConsultToolForAgent(agent);
      }
    },
    { global: true },
  );

  ctx.on(
    'agent/disposed',
    (payload) => {
      if (payload?.agent?.id) {
        openStepSessions.delete(payload.agent.id);
        consultRegistry?.delete(payload.agent);
        sessionSubagentRoutes.delete(payload.agent.id);
        advise.clearSessionState(payload.agent.id);
        state.disposeSession(payload.agent.id);
      }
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
        getSubagentAvailable: (sessionId) => {
          const liveAgent = getLiveAgent(sessionId);
          if (!liveAgent) return null;
          return advise.isAdvisorAvailable(liveAgent);
        },
        getAdvisorAvailability: (sessionId) => {
          const liveAgent = getLiveAgent(sessionId);
          if (!liveAgent) return null;
          return advise.getAdvisorAvailability(liveAgent);
        },
        getSubagentModelSelectionEnabled: (sessionId) => {
          const liveAgent = getLiveAgent(sessionId);
          if (!liveAgent) return null;
          return Array.isArray(readSessionSubagentRoutes(liveAgent));
        },
        flushNow: () => persistence.flushSync(() => state.serialize()),
        onBeforeStatus: (sessionId) => reconcileNativePlan(sessionId),
        onSessionLock: (sessionId, locked) => {
          advise.clearSessionState(sessionId);
          reconcileNativePlan(sessionId);
          const liveAgent = getLiveAgent(sessionId);
          if (!liveAgent) return;
          if (locked) {
            router.restoreBaselineOnAgent(liveAgent);
          } else {
            router.reconcileMainAgent({
              agent: liveAgent,
              nativePlanActive: readNativePlanMode(liveAgent),
              reason: 'unlock:reconcile',
            });
          }
          syncConsultToolForAgent(liveAgent);
        },
        onSessionAdvise: (sessionId, enabled) => {
          const liveAgent = getLiveAgent(sessionId);
          if (!liveAgent) return;
          const rules = getRules();
          if (rules.enabled) {
            router.reconcileMainAgent({
              agent: liveAgent,
              nativePlanActive: readNativePlanMode(liveAgent),
              reason: `advise:${enabled === null ? (rules.adviseEnabled ? 'on' : 'off') : (enabled ? 'on' : 'off')}`,
              action: 'advise-toggle',
            });
          }
          syncConsultToolForAgent(liveAgent);
        },
        onTogglePlanMode: (sessionId, active) => {
          const liveAgent = getLiveAgent(sessionId);
          const pm = getPlanModeService(liveAgent);
          if (!liveAgent || !pm || typeof pm.set !== 'function') {
            return { ok: false, error: 'DSH planMode service or live agent unavailable' };
          }
          const desired = Boolean(active);
          const outcome = pm.set(liveAgent, desired);
          const rules = getRules();
          const sess = state.getSession(sessionId);
          if (outcome === 'committed' || outcome === 'noop') {
            pendingTransitions.get(sessionId)?.delete('plan-mode');
            if (desired && sess?.nativePlanActive !== true) {
              advise.clearSessionState(sessionId);
              if (rules.enabled) router.onEnterNativePlan({ agent: liveAgent, reason: 'native-plan:dock-toggle' });
              else state.enterNativePlan(sessionId, 'native-plan:dock-toggle');
            } else if (!desired && sess?.nativePlanActive === true) {
              advise.clearSessionState(sessionId);
              if (rules.enabled) router.onExitNativePlan({ agent: liveAgent, reason: 'native-plan:dock-toggle' });
              else state.exitNativePlan(sessionId, { switched: false, reason: 'native-plan:dock-toggle' });
            }
          }
          syncConsultToolForAgent(liveAgent);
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
    `orchestrator: active (enabled=${initial.enabled}, advise=${initial.adviseEnabled}, `
    + `executor=${initial.executorProvider || 'unset'}/${initial.executorModel || 'unset'})`,
  );
}
