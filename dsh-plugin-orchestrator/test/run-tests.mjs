/**
 * Automated unit + mock-DSH integration tests for dsh-plugin-orchestrator.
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
import { triageNewTurn, extractUserText } from '../triage.js';
import { evaluateSwitchCost } from '../cache-guard.js';
import { createRouter, parseModelRef, classifySubagentRole, coerceReasoningEffort } from '../router.js';
import { auditShellCommandReadOnly, evaluateReadOnlyToolGate } from '../plan-gate.js';
import { createWorkerPool } from '../workers.js';
import { buildOrchestratorPrompt } from '../prompts.js';
import { mountOrchestratorRoutes } from '../routes.js';
import { registerOrchestratorTools } from '../tools.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function makeAgent(id, opts = {}) {
  const messages = opts.messages ?? [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }];
  return {
    id,
    options: { provider: opts.provider ?? 'main', model: opts.model ?? 'pro-model', ...(opts.agentPreset ? { agentPreset: opts.agentPreset } : {}) },
    session: {
      id,
      header: {
        origin: opts.origin,
        parentSession: opts.parentSession,
        agentPreset: opts.agentPreset,
      },
      deriveMessages: () => messages,
    },
    steered: [],
    steer(msg) {
      this.steered.push(msg);
    },
  };
}

function makeRules(overrides = {}) {
  return resolveEffectiveRules({
    enabled: true,
    profile: 'custom',
    executorProvider: 'fast',
    executorModel: 'flash',
    executorReasoningEffort: 'low',
    executorFallbacks: ['backup/mini@minimal'],
    explorerProvider: 'tiny',
    explorerModel: 'nano',
    explorerReasoningEffort: 'none',
    costRatioPlanner: 10,
    costRatioExecutor: 1,
    costRatioExplorer: 0.5,
    ...overrides,
  });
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

  // 1. Model reference parsing & presets
  await test('parseModelRef & resolveEffectiveRules presets', () => {
    assert.deepEqual(parseModelRef('openrouter/deepseek/deepseek-chat@low'), {
      provider: 'openrouter',
      model: 'deepseek/deepseek-chat',
      reasoningEffort: 'low',
    });
    assert.equal(parseModelRef('invalid-ref'), null);

    const eco = resolveEffectiveRules({ profile: 'economy', maxExecuteSteps: 5 });
    assert.equal(eco.planWritePolicy, 'strict');
    assert.equal(eco.maxExecuteSteps, 16);
    const bal = resolveEffectiveRules({ profile: 'balanced' });
    assert.equal(bal.planWritePolicy, 'strict');
    assert.equal(bal.explorerReasoningEffort, 'off');
    assert.equal(bal.maxExecuteSteps, 10);
    assert.equal(bal.maxConsecutiveErrors, 2);
    assert.equal(bal.minSwitchSavingsRatio, 0.18);

    // coerceReasoningEffort clamps concrete efforts, maps semantic auto-* presets, and never leaks auto-*
    assert.equal(coerceReasoningEffort('max', { reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } }), 'high');
    assert.equal(coerceReasoningEffort('none', { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }), 'low');
    assert.equal(coerceReasoningEffort('none', { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }] } }), 'off');
    assert.equal(coerceReasoningEffort('max', { reasoning: { efforts: [{ id: 'high' }, { id: 'max' }] } }), 'max');
    assert.equal(coerceReasoningEffort('low', { inputModalities: ['text'] }), undefined);
    assert.equal(coerceReasoningEffort('', { reasoning: { efforts: [{ id: 'low' }] } }), undefined);

    const dsModel = { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }], defaultEffort: 'high' } };
    assert.equal(coerceReasoningEffort('auto-max', dsModel), 'max');
    assert.equal(coerceReasoningEffort('auto-high', dsModel), 'high');
    assert.equal(coerceReasoningEffort('auto-balanced', dsModel), 'high');
    assert.equal(coerceReasoningEffort('auto-low', dsModel), 'low');

    const oaModel = { reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }], defaultEffort: 'medium' } };
    assert.equal(coerceReasoningEffort('auto-max', oaModel), 'xhigh');
    assert.equal(coerceReasoningEffort('auto-high', oaModel), 'high');
    assert.equal(coerceReasoningEffort('auto-balanced', oaModel), 'medium');
    assert.equal(coerceReasoningEffort('auto-low', oaModel), 'low');

    const minModel = { reasoning: { efforts: [{ id: 'minimal' }, { id: 'high' }] } };
    assert.equal(coerceReasoningEffort('auto-low', minModel), 'minimal');
    assert.equal(coerceReasoningEffort('auto-max', { inputModalities: ['text'] }), undefined);
    assert.equal(coerceReasoningEffort('auto-max', null), undefined);
    assert.equal(coerceReasoningEffort('auto-low', undefined), undefined);

    const custom = resolveEffectiveRules({ profile: 'custom', planWritePolicy: 'guarded', maxExecuteSteps: 7 });
    assert.equal(custom.planWritePolicy, 'guarded');
    assert.equal(custom.maxExecuteSteps, 7);
  });

  // 2. Plan -> handoff -> Execute -> usage accounting
  await test('Plan -> handoff -> Execute -> savings accounting', async () => {
    const state = createOrchestratorState();
    const rules = makeRules();
    const router = createRouter({
      state,
      getRules: () => rules,
      resolveModelInfo: async () => ({
        inputModalities: ['text', 'image'],
        context: { contextWindow: 128_000 },
        reasoning: { efforts: [{ id: 'none' }, { id: 'low' }, { id: 'high' }] },
      }),
    });

    const agent = makeAgent('s1');
    state.onNewUserTurn('s1', { route: 'plan' });

    const planCfg = await router.decideRequest({
      agent,
      turn: 1,
      step: 0,
      baseConfig: { provider: 'main', model: 'pro-model', reasoningEffort: 'high' },
      now: 1000,
    });
    assert.equal(planCfg.provider, 'main');
    assert.equal(planCfg.model, 'pro-model');

    state.handoffToExecutor('s1', { plan: 'edit a.js', expectedSteps: 4 });
    const execCfg = await router.decideRequest({
      agent,
      turn: 1,
      step: 1,
      baseConfig: { provider: 'main', model: 'pro-model', reasoningEffort: 'high' },
      now: 1100,
    });
    assert.equal(execCfg.provider, 'fast');
    assert.equal(execCfg.model, 'flash');
    assert.equal(execCfg.reasoningEffort, 'low');

    state.recordUsage('s1', {
      role: 'planner',
      provider: 'main',
      model: 'pro-model',
      promptTokens: 5000,
      cachedTokens: 0,
      outputTokens: 500,
      now: 1050,
    });
    state.recordUsage('s1', {
      role: 'executor',
      provider: 'fast',
      model: 'flash',
      promptTokens: 5000,
      cachedTokens: 20000,
      outputTokens: 1500,
      now: 1200,
    });

    const savings = state.computeSavings(rules);
    assert.equal(savings.calls, 2);
    assert.equal(savings.offloadedCalls, 1);
    assert.ok(savings.savedPercent > 40, `expected >40% saved, got ${savings.savedPercent}`);
  });

  // 3. 4-layer entry triage
  await test('4-layer Fail-to-Planner entry triage', async () => {
    const state = createOrchestratorState();
    const rules = makeRules({ triageMode: 'rules', cacheTtlMs: 300_000 });
    const s = state.getOrCreateSession('s-triage');
    const now = 1_000_000;

    // Simulate previous turn ending in Execute with warm Executor cache
    s.lastTurnEndedIn = 'execute';
    state.recordUsage('s-triage', {
      role: 'executor',
      provider: 'fast',
      model: 'flash',
      promptTokens: 8000,
      cachedTokens: 0,
      outputTokens: 300,
      now: now - 10_000,
    });

    const execKey = 'fast/flash';
    const msg = (text) => [{ role: 'user', content: [{ type: 'text', text }] }];

    // Allowlisted continuations stay on execute
    for (const okText of ['继续', '再跑下测试', '把刚才那个变量改名成 foo', 'ok', 'run tests']) {
      const res = await triageNewTurn({ messages: msg(okText), session: s, rules, executorKey: execKey, now });
      assert.equal(res.route, 'execute', `expected "${okText}" to stay execute, got ${res.route} (${res.reason})`);
    }

    // Risky / new-scope / veto / ambiguous short inputs MUST fail safely to plan
    const mustPlan = [
      '改成微服务架构',
      '顺便加个登录',
      '这个方案不行',
      '为什么报错？',
      'TypeError: undefined is not a function',
      '```js\nconst a = 1;\n```',
      '帮我把导出逻辑兼容一下 CSV 格式',
    ];
    for (const riskyText of mustPlan) {
      const res = await triageNewTurn({ messages: msg(riskyText), session: s, rules, executorKey: execKey, now });
      assert.equal(res.route, 'plan', `expected "${riskyText}" to route to plan, got ${res.route} (${res.reason})`);
    }

    // Non-text image attachment -> plan
    const imgRes = await triageNewTurn({
      messages: [{ role: 'user', content: [{ type: 'text', text: '继续' }, { type: 'image', data: '...' }] }],
      session: s,
      rules,
      executorKey: execKey,
      now,
    });
    assert.equal(imgRes.route, 'plan');

    // Cold Executor cache -> plan even for "继续"
    const coldRes = await triageNewTurn({
      messages: msg('继续'),
      session: s,
      rules,
      executorKey: execKey,
      now: now + 400_000,
    });
    assert.equal(coldRes.route, 'plan');

    // llm-assist gray zone & fail-safe timeout
    const assistRules = makeRules({ triageMode: 'llm-assist' });
    const grayContinue = await triageNewTurn({
      messages: msg('顺手把标题字体放大一点点'),
      session: s,
      rules: assistRules,
      executorKey: execKey,
      now,
      llmAssist: async () => true,
    });
    assert.equal(grayContinue.route, 'execute');

    const grayTimeout = await triageNewTurn({
      messages: msg('顺手把标题字体放大一点点'),
      session: s,
      rules: assistRules,
      executorKey: execKey,
      now,
      llmAssist: async () => { throw new Error('timeout'); },
    });
    assert.equal(grayTimeout.route, 'plan');
  });

  // 4. Cache guard economics
  await test('Prompt Cache Guard: 3-way cost accounting, TTL, and adaptive provider support', () => {
    const state = createOrchestratorState();
    const now = 2_000_000;
    const rules = makeRules({
      costRatioPlanner: 3,
      costRatioExecutor: 1,
      minSwitchSavingsRatio: 0.15,
      cacheTtlMs: 300_000,
    });
    const P = { provider: 'main', model: 'pro', reasoningEffort: 'high' };
    const E = { provider: 'fast', model: 'flash', reasoningEffort: 'low' };
    const s = state.getOrCreateSession('s-cache');

    // Seed warm 80k Planner cache
    state.recordUsage('s-cache', {
      role: 'planner',
      provider: 'main',
      model: 'pro',
      promptTokens: 10000,
      cachedTokens: 70000,
      outputTokens: 1200,
      now: now - 15_000,
    });

    // Case A: 80k warm + N=1 + 3:1 price -> switching loses money -> stay-planner-low-effort
    const singleStep = evaluateSwitchCost({
      contextTokens: 80_000,
      expectedSteps: 1,
      requireReview: false,
      plannerTarget: P,
      executorTarget: E,
      session: s,
      rules,
      plannerCapabilities: { lowerEffort: 'low' },
      now,
    });
    assert.equal(singleStep.decision, 'stay-planner-low-effort');
    assert.ok(singleStep.breakdown.switchCost > singleStep.breakdown.stayLowEffortCost);

    // Case B: 80k warm + N=8 + 3:1 price -> multi-step compounds savings -> switch-executor
    const multiStep = evaluateSwitchCost({
      contextTokens: 80_000,
      expectedSteps: 8,
      requireReview: false,
      plannerTarget: P,
      executorTarget: E,
      session: s,
      rules,
      plannerCapabilities: { lowerEffort: 'low' },
      now,
    });
    assert.equal(multiStep.decision, 'switch-executor');
    assert.ok(multiStep.breakdown.projectedSavingsPct >= 15);

    // Case C: Expired Planner TTL -> even N=1 switches to Executor
    const expired = evaluateSwitchCost({
      contextTokens: 80_000,
      expectedSteps: 1,
      requireReview: false,
      plannerTarget: P,
      executorTarget: E,
      session: s,
      rules,
      plannerCapabilities: { lowerEffort: 'low' },
      now: now + 400_000,
    });
    assert.equal(expired.decision, 'switch-executor');
    assert.equal(expired.reason, 'cache-guard:planner-cold-switch');

    // Case D: Provider repeatedly reports cachedTokens === 0 -> observedCacheSupport becomes false -> switch allowed
    const sNoCache = state.getOrCreateSession('s-nocache');
    for (let i = 0; i < 3; i += 1) {
      state.recordUsage('s-nocache', {
        role: 'planner',
        provider: 'relay',
        model: 'pro',
        promptTokens: 80_000,
        cachedTokens: 0,
        outputTokens: 1000,
        now: now + i * 5000,
      });
    }
    const noCacheRes = evaluateSwitchCost({
      contextTokens: 80_000,
      expectedSteps: 1,
      requireReview: false,
      plannerTarget: { provider: 'relay', model: 'pro', reasoningEffort: 'high' },
      executorTarget: E,
      session: sNoCache,
      rules,
      plannerCapabilities: { lowerEffort: 'low' },
      now: now + 15_000,
    });
    assert.equal(noCacheRes.breakdown.pSupportsCache, false);
    assert.equal(noCacheRes.decision, 'switch-executor');

    // Case E: Warm Executor discounts coldStartTax + requireReview/TTL expiry risk increases returnTax
    state.recordUsage('s-cache', {
      role: 'executor',
      provider: 'fast',
      model: 'flash',
      promptTokens: 5000,
      cachedTokens: 75000,
      outputTokens: 700,
      now: now - 5_000,
    });
    const warmExec = evaluateSwitchCost({
      contextTokens: 80_000,
      expectedSteps: 6,
      requireReview: true,
      plannerTarget: P,
      executorTarget: E,
      session: s,
      rules: makeRules({ costRatioPlanner: 10, costRatioExecutor: 1, cacheTtlMs: 60_000 }),
      plannerCapabilities: { lowerEffort: 'low' },
      now,
    });
    assert.equal(warmExec.breakdown.coldStartTax, 0);
    assert.equal(warmExec.breakdown.ttlExpiryRisk, true);
    assert.ok(warmExec.breakdown.returnTax > 50_000);

    // Case F: Hysteresis caps cross-model switches per turn
    s.switchesThisTurn = rules.maxSwitchesPerTurn;
    const capped = evaluateSwitchCost({
      contextTokens: 10_000,
      expectedSteps: 6,
      plannerTarget: P,
      executorTarget: E,
      session: s,
      rules,
      now,
    });
    assert.equal(capped.decision, 'stay-planner');
    assert.equal(capped.reason, 'hysteresis:max-switches-per-turn');
  });

  // 5. Native Subagent routing & capability guards
  await test('Native Subagent auto-routing & Capability Guards', async () => {
    const state = createOrchestratorState();
    const rules = makeRules();
    const modelCatalog = {
      'fast/flash': { inputModalities: ['text'], context: { contextWindow: 32_000 } },
      'tiny/nano': { inputModalities: ['text'], context: { contextWindow: 16_000 } },
      'backup/mini': { inputModalities: ['text', 'image'], context: { contextWindow: 128_000 } },
    };
    const router = createRouter({
      state,
      getRules: () => rules,
      resolveModelInfo: async (p, m) => modelCatalog[`${p}/${m}`] ?? null,
    });

    // Parent baseline
    state.getOrCreateSession('parent').baselineTarget = { provider: 'main', model: 'pro-model' };

    // Read-only research subagent -> Explorer
    assert.equal(classifySubagentRole(makeAgent('sub-1', { origin: 'subagent', agentPreset: 'research' })), 'explorer');
    const subExplorerCfg = await router.decideRequest({
      agent: makeAgent('sub-1', { origin: 'subagent', parentSession: 'parent', agentPreset: 'research' }),
      turn: 1,
      step: 0,
      baseConfig: { provider: 'main', model: 'pro-model' },
    });
    assert.equal(subExplorerCfg.provider, 'tiny');
    assert.equal(subExplorerCfg.model, 'nano');

    // Write subagent -> Executor
    const subExecCfg = await router.decideRequest({
      agent: makeAgent('sub-2', { origin: 'subagent', parentSession: 'parent', agentPreset: 'coder' }),
      turn: 1,
      step: 0,
      baseConfig: { provider: 'main', model: 'pro-model' },
    });
    assert.equal(subExecCfg.provider, 'fast');
    assert.equal(subExecCfg.model, 'flash');

    // Explicit different model preserved when overrideExplicitSubagentModel=false
    const subExplicitCfg = await router.decideRequest({
      agent: makeAgent('sub-3', { origin: 'subagent', parentSession: 'parent', agentPreset: 'coder' }),
      turn: 1,
      step: 0,
      baseConfig: { provider: 'custom', model: 'special-model' },
    });
    assert.equal(subExplicitCfg.provider, 'custom');
    assert.equal(subExplicitCfg.model, 'special-model');

    // Image capability guard skips text-only fast/flash and falls back to image-capable backup/mini
    const imgAgent = makeAgent('s-img', {
      messages: [{ role: 'user', content: [{ type: 'text', text: 'check image' }, { type: 'image', data: 'x' }] }],
    });
    state.handoffToExecutor('s-img', { plan: 'inspect image', expectedSteps: 4 });
    const imgExecCfg = await router.decideRequest({
      agent: imgAgent,
      turn: 1,
      step: 0,
      baseConfig: { provider: 'main', model: 'pro-model' },
    });
    assert.equal(imgExecCfg.provider, 'backup');
    assert.equal(imgExecCfg.model, 'mini');

    // Context window overflow (>85% of all candidate windows) -> stays on Planner
    const hugeText = 'x'.repeat(400_000);
    const hugeAgent = makeAgent('s-huge', {
      messages: [{ role: 'user', content: [{ type: 'text', text: hugeText }] }],
    });
    state.handoffToExecutor('s-huge', { plan: 'process huge', expectedSteps: 4 });
    const hugeCfg = await router.decideRequest({
      agent: hugeAgent,
      turn: 1,
      step: 0,
      baseConfig: { provider: 'main', model: 'pro-model' },
    });
    assert.equal(hugeCfg.provider, 'main');
    assert.equal(hugeCfg.model, 'pro-model');
  });

  // 6. Safety nets: consecutive errors, step cap, fallbacks, & session lock
  await test('Safety nets: tool errors, step checkpoint, fallbacks, and session lock', async () => {
    const state = createOrchestratorState();
    const rules = makeRules({ maxExecuteSteps: 2, maxConsecutiveErrors: 3 });
    const router = createRouter({
      state,
      getRules: () => rules,
      resolveModelInfo: async () => ({ inputModalities: ['text'], context: { contextWindow: 128_000 } }),
    });

    const agent = makeAgent('s-safe');
    state.handoffToExecutor('s-safe', { plan: 'work', expectedSteps: 4 });

    // 2 errors then 1 success resets streak; 3 consecutive errors escalates
    assert.equal(state.recordToolResult('s-safe', { isError: true, maxConsecutiveErrors: 3 }).escalated, false);
    assert.equal(state.recordToolResult('s-safe', { isError: true, maxConsecutiveErrors: 3 }).escalated, false);
    assert.equal(state.recordToolResult('s-safe', { isError: false, maxConsecutiveErrors: 3 }).escalated, false);
    assert.equal(state.getSession('s-safe').consecutiveToolErrors, 0);

    state.recordToolResult('s-safe', { isError: true, maxConsecutiveErrors: 3 });
    state.recordToolResult('s-safe', { isError: true, maxConsecutiveErrors: 3 });
    const third = state.recordToolResult('s-safe', { isError: true, maxConsecutiveErrors: 3 });
    assert.equal(third.escalated, true);
    assert.equal(state.getSession('s-safe').phase, 'plan-review');

    // Step checkpoint
    state.handoffToExecutor('s-safe', { plan: 'loop', expectedSteps: 4 });
    const step1 = await router.decideRequest({ agent, turn: 2, step: 0, baseConfig: { provider: 'main', model: 'pro' } });
    assert.equal(step1.provider, 'fast');
    const step2 = await router.decideRequest({ agent, turn: 2, step: 1, baseConfig: { provider: 'main', model: 'pro' } });
    assert.equal(step2.provider, 'fast');
    const step3 = await router.decideRequest({ agent, turn: 2, step: 2, baseConfig: { provider: 'main', model: 'pro' } });
    assert.equal(step3.provider, 'main');
    assert.equal(state.getSession('s-safe').phase, 'plan-review');

    // Error recovery: fallback -> retry -> exhausted -> Planner
    state.handoffToExecutor('s-safe', { plan: 'retry test', expectedSteps: 4 });
    await router.decideRequest({ agent, turn: 3, step: 0, baseConfig: { provider: 'main', model: 'pro' } });
    const rec1 = router.decideErrorRecovery({ agent, turn: 3, step: 0, failure: { code: 'RATE_LIMIT' } });
    assert.deepEqual(rec1, { kind: 'retry' });
    const fallbackCfg = await router.decideRequest({ agent, turn: 3, step: 0, baseConfig: { provider: 'main', model: 'pro' } });
    assert.equal(fallbackCfg.provider, 'backup');
    assert.equal(fallbackCfg.model, 'mini');

    const rec2 = router.decideErrorRecovery({ agent, turn: 3, step: 0, failure: { code: 'TIMEOUT' } });
    assert.deepEqual(rec2, { kind: 'retry' });
    assert.equal(state.getSession('s-safe').phase, 'plan');

    // Session lock keeps session on Planner
    state.setSessionLock('s-safe', true);
    assert.equal(state.handoffToExecutor('s-safe', { plan: 'blocked' }).ok, false);
  });

  // 7. Tools, prompts, and HTTP routes
  await test('Tools, compact prompt, and HTTP control routes', async () => {
    const state = createOrchestratorState();
    const rules = makeRules();
    const agent = makeAgent('s-tools');
    const registeredTools = new Map();

    const mockCtx = {
      tools: {
        register(spec) {
          registeredTools.set(spec.name, spec);
          return () => registeredTools.delete(spec.name);
        },
      },
      get(key) {
        if (key === 'agents') return { currentInitiator: () => agent };
        return undefined;
      },
    };

    const disposeTools = registerOrchestratorTools(mockCtx, { state, getRules: () => rules });
    assert.ok(registeredTools.has('orchestrator_handoff_to_executor'));
    assert.ok(registeredTools.has('orchestrator_escalate_to_planner'));

    const handoffOut = await registeredTools.get('orchestrator_handoff_to_executor').execute({
      plan: 'Update router',
      expectedSteps: 5,
      requireReview: true,
    });
    assert.equal(handoffOut.accepted, true);
    assert.equal(state.getSession('s-tools').phase, 'execute');

    const promptExec = buildOrchestratorPrompt({ agent }, { state, getRules: () => rules });
    assert.match(promptExec, /Current state: EXECUTE/);

    const escOut = await registeredTools.get('orchestrator_escalate_to_planner').execute({
      reason: 'ambiguous spec',
      blocker: 'need schema decision',
    });
    assert.equal(escOut.escalated, true);
    assert.equal(state.getSession('s-tools').phase, 'plan-review');

    const promptSub = buildOrchestratorPrompt(
      { agent: makeAgent('sub', { origin: 'subagent' }) },
      { state, getRules: () => rules },
    );
    assert.equal(promptSub, '');
    disposeTools();

    // HTTP routes
    const routes = new Map();
    const webServer = {
      register(spec) {
        routes.set(spec.path, spec.handler);
        return () => routes.delete(spec.path);
      },
    };
    const disposeRoutes = mountOrchestratorRoutes(webServer, {
      state,
      getRules: () => rules,
      getLlm: () => ({
        listProviders: () => [{ id: 'fast', name: 'Fast' }],
        listModels: async () => [{ provider: 'fast', id: 'flash', name: 'Flash', inputModalities: ['text'] }],
      }),
    });

    const health = await mockHttpCall(routes, { url: '/orchestrator/health' });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const status = await mockHttpCall(routes, { url: '/orchestrator/status?sessionId=s-tools' });
    assert.equal(status.status, 200);
    assert.equal(status.json.availableModels.length, 1);

    const locked = await mockHttpCall(routes, {
      method: 'POST',
      url: '/orchestrator/session-lock',
      body: { sessionId: 's-tools', locked: true },
    });
    assert.equal(locked.status, 200);
    assert.equal(locked.json.session.locked, true);

    const reset = await mockHttpCall(routes, { method: 'POST', url: '/orchestrator/reset-stats' });
    assert.equal(reset.status, 200);
    assert.equal(reset.json.ok, true);
    disposeRoutes();
  });

  // 8. Browser client.js loader & slot registration smoke test
  await test('client.js loads under mock window.__ModuleLoader__ and renders dock + settings', async () => {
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
      if (typeof node.type === 'function') {
        return renderTree(node.type(node.props || {}));
      }
      return {
        ...node,
        props: node.props?.children ? { ...node.props, children: renderTree(node.props.children) } : node.props,
        children: Array.isArray(node.children) ? renderTree(node.children) : node.children,
      };
    }

    const staleStyleTag = { dataset: { pluginCss: '@zhuyeqi/dsh-plugin-orchestrator/client.css' }, textContent: '/* old stale css */' };
    const sandbox = {
      document: {
        querySelector: () => staleStyleTag,
        createElement: () => ({ dataset: {}, textContent: '' }),
        head: { appendChild: () => {} },
      },
      window: {
        __ModuleLoader__: {
          load(entry) { loaded = entry; },
        },
        setInterval: () => 1,
        clearInterval: () => {},
        location: { href: 'http://localhost/' },
      },
      URL,
      console,
    };
    vm.runInNewContext(src, sandbox, { filename: 'client.js' });
    assert.equal(loaded.id, '@zhuyeqi/dsh-plugin-orchestrator');

    // client.js MUST NOT require any internal @deepseek-ai/* client package
    const plugin = loaded.factory((id) => {
      if (id === 'react') return mockReact;
      throw new Error(`unexpected internal require: ${id}`);
    });

    const mutatedCalls = [];
    let currentRevision = 1;
    let scopeListeners = new Set();
    const mockFormScope = {
      getSnapshot: () => ({
        status: 'ready',
        writable: true,
        revision: currentRevision,
        value: {
          enabled: true,
          profile: 'custom',
          executorProvider: 'penguin-go',
          executorModel: 'deepseek-flash',
          executorFallbacks: ['backup/mini@low', 'other/fast@minimal'],
        },
        base: { profile: 'balanced', planWritePolicy: 'strict', explorerReasoningEffort: 'off' },
        user: { profile: 'custom' },
      }),
      subscribe: (fn) => {
        scopeListeners.add(fn);
        return () => scopeListeners.delete(fn);
      },
      mutate: async (ops, rev) => {
        mutatedCalls.push({ ops, rev });
        currentRevision += 1;
        return true;
      },
    };

    const mockClientCtx = {
      slots: {
        inject: (_name, fn) => fn(),
        register: (meta, render) => { registeredSlots.push({ meta, render }); return () => {}; },
      },
      get(key) {
        if (key === 'locale') {
          return {
            register: (ns, loc) => { registeredLocales.push(`${ns}:${loc}`); return () => {}; },
            bind: () => (k) => k,
          };
        }
        if (key === 'configForms') {
          return {
            get: () => mockFormScope,
            whileServed: (_list, fn) => fn(),
          };
        }
        return null;
      },
      effect: (fn) => { fn(); },
    };

    plugin.apply(mockClientCtx);
    assert.ok(staleStyleTag.textContent.includes('.orch-kpi-grid'), 'ensureStyles overwrites stale <style> tag on reload');
    assert.ok(staleStyleTag.textContent.includes('.orch-switch'), 'ensureStyles includes native toggle switch CSS');
    assert.ok(registeredLocales.includes('orchestrator:zh'));
    assert.ok(registeredLocales.includes('orchestrator:en'));
    assert.equal(registeredSlots.length, 2);
    assert.equal(registeredSlots[0].meta.name, 'conversation.composer.dock');
    assert.equal(registeredSlots[1].meta.name, 'settings.section');
    renderTree(registeredSlots[0].render({}));
    const settingsTree = renderTree(registeredSlots[1].render({}));

    // Exercise interactive ConfigFormController edit -> validation -> save flow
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

    const plannerEffortSel = findNodes(settingsTree, (n) => n.type === 'select' && n.props?.['aria-label'] === 'plannerEffortLabel')[0];
    assert.ok(plannerEffortSel, 'rendered dedicated semantic plannerEffort select');
    const plannerOpts = findNodes(plannerEffortSel, (n) => n.type === 'option').map((o) => o.props.value);
    assert.ok(plannerOpts.includes('auto-max') && plannerOpts.includes('auto-balanced') && plannerOpts.includes('off'));

    const forms = findNodes(settingsTree, (n) => n.type === 'form');
    assert.equal(forms.length, 1, 'rendered settings form');
    const numInputs = findNodes(settingsTree, (n) => n.type === 'input' && n.props?.placeholder === '10');
    assert.ok(numInputs.length >= 1, 'rendered maxExecuteSteps numeric input');

    // Invalid numeric input blocks save without throwing
    numInputs[0].props.onChange({ target: { value: 'not-a-number' } });
    let afterInvalid = renderTree(registeredSlots[1].render({}));
    const invalidForm = findNodes(afterInvalid, (n) => n.type === 'form')[0];
    const saveBtnsInvalid = findNodes(invalidForm, (n) => n.type === 'button' && n.props?.type === 'submit');
    assert.equal(saveBtnsInvalid[0]?.props?.disabled, true, 'invalid draft disables save button');

    // Fix number, select adaptive Planner effort & guarded policy, then submit form
    numInputs[0].props.onChange({ target: { value: '14' } });
    plannerEffortSel.props.onChange({ target: { value: 'auto-max' } });
    const policySelect = findNodes(settingsTree, (n) => n.type === 'select' && findNodes(n, (o) => o.type === 'option' && o.props?.value === 'strict').length > 0)[0];
    assert.ok(policySelect, 'rendered planWritePolicy select');
    assert.equal(findNodes(policySelect, (o) => o.type === 'option')[0].props.value, 'strict', 'strict is the first option');
    policySelect.props.onChange({ target: { value: 'guarded' } });

    const dirtyTree = renderTree(registeredSlots[1].render({}));
    const dirtyForm = findNodes(dirtyTree, (n) => n.type === 'form')[0];
    dirtyForm.props.onSubmit({ preventDefault() {} });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(mutatedCalls.length, 1);
    assert.equal(mutatedCalls[0].rev, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(mutatedCalls[0].ops)), [
      { op: 'set', path: ['maxExecuteSteps'], value: 14 },
      { op: 'set', path: ['plannerReasoningEffort'], value: 'auto-max' },
      { op: 'set', path: ['planWritePolicy'], value: 'guarded' },
    ]);
  });

  // 9. Host index.js end-to-end integration (isolated temp state file)
  await test('Host index.js full lifecycle integration (pre-step -> request -> strict write -> review -> dispose)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-e2e-'));
    const prevEnv = process.env.DSH_ORCHESTRATOR_STATE_FILE;
    process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpDir, 'state.json');
    try {
      const { apply, Config } = await import('../index.js');
      assert.ok(Config);

    const listeners = new Map();
    const disposers = [];
    const registeredTools = new Map();
    const registeredSections = [];
    const registeredRoutes = new Map();

    const cfgValues = {
      enabled: true,
      profile: 'custom',
      executorProvider: 'fast',
      executorModel: 'flash',
      executorReasoningEffort: 'low',
      executorFallbacks: [],
      explorerProvider: '',
      explorerModel: '',
      explorerReasoningEffort: 'low',
      plannerReasoningEffort: '',
      routeSubagents: true,
      overrideExplicitSubagentModel: false,
      triageMode: 'rules',
      planWritePolicy: 'strict',
      maxExecuteSteps: 12,
      maxConsecutiveErrors: 3,
      cacheReadDiscount: 0.1,
      cacheWriteMultiplier: 1.0,
      outputInputRatio: 4.0,
      cacheTtlMs: 300_000,
      minSwitchSavingsRatio: 0.15,
      allowSameModelEffortDowngrade: true,
      maxSwitchesPerTurn: 2,
      costRatioPlanner: 10,
      costRatioExecutor: 1,
      costRatioExplorer: 0.5,
    };
    const liveConfig = Object.fromEntries(
      Object.entries(cfgValues).map(([k, v]) => [k, { get: () => cfgValues[k], value: v }]),
    );

    const agent = makeAgent('sess-e2e');
    const mockCtx = {
      fiber: { entry: { options: { id: 'orchestrator' } } },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(fn);
        return () => {};
      },
      inject(deps, fn) {
        if (deps.includes('tools')) {
          fn({
            tools: { register: (spec) => { registeredTools.set(spec.name, spec); return () => {}; } },
            systemPrompt: { section: (sec) => { registeredSections.push(sec); return () => {}; } },
            get: (k) => (k === 'agents' ? { currentInitiator: () => agent } : undefined),
            effect: (eff) => { disposers.push(eff()); },
          });
        } else if (deps.includes('webServer')) {
          fn({
            webServer: { register: (r) => { registeredRoutes.set(r.path, r.handler); return () => {}; } },
            effect: (eff) => { disposers.push(eff()); },
          });
        }
      },
      get(key) {
        if (key === 'agents') return { currentInitiator: () => agent };
        if (key === 'llm') {
          return {
            resolveModelInfo: async () => ({
              inputModalities: ['text'],
              context: { contextWindow: 128_000 },
              reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
            }),
            listProviders: () => [],
          };
        }
        return undefined;
      },
      effect(eff) { disposers.push(eff()); },
    };

    apply(mockCtx, liveConfig);

    // Trigger pre-step (new user turn)
    await listeners.get('agent/pre-step')[0](
      { agent, messages: [{ role: 'user', content: [{ type: 'text', text: 'Implement feature X' }] }], turn: 1, step: 0 },
      async () => ({ kind: 'enter', messages: [] }),
    );

    // Plan phase request stays on main/pro-model
    const r1 = await listeners.get('agent/request')[0](
      { agent, turn: 1, step: 0 },
      async () => ({ provider: 'main', model: 'pro-model', reasoningEffort: 'high' }),
    );
    assert.equal(r1.provider, 'main');

      // Strict planWritePolicy blocks write_file AND mutating bash, while allowing read-only bash
      const deniedWrite = await listeners.get('tools/pre-execute')[0](
        { name: 'write_file', agent, arguments: {} },
        async () => ({ kind: 'allow' }),
      );
      assert.equal(deniedWrite.kind, 'deny');

      const deniedBash = await listeners.get('tools/pre-execute')[0](
        { name: 'bash', agent, arguments: { command: 'echo hi > out.txt' } },
        async () => ({ kind: 'allow' }),
      );
      assert.equal(deniedBash.kind, 'deny');

      const allowedReadBash = await listeners.get('tools/pre-execute')[0](
        { name: 'bash', agent, arguments: { command: 'git status && ls -la' } },
        async () => ({ kind: 'allow' }),
      );
      assert.equal(allowedReadBash.kind, 'allow');

    // Planner calls handoff tool with requireReview=true
    const handoff = await registeredTools.get('orchestrator_handoff_to_executor').execute({
      plan: 'Write feature X',
      expectedSteps: 4,
      requireReview: true,
    });
    assert.equal(handoff.accepted, true);

    // Next step runs on fast/flash and allows write_file
    const r2 = await listeners.get('agent/request')[0](
      { agent, turn: 1, step: 1 },
      async () => ({ provider: 'main', model: 'pro-model', reasoningEffort: 'high' }),
    );
    assert.equal(r2.provider, 'fast');
    assert.equal(r2.model, 'flash');

    const allowed = await listeners.get('tools/pre-execute')[0](
      { name: 'write_file', agent, arguments: {} },
      async () => ({ kind: 'allow' }),
    );
    assert.equal(allowed.kind, 'allow');

    // Usage event recorded
    listeners.get('session/event')[0]({ id: 'sess-e2e' }, {
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: { source: { provider: 'fast', model: 'flash' } },
        usage: { inputTokens: 1200, cacheReadTokens: 800, outputTokens: 200 },
      },
    });

    // turn-stopping triggers single-shot steer review
    listeners.get('agent/turn-stopping')[0]({ agent, turn: 1 });
    assert.equal(agent.steered.length, 1);

    // Synthetic review steer enters pre-step WITHOUT resetting plan-review phase
    await listeners.get('agent/pre-step')[0](
      { agent, messages: [agent.steered[0]], turn: 1, step: 2 },
      async () => ({ kind: 'enter', messages: [] }),
    );
    const r3 = await listeners.get('agent/request')[0](
      { agent, turn: 1, step: 2 },
      async () => ({ provider: 'main', model: 'pro-model', reasoningEffort: 'high' }),
    );
    assert.equal(r3.provider, 'main');

    // Second turn-stopping does NOT steer again
    listeners.get('agent/turn-stopping')[0]({ agent, turn: 1 });
    assert.equal(agent.steered.length, 1);

    // Prompt section active
    assert.ok(registeredSections[0].text({ agent }).includes('Model Orchestrator'));

      // Dispose flushes persisted state cleanly
      listeners.get('agent/disposed')[0]({ agent });
      for (const d of disposers) if (typeof d === 'function') d();

      const saved = JSON.parse(readFileSync(process.env.DSH_ORCHESTRATOR_STATE_FILE, 'utf8'));
      assert.equal(saved.schemaVersion, 1);
      assert.ok(saved.sessions.some((s) => s.sessionId === 'sess-e2e'));
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 10. Crash-safe persistence & restart recovery
  await test('Persistence: phase, stats, traces, and cache observations survive restart', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-persist-'));
    const stateFile = join(tmpDir, 'state.json');
    try {
      const persistence = createStatePersistence({ filePath: stateFile, debounceMs: 50 });
      const state1 = createOrchestratorState({
        initialSnapshot: persistence.loadSync(),
        onChange: () => persistence.scheduleSave(() => state1.serialize()),
      });

      const now = Date.now();
      state1.handoffToExecutor('long-task-1', {
        plan: 'Refactor auth service and run tests',
        verify: 'npm test',
        expectedSteps: 6,
        requireReview: true,
      });
      state1.getSession('long-task-1').executeSteps = 3;
      state1.recordUsage('long-task-1', {
        role: 'planner',
        provider: 'main',
        model: 'pro',
        promptTokens: 12_000,
        cachedTokens: 0,
        outputTokens: 600,
        now: now - 10_000,
      });
      state1.recordUsage('long-task-1', {
        role: 'executor',
        provider: 'fast',
        model: 'flash',
        promptTokens: 12_000,
        cachedTokens: 24_000,
        outputTokens: 900,
        now: now - 5_000,
      });

      // Teach a no-cache relay observation (3 calls with 0 cachedTokens)
      for (let i = 0; i < 3; i += 1) {
        state1.recordUsage('long-task-1', {
          role: 'planner',
          provider: 'nocache-relay',
          model: 'big',
          promptTokens: 20_000,
          cachedTokens: 0,
          outputTokens: 500,
          now: now - 3_000 + i * 500,
        });
      }

      state1.pushTrace({
        ts: now,
        sessionId: 'long-task-1',
        role: 'executor',
        target: 'fast/flash',
        reason: 'cache-guard:net-savings-switch',
        action: 'execute-switch',
      });

      // Ephemeral subagent should be dropped on dispose, main session retained
      state1.getOrCreateSession('temp-sub', { origin: 'subagent' });
      state1.disposeSession('temp-sub');
      state1.disposeSession('long-task-1');

      persistence.dispose(() => state1.serialize());

      // Simulate full Desktop restart: new persistence + fresh state hydrated from disk
      const persistence2 = createStatePersistence({ filePath: stateFile });
      const state2 = createOrchestratorState({ initialSnapshot: persistence2.loadSync() });

      const restored = state2.getSession('long-task-1');
      assert.ok(restored, 'main session restored after restart');
      assert.equal(restored.phase, 'execute');
      assert.equal(restored.planSummary, 'Refactor auth service and run tests');
      assert.equal(restored.verifyNote, 'npm test');
      assert.equal(restored.requireReview, true);
      assert.equal(restored.executeSteps, 3);
      assert.equal(state2.getSession('temp-sub'), undefined, 'ephemeral subagent not persisted');

      const rules = makeRules();
      const snap = state2.getStatusSnapshot('long-task-1', rules);
      assert.equal(snap.savings.executorCalls, 1);
      assert.equal(snap.traces.length, 1);
      assert.equal(snap.traces[0].target, 'fast/flash');

      // Brand-new session after restart inherits provider-level observedCacheSupport=false
      const freshSession = state2.getOrCreateSession('brand-new-session');
      const inherited = freshSession.modelCache.get('nocache-relay/big');
      assert.ok(inherited, 'new session inherits provider cache observation');
      assert.equal(inherited.observedCacheSupport, false);
      assert.equal(inherited.cachedPrefixTokens, 0, 'new session does not falsely claim warm prefix');

      // Corrupt JSON falls back gracefully without throwing
      writeFileSync(stateFile, '{corrupt json', 'utf8');
      assert.equal(persistence2.loadSync(), null);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 11. Hard read-only Plan gate: strict (default) vs guarded modes + bypass regressions
  await test('Plan gate: strict (default) fails closed; guarded blocks all bypass vectors', () => {
    // Default mode is now strict fail-closed
    assert.equal(evaluateReadOnlyToolGate({ name: 'github_get_issue', arguments: {} }).allowed, false);
    assert.equal(auditShellCommandReadOnly('node -e "console.log(1)"').allowed, false);

    const allowedInBoth = [
      'ls -la',
      'git status && git diff --stat',
      'rg "evaluateSwitchCost" dsh-plugin-orchestrator 2>/dev/null | head -n 20',
      'sed -n "1,20p" index.js 2>&1',
      'awk "{print $1}" package.json',
      'sort -u package.json',
      'env',
      'find . -maxdepth 2 -name "*.js" | xargs wc -l',
      'node --check index.js',
      'git log -n 5 --oneline',
    ];
    for (const cmd of allowedInBoth) {
      assert.equal(auditShellCommandReadOnly(cmd, { mode: 'guarded' }).allowed, true, `guarded should allow "${cmd}"`);
      assert.equal(auditShellCommandReadOnly(cmd, { mode: 'strict' }).allowed, true, `strict should allow "${cmd}"`);
    }

    // Legitimate read-only review probes allowed in guarded mode (including the exact DSH runtime probe)
    const allowedInGuarded = [
      'ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" -e "const fs=require(\'node:fs\'); const path=require(\'node:path\'); console.log(fs.readdirSync(\'.\').slice(0,50));"',
      'node -e "console.log(JSON.parse(require(\'fs\').readFileSync(\'package.json\',\'utf8\')).version)"',
      'python3 -c "import json; print(json.load(open(\'package.json\'))[\'name\'])"',
      'cat "$(git rev-parse --show-toplevel)/package.json"',
      'gh pr view 42 --json title,files',
      'docker logs my-container --tail 50',
      'docker compose ps',
      'kubectl get pods -n default',
      'curl -sS https://api.github.com/repos/foo/bar',
      'pnpm list',
      'npm view react version',
      'pnpm --version',
    ];
    for (const cmd of allowedInGuarded) {
      const res = auditShellCommandReadOnly(cmd, { mode: 'guarded' });
      assert.equal(res.allowed, true, `guarded should allow review probe "${cmd}", got: ${res.reason}`);
    }

    // Mutating shell commands + all review bypass vectors MUST be blocked in BOTH guarded and strict modes
    const blockedInBoth = [
      'rm -rf ./tmp',
      'echo hacked > file.txt',
      'cat a.js | tee b.js',
      'git commit -m "wip"',
      'git push origin main',
      'git branch -D feature',
      'sed -i "s/a/b/g" index.js',
      'find . -name "*.tmp" -delete',
      'pnpm add evil-pkg',
      'pnpm dlx evil-cli',
      'npm exec evil-cli',
      'pnpm run build',
      'pnpm test',
      'pnpm lint',
      'pnpm audit fix',
      'docker compose up -d',
      'docker-compose down',
      'node -e "require(\'fs\').writeFileSync(\'x\',\'y\')"',
      'python3 -c "open(\'x.txt\', \'w\').write(\'pwn\')"',
      'python3 -c "import pathlib; pathlib.Path(\'/tmp/x\').touch()"',
      'python3 -c "import os; os.popen(\'touch /tmp/x\')"',
      'perl -e \'open(F,">","/tmp/x")\'',
      'ls $(touch pwned)',
      'curl -X POST https://example.com -d "a=1"',
      'curl --json @file.json https://example.com',
      'curl -K ~/.netrc https://example.com',
      'cat f.json | gh',
      'cat f.json | docker',
      'cat f.json | kubectl',
      'cat f.json | pnpm',
      'ls &',
      'awk \'BEGIN { system("touch /tmp/orchestrator-bypass") }\'',
      'sort -o /tmp/orchestrator-bypass package.json',
      'git diff --output=/tmp/orchestrator-bypass',
      'git -c \'alias.status=!touch /tmp/orchestrator-bypass\' status',
      'env touch /tmp/orchestrator-bypass',
      'find . -name "*.js" | xargs rm -f',
      'find . -exec cat {} ; -exec sh -c "touch /tmp/x" ;',
      'timeout 5 rm -f /tmp/x',
      'sed -e "1e touch /tmp/x" package.json',
    ];
    for (const cmd of blockedInBoth) {
      assert.equal(auditShellCommandReadOnly(cmd, { mode: 'guarded' }).allowed, false, `guarded must block "${cmd}"`);
      assert.equal(auditShellCommandReadOnly(cmd, { mode: 'strict' }).allowed, false, `strict must block "${cmd}"`);
    }

    // Tool-level checks: guarded vs strict (including camelCase & generic SQL/HTTP args)
    assert.equal(evaluateReadOnlyToolGate({ name: 'read_file', arguments: {}, mode: 'guarded' }).allowed, true);
    assert.equal(evaluateReadOnlyToolGate({ name: 'write_file', arguments: {}, mode: 'guarded' }).allowed, false);
    assert.equal(evaluateReadOnlyToolGate({ name: 'MultiEdit', arguments: {}, mode: 'guarded' }).allowed, false);
    assert.equal(evaluateReadOnlyToolGate({ name: 'terminal_open', arguments: {}, mode: 'guarded' }).allowed, false);
    assert.equal(evaluateReadOnlyToolGate({ name: 'WebFetch', arguments: { method: 'GET' }, mode: 'guarded' }).allowed, true);
    assert.equal(evaluateReadOnlyToolGate({ name: 'WebFetch', arguments: { method: 'POST' }, mode: 'guarded' }).allowed, false);
    assert.equal(evaluateReadOnlyToolGate({ name: 'mcp__slack__chat.postMessage', arguments: {}, mode: 'guarded' }).allowed, false);
    assert.equal(evaluateReadOnlyToolGate({ name: 'mcp__db__query', arguments: { sql: 'DROP TABLE x' }, mode: 'guarded' }).allowed, false);
    assert.equal(evaluateReadOnlyToolGate({ name: 'mcp__db__query', arguments: { sql: 'SELECT 1' }, mode: 'guarded' }).allowed, true);
    assert.equal(evaluateReadOnlyToolGate({ name: 'slack_send_message', arguments: {}, mode: 'guarded' }).allowed, false);
    assert.equal(evaluateReadOnlyToolGate({ name: 'github_get_issue', arguments: {}, mode: 'guarded' }).allowed, true);
    assert.equal(evaluateReadOnlyToolGate({ name: 'github_get_issue', arguments: {}, mode: 'strict' }).allowed, false);
    assert.equal(evaluateReadOnlyToolGate({ name: 'run_code', arguments: {}, mode: 'guarded' }).allowed, false);
    assert.equal(evaluateReadOnlyToolGate({ name: 'run_code', arguments: { code: '   ' }, mode: 'guarded' }).allowed, false);
    assert.equal(evaluateReadOnlyToolGate({ name: 'run_code', arguments: { code: 'console.log(1 + 2)' }, mode: 'guarded' }).allowed, true);
    assert.equal(evaluateReadOnlyToolGate({ name: 'run_code', arguments: { code: 'fs.writeFileSync("a", "b")' }, mode: 'guarded' }).allowed, false);
    assert.equal(evaluateReadOnlyToolGate({ name: 'run_code', arguments: { code: 'console.log(1)' }, mode: 'strict' }).allowed, false);
    assert.equal(
      evaluateReadOnlyToolGate({ name: 'my_readonly_mcp', arguments: {}, extraAllowedTools: ['my_readonly_mcp'], mode: 'strict' }).allowed,
      true,
    );
  });

  // 12. Explicit Worker pool: per-task model, bounded concurrency, reuse, read-only gate & lifecycle
  await test('Explicit Worker pool: per-task model, maxConcurrency, workerId reuse, read-only gate & lifecycle', async () => {
    const state = createOrchestratorState();
    const rules = makeRules({ workerMaxConcurrency: 2, maxDelegationDepth: 2, planWritePolicy: 'guarded' });
    const createdAgents = [];
    const workerCancelCauses = [];
    const workerMessages = [];
    let currentRunning = 0;
    let peakRunning = 0;

    const mockAgentsSvc = {
      async create(opts) {
        if (opts.agentOptions?.model === 'fail-create') {
          throw new Error('simulated agent creation failure');
        }
        const scopedEvents = new Map();
        const registeredGuards = [];
        const messages = [];
        let disposeCount = 0;
        let pendingPromise = Promise.resolve();

        const agentCtx = {
          on(ev, fn) {
            if (!scopedEvents.has(ev)) scopedEvents.set(ev, []);
            scopedEvents.get(ev).push(fn);
          },
          get(k) {
            if (k === 'tools') return { guard: (fn) => { registeredGuards.push(fn); return () => {}; } };
            return undefined;
          },
        };
        if (typeof opts.setup === 'function') await opts.setup(agentCtx);

        const agent = {
          id: opts.sessionId,
          options: opts.agentOptions,
          session: {
            id: opts.sessionId,
            header: opts.meta,
            deriveMessages: () => messages,
          },
          scopedEvents,
          registeredGuards,
          cancel(cause) { workerCancelCauses.push(cause); },
          followup(msg) {
            workerMessages.push(msg);
            messages.push(msg);
            if (msg.content[0].text === '__HANG_FOREVER__') {
              pendingPromise = new Promise(() => {}); // never settles even after cancel
              return;
            }
            pendingPromise = (async () => {
              currentRunning += 1;
              if (currentRunning > peakRunning) peakRunning = currentRunning;
              await new Promise((r) => setTimeout(r, 20));
              const finalCfg = opts.agentOptions;
              const promptText = msg.content[0].text;
              messages.push({
                role: 'assistant',
                content: [{ type: 'text', text: `done(${finalCfg.provider}/${finalCfg.model}@${finalCfg.reasoningEffort || 'default'}): ${promptText}` }],
              });
              currentRunning -= 1;
            })();
          },
          whenIdle: () => pendingPromise,
        };

        const handle = {
          agent,
          async dispose() { disposeCount += 1; },
          getDisposeCount: () => disposeCount,
        };
        createdAgents.push(handle);
        return handle;
      },
    };

    const mockCtx = {
      get(key) {
        if (key === 'agents') return mockAgentsSvc;
        return undefined;
      },
    };

    const pool = createWorkerPool({
      ctx: mockCtx,
      state,
      getRules: () => rules,
      resolveModelInfo: async (p, m) => (p === 'fast' && m === 'flash'
        ? { inputModalities: ['text'], reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }
        : null),
    });
    const parent = makeAgent('parent-main');

    // Parallel batch of 4 tasks with maxConcurrency=2 + explicit model@auto-low override + keepAlive worker
    const batch = await pool.dispatch({
      maxConcurrency: 2,
      parentAgent: parent,
      tasks: [
        { id: 't1', role: 'explorer', prompt: 'scan auth', workerId: 'auth-reader', keepAlive: true },
        { id: 't2', model: 'fast/flash@auto-low', prompt: 'check api' },
        { id: 't3', role: 'executor', prompt: 'run lint' },
        { id: 't4', role: 'explorer', prompt: 'scan db' },
      ],
    });
    assert.equal(batch.ok, true);
    assert.equal(batch.completed, 4);
    assert.ok(peakRunning <= 2, `expected peak concurrency <= 2, got ${peakRunning}`);
    assert.match(batch.results[0].output, /tiny\/nano/);
    assert.match(batch.results[1].output, /fast\/flash@low/);
    assert.equal(batch.results[0].workerId, 'auth-reader');
    assert.equal(batch.liveWorkers, 1);

    // Worker messages satisfy format v4 producer-owned source.kind
    for (const wm of workerMessages) {
      assert.equal(typeof wm?.source?.kind, 'string');
      assert.ok(wm.source.kind.length > 0 && wm.source.kind !== 'plugin', `bad worker source.kind: ${wm?.source?.kind}`);
    }

    // Read-only Worker ALWAYS enforces strict mode even when main planWritePolicy === 'guarded'
    const explorerWorker = createdAgents[0].agent;
    assert.equal(explorerWorker.registeredGuards.length, 1, 'worker uses monotonic tools.guard()');
    const workerGuard = explorerWorker.registeredGuards[0];
    assert.ok(workerGuard({ name: 'orchestrator_dispatch_workers', arguments: {} })?.reason);
    assert.ok(workerGuard({ name: 'github_get_issue', arguments: {} })?.reason, 'readOnly worker stays strict even under guarded profile');
    assert.ok(workerGuard({ name: 'bash', arguments: { command: 'rm -rf .' } })?.reason);
    assert.ok(workerGuard({ name: 'bash', arguments: { command: 'env touch /tmp/bypass' } })?.reason);
    assert.equal(workerGuard({ name: 'read_file', arguments: {} }), undefined);

    // Ephemeral workers (t2, t3, t4) are disposed EXACTLY ONCE
    assert.equal(createdAgents[1].getDisposeCount(), 1, 'ephemeral worker disposed exactly once');
    assert.equal(createdAgents[2].getDisposeCount(), 1, 'ephemeral worker disposed exactly once');
    assert.equal(createdAgents[3].getDisposeCount(), 1, 'ephemeral worker disposed exactly once');

    // Creation failure on one task MUST NOT reject the whole batch; sibling tasks still complete
    const partialFail = await pool.dispatch({
      maxConcurrency: 2,
      parentAgent: parent,
      tasks: [
        { id: 'bad', model: 'broken/fail-create', prompt: 'will fail create' },
        { id: 'good', role: 'executor', prompt: 'sibling succeeds' },
      ],
    });
    assert.equal(partialFail.ok, false);
    assert.equal(partialFail.failed, 1);
    assert.equal(partialFail.completed, 1);
    assert.match(partialFail.results[0].error, /simulated agent creation failure/);
    assert.equal(partialFail.results[1].ok, true);

    // Timed-out keepAlive worker passes structured AgentCancelCause & is EVICTED & disposed
    const hung = await pool.dispatch({
      parentAgent: parent,
      tasks: [{ id: 'hang', role: 'executor', workerId: 'hung-worker', keepAlive: true, timeoutMs: 60, graceMs: 30, prompt: '__HANG_FOREVER__' }],
    });
    assert.equal(hung.ok, false);
    assert.equal(hung.results[0].timedOut, true);
    assert.equal(hung.results[0].keptAlive, false);
    assert.deepEqual(workerCancelCauses[0], { kind: 'hook', reason: 'worker-timeout' });
    assert.equal((await pool.manage({ action: 'list' })).workers.some((w) => w.workerId === 'hung-worker'), false);

    // Reuse keepAlive workerId='auth-reader' -> same handle, returns only new turn's output
    const reuse = await pool.dispatch({
      parentAgent: parent,
      tasks: [{ id: 't5', workerId: 'auth-reader', prompt: 'follow-up on auth' }],
    });
    assert.equal(reuse.ok, true);
    assert.equal(reuse.results[0].reused, true);
    assert.match(reuse.results[0].output, /follow-up on auth/);

    // Lifecycle management: list -> cancel (object cause) -> dispose
    const listed = await pool.manage({ action: 'list' });
    assert.equal(listed.workers.length, 1);
    assert.equal(listed.workers[0].tasksCompleted, 2);

    await pool.manage({ action: 'cancel', workerId: 'auth-reader' });
    assert.deepEqual(workerCancelCauses[1], { kind: 'user' });

    const disposed = await pool.manage({ action: 'dispose', workerId: 'auth-reader' });
    assert.equal(disposed.ok, true);
    assert.equal((await pool.manage({ action: 'list' })).workers.length, 0);

    // Recursion depth cap blocks deep nesting
    const deepParent = makeAgent('deep-sub', { origin: 'subagent' });
    deepParent.session.header.delegationDepth = 2;
    const blocked = await pool.dispatch({
      parentAgent: deepParent,
      tasks: [{ prompt: 'nested' }],
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.results[0].error, /delegation depth limit/);

    // Verify workers never mutate provider/model/reasoningEffort inside agent/request
    assert.equal(createdAgents[0].agent.scopedEvents.get('agent/request'), undefined);
  });

  // 13. Strict DSH 0.2.2-rc.5 agent.model.select() + multi-listener + Planner burst cap + format v4
  await test('DSH 0.2.x strict invariant: multi-listener waterfall, Planner burst budget & format v4 sources', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-02x-'));
    const prevEnv = process.env.DSH_ORCHESTRATOR_STATE_FILE;
    process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpDir, 'state.json');
    try {
      const { apply } = await import('../index.js');
      const listeners = new Map();
      const registeredTools = new Map();
      const registeredGuards = [];
      const registeredSections = [];
      const disposers = [];
      const liveAgents = new Map();
      let downstreamRequestCalls = 0;

      const cfgValues = {
        enabled: true,
        profile: 'custom',
        executorProvider: 'zai-coding-cn',
        executorModel: 'glm-5.4',
        executorReasoningEffort: 'low',
        executorFallbacks: [],
        explorerProvider: 'penguin-go',
        explorerModel: 'deepseek-flash',
        explorerReasoningEffort: 'off',
        plannerReasoningEffort: 'auto-max',
        routeSubagents: true,
        overrideExplicitSubagentModel: false,
        triageMode: 'rules',
        planWritePolicy: 'guarded',
        planAllowedTools: [],
        workerMaxConcurrency: 3,
        workerIdleTtlMs: 600_000,
        maxDelegationDepth: 2,
        maxExecuteSteps: 2,
        maxConsecutiveErrors: 2,
        cacheReadDiscount: 0.1,
        cacheWriteMultiplier: 1.0,
        outputInputRatio: 4.0,
        cacheTtlMs: 300_000,
        minSwitchSavingsRatio: 0.1,
        allowSameModelEffortDowngrade: true,
        maxSwitchesPerTurn: 2,
        costRatioPlanner: 10,
        costRatioExecutor: 1,
        costRatioExplorer: 0.5,
      };
      const liveConfig = Object.fromEntries(
        Object.entries(cfgValues).map(([k, v]) => [k, { get: () => cfgValues[k], value: v }]),
      );

      function emitSync(event, ...args) {
        for (const fn of listeners.get(event) ?? []) fn(...args);
      }
      async function emitSerial(event, ...args) {
        for (const fn of listeners.get(event) ?? []) await fn(...args);
      }

      function makeDsh02Agent(id, { provider, model, reasoningEffort, origin, parentSession, agentPreset } = {}) {
        let currentSel = {
          provider,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        };
        const agent = {
          id,
          options: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}), ...(agentPreset ? { agentPreset } : {}) },
          session: {
            id,
            header: { origin, parentSession, agentPreset },
            deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: 'review codebase' }] }],
          },
          model: {
            current: () => ({ ...currentSel }),
            select(next) {
              currentSel = {
                provider: next.provider,
                model: next.model,
                ...(next.reasoningEffort ? { reasoningEffort: next.reasoningEffort } : {}),
              };
              emitSync('session/event', agent.session, { type: 'model/selection', data: { ...currentSel } });
            },
          },
          steered: [],
          steer(msg) { this.steered.push(msg); },
        };
        liveAgents.set(id, agent);
        return agent;
      }

      // Exact replica of DSH 0.2.2-rc.5 preStep() + multi-listener waterfall + prepareRequest() assertions
      async function runDsh02Step(agent, { turn, step, claimedMessage = null }) {
        if (claimedMessage) {
          emitSync('agent/inbox/claimed', { agent, message: claimedMessage, turn });
        }
        const fixedSelection = agent.model.current();
        const seedConfig = { ...fixedSelection };
        const reqHooks = listeners.get('agent/request') ?? [];
        const runChain = (idx) => (idx < reqHooks.length
          ? Promise.resolve(reqHooks[idx]({ agent, turn, step }, () => runChain(idx + 1)))
          : Promise.resolve(seedConfig));
        const proposedConfig = await runChain(0);

        if (proposedConfig.provider !== fixedSelection.provider || proposedConfig.model !== fixedSelection.model) {
          throw new Error(`agent "${agent.id}": agent/request proposed "${proposedConfig.provider}/${proposedConfig.model}" after step preparation fixed "${fixedSelection.provider}/${fixedSelection.model}"`);
        }
        if (proposedConfig.reasoningEffort !== fixedSelection.reasoningEffort) {
          throw new Error(`agent "${agent.id}": agent/request proposed reasoning effort "${proposedConfig.reasoningEffort ?? 'adapter default'}" after step preparation fixed "${fixedSelection.reasoningEffort ?? 'adapter default'}"`);
        }
        return proposedConfig;
      }

      const mainAgent = makeDsh02Agent('session-02x', { provider: 'tx', model: 'kimi-k3.1-pro' });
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
          if (deps.includes('tools')) {
            fn({
              tools: {
                register: (spec) => { registeredTools.set(spec.name, spec); return () => {}; },
                guard: (guardFn) => { registeredGuards.push(guardFn); return () => {}; },
              },
              systemPrompt: { section: (sec) => { registeredSections.push(sec); return () => {}; } },
              get: (k) => (k === 'agents' ? { currentInitiator: () => mainAgent, get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] } : undefined),
              effect: (eff) => { disposers.push(eff()); },
            });
          }
        },
        get(key) {
          if (key === 'agents') return { currentInitiator: () => mainAgent, get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] };
          if (key === 'llm') {
            return {
              resolveModelInfo: async (provider, model) => {
                if (provider === 'tx' && model === 'kimi-k3.1-pro') {
                  return { inputModalities: ['text'], context: { contextWindow: 128_000 }, reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } };
                }
                if (provider === 'zai-coding-cn' && model === 'glm-5.4') {
                  return { inputModalities: ['text'], context: { contextWindow: 128_000 }, reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } };
                }
                if (provider === 'penguin-go' && model === 'deepseek-flash') {
                  return { inputModalities: ['text'], context: { contextWindow: 128_000 } };
                }
                return { inputModalities: ['text'], context: { contextWindow: 128_000 } };
              },
            };
          }
          return undefined;
        },
        effect(eff) { disposers.push(eff()); },
      };

      apply(mockCtx, liveConfig);

      // Register a second agent/request listener to exercise multi-listener waterfall chaining
      mockCtx.on('agent/request', async (_payload, next) => {
        downstreamRequestCalls += 1;
        return next();
      });

      // 1. agent/created selects semantic planner effort ('auto-max' -> 'high' on kimi) BEFORE step 1
      await emitSerial('agent/created', { agent: mainAgent });
      const s1 = await runDsh02Step(mainAgent, {
        turn: 1,
        step: 1,
        claimedMessage: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '审查整个项目并重构路由' }] },
      });
      assert.equal(s1.provider, 'tx');
      assert.equal(s1.model, 'kimi-k3.1-pro');
      assert.equal(s1.reasoningEffort, 'high');
      assert.equal(downstreamRequestCalls, 1, 'multi-listener agent/request chain executed');

      // Monotonic ctx.tools.guard() is active in Plan phase (cannot be flipped by waterfall)
      assert.equal(registeredGuards.length, 1, 'Plan gate registered via monotonic tools.guard()');
      assert.ok(registeredGuards[0]({ name: 'write_file', agent: mainAgent, arguments: {} })?.reason);
      assert.ok(registeredGuards[0]({ name: 'bash', agent: mainAgent, arguments: { command: 'sort -o /tmp/x package.json' } })?.reason);
      assert.equal(registeredGuards[0]({ name: 'read_file', agent: mainAgent, arguments: {} }), undefined);

      // 2. Planner calls orchestrator_handoff_to_executor -> switches model BEFORE step 2
      const handoff = await registeredTools.get('orchestrator_handoff_to_executor').execute({
        plan: 'Refactor router cleanly',
        expectedSteps: 4,
        requireReview: false,
      });
      assert.equal(handoff.accepted, true);
      const s2 = await runDsh02Step(mainAgent, { turn: 1, step: 2 });
      assert.equal(s2.provider, 'zai-coding-cn');
      assert.equal(s2.model, 'glm-5.4');
      assert.equal(s2.reasoningEffort, 'low');
      emitSync('session/event', mainAgent.session, { type: 'step/end', data: { turn: 1, step: 2 } });

      // 3. Step 3 hits maxExecuteSteps (2) -> step/end escalates to Planner BEFORE step 4
      const s3 = await runDsh02Step(mainAgent, { turn: 1, step: 3 });
      assert.equal(s3.provider, 'zai-coding-cn');
      emitSync('session/event', mainAgent.session, { type: 'step/end', data: { turn: 1, step: 3 } });

      const s4 = await runDsh02Step(mainAgent, { turn: 1, step: 4 });
      assert.equal(s4.provider, 'tx');
      assert.equal(s4.model, 'kimi-k3.1-pro');
      assert.equal(s4.reasoningEffort, 'high');

      // 3b. Short review-heavy handoff triggers Cache Guard effort downgrade ('high' -> 'low')
      // AND unlocks write tools + prompt state, then turn-stopping steers format-v4 review!
      const guardedHandoff = await registeredTools.get('orchestrator_handoff_to_executor').execute({
        plan: 'Tiny 1-step check',
        expectedSteps: 1,
        requireReview: true,
      });
      assert.equal(guardedHandoff.accepted, true);
      assert.equal(guardedHandoff.phase, 'plan');
      assert.match(guardedHandoff.reason, /cache-guard:preserve-cache-low-effort/);
      assert.match(registeredSections[0].text({ agent: mainAgent }), /PLANNER BURST EXECUTION/);

      const s4b = await runDsh02Step(mainAgent, { turn: 1, step: 5 });
      assert.equal(s4b.provider, 'tx');
      assert.equal(s4b.model, 'kimi-k3.1-pro');
      assert.equal(s4b.reasoningEffort, 'low');
      assert.equal(registeredGuards[0]({ name: 'write_file', agent: mainAgent, arguments: {} }), undefined);
      emitSync('session/event', mainAgent.session, { type: 'step/end', data: { turn: 1, step: 5 } });

      // Format v4 check on agent/turn-stopping review steer
      emitSync('agent/turn-stopping', { agent: mainAgent, turn: 1 });
      assert.equal(mainAgent.steered.length, 1);
      const reviewSourceKind = mainAgent.steered[0]?.source?.kind;
      assert.ok(typeof reviewSourceKind === 'string' && reviewSourceKind.length > 0 && reviewSourceKind !== 'plugin');

      // 3c. Planner burst step budget: running maxExecuteSteps (2) inside burst revokes write permission & escalates
      const burstHandoff = await registeredTools.get('orchestrator_handoff_to_executor').execute({
        plan: 'Second burst check',
        expectedSteps: 1,
        requireReview: true,
      });
      assert.equal(burstHandoff.accepted, true);
      assert.equal(burstHandoff.phase, 'plan');
      await runDsh02Step(mainAgent, { turn: 1, step: 6 });
      emitSync('session/event', mainAgent.session, { type: 'step/end', data: { turn: 1, step: 6 } });
      await runDsh02Step(mainAgent, { turn: 1, step: 7 });
      emitSync('session/event', mainAgent.session, { type: 'step/end', data: { turn: 1, step: 7 } });
      const afterBurstCap = await runDsh02Step(mainAgent, { turn: 1, step: 8 });
      assert.equal(afterBurstCap.reasoningEffort, 'high', 'Planner effort restored after burst cap escalation');
      assert.ok(registeredGuards[0]({ name: 'write_file', agent: mainAgent, arguments: {} })?.reason, 'write permission revoked after burst cap');

      // 4. Native Explorer subagent created -> routed to penguin-go/deepseek-flash (effort omitted!) BEFORE step 1
      const subAgent = makeDsh02Agent('sub-02x', {
        provider: 'tx',
        model: 'kimi-k3.1-pro',
        origin: 'subagent',
        parentSession: 'session-02x',
        agentPreset: 'researcher',
      });
      await emitSerial('agent/created', { agent: subAgent });
      const subStep1 = await runDsh02Step(subAgent, { turn: 1, step: 1 });
      assert.equal(subStep1.provider, 'penguin-go');
      assert.equal(subStep1.model, 'deepseek-flash');
      assert.equal(subStep1.reasoningEffort, undefined);

      // 5. User manually changes model in Desktop UI -> baselineTarget updates and next turn respects it
      mainAgent.model.select({ provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'medium' });
      const s5 = await runDsh02Step(mainAgent, {
        turn: 2,
        step: 1,
        claimedMessage: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '再设计一个新模块' }] },
      });
      assert.equal(s5.provider, 'deepseek-official');
      assert.equal(s5.model, 'deepseek-v4-pro');

      for (const d of disposers) if (typeof d === 'function') d();
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 14. DSH 0.2.x executorFallbacks cancel+followup & llm-retry chaining (replicates dsh-agent-loop lines 573-677 & 942-952)
  await test('DSH 0.2.x executorFallbacks: llm-retry first, then cancel(keepInbox)+followup wakes new fallback turn', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-fb-'));
    const prevEnv = process.env.DSH_ORCHESTRATOR_STATE_FILE;
    process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpDir, 'state.json');
    try {
      const { apply } = await import('../index.js');
      const listeners = new Map();
      const registeredTools = new Map();
      const disposers = [];
      const liveAgents = new Map();

      const cfgValues = {
        enabled: true,
        profile: 'custom',
        executorProvider: 'fast',
        executorModel: 'flash',
        executorReasoningEffort: 'low',
        executorFallbacks: ['backup/mini@auto-low'],
        explorerProvider: '',
        explorerModel: '',
        explorerReasoningEffort: 'off',
        plannerReasoningEffort: '',
        routeSubagents: true,
        overrideExplicitSubagentModel: false,
        triageMode: 'rules',
        planWritePolicy: 'strict',
        planAllowedTools: [],
        workerMaxConcurrency: 3,
        workerIdleTtlMs: 600_000,
        maxDelegationDepth: 2,
        maxExecuteSteps: 10,
        maxConsecutiveErrors: 3,
        cacheReadDiscount: 0.1,
        cacheWriteMultiplier: 1.0,
        outputInputRatio: 4.0,
        cacheTtlMs: 300_000,
        minSwitchSavingsRatio: 0.01,
        allowSameModelEffortDowngrade: false,
        maxSwitchesPerTurn: 3,
        costRatioPlanner: 10,
        costRatioExecutor: 1,
        costRatioExplorer: 0.5,
      };
      const liveConfig = Object.fromEntries(
        Object.entries(cfgValues).map(([k, v]) => [k, { get: () => cfgValues[k], value: v }]),
      );

      function dispatchWaterfall(event, payload, fallbackFn) {
        const list = listeners.get(event) ?? [];
        const runAt = (i) => (i < list.length
          ? Promise.resolve(list[i](payload, () => runAt(i + 1)))
          : Promise.resolve(fallbackFn ? fallbackFn() : undefined));
        return runAt(0);
      }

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
          if (deps.includes('tools')) {
            fn({
              tools: { register: (s) => { registeredTools.set(s.name, s); return () => {}; }, guard: () => () => {} },
              systemPrompt: { section: () => () => {} },
              get: (k) => (k === 'agents' ? { currentInitiator: () => liveAgents.get('fb-agent'), get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] } : undefined),
              effect: (eff) => disposers.push(eff()),
            });
          }
        },
        get(key) {
          if (key === 'agents') return { currentInitiator: () => liveAgents.get('fb-agent'), get: (id) => liveAgents.get(id), list: () => [...liveAgents.values()] };
          if (key === 'llm') {
            return {
              resolveModelInfo: async (_p, m) => (m === 'mini'
                ? { inputModalities: ['text'], context: { contextWindow: 128_000 }, reasoning: { efforts: [{ id: 'minimal' }, { id: 'high' }] } }
                : { inputModalities: ['text'], context: { contextWindow: 128_000 }, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
            };
          }
          return undefined;
        },
        effect(eff) { disposers.push(eff()); },
      };

      apply(mockCtx, liveConfig);

      // Register simulated downstream `@deepseek-ai/dsh-llm-retry` (retries same model ONCE)
      let llmRetryRemaining = 1;
      mockCtx.on('agent/request-error', (_payload, next) => {
        if (llmRetryRemaining > 0) {
          llmRetryRemaining -= 1;
          return { kind: 'retry' };
        }
        return next();
      });

      // Minimal faithful replica of DSH ReactLoopAgent cancel/followup/wakeDriver/kick (lines 573-677 & 942-952)
      const observedAttempts = [];
      const recordedCancelCauses = [];
      const recordedFollowups = [];
      let simulateOutcome = async (sel) => ({ ok: true, sel });

      function createLoopAgent(id) {
        let sel = { provider: 'main', model: 'pro-model', reasoningEffort: 'high' };
        const queueNextTurn = [];
        let phase = { kind: 'idle', turn: 0, abort: null, wakeRequested: false };
        let activityDone = Promise.resolve();

        const agent = {
          id,
          options: { ...sel },
          session: { id, header: {}, deriveMessages: () => [] },
          model: {
            current: () => ({ ...sel }),
            select(next) {
              sel = {
                provider: next.provider,
                model: next.model,
                ...(next.reasoningEffort ? { reasoningEffort: next.reasoningEffort } : {}),
              };
            },
          },
          cancel(cause) {
            recordedCancelCauses.push(cause);
            assert.ok(typeof cause === 'object' && cause.kind === 'hook', 'AgentCancelCause must be valid union object');
            if (phase.kind !== 'idle') phase.abort.abort(cause);
          },
          followup(msg) {
            recordedFollowups.push(msg);
            const wakeAfterAbort = phase.kind !== 'idle' && phase.abort.signal.aborted;
            queueNextTurn.push(msg);
            if (phase.kind === 'idle') {
              wakeDriver();
            } else if (wakeAfterAbort && phase.abort.signal.reason?.kind !== 'disposed') {
              phase.wakeRequested = true;
            }
          },
          async whenIdle() {
            let cur;
            do {
              cur = activityDone;
              await cur;
            } while (cur !== activityDone);
          },
        };

        async function kick() {
          try {
            while (queueNextTurn.length > 0) {
              const signal = phase.abort.signal;
              phase.turn += 1;
              const turn = phase.turn;
              let claimed = queueNextTurn.shift();
              let step = 0;
              while (true) {
                step += 1;
                signal.throwIfAborted();
                if (step === 1 && claimed) {
                  for (const fn of listeners.get('agent/inbox/claimed') ?? []) {
                    fn({ agent, message: claimed, turn });
                  }
                }
                const fixedSelection = agent.model.current();
                while (true) {
                  signal.throwIfAborted();
                  await dispatchWaterfall('agent/request', { agent, turn, step }, () => ({ ...fixedSelection }));
                  observedAttempts.push({ turn, step, ...fixedSelection });
                  const res = await simulateOutcome(fixedSelection, { turn, step });
                  if (res.handoff) {
                    await registeredTools.get('orchestrator_handoff_to_executor').execute(res.handoff);
                  }
                  if (res.continueStep) break;
                  if (res.ok) break;
                  const action = await dispatchWaterfall('agent/request-error', {
                    agent, turn, step, provider: fixedSelection.provider, failure: { code: res.code },
                  }, () => undefined);
                  signal.throwIfAborted();
                  if (action?.kind !== 'retry') throw new Error(res.code);
                }
                if (!loopContinue) break;
                loopContinue = false;
              }
            }
          } catch (err) {
            if (!phase.abort?.signal.aborted) throw err;
          } finally {
            const shouldRewake = phase.wakeRequested && queueNextTurn.length > 0;
            phase = { kind: 'idle', turn: phase.turn, abort: null, wakeRequested: false };
            if (shouldRewake) wakeDriver();
          }
        }

        function wakeDriver() {
          phase = { kind: 'running', turn: phase.turn, abort: new AbortController(), wakeRequested: false };
          let resolveDriver;
          activityDone = new Promise((r) => { resolveDriver = r; });
          kick().finally(resolveDriver);
        }

        liveAgents.set(id, agent);
        return agent;
      }

      let loopContinue = false;
      const loopAgent = createLoopAgent('fb-agent');
      await (listeners.get('agent/created')?.[0]?.({ agent: loopAgent }));

      // Turn 1: Step 1 runs on Planner & calls handoff -> Step 2 runs on fast/flash ->
      // Attempt 1 on fast/flash hits RATE_LIMIT -> llm-retry retries SAME model (Attempt 2) ->
      // Attempt 2 hits RATE_LIMIT -> llm-retry exhausted -> orchestrator switches to backup/mini@minimal,
      // cancels turn cleanly & followups -> Turn 2 claims fallback message and succeeds on backup/mini!
      simulateOutcome = async (sel, { turn, step }) => {
        if (turn === 1 && step === 1) {
          loopContinue = true;
          return { continueStep: true, handoff: { plan: 'Run step', expectedSteps: 4 } };
        }
        if (sel.provider === 'fast') return { ok: false, code: 'RATE_LIMIT' };
        return { ok: true };
      };

      loopAgent.followup({ id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'do refactor' }] });
      await loopAgent.whenIdle();

      assert.equal(observedAttempts.length, 4);
      assert.equal(observedAttempts[0].provider, 'main', 'step 1 plans on Planner');
      assert.equal(observedAttempts[1].provider, 'fast', 'step 2 runs on Executor');
      assert.equal(observedAttempts[2].provider, 'fast', 'llm-retry retries same Executor model first');
      assert.equal(observedAttempts[3].provider, 'backup', 'after llm-retry exhausts, new turn uses fallback backup/mini');
      assert.equal(observedAttempts[3].model, 'mini');
      assert.equal(observedAttempts[3].reasoningEffort, 'minimal', 'auto-low on mini coerced to minimal');
      assert.deepEqual(recordedCancelCauses, [{ kind: 'hook', reason: 'orchestrator-fallback' }]);
      assert.equal(recordedFollowups[1]?.source?.kind, 'orchestrator');
      assert.match(recordedFollowups[1]?.content?.[0]?.text, /\[orchestrator:fallback\]/);

      // Now test exhaustion escalation back to Planner when backup/mini ALSO fails RATE_LIMIT
      llmRetryRemaining = 0;
      simulateOutcome = async (sel) => (sel.provider === 'main' ? { ok: true } : { ok: false, code: 'RATE_LIMIT' });
      loopAgent.followup({ id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] });
      // Ensure active session stays on Execute for warm continuation, or run a fresh handoff first
      await registeredTools.get('orchestrator_handoff_to_executor').execute({ plan: 'Exhaustion test', expectedSteps: 4 });
      await loopAgent.whenIdle();
      // u2 ran on Plan because warm usage wasn't recorded; explicitly test handoff -> fast/backup both fail -> escalates to main
      observedAttempts.length = 0;
      simulateOutcome = async (sel, { step }) => {
        if (sel.provider === 'main' && step === 1 && observedAttempts.filter((a) => a.provider === 'fast').length === 0) {
          loopContinue = true;
          return { continueStep: true, handoff: { plan: 'Exhaust test', expectedSteps: 4 } };
        }
        return sel.provider === 'main' ? { ok: true } : { ok: false, code: 'RATE_LIMIT' };
      };
      loopAgent.followup({ id: 'u3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'exhaust fallbacks' }] });
      await loopAgent.whenIdle();
      const last = observedAttempts[observedAttempts.length - 1];
      assert.equal(observedAttempts.some((a) => a.provider === 'fast'), true);
      assert.equal(observedAttempts.some((a) => a.provider === 'backup'), true);
      assert.equal(last.provider, 'main', 'exhausting fallbacks escalates back to Planner and completes');
      assert.equal(last.model, 'pro-model');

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
