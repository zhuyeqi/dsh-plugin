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
import { createHealthTracker, RECOVERABLE_ERROR_CODES } from '../health.js';
import {
  createRouter,
  parseModelRef,
  classifySubagentRole,
  coerceReasoningEffort,
  inspectSessionContext,
  stepEffortUp,
} from '../router.js';
import { mountOrchestratorRoutes } from '../routes.js';
import { isToolResultError } from '../index.js';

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

/** Let deferred `session/event` transitions (queueMicrotask) run. */
const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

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

    assert.ok(RECOVERABLE_ERROR_CODES.has('SERVER'));
    assert.ok(RECOVERABLE_ERROR_CODES.has('QUOTA'));
    assert.ok(RECOVERABLE_ERROR_CODES.has('STREAM_CLOSED'));
    assert.ok(RECOVERABLE_ERROR_CODES.has('MALFORMED_RESPONSE'));
    assert.ok(!RECOVERABLE_ERROR_CODES.has('SERVER_ERROR'));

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
    // canRouteTo is pure read-only until claimProbe commits the probe lease
    const probe1 = tracker.canRouteTo(key, { enabled: true, now: afterCooldown });
    assert.equal(probe1.allowed, true);
    assert.equal(probe1.state, 'half-open');
    assert.equal(probe1.isProbe, true);
    assert.equal(tracker.canRouteTo(key, { enabled: true, now: afterCooldown + 10 }).allowed, true);
    assert.equal(tracker.claimProbe(key, afterCooldown + 10), true);
    assert.equal(tracker.canRouteTo(key, { enabled: true, now: afterCooldown + 100 }).allowed, false);
    // Probe lease auto-expires after 60_000ms if never settled
    assert.equal(tracker.canRouteTo(key, { enabled: true, now: afterCooldown + 60_011 }).allowed, true);

    // Probe lease can be handed back when the selection never reached the model
    assert.equal(tracker.releaseProbe(key), true);
    assert.equal(tracker.releaseProbe(key), false);
    assert.equal(tracker.canRouteTo(key, { enabled: true, now: afterCooldown + 20 }).isProbe, true);
    assert.equal(tracker.claimProbe(key, afterCooldown + 20), true);

    // Account-scoped quota (`QUOTA` = exhausted account balance) trips a 10-minute
    // cooldown: every model behind the same account fails alike.
    const f3 = tracker.recordFailure(key, 'QUOTA', afterCooldown + 500);
    assert.equal(f3.tripped, true);
    assert.equal(f3.cooldownMs, 600_000);

    const recoveryNow = afterCooldown + 500 + 600_001;
    assert.equal(tracker.canRouteTo(key, { enabled: true, now: recoveryNow }).isProbe, true);
    assert.equal(tracker.claimProbe(key, recoveryNow), true);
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

    // Permanent configuration errors trip immediately on 1st failure (30m cooldown)
    const dead = 'dead/model';
    const authTrip = tracker.recordFailure(dead, 'AUTH', recoveryNow);
    assert.equal(authTrip.tripped, true);
    assert.equal(authTrip.cooldownMs, 1_800_000);
    assert.equal(tracker.canRouteTo(dead, { enabled: true, now: recoveryNow + 5000 }).allowed, false);

    // Account-level QUOTA trips immediately on 1st failure and blocks unseen sibling models on the same provider
    const quotaTrip = tracker.recordFailure('zai/a', 'QUOTA', recoveryNow);
    assert.equal(quotaTrip.tripped, true);
    assert.equal(quotaTrip.cooldownMs, 600_000);
    assert.equal(tracker.canRouteTo('zai/b', { enabled: true, now: recoveryNow + 5000 }).allowed, false);
    const rehydratedQuota = createHealthTracker({ initialSnapshot: tracker.serialize(recoveryNow + 5000) });
    assert.equal(rehydratedQuota.canRouteTo('zai/c', { enabled: true, now: recoveryNow + 6000 }).allowed, false);
    // After 10m cooldown, a single half-open probe on a sibling model is allowed, then leased
    const quotaProbeNow = recoveryNow + 600_001;
    assert.equal(tracker.canRouteTo('zai/b', { enabled: true, now: quotaProbeNow }).isProbe, true);
    assert.equal(tracker.claimProbe('zai/b', quotaProbeNow), true);
    assert.equal(tracker.canRouteTo('zai/c', { enabled: true, now: quotaProbeNow + 100 }).allowed, false);
    tracker.recordSuccess('zai/b', { latencyMs: 300, now: quotaProbeNow + 200 });
    assert.equal(tracker.canRouteTo('zai/c', { enabled: true, now: quotaProbeNow + 300 }).allowed, true);

    // Newly retryable DSH codes are routable through the circuit breaker
    assert.ok(RECOVERABLE_ERROR_CODES.has('EMPTY_RESPONSE'));
    assert.ok(RECOVERABLE_ERROR_CODES.has('INVALID_TOOL_ARGUMENTS'));
    assert.ok(RECOVERABLE_ERROR_CODES.has('ACCOUNT_QUOTA'));
    assert.ok(RECOVERABLE_ERROR_CODES.has('AUTH'));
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

    // Clean execute run ending at turn/end records reworked: false (unbiased reworkRate)
    state.exitNativePlan('s-err', { switched: true, reason: 'clean-run' });
    state.getSession('s-err').activeTarget = { provider: 'zai-coding-cn', model: 'glm-5.4', role: 'executor' };
    state.getSession('s-err').executeSteps = 2;
    router.onTurnEndSync({ sessionId: 's-err', turn: 9, reasonKind: 'completed' });
    router.onTurnEndSync({ sessionId: 's-err', turn: 9, reasonKind: 'completed' }); // idempotent per turn
    assert.equal(state.health.getRecord('zai-coding-cn/glm-5.4').executionRuns, 3);
    assert.equal(state.health.getRecord('zai-coding-cn/glm-5.4').reworkCount, 1);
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

    // P0: Subagent spawned while parent is in `execute` inherits Executor, still routes to Explorer (NOT bypassed)
    const parentSess = state.getSession('parent-1');
    parentSess.phase = 'execute';
    parentSess.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
    // Make tiny/nano healthy again & probe lease test
    state.health.resetHealth();
    state.health.recordFailure('tiny/nano', 'SERVER', 1000);
    state.health.recordFailure('tiny/nano', 'SERVER', 2000);
    const probeAfterCooldown = 2000 + 60_001;
    // Skipped by image guard does NOT leak probe lease on tiny/nano
    const imgExpAgent = makeDsh02Agent('sub-img-exp', {
      origin: 'subagent',
      parentSession: 'parent-1',
      agentPreset: 'researcher',
      provider: 'fast',
      model: 'flash',
      messages: [{ role: 'user', content: [{ type: 'image_url', url: 'y.png' }] }],
    });
    await router.routeSubagentCreated({ agent: imgExpAgent, now: probeAfterCooldown });
    assert.equal(imgExpAgent.model.current().model, 'vision');
    assert.equal(state.health.canRouteTo('tiny/nano', { enabled: true, now: probeAfterCooldown + 1 }).allowed, true, 'skipped half-open candidate must not leak probe lease');

    // Subagent inheriting parent's active Executor routes to half-open Explorer and claims probe
    const execPhaseExp = makeDsh02Agent('sub-exec-phase', {
      origin: 'subagent',
      parentSession: 'parent-1',
      agentPreset: 'explore',
      provider: 'fast',
      model: 'flash',
    });
    const execPhaseRes = await router.routeSubagentCreated({ agent: execPhaseExp, now: probeAfterCooldown + 10 });
    assert.equal(execPhaseRes.role, 'explorer');
    assert.equal(execPhaseExp.model.current().model, 'nano');
    assert.equal(state.health.canRouteTo('tiny/nano', { enabled: true, now: probeAfterCooldown + 20 }).allowed, false, 'committed probe holds lease');

    // Explicit third model on child is still preserved
    const explicitChild = makeDsh02Agent('sub-explicit', {
      origin: 'subagent',
      parentSession: 'parent-1',
      agentPreset: 'explore',
      provider: 'other',
      model: 'custom',
    });
    const explicitRes = await router.routeSubagentCreated({ agent: explicitChild, now: probeAfterCooldown + 30 });
    assert.equal(explicitRes.reason, 'subagent:preserve-explicit-model');
    assert.equal(explicitChild.model.current().model, 'custom');

    // P1: CJK token estimation & tokenMeter pressure guard
    const cjkAgent = makeDsh02Agent('cjk-ctx', {
      provider: 'fast',
      model: 'flash',
      messages: [{ role: 'user', content: '中文'.repeat(15_000) }],
    });
    const cjkHeuristic = inspectSessionContext(cjkAgent);
    assert.ok(cjkHeuristic.estimatedTokens >= 20_000, `expected >= 20000 tokens for 30k CJK chars, got ${cjkHeuristic.estimatedTokens}`);
    const metered = inspectSessionContext(cjkAgent, { getTokenPressure: () => 50_000 });
    assert.equal(metered.estimatedTokens, 50_000);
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
      await flushMicrotasks();
      for (const fn of listeners.get('session/event') || []) fn(agent.session, { type: 'plan/mode', data: { active: false } });
      await flushMicrotasks();
      assert.equal(agent.model.current().provider, 'fast');
      assert.equal(agent.model.current().model, 'flash');

      await emitWaterfall('agent/request', { agent, turn: 1, step: 2, baseConfig: { ...agent.model.current() } });

      const r1 = await emitWaterfall('agent/request-error', { agent, turn: 1, step: 2, failure: { code: 'SERVER' } });
      assert.equal(r1.kind, 'retry');
      assert.equal(agent.canceled.length, 0);

      await emitWaterfall('agent/request-error', { agent, turn: 1, step: 2, failure: { code: 'STREAM_CLOSED' } });
      assert.equal(agent.canceled.length, 1);
      assert.deepEqual(agent.canceled[0].cause, { kind: 'hook', reason: 'orchestrator-fallback' });
      assert.deepEqual(agent.canceled[0].cancelOpts, { keepInbox: true });
      assert.equal(agent.followups.length, 1);
      assert.equal(agent.followups[0].source.kind, 'orchestrator');
      assert.equal(agent.followups[0].source.form, 'fallback');
      assert.equal(agent.model.current().provider, 'backup');
      assert.equal(agent.model.current().model, 'mini');
      assert.equal(agent.model.current().reasoningEffort, 'low');

      // P1: tool/result with DSH `data.message.isError` triggers +1 effort bump
      for (const fn of listeners.get('session/event') || []) {
        fn(agent.session, {
          type: 'tool/result',
          data: { message: { role: 'tool', isError: true, content: [{ type: 'text', text: 'failed' }] } },
        });
      }
      await emitWaterfall('agent/request', { agent, turn: 1, step: 3, baseConfig: { ...agent.model.current() } });
      await emitWaterfall('agent/request', { agent, turn: 1, step: 4, baseConfig: { ...agent.model.current() } });
      for (const fn of listeners.get('session/event') || []) fn(agent.session, { type: 'step/end', data: { turn: 1, step: 4 } });
      await flushMicrotasks();
      assert.equal(agent.model.current().reasoningEffort, 'high');

      // P1: pre-step fallback without agent/inbox/claimed sets _lastClaimedTurn so step 2 does NOT reset phase/executeSteps
      const preAgent = makeDsh02Agent('s-prestep', { provider: 'tx', model: 'kimi-k3.1-pro' });
      liveAgents.set(preAgent.id, preAgent);
      for (const fn of listeners.get('agent/created') || []) await fn({ agent: preAgent });
      await emitWaterfall('agent/pre-step', {
        agent: preAgent,
        turn: 9,
        messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'do task' }] }],
      });
      for (const fn of listeners.get('session/event') || []) fn(preAgent.session, { type: 'plan/mode', data: { active: true } });
      await flushMicrotasks();
      for (const fn of listeners.get('session/event') || []) fn(preAgent.session, { type: 'plan/mode', data: { active: false } });
      await flushMicrotasks();
      assert.equal(preAgent.model.current().model, 'flash');
      await emitWaterfall('agent/request', { agent: preAgent, turn: 9, step: 1, baseConfig: { ...preAgent.model.current() } });
      await emitWaterfall('agent/request', { agent: preAgent, turn: 9, step: 2, baseConfig: { ...preAgent.model.current() } });
      await emitWaterfall('agent/pre-step', {
        agent: preAgent,
        turn: 9,
        messages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'do task' }] }],
      });
      assert.equal(preAgent.model.current().model, 'flash', 'pre-step step 2 must not reset execute phase');

      // P1: turn/end records clean execution outcome (`reworked: false`)
      for (const fn of listeners.get('session/event') || []) fn(preAgent.session, { type: 'turn/end', data: { turn: 9 } });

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
    let shouldThrowBeforeStatus = false;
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
        onBeforeStatus: () => {
          beforeStatusCount += 1;
          if (shouldThrowBeforeStatus) throw new Error('status hook boom');
        },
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

    // Unknown requested sessionId must NOT fall back to activeMainSessionId
    const unknownSt = await mockHttpCall(routes, { url: '/orchestrator/status?sessionId=unknown-tab' });
    assert.equal(unknownSt.status, 200);
    assert.equal(unknownSt.json.session, null);
    assert.equal(state.getActiveSessionId(), 's-http');

    // /orchestrator/status error returns clean 500 JSON
    shouldThrowBeforeStatus = true;
    const errSt = await mockHttpCall(routes, { url: '/orchestrator/status?sessionId=s-http' });
    assert.equal(errSt.status, 500);
    assert.equal(errSt.json.error, 'status hook boom');
    shouldThrowBeforeStatus = false;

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
      let planModePending = undefined;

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
              get: () => (planModePending === undefined ? { active: planModeActive } : { active: planModeActive, pending: planModePending }),
              set: (_agent, active) => {
                planModeActive = Boolean(active);
                planModePending = undefined;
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
      await flushMicrotasks();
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

      // Queued pending=false during /plan must NOT be prematurely committed by 2.5s /status poll; step/end still switches to Executor!
      planModePending = false;
      const midTurnPoll = await mockHttpCall(routes, { url: `/orchestrator/status?sessionId=${mainAgent.id}` });
      assert.equal(midTurnPoll.json.session.nativePlanActive, true);
      emitSessionEvent({ type: 'step/end', data: { turn: 3, step: 1 } });
      await flushMicrotasks();
      assert.equal(mainAgent.model.current().provider, 'zai-coding-cn');
      assert.equal(mainAgent.model.current().model, 'glm-5.4');
      planModePending = undefined;

      // Dock rejects mismatched snap.session when hint differs from snap.session.sessionId
      const mismatchDockTree = renderTree(registeredSlots[0].render({
        sessionId: 'tab-other',
        toggleNativePlan: injectedDockProps.toggleNativePlan,
        useProjection: () => undefined,
      }));
      const mismatchLockBtn = findNodes(mismatchDockTree, (n) => n.type === 'button' && String(n.props?.className || '').includes('orch-dock-lock'))[0];
      assert.ok(mismatchLockBtn);
      assert.equal(mismatchLockBtn.children[0], 'dockLockShort', 'does not adopt locked=true from another session');

      // Steady-state agent/request steps deduplicate identical traces
      const reqList = listeners.get('agent/request') || [];
      const traceBefore = (await mockHttpCall(routes, { url: `/orchestrator/status?sessionId=${mainAgent.id}` })).json.traces.length;
      for (let step = 10; step <= 13; step += 1) {
        let idx = 0;
        const dispatch = async () => (idx < reqList.length ? reqList[idx++]({ agent: mainAgent, turn: 4, step, baseConfig: { ...mainAgent.model.current() } }, dispatch) : { ...mainAgent.model.current() });
        await dispatch();
      }
      const traceAfter = (await mockHttpCall(routes, { url: `/orchestrator/status?sessionId=${mainAgent.id}` })).json.traces.length;
      assert.equal(traceAfter - traceBefore, 0, 'steady-state steps after execute-switch emit 0 duplicate traces');

      for (const d of disposers) if (typeof d === 'function') d();
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });


  // 10. P0: real SessionStore — selection must leave the append publication window
  await test('P0: session/event transitions leave the real SessionStore append (no reenter)', async () => {
    let real;
    try {
      const [{ Context }, { SessionStore }] = await Promise.all([
        import('@deepseek-ai/cordis'),
        import('@deepseek-ai/dsh-session'),
      ]);
      real = { Context, SessionStore };
    } catch {
      console.log('skip - install devDependencies (pnpm install --no-frozen-lockfile) to run the real-store test');
      return;
    }
    const { Context, SessionStore } = real;
    const { apply } = await import('../index.js');
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-real-'));
    const prevEnv = process.env.DSH_ORCHESTRATOR_STATE_FILE;
    process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpDir, 'state.json');
    try {
      // Control: the store really refuses a reentrant append from a listener.
      const control = new Context();
      const controlWarnings = [];
      control.logger.warn = (message) => { controlWarnings.push(String(message)); };
      await control.plugin(SessionStore);
      const controlSession = control.sessions.create('p0-control');
      control.on('session/event', (s) => s.append('model/selection', { provider: 'tx', model: 'x' }));
      controlSession.append('step/end', { turn: 1, step: 1 });
      assert.equal(controlWarnings.length, 1);
      assert.match(controlWarnings[0], /session append cannot reenter/);
      assert.deepEqual(controlSession.snapshotEvents().map((e) => e.type), ['step/end']);

      // Plugin under test, wired to a real Session.
      const realCtx = new Context();
      const warnings = [];
      realCtx.logger.warn = (message) => { warnings.push(String(message)); };
      await realCtx.plugin(SessionStore);
      const session = realCtx.sessions.create('p0-real');

      let planModeActive = false;
      realCtx.on('session/event', (_s, event) => {
        if (event.type === 'plan/mode') planModeActive = event.data.active === true;
      });

      const recordedSelection = () => {
        const events = session.snapshotEvents();
        for (let i = events.length - 1; i >= 0; i -= 1) {
          if (events[i].type === 'model/selection') return { ...events[i].data };
        }
        return { provider: 'tx', model: 'kimi-k3.1-pro' };
      };
      const agent = {
        id: session.id,
        session,
        options: { provider: 'tx', model: 'kimi-k3.1-pro' },
        model: {
          current: () => ({ ...recordedSelection() }),
          select(next) {
            session.append('model/selection', {
              provider: next.provider,
              model: next.model,
              ...(next.reasoningEffort ? { reasoningEffort: next.reasoningEffort } : {}),
            });
          },
        },
        cancel() {},
        followup() {},
      };

      const listeners = new Map();
      const routes = new Map();
      const liveAgents = new Map([[agent.id, agent]]);
      const mockCtx = {
        fiber: { entry: { options: { id: 'orchestrator' } } },
        logger: { info() {}, warn(message) { warnings.push(String(message)); }, error() {} },
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
          return () => {};
        },
        inject(deps, fn) {
          if (deps.includes('llm')) fn();
          if (deps.includes('webServer')) {
            fn({
              webServer: { register: (spec) => { routes.set(spec.path, spec.handler); return () => routes.delete(spec.path); } },
              effect: (eff) => { eff(); },
            });
          }
        },
        get(key) {
          if (key === 'agents') return { list: () => [...liveAgents.values()], get: (id) => liveAgents.get(id) };
          if (key === 'planMode') return { get: () => ({ active: planModeActive }), set: () => 'noop' };
          if (key === 'llm') {
            return {
              resolveModelInfo: async () => ({
                inputModalities: ['text'],
                context: { contextWindow: 128_000 },
                reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'max' }] },
              }),
            };
          }
          return undefined;
        },
        effect(eff) { eff(); },
      };

      apply(mockCtx, makeRules({
        executorProvider: 'zai-coding-cn',
        executorModel: 'glm-5.4',
        executorReasoningEffort: 'high',
        plannerReasoningEffort: 'auto-max',
        maxExecuteSteps: 2,
      }));
      for (const fn of listeners.get('session/event') || []) realCtx.on('session/event', fn);
      await flushMicrotasks(); // let warmConfiguredModels resolve model info

      // Enter /plan through the real store: the listener returns before its microtask,
      // the append completes cleanly, and the selection lands right after it.
      session.append('plan/mode', { active: true });
      assert.equal(warnings.filter((w) => /reenter/.test(w)).length, 0, 'append must not be reentered');
      assert.equal(agent.model.current().reasoningEffort, undefined, 'selection is deferred, not synchronous');
      await flushMicrotasks();
      assert.equal(agent.model.current().reasoningEffort, 'max', 'plan effort applied after the append');
      const enteredStatus = await mockHttpCall(routes, { url: `/orchestrator/status?sessionId=${agent.id}` });
      assert.equal(enteredStatus.json.session.phase, 'plan');

      // Exit /plan: state commits only after the durable selection landed.
      planModeActive = false;
      session.append('plan/mode', { active: false });
      assert.equal(warnings.filter((w) => /reenter/.test(w)).length, 0);
      assert.equal(agent.model.current().provider, 'tx', 'executor switch is deferred');
      // A /status poll can reconcile `planMode` to inactive before the microtask
      // runs; the deferred switch must still happen.
      await mockHttpCall(routes, { url: `/orchestrator/status?sessionId=${agent.id}` });
      await flushMicrotasks();
      const exited = agent.model.current();
      assert.equal(exited.provider, 'zai-coding-cn');
      assert.equal(exited.model, 'glm-5.4');
      assert.equal(exited.reasoningEffort, 'high');
      const exitedStatus = await mockHttpCall(routes, { url: `/orchestrator/status?sessionId=${agent.id}` });
      assert.equal(exitedStatus.json.session.phase, 'execute');
      assert.equal(exitedStatus.json.session.activeTarget.role, 'executor', 'phase and target stay consistent');
      assert.equal(warnings.filter((w) => /reenter/.test(w)).length, 0);

      // step/end is the other append-time site: drive two executor requests, then
      // let the max-steps checkpoint move the session back to the Planner.
      const requestListeners = listeners.get('agent/request') || [];
      for (let step = 1; step <= 2; step += 1) {
        let index = 0;
        const dispatch = async () => {
          if (index >= requestListeners.length) return { ...agent.model.current() };
          const fn = requestListeners[index];
          index += 1;
          return fn({ agent, turn: 2, step, baseConfig: { ...agent.model.current() } }, dispatch);
        };
        await dispatch();
      }
      session.append('step/end', { turn: 2, step: 2 });
      assert.equal(warnings.filter((w) => /reenter/.test(w)).length, 0, 'step/end must not reenter the store');
      assert.equal(agent.model.current().provider, 'zai-coding-cn', 'checkpoint switch is deferred too');
      await flushMicrotasks();
      const checkedOut = agent.model.current();
      assert.equal(checkedOut.provider, 'tx', 'checkpoint returns to the Planner baseline');
      assert.equal(checkedOut.model, 'kimi-k3.1-pro');
      assert.equal(checkedOut.reasoningEffort, 'max');
      const checkpointStatus = await mockHttpCall(routes, { url: `/orchestrator/status?sessionId=${agent.id}` });
      assert.equal(checkpointStatus.json.session.phase, 'escalated');
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 11. Human decisions are not model failures
  await test('Human decisions (approval/abort/sandbox) never count as model tool errors', async () => {
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' } }), false);
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'ApprovalError', code: 'APPROVAL_CANCELLED' } }), false);
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'ApprovalError', code: 'APPROVAL_UNAVAILABLE' } }), false);
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'AbortError', code: 'TOOL_ABORTED' } }), false);
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'FsError', code: 'FS_SANDBOX_DENIED' } }), false);
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'ToolArgsError', code: 'INVALID_ARGS' } }), true);
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'ToolOutcomeUnknownError', code: 'TOOL_OUTCOME_UNKNOWN' } }), true);
    assert.equal(isToolResultError({ message: { isError: true } }), true);
    assert.equal(isToolResultError({ message: { isError: false } }), false);

    // Two consecutive "no"s must not bump effort nor escalate the Executor.
    const state = createOrchestratorState();
    const rules = makeRules({ executorProvider: 'zai-coding-cn', executorModel: 'glm-5.4', executorReasoningEffort: 'low' });
    const router = createRouter({
      state,
      getRules: () => rules,
      resolveModelInfo: async () => ({ inputModalities: ['text'], reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } }),
    });
    const agent = makeDsh02Agent('s-hitl', { provider: 'tx', model: 'kimi-k3.1-pro' });
    await router.warmConfiguredModels(rules, [agent]);
    router.onNewUserTurnSync({ agent, nativePlanActive: false });
    router.onExitNativePlan({ agent, reason: 'test' });
    assert.equal(agent.model.current().provider, 'zai-coding-cn');
    assert.equal(agent.model.current().reasoningEffort, 'low');
    for (let i = 0; i < 2; i += 1) {
      state.recordToolOutcome('s-hitl', isToolResultError({
        message: { isError: true },
        error: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' },
      }));
      router.onStepEndSync({ agent, turn: 1 });
    }
    assert.equal(state.getSession('s-hitl').consecutiveToolErrors, 0);
    assert.equal(state.getSession('s-hitl').phase, 'execute');
    assert.equal(agent.model.current().provider, 'zai-coding-cn');
    assert.equal(agent.model.current().reasoningEffort, 'low');
  });

  // 12. turn/end reason matrix
  await test('turn/end reason decides executor rework telemetry', () => {
    const state = createOrchestratorState();
    const rules = makeRules({ executorProvider: 'fast', executorModel: 'flash', executorReasoningEffort: 'low' });
    const router = createRouter({ state, getRules: () => rules });
    const session = state.getOrCreateSession('s-turn');
    session.phase = 'execute';
    session.executeSteps = 2;
    session.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
    const rec = () => state.health.getRecord('fast/flash');

    router.onTurnEndSync({ sessionId: 's-turn', turn: 1, reasonKind: 'completed' });
    assert.equal(rec().executionRuns, 1);
    assert.equal(rec().reworkCount, 0);

    router.onTurnEndSync({ sessionId: 's-turn', turn: 2, reasonKind: 'error' });
    assert.equal(rec().executionRuns, 2);
    assert.equal(rec().reworkCount, 1, 'failed turn counts as rework');

    for (const [turn, kind] of [[3, 'aborted'], [4, 'blocked'], [5, 'interrupted'], [6, 'forked']]) {
      router.onTurnEndSync({ sessionId: 's-turn', turn, reasonKind: kind });
    }
    assert.equal(rec().executionRuns, 2, 'aborted/blocked/interrupted/forked are not counted');

    router.onTurnEndSync({ sessionId: 's-turn', turn: 7, reasonKind: 'max-tokens' });
    assert.equal(rec().executionRuns, 3, 'max-tokens is a completed run');
    assert.equal(rec().reworkCount, 1);
  });

  // 13. Unknown sessions cannot mint a lock record
  await test('session-lock rejects unknown sessions instead of creating a ghost record', async () => {
    const state = createOrchestratorState();
    const routes = new Map();
    const dispose = mountOrchestratorRoutes({
      register: (spec) => { routes.set(spec.path, spec.handler); return () => routes.delete(spec.path); },
    }, {
      state,
      getRules: () => makeRules(),
      getLlm: () => null,
      getLiveAgent: () => undefined,
      flushNow: () => {},
      onSessionLock: () => {},
    });
    try {
      const res = await mockHttpCall(routes, {
        method: 'POST',
        url: '/orchestrator/session-lock',
        body: { sessionId: 'ghost-session', locked: true },
      });
      assert.equal(res.status, 404);
      assert.equal(state.getSession('ghost-session'), undefined);
      assert.equal((await mockHttpCall(routes, { url: '/orchestrator/status?sessionId=ghost-session' })).json.session, null);
    } finally {
      dispose();
    }
  });

  // 14. Per-turn outcome dedupe survives persistence; dirty execute+planner state is repaired
  await test('executor outcome dedupe persists per turn and dirty execute+planner is repaired', () => {
    const state = createOrchestratorState();
    const rules = makeRules({ executorProvider: 'fast', executorModel: 'flash', executorReasoningEffort: 'low' });
    const router = createRouter({ state, getRules: () => rules });
    const session = state.getOrCreateSession('s-persist');
    session.phase = 'execute';
    session.executeSteps = 2;
    session.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
    router.onTurnEndSync({ sessionId: 's-persist', turn: 3, reasonKind: 'completed' });
    router.onTurnEndSync({ sessionId: 's-persist', turn: 3, reasonKind: 'completed' });
    assert.equal(state.health.getRecord('fast/flash').executionRuns, 1);
    assert.equal(session.lastExecuteOutcomeTurn, 3);

    const roundTrip = createOrchestratorState({ initialSnapshot: state.serialize() });
    assert.equal(roundTrip.getSession('s-persist').lastExecuteOutcomeTurn, 3);
    const roundRouter = createRouter({ state: roundTrip, getRules: () => rules });
    roundRouter.onTurnEndSync({ sessionId: 's-persist', turn: 3, reasonKind: 'completed' });
    assert.equal(roundTrip.health.getRecord('fast/flash').executionRuns, 1, 'restart does not double count');

    const repaired = createOrchestratorState({
      initialSnapshot: {
        schemaVersion: 3,
        sessions: [{
          sessionId: 's-dirty',
          phase: 'execute',
          nativePlanActive: false,
          activeTarget: { provider: 'tx', model: 'm', role: 'planner' },
          baselineTarget: { provider: 'tx', model: 'm' },
          lastDecisionReason: 'native-plan:event-off',
        }],
      },
    });
    assert.equal(repaired.getSession('s-dirty').phase, 'idle');
  });

  // 15. Lagged first step, manual switch in execute, UNSUPPORTED_REASONING_EFFORT strip, abort codes & idempotent exit
  await test('Lagged first step preserves execute phase, effort-strip retry avoids 30m ban, abort codes & idempotent exit', async () => {
    // 1. DSH actual abort & sandbox-unavailable codes without relying on AbortError name
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'ToolError', code: 'ABORTED' } }), false);
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'ToolError', code: 'ABORTED_BEFORE_DISPATCH' } }), false);
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'SandboxError', code: 'SANDBOX_ESCALATION_UNAVAILABLE' } }), false);
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'SandboxError', code: 'SANDBOX_ESCALATION_INVALID_ARGUMENT' } }), true);

    // 2. Lagged first step after onExitNativePlan + /status poll keeps phase='execute' & role='executor'
    const state = createOrchestratorState();
    const rules = makeRules({
      executorProvider: 'fast',
      executorModel: 'flash',
      executorReasoningEffort: 'high',
      executorFallbacks: ['backup/mini@low'],
    });
    const router = createRouter({
      state,
      getRules: () => rules,
      resolveModelInfo: async () => ({
        inputModalities: ['text'],
        context: { contextWindow: 128_000 },
        reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
      }),
    });
    const agent = makeDsh02Agent('s-lag', { provider: 'tx', model: 'kimi-k3.1-pro' });
    await router.warmConfiguredModels(rules, [agent]);
    router.onNewUserTurnSync({ agent, nativePlanActive: false });
    router.onEnterNativePlan({ agent });
    router.onExitNativePlan({ agent, reason: 'native-plan:approved' });
    assert.equal(state.getSession('s-lag').phase, 'execute');
    assert.equal(state.getSession('s-lag').activeTarget.role, 'executor');

    // Simulate lagged step whose baseConfig was captured as Planner before microtask switched model
    await router.decideRequest({
      agent,
      turn: 1,
      step: 2,
      baseConfig: { provider: 'tx', model: 'kimi-k3.1-pro', reasoningEffort: 'high' },
    });
    assert.equal(state.getSession('s-lag').phase, 'execute');
    assert.equal(state.getSession('s-lag').activeTarget.role, 'executor');
    assert.equal(state.getSession('s-lag').activeTarget.model, 'flash');
    assert.equal(state.getSession('s-lag').executeSteps, 0);

    // Manual model switch during execute + status snapshot does NOT repair back to idle
    await router.decideRequest({
      agent,
      turn: 1,
      step: 3,
      baseConfig: { provider: 'custom', model: 'manual-model' },
    });
    assert.equal(state.getSession('s-lag').phase, 'execute');

    // 3. UNSUPPORTED_REASONING_EFFORT retries on SAME model without reasoningEffort & does NOT open circuit
    const effAgent = makeDsh02Agent('s-eff', { provider: 'tx', model: 'kimi-k3.1-pro' });
    router.onNewUserTurnSync({ agent: effAgent, nativePlanActive: false });
    router.onExitNativePlan({ agent: effAgent, reason: 'native-plan:approved' });
    assert.equal(effAgent.model.current().model, 'flash');
    assert.equal(effAgent.model.current().reasoningEffort, 'high');
    router.decideErrorRecovery({
      agent: effAgent,
      turn: 1,
      step: 2,
      failure: { code: 'UNSUPPORTED_REASONING_EFFORT' },
    });
    assert.equal(effAgent.model.current().provider, 'fast');
    assert.equal(effAgent.model.current().model, 'flash');
    assert.equal(effAgent.model.current().reasoningEffort, undefined);
    assert.equal(state.health.peekState('fast/flash'), 'closed');
    assert.equal(effAgent.followups.length, 1);

    // 4. Idempotent second onExitNativePlan does not re-scan/skip a half-open probe onto fallback
    const idemState = createOrchestratorState();
    const idemRouter = createRouter({
      state: idemState,
      getRules: () => rules,
      resolveModelInfo: async () => ({
        inputModalities: ['text'],
        context: { contextWindow: 128_000 },
        reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
      }),
    });
    const idemAgent = makeDsh02Agent('s-idem', { provider: 'tx', model: 'kimi-k3.1-pro' });
    await idemRouter.warmConfiguredModels(rules, [idemAgent]);
    idemState.health.recordFailure('fast/flash', 'SERVER', 1000);
    idemState.health.recordFailure('fast/flash', 'SERVER', 2000);
    const probeNow = 2000 + 60_001;
    idemRouter.onNewUserTurnSync({ agent: idemAgent, nativePlanActive: true, now: probeNow });
    const firstExit = idemRouter.onExitNativePlan({ agent: idemAgent, reason: 'step-end', now: probeNow });
    assert.equal(firstExit.target.model, 'flash');
    const secondExit = idemRouter.onExitNativePlan({ agent: idemAgent, reason: 'plan-mode', now: probeNow + 10 });
    assert.equal(secondExit, null);
    assert.equal(idemAgent.model.current().model, 'flash');
  });

  console.log(`\nAll ${passed} orchestrator test suites passed.`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
