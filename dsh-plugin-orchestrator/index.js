/**
 * dsh-plugin-orchestrator — smart Plan->Execute model routing & native subagent
 * orchestration for DeepSeek Harness.
 *
 * DSH 0.2.x Lifecycle Hooks (pre-step `agent.model.select()` compliant):
 * - `agent/created`: routes newly spawned subagents & applies Planner effort before Step 1.
 * - `agent/inbox/claimed`: runs synchronous 4-layer Fail-to-Planner entry triage and
 *   calls `agent.model.select()` immediately before DSH `preStep()` fixes `selection`.
 * - `agent/pre-step`: fallback entry triage for runtimes that don't emit `agent/inbox/claimed`.
 * - `agent/request`: observes fixed selection & step counters (never mutates model/effort on DSH 0.2.x).
 * - `agent/request-error`: advances `executorFallbacks` / escalates to Planner via `agent.model.select()`.
 * - `agent/turn-stopping`: switches back to Planner via `agent.model.select()` and steers final review.
 * - `tools/pre-execute`: enforces `strict` (default) or `guarded` Plan-phase side-effect gate.
 * - `session/event`: detects user manual UI model switches (`model/selection`), tracks tool errors,
 *   enforces `maxExecuteSteps` checkpoints on `step/end`, and accounts token/cache usage.
 *
 * @module dsh-plugin-orchestrator
 */

import { randomUUID } from 'node:crypto';
import z from '@deepseek-ai/schemastery';

import { createOrchestratorState, resolveEffectiveRules } from './state.js';
import { createStatePersistence, resolveDefaultStatePath } from './persistence.js';
import { extractUserText, triageNewTurn, triageNewTurnSync } from './triage.js';
import { buildCandidates, createRouter, SYNTHETIC_FALLBACK_PREFIX } from './router.js';
import { evaluateReadOnlyToolGate } from './plan-gate.js';
import { createWorkerPool } from './workers.js';
import { registerOrchestratorTools } from './tools.js';
import { registerOrchestratorPrompt } from './prompts.js';
import { mountOrchestratorRoutes } from './routes.js';

export const name = 'orchestrator';

const SYNTHETIC_REVIEW_PREFIX = '[orchestrator:review]';

