/**
 * Automated unit + mock-DSH 0.2.x integration tests for dsh-plugin-orchestrator.
 * Run: node test/run-tests.mjs
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { createOrchestratorState, resolveEffectiveRules } from '../state.js';
import { createStatePersistence } from '../persistence.js';
import { createHealthTracker } from '../health.js';
import { evaluateSwitchCost } from '../cache-guard.js';
import {
  createRouter,
  parseModelRef,
  classifySubagentRole,
  coerceReasoningEffort,
  stepEffortUp,
  stepEffortDown,
  isShortSimpleMessage,
} from '../router.js';
import { mountOrchestratorRoutes } from '../routes.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function makeRules(overrides = {}) {
  return resolveEffectiveRules({
    enabled: true,
    executorProvider: 'fast',
    executorModel: 'flash',
    executorReasoningEffort: 'auto-low',
    executorFallbacks: ['backup/mini@minimal'],
    explorerProvider: 'tiny',
    explorerModel: 'nano',
    explorerReasoningEffort: 'off',
    plannerReasoningEffort: '',
    adaptiveEffort: true,
    circuitBreaker: true,
    routeSubagents: true,
    overrideExplicitSubagentModel: false,
    maxExecuteSteps: 10,
    maxConsecutiveErrors: 2,
    ...overrides,
  });
}

function makeDsh02Agent(id, opts = {}) {
  let selection = {
    provider: opts.provider ?? 'tx',
    model: opts.model ?? 'kimi-k3.1-pro',
    ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
  };
  const messages = opts.messages ?? [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }];
  const model = {
    current: () => ({ ...selection }),
    select(next) {
      selection = {
        provider: next.provider,
        model: next.model,
        ...(next.reasoningEffort ? { reasoningEffort: next.reasoningEffort } : {}),
      };
    },
  };
  return {
    id,
    options: {
      provider: opts.provider ?? 'tx',
      model: opts.model ?? 'kimi-k3.1-pro',
      ...(opts.agentPreset ? { agentPreset: opts.agentPreset } : {}),
    },
    model,
    session: {
      id,
      header: {
        origin: opts.origin,
        parentSession: opts.parentSession,
        agentPreset: opts.agentPreset,
      },
      deriveMessages: () => messages,
    },
    canceled: [],
    followups: [],
    cancel(cause, cancelOpts) {
      this.canceled.push({ cause, cancelOpts });
    },
    followup(msg) {
      this.followups.push(msg);
    },
  };
}

function mockHttpCall(routes, { method = 'GET', url = '/orchestrator/health', body = null }) {
  const path = url.split('?')[0];
  const handler = routes.get(path);
  assert.ok(handler, `expected HTTP route ${path}`);

  return new Promise((resolveCall, rejectCall) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;

    let statusCode = 200;
    const chunks = [];
    const res = {
      writeHead(code) { statusCode = code; },
      end(data) {
        if (data) chunks.push(String(data));
        const text = chunks.join('');
        resolveCall({ status: statusCode, json: text ? JSON.parse(text) : null });
      },
    };

    Promise.resolve(handler(req, res)).catch(rejectCall);
    queueMicrotask(() => {
      if (body !== null) req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  });
}

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  }

  // 1. parseModelRef, coerceReasoningEffort, stepEffortUp/Down, resolveEffectiveRules (15-field lean schema)
  await test('parseModelRef, coerceReasoningEffort, stepEffortUp/Down & lean 15-field resolveEffectiveRules', () => {
    assert.deepEqual(parseModelRef('openrouter/deepseek/deepseek-chat@low'), {
      provider: 'openrouter',
      model: 'deepseek/deepseek-chat',
      reasoningEffort: 'low',
    });
    assert.equal(parseModelRef('invalid-ref'), null);

    // 15-field defaults & safe ignoring of legacy removed keys
    const rules = resolveEffectiveRules({
      profile: 'balanced',
      planWritePolicy: 'strict',
      costRatioPlanner: 10,
      workerMaxConcurrency: 3,
      executorProvider: 'zai-coding-cn',
      executorModel: 'glm-5.4',
    });
    assert.equal(Object.keys(rules).length, 15);
    assert.equal(rules.enabled, true);
    assert.equal(rules.executorReasoningEffort, 'auto-low');
    assert.equal(rules.explorerReasoningEffort, 'off');
    assert.equal(rules.adaptiveEffort, true);
    assert.equal(rules.circuitBreaker, true);
    assert.equal(rules.routeSubagents, true);
    assert.equal(rules.maxExecuteSteps, 10);
    assert.equal(rules.maxConsecutiveErrors, 2);

    const dsInfo = { reasoning: { defaultEffort: 'low', efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }] } };
    const fullInfo = { reasoning: { defaultEffort: 'medium', efforts: [{ id: 'off' }, { id: 'minimal' }, { id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }, { id: 'max' }] } };
    const nonReasoningInfo = { inputModalities: ['text'] };

    // Semantic auto-* mapping and safe fallback
    assert.equal(coerceReasoningEffort('auto-max', dsInfo), 'max');
    assert.equal(coerceReasoningEffort('auto-high', dsInfo), 'high');
    assert.equal(coerceReasoningEffort('auto-low', dsInfo), 'low');
    assert.equal(coerceReasoningEffort('auto-low', fullInfo), 'low');
    assert.equal(coerceReasoningEffort('auto-balanced', fullInfo), 'medium');
    assert.equal(coerceReasoningEffort('auto-high', null), undefined);
    assert.equal(coerceReasoningEffort('auto-max', nonReasoningInfo), undefined);
    assert.equal(coerceReasoningEffort('off', dsInfo), 'off');

    // Step-level Adaptive Effort transitions
    assert.equal(stepEffortUp('low', dsInfo), 'high');
    assert.equal(stepEffortUp('high', dsInfo), 'max');
    assert.equal(stepEffortUp('max', dsInfo), undefined);
    assert.equal(stepEffortDown('max', dsInfo), 'high');
    assert.equal(stepEffortDown('high', dsInfo), 'low');
    assert.equal(stepEffortDown('low', dsInfo, { allowOff: false }), undefined);
    assert.equal(stepEffortDown('low', dsInfo, { allowOff: true }), 'off');

    // Short simple message detector
    assert.equal(isShortSimpleMessage([{ content: '继续' }]), true);
    assert.equal(isShortSimpleMessage([{ content: 'run the tests' }]), true);
    assert.equal(isShortSimpleMessage([{ content: '为什么这里报错了？' }]), false);
    assert.equal(isShortSimpleMessage([{ content: '帮我重新设计整个架构并重构路由' }]), false);
  });

  // 2. health.js Circuit Breaker & Self-Tuning telemetry
  await test('health.js Circuit Breaker (open -> half-open probe -> recovery) & rework self-tuning', () => {
    const tracker = createHealthTracker();
    const key = 'fast/flash';
    let now = 10_000;

    // 1st failure does not trip immediately
    const f1 = tracker.recordFailure(key, 'RATE_LIMIT', now);
    assert.equal(f1.tripped, false);
    assert.equal(tracker.canRouteTo(key, { enabled: true, now }).allowed, true);

    // 2nd consecutive failure trips open for 90s (RATE_LIMIT backoff)
    now += 1000;
    const f2 = tracker.recordFailure(key, 'RATE_LIMIT', now);
    assert.equal(f2.tripped, true);
    assert.equal(f2.state, 'open');
    assert.equal(f2.cooldownMs, 90_000);

    const gated = tracker.canRouteTo(key, { enabled: true, now: now + 10_000 });
    assert.equal(gated.allowed, false);
    assert.equal(gated.state, 'open');

    // Circuit breaker disabled -> still allowed
    assert.equal(tracker.canRouteTo(key, { enabled: false, now: now + 10_000 }).allowed, true);

    // Cooldown expires -> single-flight half-open probe allowed, 2nd concurrent probe blocked
    const afterCooldown = now + 90_001;
    const probe1 = tracker.canRouteTo(key, { enabled: true, now: afterCooldown });
    assert.equal(probe1.allowed, true);
    assert.equal(probe1.state, 'half-open');
    assert.equal(probe1.isProbe, true);

    const probe2 = tracker.canRouteTo(key, { enabled: true, now: afterCooldown + 100 });
    assert.equal(probe2.allowed, false);
    assert.equal(probe2.state, 'half-open');

    // Failed half-open probe re-opens with exponential backoff (180s)
    const f3 = tracker.recordFailure(key, 'RATE_LIMIT', afterCooldown + 500);
    assert.equal(f3.tripped, true);
    assert.equal(f3.cooldownMs, 180_000);

    // After 2nd cooldown, probe succeeds -> resets breaker cleanly and records latency + cache hit rate
    const recoveryNow = afterCooldown + 500 + 180_001;
    assert.equal(tracker.canRouteTo(key, { enabled: true, now: recoveryNow }).isProbe, true);
    tracker.recordSuccess(key, { latencyMs: 650, inputTokens: 1000, cachedTokens: 4000, now: recoveryNow + 650 });
    assert.equal(tracker.peekState(key, recoveryNow + 1000), 'closed');
    assert.equal(tracker.getRecord(key).emaLatencyMs, 650);
    assert.equal(tracker.getRecord(key).observedCacheHitRate, 0.8);

    // Executor rework ratio self-tuning
    for (let i = 0; i < 4; i += 1) {
      tracker.recordExecutionOutcome(key, { reworked: i < 2, now: recoveryNow + i });
    }
    assert.equal(tracker.isExecutorReliable(key), false, '50% rework rate across 4 runs marks executor unreliable');

    // Serialize -> hydrate clears in-flight probe locks while keeping breaker & telemetry
    const raw = tracker.serialize(recoveryNow + 2000);
    const rehydrated = createHealthTracker({ initialSnapshot: raw });
    assert.equal(rehydrated.getRecord(key).observedCacheHitRate, 0.8);
    assert.equal(rehydrated.isExecutorReliable(key), false);
  });

  // 3. Native `/plan` full lifecycle (`planMode` + `plan/mode`)
  await test('Native /plan lifecycle: enter -> auto-high, exit Approve -> Executor or low-effort Planner', async () => {
    const state = createOrchestratorState();
    const rules = makeRules({ executorProvider: 'zai-coding-cn', executorModel: 'glm-5.4', executorReasoningEffort: 'low' });
    const router = createRouter({
      state,
      getRules: () => rules,
      resolveModelInfo: async (p, m) => {
        if (m === 'kimi-k3.1-pro') {
          return { inputModalities: ['text'], context: { contextWindow: 128_000 }, reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } };
        }
        return { inputModalities: ['text'], context: { contextWindow: 128_000 }, reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] } };
      },
    });

    const agent = makeDsh02Agent('s-plan', { provider: 'tx', model: 'kimi-k3.1-pro' });
    await router.warmConfiguredModels(rules, [agent]);

    // Enter `/plan`
    router.onEnterNativePlan({ agent, reason: 'native-plan:enter' });
    assert.equal(agent.model.current().provider, 'tx');
    assert.equal(agent.model.current().model, 'kimi-k3.1-pro');
    assert.equal(agent.model.current().reasoningEffort, 'high');
    assert.equal(state.getSession('s-plan').phase, 'plan');

    // User approves `exit_plan_mode` (`nextNativePlanActive: false` on `step/end`)
    // Short initial context (<4k) -> switches directly to Executor before next step!
    router.onStepEndSync({ agent, nextNativePlanActive: false });
    assert.equal(agent.model.current().provider, 'zai-coding-cn');
    assert.equal(agent.model.current().model, 'glm-5.4');
    assert.equal(agent.model.current().reasoningEffort, 'low');
    assert.equal(state.getSession('s-plan').phase, 'execute');

    // Non-`/plan` short confirmation message uses `auto-low` when adaptiveEffort is true
    const agent2 = makeDsh02Agent('s-short', { provider: 'tx', model: 'kimi-k3.1-pro' });
    router.onNewUserTurnSync({
      agent: agent2,
      messages: [{ role: 'user', content: '继续' }],
      nativePlanActive: false,
    });
    assert.equal(agent2.model.current().provider, 'tx');
    assert.equal(agent2.model.current().reasoningEffort, 'low');
  });

  // 4. Step-level Adaptive Effort: 1st error +1 tier, 2nd error escalate, clean streak -1 tier, maxExecuteSteps checkpoint
  await test('Step-level Adaptive Effort & safety checkpoints (error +1 -> escalate, clean streak -1, max steps)', async () => {
    const state = createOrchestratorState();
    const rules = makeRules({
      executorProvider: 'zai-coding-cn',
      executorModel: 'glm-5.4',
      executorReasoningEffort: 'low',
      maxExecuteSteps: 3,
      maxConsecutiveErrors: 2,
    });
    const router = createRouter({
      state,
      getRules: () => rules,
      resolveModelInfo: async () => ({
        inputModalities: ['text'],
        context: { contextWindow: 128_000 },
        reasoning: { defaultEffort: 'low', efforts: [{ id: 'off' }, { id: 'low' }, { id: 'medium' }, { id: 'high' }] },
      }),
    });

    const agent = makeDsh02Agent('s-adapt', { provider: 'tx', model: 'kimi-k3.1-pro', reasoningEffort: 'low' });
    await router.warmConfiguredModels(rules, [agent]);
    router.onNewUserTurnSync({ agent, messages: [{ role: 'user', content: 'analyze module' }], nativePlanActive: false });

    // Simulate entering Execute phase
    router.onEnterNativePlan({ agent });
    router.onStepEndSync({ agent, nextNativePlanActive: false });
    assert.equal(agent.model.current().model, 'glm-5.4');
    assert.equal(agent.model.current().reasoningEffort, 'low');

    // 1st tool error -> bump Executor effort UP one tier (low -> medium) on SAME model!
    state.recordToolOutcome('s-adapt', true);
    router.onStepEndSync({ agent });
    assert.equal(agent.model.current().model, 'glm-5.4');
    assert.equal(agent.model.current().reasoningEffort, 'medium');

    // 2nd consecutive tool error -> records rework and escalates to Planner at `high`
    state.recordToolOutcome('s-adapt', true);
    router.onStepEndSync({ agent });
    assert.equal(agent.model.current().provider, 'tx');
    assert.equal(agent.model.current().model, 'kimi-k3.1-pro');
    assert.equal(agent.model.current().reasoningEffort, 'high');
    assert.equal(state.getSession('s-adapt').phase, 'escalated');
    assert.equal(state.health.getRecord('zai-coding-cn/glm-5.4').reworkCount, 1);

    // Clean tool streak (>= 2) on Planner -> steps effort DOWN one tier (high -> medium)
    state.recordToolOutcome('s-adapt', false);
    state.recordToolOutcome('s-adapt', false);
    router.onStepEndSync({ agent });
    assert.equal(agent.model.current().model, 'kimi-k3.1-pro');
    assert.equal(agent.model.current().reasoningEffort, 'medium');

    // maxExecuteSteps checkpoint escalates back to Planner
    state.exitNativePlan('s-adapt', { decision: 'switch-executor', reason: 'test' });
    state.getSession('s-adapt').activeTarget = { provider: 'zai-coding-cn', model: 'glm-5.4', role: 'executor' };
    state.getSession('s-adapt').executeSteps = 3;
    router.onStepEndSync({ agent });
    assert.equal(state.getSession('s-adapt').phase, 'escalated');
    assert.equal(agent.model.current().provider, 'tx');
    assert.equal(agent.model.current().reasoningEffort, 'high');
  });

  // 5. Prompt Cache Guard & Self-Tuning evaluation
  await test('Prompt Cache Guard: warm short burst -> stay low effort; long -> switch; high rework -> stay Planner', () => {
    const state = createOrchestratorState();
    const rules = makeRules({ executorProvider: 'fast', executorModel: 'flash' });
    const now = 1_700_000_000_000;

    state.recordUsage('s-cg', {
      role: 'planner',
      provider: 'main',
      model: 'pro',
      promptTokens: 60_000,
      cachedTokens: 40_000,
      outputTokens: 900,
      now: now - 10_000,
    });
    const session = state.getSession('s-cg');

    // Warm 100k prefix + 2 steps -> keep KV cache on Planner with lower effort
    const shortBurst = evaluateSwitchCost({
      contextTokens: 100_000,
      expectedSteps: 2,
      plannerTarget: { provider: 'main', model: 'pro', reasoningEffort: 'high' },
      executorTarget: { provider: 'fast', model: 'flash' },
      session,
      rules,
      health: state.health,
      plannerCapabilities: { lowerEffort: 'low' },
      now,
    });
    assert.equal(shortBurst.decision, 'stay-planner-low-effort');
    assert.equal(shortBurst.downgradedEffort, 'low');

    // Cold Planner + 8 steps -> switch to Executor
    const longCold = evaluateSwitchCost({
      contextTokens: 30_000,
      expectedSteps: 8,
      plannerTarget: { provider: 'main', model: 'pro', reasoningEffort: 'high' },
      executorTarget: { provider: 'fast', model: 'flash' },
      session: null,
      rules,
      health: state.health,
      plannerCapabilities: { lowerEffort: 'low' },
      now,
    });
    assert.equal(longCold.decision, 'switch-executor');

    // Same model configured for Executor -> never cross-switch; downgrade effort
    const sameModel = evaluateSwitchCost({
      contextTokens: 30_000,
      expectedSteps: 8,
      plannerTarget: { provider: 'main', model: 'pro', reasoningEffort: 'high' },
      executorTarget: { provider: 'main', model: 'pro' },
      session,
      rules,
      health: state.health,
      plannerCapabilities: { lowerEffort: 'low' },
      now,
    });
    assert.equal(sameModel.decision, 'stay-planner-low-effort');
    assert.equal(sameModel.reason, 'adaptive:same-model-low-effort');

    // High rework rate on Executor -> self-tuning keeps on Planner
    for (let i = 0; i < 4; i += 1) {
      state.health.recordExecutionOutcome('fast/flash', { reworked: true, now });
    }
    const selfTuned = evaluateSwitchCost({
      contextTokens: 20_000,
      expectedSteps: 8,
      plannerTarget: { provider: 'main', model: 'pro', reasoningEffort: 'high' },
      executorTarget: { provider: 'fast', model: 'flash' },
      session,
      rules,
      health: state.health,
      plannerCapabilities: { lowerEffort: 'low' },
      now,
    });
    assert.equal(selfTuned.decision, 'stay-planner-low-effort');
    assert.equal(selfTuned.reason, 'self-tuning:executor-high-rework');
  });

  // 6. Native Subagent auto-routing + Capability Guard + Circuit Breaker skipping
  await test('Native Subagent routing: Explorer/Executor, skips open circuit & incompatible capabilities', async () => {
    const state = createOrchestratorState();
    const rules = makeRules({
      executorProvider: 'fast',
      executorModel: 'flash',
      executorReasoningEffort: 'low',
      executorFallbacks: ['backup/vision@low'],
      explorerProvider: 'tiny',
      explorerModel: 'nano',
      explorerReasoningEffort: 'off',
    });

    const router = createRouter({
      state,
      getRules: () => rules,
      resolveModelInfo: async (_p, m) => {
        if (m === 'nano') return { inputModalities: ['text'], context: { contextWindow: 32_000 }, reasoning: { efforts: [{ id: 'off' }, { id: 'low' }] } };
        if (m === 'flash') return { inputModalities: ['text'], context: { contextWindow: 64_000 }, reasoning: { efforts: [{ id: 'low' }] } };
        return { inputModalities: ['text', 'image'], context: { contextWindow: 200_000 }, reasoning: { efforts: [{ id: 'low' }] } };
      },
    });

    // Parent session baseline
    state.getOrCreateSession('parent-1').baselineTarget = { provider: 'tx', model: 'kimi-k3.1-pro' };

    // Read-only explorer subagent -> routes to tiny/nano@off
    const expAgent = makeDsh02Agent('sub-exp', {
      origin: 'subagent',
      parentSession: 'parent-1',
      agentPreset: 'researcher',
      provider: 'tx',
      model: 'kimi-k3.1-pro',
    });
    assert.equal(classifySubagentRole(expAgent), 'explorer');
    const expRes = await router.routeSubagentCreated({ agent: expAgent });
    assert.equal(expRes.role, 'explorer');
    assert.equal(expAgent.model.current().model, 'nano');
    assert.equal(expAgent.model.current().reasoningEffort, 'off');

    // Trip breaker on tiny/nano -> next Explorer skips nano and picks fast/flash
    state.health.recordFailure('tiny/nano', 'RATE_LIMIT');
    state.health.recordFailure('tiny/nano', 'RATE_LIMIT');
    const expAgent2 = makeDsh02Agent('sub-exp-2', {
      origin: 'subagent',
      parentSession: 'parent-1',
      agentPreset: 'explore',
      provider: 'tx',
      model: 'kimi-k3.1-pro',
    });
    const expRes2 = await router.routeSubagentCreated({ agent: expAgent2 });
    assert.equal(expAgent2.model.current().model, 'flash');
    assert.match(expRes2.reason, /circuit-breaker:skipped\(tiny\/nano\)/);

    // Write subagent with image -> Capability Guard skips text-only fast/flash -> routes to backup/vision
    const imgAgent = makeDsh02Agent('sub-img', {
      origin: 'subagent',
      parentSession: 'parent-1',
      agentPreset: 'coder',
      provider: 'tx',
      model: 'kimi-k3.1-pro',
      messages: [{ role: 'user', content: [{ type: 'image_url', url: 'x.png' }] }],
    });
    await router.routeSubagentCreated({ agent: imgAgent });
    assert.equal(imgAgent.model.current().provider, 'backup');
    assert.equal(imgAgent.model.current().model, 'vision');
  });

  // 7. DSH 0.2.x executorFallbacks: llm-retry first, then cancel(keepInbox)+followup & breaker trip
  await test('DSH 0.2.x executorFallbacks: llm-retry first, then cancel(keepInbox)+followup + breaker telemetry', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-fb-'));
    const prevEnv = process.env.DSH_ORCHESTRATOR_STATE_FILE;
    process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpDir, 'state.json');
    try {
      const { apply } = await import('../index.js');
      const listeners = new Map();
      const liveAgents = new Map();
      const disposers = [];

      const cfgValues = makeRules({
        executorProvider: 'fast',
        executorModel: 'flash',
        executorReasoningEffort: 'low',
        executorFallbacks: ['backup/mini@auto-low'],
        circuitBreaker: true,
      });

      const mockCtx = {
        fiber: { entry: { options: { id: 'orchestrator' } } },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
          return () => {};
        },
        inject(deps, fn) {
          if (deps.includes('llm')) fn();
        },
        get(key) {
          if (key === 'agents') return { list: () => [...liveAgents.values()], get: (id) => liveAgents.get(id) };
          if (key === 'planMode') return { get: () => ({ active: false }) };
          if (key === 'llm') {
            return {
              resolveModelInfo: async (_p, m) => (m === 'mini'
                ? { inputModalities: ['text'], reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }
                : { inputModalities: ['text'], reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
            };
          }
          return undefined;
        },
        effect(eff) { disposers.push(eff()); },
      };

      apply(mockCtx, cfgValues);

      // Simulate DSH's built-in llm-retry listener (allows 1 same-model retry)
      let llmRetryUsed = false;
      mockCtx.on('agent/request-error', async (_payload, next) => {
        if (!llmRetryUsed) {
          llmRetryUsed = true;
          return { kind: 'retry', attempt: 1, delayMs: 0 };
        }
        return next();
      });

      const agent = makeDsh02Agent('s-fb', { provider: 'tx', model: 'kimi-k3.1-pro' });
      liveAgents.set(agent.id, agent);

      async function emitWaterfall(ev, payload) {
        const list = listeners.get(ev) || [];
        let i = 0;
        const dispatch = async () => {
          if (i >= list.length) return ev === 'agent/request' ? payload.baseConfig : undefined;
          const fn = list[i++];
          return fn(payload, dispatch);
        };
        return dispatch();
      }

      // Move agent to Execute via native /plan enter -> Approve exit
      for (const fn of listeners.get('agent/created') || []) await fn({ agent });
      for (const fn of listeners.get('session/event') || []) fn(agent.session, { type: 'plan/mode', data: { active: true } });
      assert.equal(agent.model.current().model, 'kimi-k3.1-pro');
      for (const fn of listeners.get('session/event') || []) fn(agent.session, { type: 'plan/mode', data: { active: false } });
      assert.equal(agent.model.current().provider, 'fast');
      assert.equal(agent.model.current().model, 'flash');

      const frozen = agent.model.current();
      await emitWaterfall('agent/request', { agent, turn: 1, step: 2, baseConfig: { ...frozen } });

      // 1st RATE_LIMIT -> llm-retry handles it; no model switch
      const r1 = await emitWaterfall('agent/request-error', { agent, turn: 1, step: 2, failure: { code: 'RATE_LIMIT' } });
      assert.equal(r1.kind, 'retry');
      assert.equal(agent.canceled.length, 0);
      assert.equal(agent.model.current().model, 'flash');

      // 2nd RATE_LIMIT -> orchestrator selects backup/mini@low, cancels with AgentCancelCause, queues followup!
      await emitWaterfall('agent/request-error', { agent, turn: 1, step: 2, failure: { code: 'RATE_LIMIT' } });
      assert.equal(agent.canceled.length, 1);
      assert.deepEqual(agent.canceled[0].cause, { kind: 'hook', reason: 'orchestrator-fallback' });
      assert.deepEqual(agent.canceled[0].cancelOpts, { keepInbox: true });
      assert.equal(agent.followups.length, 1);
      assert.equal(agent.followups[0].source.kind, 'orchestrator');
      assert.equal(agent.followups[0].source.form, 'fallback');

      // Next turn runs preStep() on backup/mini with coerced `low` effort!
      assert.equal(agent.model.current().provider, 'backup');
      assert.equal(agent.model.current().model, 'mini');
      assert.equal(agent.model.current().reasoningEffort, 'low');

      // Check agent/request respects strict frozen selection invariant
      const postFallbackCfg = await emitWaterfall('agent/request', {
        agent,
        turn: 2,
        step: 1,
        baseConfig: { ...agent.model.current() },
      });
      assert.equal(postFallbackCfg.model, 'mini');

      for (const d of disposers) if (typeof d === 'function') d();
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 8. Persistence round-trip (v2 with modelHealth) + v1-to-v2 graceful hydration
  await test('Persistence round-trip (sessions, ledger, traces, modelHealth) + v1-to-v2 migration', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-persist-'));
    try {
      const stateFile = join(tmpDir, 'state.json');

      // Verify legacy v1 file hydrates cleanly into v2 without crashing
      writeFileSync(stateFile, JSON.stringify({
        schemaVersion: 1,
        activeMainSessionId: 's-v1',
        globalLedger: { planner: { calls: 2, inputTokens: 1000, cachedTokens: 500, outputTokens: 200, reasoningTokens: 50 } },
        sessions: [{ sessionId: 's-v1', phase: 'plan-review', locked: true, executeSteps: 4 }],
      }), 'utf8');

      const p1 = createStatePersistence({ filePath: stateFile, debounceMs: 50 });
      const loadedV1 = p1.loadSync();
      assert.ok(loadedV1);
      const s1 = createOrchestratorState({ initialSnapshot: loadedV1 });
      assert.equal(s1.getSession('s-v1').phase, 'escalated');
      assert.equal(s1.getSession('s-v1').locked, true);

      // Mutate health & stats and flush as v2
      s1.health.recordFailure('fast/flash', 'TIMEOUT', 123_000);
      s1.health.recordFailure('fast/flash', 'TIMEOUT', 124_000);
      s1.pushTrace({ sessionId: 's-v1', role: 'executor', target: 'fast/flash', reason: 'test', action: 'execute-switch' });
      p1.flushSync(() => s1.serialize(125_000));
      p1.dispose();

      const p2 = createStatePersistence({ filePath: stateFile });
      const loadedV2 = p2.loadSync();
      assert.equal(loadedV2.schemaVersion, 2);
      const s2 = createOrchestratorState({ initialSnapshot: loadedV2 });
      assert.equal(s2.health.peekState('fast/flash', 130_000), 'open');
      assert.equal(s2.computeSavingsSummary().plannerCalls, 2);
      assert.equal(s2.getStatusSnapshot('s-v1', makeRules()).traces.length, 1);
      p2.dispose();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 9. HTTP routes (/orchestrator/health, status with modelHealth, session-lock, reset-stats, reset-health)
  await test('HTTP routes: health, status (with modelHealth), session-lock, reset-stats, reset-health', async () => {
    const state = createOrchestratorState();
    const rules = makeRules();
    state.getOrCreateSession('s-http');
    state.health.recordFailure('fast/flash', 'RATE_LIMIT');
    state.health.recordFailure('fast/flash', 'RATE_LIMIT');

    const routes = new Map();
    const dispose = mountOrchestratorRoutes(
      { register: (spec) => { routes.set(spec.path, spec.handler); return () => routes.delete(spec.path); } },
      {
        state,
        getRules: () => rules,
        getLlm: () => ({
          listProviders: () => [{ id: 'fast', name: 'Fast' }],
          listModels: async () => [{ provider: 'fast', id: 'flash', name: 'Flash', inputModalities: ['text'] }],
        }),
      },
    );

    const h = await mockHttpCall(routes, { url: '/orchestrator/health' });
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);

    const st = await mockHttpCall(routes, { url: '/orchestrator/status?sessionId=s-http' });
    assert.equal(st.status, 200);
    assert.equal(st.json.modelHealth.length, 1);
    assert.equal(st.json.modelHealth[0].state, 'open');

    const lock = await mockHttpCall(routes, {
      method: 'POST',
      url: '/orchestrator/session-lock',
      body: { sessionId: 's-http', locked: true },
    });
    assert.equal(lock.json.session.locked, true);

    const rh = await mockHttpCall(routes, { method: 'POST', url: '/orchestrator/reset-health' });
    assert.equal(rh.status, 200);
    assert.equal(rh.json.modelHealth[0].state, 'closed');

    const rs = await mockHttpCall(routes, { method: 'POST', url: '/orchestrator/reset-stats' });
    assert.equal(rs.json.ok, true);
    dispose();
  });

  // 10. Browser client.js VM smoke test (0 internal UI imports, 15 lean fields, Dock + Settings + health table)
  await test('client.js loads cleanly with zero internal UI imports and renders lean Dock + Settings', async () => {
    const src = readFileSync(resolve(PLUGIN_ROOT, 'client.js'), 'utf8');
    let loaded = null;
    const registeredSlots = [];
    const registeredLocales = [];

    const mockReact = {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: (init) => [init, () => {}],
      useEffect: () => {},
      useSyncExternalStore: (_sub, getSnap) => getSnap(),
    };

    function renderTree(node) {
      if (node === null || node === undefined || typeof node !== 'object') return node;
      if (Array.isArray(node)) return node.map(renderTree);
      if (typeof node.type === 'function') return renderTree(node.type(node.props || {}));
      return {
        ...node,
        props: node.props?.children ? { ...node.props, children: renderTree(node.props.children) } : node.props,
        children: Array.isArray(node.children) ? renderTree(node.children) : node.children,
      };
    }

    function findNodes(node, pred, acc = []) {
      if (!node || typeof node !== 'object') return acc;
      if (Array.isArray(node)) {
        for (const item of node) findNodes(item, pred, acc);
        return acc;
      }
      if (pred(node)) acc.push(node);
      if (node.props?.children) findNodes(node.props.children, pred, acc);
      if (Array.isArray(node.children)) findNodes(node.children, pred, acc);
      return acc;
    }

    const sandbox = {
      document: {
        querySelector: () => null,
        createElement: () => ({ dataset: {}, textContent: '' }),
        head: { appendChild: () => {} },
      },
      window: {
        __ModuleLoader__: { load(entry) { loaded = entry; } },
        setInterval: () => 1,
        clearInterval: () => {},
        location: { href: 'http://localhost/' },
      },
      URL,
      console,
    };
    vm.runInNewContext(src, sandbox, { filename: 'client.js' });
    assert.equal(loaded.id, '@zhuyeqi/dsh-plugin-orchestrator');

    const plugin = loaded.factory((id) => {
      if (id === 'react') return mockReact;
      throw new Error(`forbidden internal require: ${id}`);
    });

    const mutatedCalls = [];
    let rev = 1;
    const mockScope = {
      getSnapshot: () => ({
        status: 'ready',
        writable: true,
        revision: rev,
        value: {
          enabled: true,
          executorProvider: 'fast',
          executorModel: 'flash',
          executorReasoningEffort: 'auto-low',
          executorFallbacks: ['backup/mini@low'],
          adaptiveEffort: true,
          circuitBreaker: true,
          routeSubagents: true,
        },
        base: { enabled: true, adaptiveEffort: true, circuitBreaker: true },
        user: { executorModel: 'flash' },
      }),
      subscribe: () => () => {},
      mutate: async (ops, revision) => {
        mutatedCalls.push({ ops, revision });
        rev += 1;
        return true;
      },
    };

    plugin.apply({
      slots: {
        inject: (_n, fn) => fn(),
        register: (meta, render) => { registeredSlots.push({ meta, render }); return () => {}; },
      },
      get(key) {
        if (key === 'locale') return { register: (ns, loc) => { registeredLocales.push(`${ns}:${loc}`); return () => {}; }, bind: () => (k) => k };
        if (key === 'configForms') return { get: () => mockScope, whileServed: (_l, fn) => fn() };
        return null;
      },
      effect: (fn) => fn(),
    });

    assert.ok(registeredLocales.includes('orchestrator:zh'));
    assert.equal(registeredSlots.length, 2);
    renderTree(registeredSlots[0].render({}));
    const settingsTree = renderTree(registeredSlots[1].render({}));

    // Verify per-fallback effort dropdown exists and mutates config cleanly
    const fbSelect = findNodes(settingsTree, (n) => n.type === 'select' && String(n.props?.className || '').includes('orch-fb-effort'))[0];
    assert.ok(fbSelect, 'expected per-fallback effort select');
    fbSelect.props.onChange({ target: { value: 'auto-high' } });

    const updatedTree = renderTree(registeredSlots[1].render({}));
    const formNode = findNodes(updatedTree, (n) => n.type === 'form')[0];
    assert.ok(formNode);
    await formNode.props.onSubmit({ preventDefault() {} });
    assert.equal(mutatedCalls.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(mutatedCalls[0].ops)), [
      { op: 'set', path: ['executorFallbacks'], value: ['backup/mini@auto-high'] },
    ]);
  });

  // 11. Host index.js end-to-end integration (0 tools, 0 guards, 0 prompts, manual UI switch)
  await test('Host index.js: zero tools/guards/prompts + full DSH 0.2.x lifecycle + manual UI switch', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-host-'));
    const prevEnv = process.env.DSH_ORCHESTRATOR_STATE_FILE;
    process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpDir, 'state.json');
    try {
      const { apply } = await import('../index.js');
      const listeners = new Map();
      const disposers = [];
      const liveAgents = new Map();
      let planModeActive = false;

      let toolRegCount = 0;
      let guardRegCount = 0;
      let promptSectionCount = 0;

      const cfg = makeRules({
        executorProvider: 'zai-coding-cn',
        executorModel: 'glm-5.4',
        executorReasoningEffort: 'low',
        plannerReasoningEffort: 'auto-max',
      });

      const mockCtx = {
        fiber: { entry: { options: { id: 'orchestrator' } } },
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        tools: {
          register: () => { toolRegCount += 1; return () => {}; },
          guard: () => { guardRegCount += 1; return () => {}; },
        },
        systemPrompt: {
          section: () => { promptSectionCount += 1; return () => {}; },
        },
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
          return () => {};
        },
        inject(deps, fn) {
          if (deps.includes('llm')) fn();
        },
        get(key) {
          if (key === 'agents') return { list: () => [...liveAgents.values()], get: (id) => liveAgents.get(id) };
          if (key === 'planMode') return { get: () => ({ active: planModeActive }) };
          if (key === 'llm') {
            return {
              resolveModelInfo: async () => ({
                inputModalities: ['text'],
                context: { contextWindow: 128_000 },
                reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
              }),
            };
          }
          return undefined;
        },
        effect(eff) { disposers.push(eff()); },
      };

      apply(mockCtx, cfg);

      // Strictly zero custom tools, guards, or systemPrompt injections!
      assert.equal(toolRegCount, 0);
      assert.equal(guardRegCount, 0);
      assert.equal(promptSectionCount, 0);

      const mainAgent = makeDsh02Agent('host-1', { provider: 'tx', model: 'kimi-k3.1-pro' });
      liveAgents.set(mainAgent.id, mainAgent);

      for (const fn of listeners.get('agent/created') || []) await fn({ agent: mainAgent });
      assert.equal(mainAgent.model.current().reasoningEffort, 'high');

      // Native `/plan` on + Approve off
      planModeActive = true;
      for (const fn of listeners.get('session/event') || []) fn(mainAgent.session, { type: 'plan/mode', data: { active: true } });
      planModeActive = false;
      for (const fn of listeners.get('session/event') || []) fn(mainAgent.session, { type: 'step/end', data: { turn: 1, step: 1 } });
      assert.equal(mainAgent.model.current().provider, 'zai-coding-cn');
      assert.equal(mainAgent.model.current().model, 'glm-5.4');

      // Manual UI model switch updates Planner baseline for next turn
      mainAgent.model.select({ provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'medium' });
      for (const fn of listeners.get('session/event') || []) {
        fn(mainAgent.session, {
          type: 'model/selection',
          data: { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'medium' },
        });
      }
      for (const fn of listeners.get('agent/inbox/claimed') || []) {
        fn({
          agent: mainAgent,
          turn: 2,
          message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '设计一个新的缓存模块' }] },
        });
      }
      assert.equal(mainAgent.model.current().provider, 'deepseek-official');
      assert.equal(mainAgent.model.current().model, 'deepseek-chat');

      for (const d of disposers) if (typeof d === 'function') d();
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  console.log(`\nAll ${passed} orchestrator test suites passed.`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
