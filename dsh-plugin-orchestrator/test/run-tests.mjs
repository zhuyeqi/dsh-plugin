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
import {
  createRouter,
  parseModelRef,
  classifySubagentRole,
  coerceReasoningEffort,
  stepEffortUp,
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

  // 1. parseModelRef, coerceReasoningEffort, stepEffortUp, resolveEffectiveRules (15 fields)
  await test('parseModelRef, coerceReasoningEffort, stepEffortUp & 15-field resolveEffectiveRules', () => {
    assert.deepEqual(parseModelRef('openrouter/deepseek/deepseek-chat@low'), {
      provider: 'openrouter',
      model: 'deepseek/deepseek-chat',
      reasoningEffort: 'low',
    });
    assert.equal(parseModelRef('invalid-ref'), null);

    const rules = resolveEffectiveRules({
      profile: 'balanced',
      planWritePolicy: 'strict',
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

    assert.equal(coerceReasoningEffort('auto-max', dsInfo), 'max');
    assert.equal(coerceReasoningEffort('auto-high', dsInfo), 'high');
    assert.equal(coerceReasoningEffort('auto-low', dsInfo), 'low');
    assert.equal(coerceReasoningEffort('auto-balanced', fullInfo), 'medium');
    assert.equal(coerceReasoningEffort('auto-high', null), undefined);
    assert.equal(coerceReasoningEffort('auto-max', nonReasoningInfo), undefined);
    assert.equal(coerceReasoningEffort('off', dsInfo), 'off');

    assert.equal(stepEffortUp('low', dsInfo), 'high');
    assert.equal(stepEffortUp('high', dsInfo), 'max');
    assert.equal(stepEffortUp('max', dsInfo), undefined);
  });

  // 2. health.js Circuit Breaker & rework telemetry
  await test('health.js Circuit Breaker (closed -> open -> half-open probe -> recovery) & rework telemetry', () => {
    const tracker = createHealthTracker();
    const key = 'fast/flash';
    let now = 10_000;

    assert.equal(tracker.recordFailure(key, 'RATE_LIMIT', now).tripped, false);
    assert.equal(tracker.canRouteTo(key, { enabled: true, now }).allowed, true);

    now += 1000;
    const f2 = tracker.recordFailure(key, 'RATE_LIMIT', now);
    assert.equal(f2.tripped, true);
    assert.equal(f2.state, 'open');
    assert.equal(f2.cooldownMs, 90_000);
    assert.equal(tracker.canRouteTo(key, { enabled: true, now: now + 10_000 }).allowed, false);
    assert.equal(tracker.canRouteTo(key, { enabled: false, now: now + 10_000 }).allowed, true);

    const afterCooldown = now + 90_001;
    const probe1 = tracker.canRouteTo(key, { enabled: true, now: afterCooldown });
    assert.equal(probe1.allowed, true);
    assert.equal(probe1.state, 'half-open');
    assert.equal(probe1.isProbe, true);
    assert.equal(tracker.canRouteTo(key, { enabled: true, now: afterCooldown + 100 }).allowed, false);

    const f3 = tracker.recordFailure(key, 'RATE_LIMIT', afterCooldown + 500);
    assert.equal(f3.tripped, true);
    assert.equal(f3.cooldownMs, 180_000);

    const recoveryNow = afterCooldown + 500 + 180_001;
    assert.equal(tracker.canRouteTo(key, { enabled: true, now: recoveryNow }).isProbe, true);
    tracker.recordSuccess(key, { latencyMs: 650, inputTokens: 1000, cachedTokens: 4000, now: recoveryNow + 650 });
    assert.equal(tracker.peekState(key, recoveryNow + 1000), 'closed');
    assert.equal(tracker.getRecord(key).emaLatencyMs, 650);
    assert.equal(tracker.getRecord(key).observedCacheHitRate, 0.8);

    for (let i = 0; i < 4; i += 1) {
      tracker.recordExecutionOutcome(key, { reworked: i < 2, now: recoveryNow + i });
    }
    assert.equal(tracker.isExecutorReliable(key), false);

    const rehydrated = createHealthTracker({ initialSnapshot: tracker.serialize(recoveryNow + 2000) });
    assert.equal(rehydrated.getRecord(key).observedCacheHitRate, 0.8);
    assert.equal(rehydrated.isExecutorReliable(key), false);
  });

  // 3. Native `/plan` deterministic lifecycle (enter -> auto-high, Approve -> configured Executor & effort, same-model effort, non-/plan baseline)
  await test('Native /plan deterministic lifecycle (enter -> auto-high, Approve -> configured Executor, same-model effort)', async () => {
    const state = createOrchestratorState();
    const rules = makeRules({
      executorProvider: 'zai-coding-cn',
      executorModel: 'glm-5.4',
      executorReasoningEffort: 'high',
    });
    const router = createRouter({
      state,
      getRules: () => rules,
      resolveModelInfo: async () => ({
        inputModalities: ['text'],
        context: { contextWindow: 128_000 },
        reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'max' }] },
      }),
    });

    const agent = makeDsh02Agent('s-plan', { provider: 'tx', model: 'kimi-k3.1-pro' });
    await router.warmConfiguredModels(rules, [agent]);

    // Enter `/plan` -> strong Planner
    router.onEnterNativePlan({ agent, reason: 'native-plan:enter' });
    assert.equal(agent.model.current().provider, 'tx');
    assert.equal(agent.model.current().model, 'kimi-k3.1-pro');
    assert.equal(agent.model.current().reasoningEffort, 'high');
    assert.equal(state.getSession('s-plan').phase, 'plan');

    // Approve exit -> deterministically switches to configured Executor + user's `high` effort
    router.onStepEndSync({ agent, nextNativePlanActive: false });
    assert.equal(agent.model.current().provider, 'zai-coding-cn');
    assert.equal(agent.model.current().model, 'glm-5.4');
    assert.equal(agent.model.current().reasoningEffort, 'high');
    assert.equal(state.getSession('s-plan').phase, 'execute');

    // Same-model Executor (`tx/kimi-k3.1-pro` with effort `'low'`) also applies deterministically
    const state2 = createOrchestratorState();
    const sameRules = makeRules({
      executorProvider: 'tx',
      executorModel: 'kimi-k3.1-pro',
      executorReasoningEffort: 'low',
    });
    const router2 = createRouter({
      state: state2,
      getRules: () => sameRules,
      resolveModelInfo: async () => ({
        inputModalities: ['text'],
        context: { contextWindow: 128_000 },
        reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
      }),
    });
    const agentSame = makeDsh02Agent('s-same', { provider: 'tx', model: 'kimi-k3.1-pro' });
    await router2.warmConfiguredModels(sameRules, [agentSame]);
    router2.onEnterNativePlan({ agent: agentSame });
    assert.equal(agentSame.model.current().reasoningEffort, 'high');
    router2.onStepEndSync({ agent: agentSame, nextNativePlanActive: false });
    assert.equal(agentSame.model.current().model, 'kimi-k3.1-pro');
    assert.equal(agentSame.model.current().reasoningEffort, 'low');

    // Non-`/plan` short confirmation message preserves Planner baseline
    const agentNormal = makeDsh02Agent('s-norm', { provider: 'tx', model: 'kimi-k3.1-pro', reasoningEffort: 'high' });
    router.onNewUserTurnSync({ agent: agentNormal, nativePlanActive: false });
    assert.equal(agentNormal.model.current().provider, 'tx');
    assert.equal(agentNormal.model.current().reasoningEffort, 'high');
  });

  // 4. Deterministic error self-healing & safety checkpoints
  await test('Deterministic error self-healing & checkpoints (1st error +1 tier, 2nd error escalate, no streak downgrade)', async () => {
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

    const agent = makeDsh02Agent('s-err', { provider: 'tx', model: 'kimi-k3.1-pro', reasoningEffort: 'low' });
    await router.warmConfiguredModels(rules, [agent]);
    router.onNewUserTurnSync({ agent, nativePlanActive: false });
    router.onEnterNativePlan({ agent });
    router.onStepEndSync({ agent, nextNativePlanActive: false });
    assert.equal(agent.model.current().model, 'glm-5.4');
    assert.equal(agent.model.current().reasoningEffort, 'low');

    // 1st tool error -> bump Executor effort UP one tier (low -> medium) on SAME model
    state.recordToolOutcome('s-err', true);
    router.onStepEndSync({ agent });
    assert.equal(agent.model.current().model, 'glm-5.4');
    assert.equal(agent.model.current().reasoningEffort, 'medium');

    // 2nd consecutive tool error -> escalate back to Planner (`high`) & record rework
    state.recordToolOutcome('s-err', true);
    router.onStepEndSync({ agent });
    assert.equal(agent.model.current().provider, 'tx');
    assert.equal(agent.model.current().model, 'kimi-k3.1-pro');
    assert.equal(agent.model.current().reasoningEffort, 'high');
    assert.equal(state.getSession('s-err').phase, 'escalated');
    assert.equal(state.health.getRecord('zai-coding-cn/glm-5.4').reworkCount, 1);

    // Multiple clean tool calls on Planner NEVER silently downgrade effort
    state.recordToolOutcome('s-err', false);
    state.recordToolOutcome('s-err', false);
    state.recordToolOutcome('s-err', false);
    router.onStepEndSync({ agent });
    assert.equal(agent.model.current().reasoningEffort, 'high');

    // maxExecuteSteps checkpoint escalates back to Planner
    state.exitNativePlan('s-err', { switched: true, reason: 'test' });
    state.getSession('s-err').activeTarget = { provider: 'zai-coding-cn', model: 'glm-5.4', role: 'executor' };
    state.getSession('s-err').executeSteps = 3;
    router.onStepEndSync({ agent });
    assert.equal(state.getSession('s-err').phase, 'escalated');
    assert.equal(agent.model.current().provider, 'tx');
    assert.equal(agent.model.current().reasoningEffort, 'high');
  });

  // 5. Native Subagent auto-routing + Capability Guard + Circuit Breaker skipping
  await test('Native Subagent auto-routing: Explorer/Executor, skips open circuit & incompatible capabilities', async () => {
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

    state.getOrCreateSession('parent-1').baselineTarget = { provider: 'tx', model: 'kimi-k3.1-pro' };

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

  // 6. DSH 0.2.x executorFallbacks: llm-retry first, then cancel(keepInbox)+followup & breaker telemetry
  await test('DSH 0.2.x executorFallbacks: llm-retry first, then cancel(keepInbox)+followup', async () => {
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
              resolveModelInfo: async () => ({ inputModalities: ['text'], reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
            };
          }
          return undefined;
        },
        effect(eff) { disposers.push(eff()); },
      };

      apply(mockCtx, cfgValues);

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

      for (const fn of listeners.get('agent/created') || []) await fn({ agent });
      for (const fn of listeners.get('session/event') || []) fn(agent.session, { type: 'plan/mode', data: { active: true } });
      for (const fn of listeners.get('session/event') || []) fn(agent.session, { type: 'plan/mode', data: { active: false } });
      assert.equal(agent.model.current().provider, 'fast');
      assert.equal(agent.model.current().model, 'flash');

      await emitWaterfall('agent/request', { agent, turn: 1, step: 2, baseConfig: { ...agent.model.current() } });

      const r1 = await emitWaterfall('agent/request-error', { agent, turn: 1, step: 2, failure: { code: 'RATE_LIMIT' } });
      assert.equal(r1.kind, 'retry');
      assert.equal(agent.canceled.length, 0);

      await emitWaterfall('agent/request-error', { agent, turn: 1, step: 2, failure: { code: 'RATE_LIMIT' } });
      assert.equal(agent.canceled.length, 1);
      assert.deepEqual(agent.canceled[0].cause, { kind: 'hook', reason: 'orchestrator-fallback' });
      assert.deepEqual(agent.canceled[0].cancelOpts, { keepInbox: true });
      assert.equal(agent.followups.length, 1);
      assert.equal(agent.followups[0].source.kind, 'orchestrator');
      assert.equal(agent.followups[0].source.form, 'fallback');
      assert.equal(agent.model.current().provider, 'backup');
      assert.equal(agent.model.current().model, 'mini');
      assert.equal(agent.model.current().reasoningEffort, 'low');

      for (const d of disposers) if (typeof d === 'function') d();
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 7. Persistence round-trip (v3 + graceful v1/v2 migration)
  await test('Persistence round-trip (v3 sessions, traces, modelHealth) + v1/v2 migration', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-persist-'));
    try {
      const stateFile = join(tmpDir, 'state.json');

      writeFileSync(stateFile, JSON.stringify({
        schemaVersion: 1,
        activeMainSessionId: 's-v1',
        sessions: [{ sessionId: 's-v1', phase: 'plan-review', locked: true, executeSteps: 4 }],
      }), 'utf8');

      const p1 = createStatePersistence({ filePath: stateFile, debounceMs: 50 });
      const loadedV1 = p1.loadSync();
      assert.ok(loadedV1);
      const s1 = createOrchestratorState({ initialSnapshot: loadedV1 });
      assert.equal(s1.getSession('s-v1').phase, 'escalated');
      assert.equal(s1.getSession('s-v1').locked, true);

      s1.health.recordFailure('fast/flash', 'TIMEOUT', 123_000);
      s1.health.recordFailure('fast/flash', 'TIMEOUT', 124_000);
      s1.pushTrace({ sessionId: 's-v1', role: 'executor', target: 'fast/flash', reason: 'test', action: 'execute-switch' });
      p1.flushSync(() => s1.serialize(125_000));
      p1.dispose();

      const p2 = createStatePersistence({ filePath: stateFile });
      const loadedV3 = p2.loadSync();
      assert.equal(loadedV3.schemaVersion, 3);
      const s2 = createOrchestratorState({ initialSnapshot: loadedV3 });
      assert.equal(s2.health.peekState('fast/flash', 130_000), 'open');
      assert.equal(s2.getStatusSnapshot('s-v1', makeRules()).traces.length, 1);
      assert.equal(s2.getStatusSnapshot('s-v1', makeRules()).savings, undefined);
      p2.dispose();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 8. HTTP routes: health, status, bidirectional plan-mode, session-lock, reset-health
  await test('HTTP routes: health, status, bidirectional plan-mode, session-lock, reset-health', async () => {
    const state = createOrchestratorState();
    const rules = makeRules();
    state.getOrCreateSession('s-http');
    state.health.recordFailure('fast/flash', 'RATE_LIMIT');
    state.health.recordFailure('fast/flash', 'RATE_LIMIT');

    let beforeStatusCount = 0;
    const planToggles = [];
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
        onBeforeStatus: () => { beforeStatusCount += 1; },
        onTogglePlanMode: async (sessionId, active) => {
          planToggles.push({ sessionId, active });
          if (active) state.enterNativePlan(sessionId, 'native-plan:dock-toggle');
          else state.exitNativePlan(sessionId, { switched: true, reason: 'native-plan:dock-toggle' });
          return { ok: true, outcome: 'committed' };
        },
      },
    );

    const h = await mockHttpCall(routes, { url: '/orchestrator/health' });
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);

    const st = await mockHttpCall(routes, { url: '/orchestrator/status?sessionId=s-http' });
    assert.equal(st.status, 200);
    assert.equal(beforeStatusCount, 1);
    assert.equal(st.json.modelHealth.length, 1);
    assert.equal(st.json.modelHealth[0].state, 'open');

    const pmOn = await mockHttpCall(routes, {
      method: 'POST',
      url: '/orchestrator/plan-mode',
      body: { sessionId: 's-http', active: true },
    });
    assert.equal(pmOn.status, 200);
    assert.equal(pmOn.json.ok, true);
    assert.equal(pmOn.json.session.nativePlanActive, true);

    const pmOff = await mockHttpCall(routes, {
      method: 'POST',
      url: '/orchestrator/plan-mode',
      body: { sessionId: 's-http', active: false },
    });
    assert.equal(pmOff.status, 200);
    assert.equal(pmOff.json.session.nativePlanActive, false);
    assert.deepEqual(planToggles, [
      { sessionId: 's-http', active: true },
      { sessionId: 's-http', active: false },
    ]);

    const lock = await mockHttpCall(routes, {
      method: 'POST',
      url: '/orchestrator/session-lock',
      body: { sessionId: 's-http', locked: true },
    });
    assert.equal(lock.json.session.locked, true);

    const rh = await mockHttpCall(routes, { method: 'POST', url: '/orchestrator/reset-health' });
    assert.equal(rh.status, 200);
    assert.equal(rh.json.modelHealth[0].state, 'closed');
    dispose();
  });

  // 9. Browser client.js VM smoke test + Host index.js bidirectional planMode integration
  await test('client.js single-row clickable Dock & lean Settings + Host index.js bidirectional planMode.set', async () => {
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

    // Check single-row dock CSS & absence of KPI grid in client.js
    assert.match(src, /flex-wrap:nowrap/);
    assert.ok(!src.includes('orch-kpi-grid'), 'KPI grid removed from lean client.js');
    assert.ok(!src.includes('reset-stats'), 'reset-stats removed from lean client.js');

    const fetchCalls = [];
    const sandbox = {
      document: {
        querySelector: () => null,
        createElement: () => ({ dataset: {}, textContent: '' }),
        head: { appendChild: () => {} },
        visibilityState: 'visible',
      },
      fetch: async (url, init) => {
        fetchCalls.push({ url, init });
        return {
          ok: true,
          json: async () => ({
            enabled: true,
            configured: true,
            activeSessionId: 'sess-dock',
            session: {
              sessionId: 'sess-dock',
              nativePlanActive: false,
              phase: 'plan',
              locked: false,
              activeTarget: { provider: 'tx', model: 'kimi-k3.1-pro', reasoningEffort: 'high' },
            },
            modelHealth: [],
            traces: [],
            availableModels: [],
          }),
        };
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
          executorReasoningEffort: 'auto-max',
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

    const executedCommands = [];
    plugin.apply({
      slots: {
        inject: (_n, fn) => fn(),
        register: (meta, render) => { registeredSlots.push({ meta, render }); return () => {}; },
      },
      get(key) {
        if (key === 'locale') return { register: (ns, loc) => { registeredLocales.push(`${ns}:${loc}`); return () => {}; }, bind: () => (k) => k };
        if (key === 'configForms') return { get: () => mockScope, whileServed: (_l, fn) => fn() };
        if (key === 'remote.commands') {
          return {
            execute: async (sessionId, command, args) => {
              executedCommands.push({ sessionId, command, args });
              return { ok: true, value: { kind: 'success' } };
            },
          };
        }
        return null;
      },
      effect: (fn) => fn(),
    });

    assert.ok(registeredLocales.includes('orchestrator:zh'));
    assert.equal(registeredSlots.length, 2);

    // Verify DSH session-scoped inject(sessionId) & native remote.commands.execute('/plan' | '/plan off')
    assert.equal(typeof registeredSlots[0].meta.inject, 'function');
    const injectedDockProps = registeredSlots[0].meta.inject('sess-dock');
    assert.equal(injectedDockProps.sessionId, 'sess-dock');
    assert.equal(await injectedDockProps.toggleNativePlan(true), true);
    assert.equal(await injectedDockProps.toggleNativePlan(false), true);
    assert.deepEqual(JSON.parse(JSON.stringify(executedCommands)), [
      { sessionId: 'sess-dock', command: '/plan', args: [] },
      { sessionId: 'sess-dock', command: '/plan off', args: [] },
    ]);

    await registeredSlots[0].render(injectedDockProps);
    const settingsTree = renderTree(registeredSlots[1].render({}));
    const fbSelect = findNodes(settingsTree, (n) => n.type === 'select' && String(n.props?.className || '').includes('orch-fb-effort'))[0];
    assert.ok(fbSelect, 'expected per-fallback effort select');
    fbSelect.props.onChange({ target: { value: 'auto-high' } });

    const updatedTree = renderTree(registeredSlots[1].render({}));
    const formNode = findNodes(updatedTree, (n) => n.type === 'form')[0];
    await formNode.props.onSubmit({ preventDefault() {} });
    assert.deepEqual(JSON.parse(JSON.stringify(mutatedCalls[0].ops)), [
      { op: 'set', path: ['executorFallbacks'], value: ['backup/mini@auto-high'] },
    ]);

    // Host index.js end-to-end integration: 0 tools/guards/prompts + bidirectional planMode.set + manual UI switch
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-host-'));
    const prevEnv = process.env.DSH_ORCHESTRATOR_STATE_FILE;
    process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpDir, 'state.json');
    try {
      const { apply } = await import('../index.js');
      const listeners = new Map();
      const routes = new Map();
      const disposers = [];
      const liveAgents = new Map();
      let planModeActive = false;

      let toolRegCount = 0;
      let guardRegCount = 0;
      let promptSectionCount = 0;

      const cfg = makeRules({
        executorProvider: 'zai-coding-cn',
        executorModel: 'glm-5.4',
        executorReasoningEffort: 'high',
        plannerReasoningEffort: 'auto-max',
      });

      const mainAgent = makeDsh02Agent('host-1', { provider: 'tx', model: 'kimi-k3.1-pro' });
      liveAgents.set(mainAgent.id, mainAgent);

      const emitSessionEvent = (ev) => {
        for (const fn of listeners.get('session/event') || []) fn(mainAgent.session, ev);
      };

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
          if (deps.includes('webServer')) {
            fn({
              webServer: {
                register: (spec) => { routes.set(spec.path, spec.handler); return () => routes.delete(spec.path); },
              },
              effect: (eff) => disposers.push(eff()),
            });
          }
        },
        get(key) {
          if (key === 'agents') return { list: () => [...liveAgents.values()], get: (id) => liveAgents.get(id) };
          if (key === 'planMode') {
            return {
              get: () => ({ active: planModeActive }),
              set: (_agent, active) => {
                planModeActive = Boolean(active);
                emitSessionEvent({ type: 'plan/mode', data: { active: planModeActive } });
                return 'committed';
              },
            };
          }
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

      assert.equal(toolRegCount, 0);
      assert.equal(guardRegCount, 0);
      assert.equal(promptSectionCount, 0);

      for (const fn of listeners.get('agent/created') || []) await fn({ agent: mainAgent });
      assert.equal(mainAgent.model.current().reasoningEffort, 'high');

      // Dock click calls POST /orchestrator/plan-mode { active: true } -> triggers DSH planMode.set -> Planner strong
      const onRes = await mockHttpCall(routes, {
        method: 'POST',
        url: '/orchestrator/plan-mode',
        body: { sessionId: mainAgent.id, active: true },
      });
      assert.equal(onRes.status, 200);
      assert.equal(planModeActive, true);
      assert.equal(onRes.json.session.nativePlanActive, true);
      assert.equal(mainAgent.model.current().model, 'kimi-k3.1-pro');

      // Dock click calls POST /orchestrator/plan-mode { active: false } -> exits `/plan` & switches to Executor
      const offRes = await mockHttpCall(routes, {
        method: 'POST',
        url: '/orchestrator/plan-mode',
        body: { sessionId: mainAgent.id, active: false },
      });
      assert.equal(offRes.status, 200);
      assert.equal(planModeActive, false);
      assert.equal(offRes.json.session.nativePlanActive, false);
      assert.equal(mainAgent.model.current().provider, 'zai-coding-cn');
      assert.equal(mainAgent.model.current().model, 'glm-5.4');
      assert.equal(mainAgent.model.current().reasoningEffort, 'high');

      // Manual UI model switch updates Planner baseline for next turn
      mainAgent.model.select({ provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'medium' });
      emitSessionEvent({
        type: 'model/selection',
        data: { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'medium' },
      });
      for (const fn of listeners.get('agent/inbox/claimed') || []) {
        fn({
          agent: mainAgent,
          turn: 2,
          message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '设计一个新的缓存模块' }] },
        });
      }
      assert.equal(mainAgent.model.current().provider, 'deepseek-official');
      assert.equal(mainAgent.model.current().model, 'deepseek-chat');

      // Hydrating corrupted persisted state `{ nativePlanActive: false, phase: 'plan' }` auto-heals to 'idle'
      const healed = createOrchestratorState({
        initialSnapshot: {
          schemaVersion: 3,
          sessions: [{
            sessionId: 'stale-1',
            nativePlanActive: false,
            phase: 'plan',
            locked: false,
          }],
        },
      });
      assert.equal(healed.getSession('stale-1').phase, 'idle');

      // Dock reads live useProjection('plan') (`pending ? !active : active`) even when backend status has stale phase:'plan'
      const staleDockTree = renderTree(registeredSlots[0].render({
        ...injectedDockProps,
        useProjection: (k) => (k === 'plan' ? { active: false, pending: false } : undefined),
      }));
      const idleBtn = findNodes(staleDockTree, (n) => n.type === 'button' && String(n.props?.className || '').includes('orch-plan-btn'))[0];
      assert.ok(idleBtn);
      assert.equal(idleBtn.children[0], 'dockPlanIdle');
      await idleBtn.props.onClick();
      assert.equal(executedCommands.at(-1).command, '/plan');

      const pendingExitTree = renderTree(registeredSlots[0].render({
        ...injectedDockProps,
        useProjection: (k) => (k === 'plan' ? { active: true, pending: true } : undefined),
      }));
      const pendingExitBtn = findNodes(pendingExitTree, (n) => n.type === 'button' && String(n.props?.className || '').includes('orch-plan-btn'))[0];
      assert.equal(pendingExitBtn.children[0], 'dockPlanIdle');

      const pendingEnterTree = renderTree(registeredSlots[0].render({
        ...injectedDockProps,
        useProjection: (k) => (k === 'plan' ? { active: false, pending: true } : undefined),
      }));
      const pendingEnterBtn = findNodes(pendingEnterTree, (n) => n.type === 'button' && String(n.props?.className || '').includes('orch-plan-btn'))[0];
      assert.equal(pendingEnterBtn.children[0], 'dockPlanActive');

      // Lock in `/plan` -> DSH `/plan off` -> unlock: nativePlanActive=false, phase='idle', stayed on Planner while locked
      await mockHttpCall(routes, {
        method: 'POST',
        url: '/orchestrator/plan-mode',
        body: { sessionId: mainAgent.id, active: true },
      });
      await mockHttpCall(routes, {
        method: 'POST',
        url: '/orchestrator/session-lock',
        body: { sessionId: mainAgent.id, locked: true },
      });
      planModeActive = false;
      emitSessionEvent({ type: 'plan/mode', data: { active: false } });
      assert.equal(mainAgent.model.current().model, 'deepseek-chat', 'kept Planner baseline while locked');
      const unlockAfterExit = await mockHttpCall(routes, {
        method: 'POST',
        url: '/orchestrator/session-lock',
        body: { sessionId: mainAgent.id, locked: false },
      });
      assert.equal(unlockAfterExit.json.session.nativePlanActive, false);
      assert.equal(unlockAfterExit.json.session.phase, 'idle');

      // Lock while idle -> DSH `/plan` toggled without event -> unlock reconciles via planMode.get()
      await mockHttpCall(routes, {
        method: 'POST',
        url: '/orchestrator/session-lock',
        body: { sessionId: mainAgent.id, locked: true },
      });
      planModeActive = true;
      const unlockAfterEnter = await mockHttpCall(routes, {
        method: 'POST',
        url: '/orchestrator/session-lock',
        body: { sessionId: mainAgent.id, locked: false },
      });
      assert.equal(unlockAfterEnter.json.session.nativePlanActive, true);
      assert.equal(unlockAfterEnter.json.session.phase, 'plan');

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