export const Config = z.object({
  enabled: z.boolean().default(true).volatile()
    .description('master switch; effective immediately (总开关，免重启)'),
  profile: z.union([
    z.const('balanced').description('balanced defaults (均衡)'),
    z.const('economy').description('aggressive savings (极致省钱)'),
    z.const('quality').description('always plan on strong model (稳健质量)'),
    z.const('custom').description('use custom parameters below (自定义参数)'),
  ]).default('balanced').volatile().description('routing profile preset (路由预设档位)'),

  executorProvider: z.string().default('').volatile()
    .description('provider id for Execute phase & write subagents (执行模型 Provider)'),
  executorModel: z.string().default('').volatile()
    .description('model id for Execute phase (执行模型 ID)'),
  executorReasoningEffort: z.string().default('low').volatile()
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
  routeSubagents: z.boolean().default(true).volatile()
    .description('automatically route native subagents to Explorer/Executor (自动优化原生 Subagent 选模)'),
  overrideExplicitSubagentModel: z.boolean().default(false).volatile()
    .description('override even when caller picked a specific subagent model (覆盖显式指定的子代理模型)'),

  triageMode: z.union([
    z.const('rules').description('strict allowlist continuation (严格白名单续跑)'),
    z.const('llm-assist').description('rules + lightweight gray-zone classifier (规则 + 灰区小模型)'),
    z.const('always-plan').description('every new user turn enters Plan (每次新消息必回强模型)'),
  ]).default('rules').volatile().description('entry triage strategy (新消息入口分流策略)'),
  planWritePolicy: z.union([
    z.const('strict').description('fail-closed allowlist gate in Plan phase (严格只读白名单门禁，推荐默认)'),
    z.const('guarded').description('best-effort guardrail against accidental writes; NOT a security boundary (精准防误操作拦截，非安全边界)'),
    z.const('soft').description('prompt guidance only (仅提示引导)'),
  ]).default('strict').volatile().description('Plan-phase side-effect tool gate (Plan 阶段工具门禁)'),
  planAllowedTools: z.array(z.string()).default([]).volatile()
    .description('extra read-only tool names allowed in Plan phase and read-only Workers (额外只读工具白名单)'),

  workerMaxConcurrency: z.number().step(1).min(1).max(8).default(3).volatile()
    .description('default max parallel workers in orchestrator_dispatch_workers (Worker 默认最大并行度)'),
  workerIdleTtlMs: z.number().step(1000).min(30_000).max(3_600_000).default(600_000).volatile()
    .description('auto-dispose idle keepAlive workers after ms (keepAlive Worker 空闲回收时长 ms)'),
  maxDelegationDepth: z.number().step(1).min(1).max(4).default(2).volatile()
    .description('max nested subagent/worker depth (最大委派嵌套深度)'),

  maxExecuteSteps: z.number().step(1).min(1).max(100).default(10).volatile()
    .description('auto-escalate to Planner after N Executor steps (单轮执行步数检查点)'),
  maxConsecutiveErrors: z.number().step(1).min(1).max(20).default(2).volatile()
    .description('auto-escalate after N consecutive tool failures (连续工具报错升级阈值)'),

  cacheReadDiscount: z.number().min(0).max(1).default(0.1).volatile()
    .description('cached input read cost factor vs cold input (缓存读价格折扣)'),
  cacheWriteMultiplier: z.number().min(0.5).max(5).default(1.0).volatile()
    .description('cache write multiplier vs base input price (缓存写入倍率)'),
  outputInputRatio: z.number().min(0.5).max(30).default(4.0).volatile()
    .description('output/reasoning price ratio vs base input (输出相对输入倍率)'),
  cacheTtlMs: z.number().step(1000).min(10_000).max(3_600_000).default(300_000).volatile()
    .description('estimated prompt-cache TTL in ms (KV Cache 有效时长 ms)'),
  minSwitchSavingsRatio: z.number().min(0).max(0.9).default(0.18).volatile()
    .description('minimum net savings ratio required to switch models (最小净省钱切换门槛)'),
  allowSameModelEffortDowngrade: z.boolean().default(true).volatile()
    .description('prefer lowering reasoningEffort on Planner when switching loses cache (保护缓存时同模降思考)'),
  maxSwitchesPerTurn: z.number().step(1).min(1).max(10).default(2).volatile()
    .description('max cross-model switches per user turn (单轮最多切模次数防抖)'),

  costRatioPlanner: z.number().min(0.01).max(1000).default(10).volatile()
    .description('relative price weight of Planner model (强模型相对单价权重)'),
  costRatioExecutor: z.number().min(0.01).max(1000).default(1).volatile()
    .description('relative price weight of Executor model (执行模型相对单价权重)'),
  costRatioExplorer: z.number().min(0.01).max(1000).default(0.5).volatile()
    .description('relative price weight of Explorer model (探索模型相对单价权重)'),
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
    profile: liveRead(config?.profile, 'balanced'),
    executorProvider: liveRead(config?.executorProvider, ''),
    executorModel: liveRead(config?.executorModel, ''),
    executorReasoningEffort: liveRead(config?.executorReasoningEffort, 'low'),
    executorFallbacks: liveRead(config?.executorFallbacks, []),
    explorerProvider: liveRead(config?.explorerProvider, ''),
    explorerModel: liveRead(config?.explorerModel, ''),
    explorerReasoningEffort: liveRead(config?.explorerReasoningEffort, 'off'),
    plannerReasoningEffort: liveRead(config?.plannerReasoningEffort, ''),
    routeSubagents: liveRead(config?.routeSubagents, true),
    overrideExplicitSubagentModel: liveRead(config?.overrideExplicitSubagentModel, false),
    triageMode: liveRead(config?.triageMode, 'rules'),
    planWritePolicy: liveRead(config?.planWritePolicy, 'strict'),
    planAllowedTools: liveRead(config?.planAllowedTools, []),
    workerMaxConcurrency: liveRead(config?.workerMaxConcurrency, 3),
    workerIdleTtlMs: liveRead(config?.workerIdleTtlMs, 600_000),
    maxDelegationDepth: liveRead(config?.maxDelegationDepth, 2),
    maxExecuteSteps: liveRead(config?.maxExecuteSteps, 10),
    maxConsecutiveErrors: liveRead(config?.maxConsecutiveErrors, 2),
    cacheReadDiscount: liveRead(config?.cacheReadDiscount, 0.1),
    cacheWriteMultiplier: liveRead(config?.cacheWriteMultiplier, 1.0),
    outputInputRatio: liveRead(config?.outputInputRatio, 4.0),
    cacheTtlMs: liveRead(config?.cacheTtlMs, 300_000),
    minSwitchSavingsRatio: liveRead(config?.minSwitchSavingsRatio, 0.18),
    allowSameModelEffortDowngrade: liveRead(config?.allowSameModelEffortDowngrade, true),
    maxSwitchesPerTurn: liveRead(config?.maxSwitchesPerTurn, 2),
    costRatioPlanner: liveRead(config?.costRatioPlanner, 10),
    costRatioExecutor: liveRead(config?.costRatioExecutor, 1),
    costRatioExplorer: liveRead(config?.costRatioExplorer, 0.5),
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

function isToolResultError(data) {
  if (!data || typeof data !== 'object') return false;
  if (data.error) return true;
  const block = Array.isArray(data.message?.content) ? data.message.content[0] : null;
  return Boolean(block?.isError);
}

function isHumanUserMessage(message) {
  if (!message || typeof message !== 'object') return false;
  if (message.role !== 'user') return false;
  const sourceKind = message.source?.kind;
  if (sourceKind && sourceKind !== 'user') return false;
  const text = extractUserText([message]);
  if (!text || text.startsWith(SYNTHETIC_REVIEW_PREFIX) || text.startsWith(SYNTHETIC_FALLBACK_PREFIX)) {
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

  const workerPool = createWorkerPool({ ctx, state, getRules, resolveModelInfo, logger: ctx.logger });

  const router = createRouter({
    state,
    getRules,
    logger: ctx.logger,
    resolveModelInfo,
  });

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
      `orchestrator: settings updated (enabled=${r.enabled}, profile=${r.profile}, executor=${r.executorProvider || '?'}/${r.executorModel || '?'})`,
    );
  });

  async function runLlmTriageAssist(text, planSummary, signal) {
    const llm = ctx.get('llm');
    if (!llm || typeof llm.stream !== 'function') return false;
    const rules = getRules();
    const target = buildCandidates('explorer', rules)[0];
    if (!target) return false;

    const prompt = [
      'Classify whether this short follow-up user message can stay on the fast Executor model using the existing plan, or needs the strong Planner model.',
      'Reply ONLY JSON: {"route":"continue"} or {"route":"plan"}.',
      `Active plan: ${planSummary || '(none)'}`,
      `User message: ${text}`,
    ].join('\n');

    let reply = '';
    for await (const chunk of llm.stream({
      provider: target.provider,
      model: target.model,
      maxTokens: 32,
      temperature: 0,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      signal,
    })) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
        reply += chunk.text;
      } else if (chunk?.type === 'text' && typeof chunk.text === 'string') {
        reply += chunk.text;
      }
    }
    try {
      const match = reply.match(/\{[\s\S]*\}/);
      if (!match) return false;
      const parsed = JSON.parse(match[0]);
      return parsed?.route === 'continue';
    } catch {
      return false;
    }
  }

  // Pre-step model selection on agent creation (native subagents & initial Planner effort).
  ctx.on(
    'agent/created',
    async (payload) => {
      const rules = getRules();
      const agent = payload?.agent;
      if (!rules.enabled || !agent?.id) return;
      await router.prepareNextStepSelection({ agent, trigger: 'agent-created' });
    },
    { global: true },
  );

  // Proactively warm capability/effort metadata as soon as input enters the inbox.
  ctx.on(
    'agent/inbox/inserted',
    (payload) => {
      const agent = payload?.agent;
      if (!agent?.id) return;
      void router.warmConfiguredModels(getRules(), [agent]);
    },
    { global: true },
  );

  // Synchronous pre-step hook: fires inside `this.inbox.claim()` immediately BEFORE
  // `dsh-agent-loop` reads `const selection = this.model.current()` in `preStep()`.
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
      const executorKey = rules.executorProvider && rules.executorModel
        ? `${rules.executorProvider}/${rules.executorModel}`
        : '';
      const triaged = triageNewTurnSync({
        messages: [message],
        session,
        rules,
        executorKey,
      });
      state.onNewUserTurn(agent.id, triaged);
      session._lastClaimedTurn = payload?.turn ?? '__claimed__';
      router.prepareNextStepSelectionSync({ agent, trigger: 'inbox-claimed' });
    },
    { global: true },
  );

  // Fallback entry triage for runtimes / tests that drive `agent/pre-step` without `agent/inbox/claimed`.
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const rules = getRules();
      const agent = payload?.agent;
      const messages = Array.isArray(payload?.messages) ? payload.messages : [];
      if (rules.enabled && agent?.id && messages.length > 0 && agent?.session?.header?.origin !== 'subagent') {
        const session = state.getOrCreateSession(agent.id, {
          origin: agent.session?.header?.origin,
          parentSession: agent.session?.header?.parentSession,
          agentPreset: agent.session?.header?.agentPreset ?? agent.options?.agentPreset,
        });
        const turnKey = payload?.turn ?? '__claimed__';
        if (session._lastClaimedTurn !== turnKey) {
          const humanMessages = messages.filter(isHumanUserMessage);
          const text = extractUserText(humanMessages);
          if (text) {
            const executorKey = rules.executorProvider && rules.executorModel
              ? `${rules.executorProvider}/${rules.executorModel}`
              : '';
            const triaged = await triageNewTurn({
              messages: humanMessages,
              session,
              rules,
              executorKey,
              llmAssist: rules.triageMode === 'llm-assist' ? runLlmTriageAssist : undefined,
            });
            state.onNewUserTurn(agent.id, triaged);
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

  ctx.on(
    'agent/turn-stopping',
    (payload) => {
      const rules = getRules();
      if (!rules.enabled) return;
      const agent = payload?.agent;
      const session = state.getSession(agent?.id);
      if (!session || session.isSubagent || session.locked) return;

      if (session.requireReview && !session.reviewDispatched && session.executeSteps > 0) {
        session.reviewDispatched = true;
        session.requireReview = false;
        session.phase = 'plan-review';
        session.pendingEscalationNote = 'Final review before closing turn';
        // Select Planner BEFORE the steered review step runs `preStep()`.
        router.prepareNextStepSelectionSync({ agent, trigger: 'plan-review' });
        agent.steer({
          id: randomUUID(),
          role: 'user',
          source: {
            kind: 'orchestrator',
            form: 'review',
          },
          content: [{
            type: 'text',
            text: `${SYNTHETIC_REVIEW_PREFIX} Executor finished its steps. Briefly verify the work against the user goal and provide the final answer (or adjust the plan if something is missing).`,
          }],
        });
      }
    },
    { global: true },
  );

  function evaluatePlanToolGuard(exec) {
    const rules = getRules();
    if (!rules.enabled) return undefined;
    if (rules.planWritePolicy !== 'guarded' && rules.planWritePolicy !== 'strict') return undefined;
    if (!rules.executorProvider || !rules.executorModel) return undefined;

    const agent = exec?.agent;
    const session = state.getSession(agent?.id);
    if (!session || session.isSubagent || session.locked) return undefined;
    if ((session.phase === 'plan' || session.phase === 'plan-review') && !session.planApprovedForBurst) {
      const gate = evaluateReadOnlyToolGate({
        name: exec?.name,
        arguments: exec?.arguments,
        extraAllowedTools: rules.planAllowedTools,
        readOnlyHint: exec?.readOnlyHint === true,
        mode: rules.planWritePolicy,
        contextKind: 'plan',
      });
      if (!gate.allowed) {
        return { reason: gate.reason };
      }
    }
    return undefined;
  }

  let monotonicGuardActive = false;

  // Fallback for runtimes / unit mocks that do not expose monotonic `ctx.tools.guard()`.
  ctx.on(
    'tools/pre-execute',
    (exec, next) => {
      if (monotonicGuardActive) return next();
      const denial = evaluatePlanToolGuard(exec);
      if (denial) {
        return Promise.resolve({
          kind: 'deny',
          reason: denial.reason,
        });
      }
      return next();
    },
    { global: true },
  );

  const recordedUsageSteps = new Set();

  function recordStepUsage(sessionId, turn, step, usage, provider, model, role, cacheTtlMs) {
    const key = `${sessionId}:${turn ?? '?'}:${step ?? '?'}`;
    if (recordedUsageSteps.has(key)) return;
    recordedUsageSteps.add(key);
    if (recordedUsageSteps.size > 500) {
      const first = recordedUsageSteps.values().next().value;
      recordedUsageSteps.delete(first);
    }
    state.recordUsage(sessionId, {
      role,
      provider,
      model,
      ...usage,
      cacheTtlMs,
    });
  }

  ctx.on(
    'session/event',
    (sessionObj, event) => {
      const sessionId = sessionObj?.id;
      if (!sessionId || !event?.type) return;
      const rules = getRules();
      const session = state.getSession(sessionId);

      // Track user manual model / effort changes from Desktop UI so baselineTarget stays accurate.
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
        const res = state.recordToolResult(sessionId, {
          isError: isToolResultError(event.data),
          maxConsecutiveErrors: rules.maxConsecutiveErrors,
        });
        if (res.escalated) {
          ctx.logger.warn(`orchestrator: session ${sessionId} hit ${res.consecutiveToolErrors} consecutive tool errors; escalating to Planner`);
          const liveAgent = getLiveAgent(sessionId);
          if (liveAgent) {
            router.prepareNextStepSelectionSync({ agent: liveAgent, trigger: 'tool-error-escalate' });
          }
        }
        return;
      }

      // Enforce execute-step checkpoint before the next loop iteration calls `preStep()`.
      if (event.type === 'step/end') {
        if (!rules.enabled || !session || session.isSubagent || session.locked) return;
        const inBurst = session.phase === 'execute' || (session.phase === 'plan' && session.planApprovedForBurst);
        if (inBurst && session.executeSteps >= rules.maxExecuteSteps) {
          const liveAgent = getLiveAgent(sessionId);
          if (liveAgent) {
            router.prepareNextStepSelectionSync({ agent: liveAgent, trigger: 'checkpoint' });
          }
        }
        return;
      }

      if (event.type === 'assistant/chunk' && event.data?.chunk?.type === 'usage') {
        const usage = extractUsageFields(event.data.chunk.usage);
        if (!usage) return;
        const provider = session?.activeTarget?.provider || '';
        const model = session?.activeTarget?.model || '';
        const role = session?.activeTarget?.role || 'planner';
        recordStepUsage(sessionId, event.data.turn, event.data.step, usage, provider, model, role, rules.cacheTtlMs);
        return;
      }

      if (event.type === 'assistant/message') {
        if (session) session.fallbackAttemptsThisTurn = 0;
        const usage = extractUsageFields(event.data?.usage);
        if (!usage) return;
        const msg = event.data?.message;
        const provider = msg?.source?.provider || session?.activeTarget?.provider || '';
        const model = msg?.source?.model || session?.activeTarget?.model || '';
        const role = session?.activeTarget?.role || 'planner';
        recordStepUsage(sessionId, event.data.turn, event.data.step, usage, provider, model, role, rules.cacheTtlMs);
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

  ctx.inject(['tools', 'systemPrompt'], (agentCtx) => {
    agentCtx.effect(
      () => registerOrchestratorTools(agentCtx, { state, router, getRules, workerPool, logger: ctx.logger }),
      'orchestrator: tools',
    );
    if (typeof agentCtx.tools?.guard === 'function') {
      agentCtx.effect(() => {
        monotonicGuardActive = true;
        const disposeGuard = agentCtx.tools.guard(evaluatePlanToolGuard);
        return () => {
          monotonicGuardActive = false;
          try { disposeGuard?.(); } catch { /* noop */ }
        };
      }, 'orchestrator: monotonic plan guard');
    }
    agentCtx.effect(
      () => registerOrchestratorPrompt(agentCtx, { state, getRules }),
      'orchestrator: system prompt',
    );
  });

  ctx.inject(['webServer'], (hostCtx) => {
    hostCtx.effect(
      () => mountOrchestratorRoutes(hostCtx.webServer, {
        state,
        getRules,
        getLlm: () => ctx.get('llm'),
        flushNow: () => persistence.flushSync(() => state.serialize()),
        getWorkers: () => workerPool.listWorkers(),
        onSessionLock: (sessionId, locked) => {
          if (locked) {
            const liveAgent = getLiveAgent(sessionId);
            if (liveAgent) router.restoreBaselineOnAgent(liveAgent);
          }
        },
      }),
      'orchestrator: http routes',
    );
  });

  ctx.effect(() => () => {
    void workerPool.disposeAll('plugin-dispose');
    persistence.dispose(() => state.serialize());
    const s = state.computeSavings(getRules());
    ctx.logger.info(
      `orchestrator: stopped (${s.offloadedCalls}/${s.calls} offloaded calls, `
      + `${s.offloadedTokens} offloaded tokens, est. ${s.savedPercent}% saved)`,
    );
  });

  warmNow();
  const initial = getRules();
  ctx.logger.info(
    `orchestrator: active (enabled=${initial.enabled}, profile=${initial.profile}, `
    + `executor=${initial.executorProvider || 'unset'}/${initial.executorModel || 'unset'})`,
  );
}
