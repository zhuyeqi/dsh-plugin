/**
 * Automated unit + mock-DSH 0.2.x + real SessionStore integration tests for dsh-orchestrator (v0.7.0).
 * Run: node test/run-tests.mjs
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { createOrchestratorState, resolveEffectiveRules } from '../state.js';
import { createStatePersistence } from '../persistence.js';
import {
  createRouter,
  coerceReasoningEffort,
  inspectSessionContext,
} from '../router.js';
import {
  createAdviseController,
  isHumanDecisionResult,
  isToolResultError,
} from '../advise.js';
import {
  ADVISOR_SYSTEM_PROMPT,
  CONSULT_TOOL_NAME,
  buildConsultTranscript,
  createConsultTool,
} from '../consult.js';
import { mountOrchestratorRoutes } from '../routes.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function makeRules(overrides = {}) {
  return resolveEffectiveRules({
    enabled: true,
    adviseEnabled: true,
    plannerProvider: '',
    plannerModel: '',
    plannerReasoningEffort: '',
    executorProvider: 'fast',
    executorModel: 'flash',
    executorReasoningEffort: 'auto-low',
    explorerProvider: 'tiny',
    explorerModel: 'nano',
    explorerReasoningEffort: 'off',
    routeSubagents: true,
    ...overrides,
  });
}

/**
 * Routes DSH's live `subagentModelSelection` Host setting authorizes for explicit child
 * selection. A scenario given this list behaves like a setting whose allowlist covers every
 * tier the fixtures configure. Omitting it models the setting switched off: explicit selection
 * is limited to the parent route, which is DSH's `assertAllowedModelSelection` fallback.
 */
const TEST_ALLOWED_ROUTES = [
  { provider: 'tiny', model: 'nano' },
  { provider: 'fast', model: 'flash' },
  { provider: 'tx', model: 'kimi-k3.1-pro' },
  { provider: 'tx', model: 'deepseek-v4.1-flash' },
  { provider: 'zai-coding-cn', model: 'glm-5.4' },
  { provider: 'zai', model: 'glm-5.3-flash' },
  { provider: 'zai', model: 'claude-opus-4-6' },
  { provider: 'zai', model: 'custom' },
  { provider: 'anthropic', model: 'claude-opus-4-6' },
  { provider: 'strong', model: 'opus' },
  { provider: 'strong', model: 'sonnet' },
  { provider: 'other', model: 'model' },
];
const allowAllRoutes = () => TEST_ALLOWED_ROUTES;

/**
 * Live `subagentModelSelection` Host setting stub. The plugin samples `allowedRoutes()` on
 * every read, so a scenario may switch routes between reads to model a live settings edit;
 * routes `undefined` models the setting switched off.
 */
const modelSelectionStub = { routes: undefined };
const setModelSelectionRoutes = (routes) => {
  modelSelectionStub.routes = Array.isArray(routes) ? routes : undefined;
};
const subagentModelSelectionService = () => ({
  allowedRoutes: () => (Array.isArray(modelSelectionStub.routes)
    ? modelSelectionStub.routes.map((route) => ({ ...route }))
    : undefined),
});

/** Let deferred `session/event` transitions (queueMicrotask) run. */
const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

function makeDsh02Agent(id, opts = {}) {
  let selection = {
    provider: opts.provider ?? 'tx',
    model: opts.model ?? 'kimi-k3.1-pro',
    ...(opts.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
  };
  const messages = opts.messages ?? [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }];
  const toolMap = opts.tools ?? {};
  // Allowlist the live `subagentModelSelection` Host setting authorizes; absent means the
  // setting is off, which limits explicit child selection to the parent route.
  if (opts.allowedModels !== undefined) setModelSelectionRoutes(opts.allowedModels);
  const sessionEvents = [];
  sessionEvents.push({ seq: sessionEvents.length, type: 'agent-preset/selected', data: { agentPreset: opts.agentPreset ?? 'standard' } });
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
    ctx: {
      tools: {
        get(name) {
          return toolMap[name];
        },
      },
    },
    session: {
      id,
      header: {
        origin: opts.origin,
        parentSession: opts.parentSession,
        agentPreset: opts.agentPreset,
      },
      deriveMessages: () => messages,
      ownEvents: () => sessionEvents,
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

  // 1. 18-field resolveEffectiveRules (migrates legacy defaultMode & ignores deleted fields) + coerceReasoningEffort
  await test('18-field resolveEffectiveRules & coerceReasoningEffort', () => {
    const rules = resolveEffectiveRules({
      // legacy deleted fields should be safely ignored
      circuitBreaker: true,
      adaptiveEffort: true,
      executorFallbacks: ['backup/mini@low'],
      maxExecuteSteps: 10,
      maxConsecutiveErrors: 2,
      maxAdvisePerTurn: 99,
      overrideExplicitSubagentModel: true,
      adviseEnabled: true,
      executorProvider: 'zai-coding-cn',
      executorModel: 'glm-5.4',
    });
    assert.equal(Object.keys(rules).length, 18);
    assert.equal(rules.enabled, true);
    assert.equal(rules.adviseEnabled, true);
    assert.equal(rules.executorReasoningEffort, 'auto-low');
    assert.equal(rules.explorerReasoningEffort, 'off');
    assert.equal(rules.routeSubagents, true);
    assert.equal(rules.periodicReviewSteps, 0);
    assert.equal(rules.advisorMaxCallsPerSession, 0);
    assert.equal(rules.advisorBudgetTokens, 0);
    assert.equal(rules.advisorConsultTool, true);
    assert.equal(rules.advisorConsultMaxTokens, 4096);
    assert.equal(rules.advisorConsultContextTokens, 60_000);
    assert.equal('overrideExplicitSubagentModel' in rules, false);

    // Legacy defaultMode migration when adviseEnabled is unset
    assert.equal(resolveEffectiveRules({ defaultMode: 'plan-executor' }).adviseEnabled, false);
    assert.equal(resolveEffectiveRules({ defaultMode: 'advise-executor' }).adviseEnabled, true);
    assert.equal(resolveEffectiveRules({}).adviseEnabled, true);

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
  });

  // 2. Persistence v5 round-trip & v1–v4 -> v5 hydration migration
  await test('Persistence v5 round-trip & v1–v4 -> v5 migration', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-persist-'));
    const filePath = join(tmpDir, 'state.json');
    try {
      writeFileSync(filePath, JSON.stringify({
        schemaVersion: 4,
        activeMainSessionId: 'legacy-1',
        modelHealth: { 'fast/flash': { openUntil: 9999999, consecutiveFailures: 3 } },
        sessions: [
          {
            sessionId: 'legacy-1',
            modeOverride: 'plan-executor',
            nativePlanActive: false,
            phase: 'escalated',
            locked: false,
            baselineTarget: { provider: 'tx', model: 'kimi-k3.1-pro' },
            activeTarget: { provider: 'tx', model: 'kimi-k3.1-pro', role: 'planner' },
          },
          {
            sessionId: 'legacy-advise',
            modeOverride: 'advise-executor',
            nativePlanActive: false,
            phase: 'execute',
            locked: false,
          },
          {
            sessionId: 'dirty-exec',
            nativePlanActive: false,
            phase: 'execute',
            locked: false,
            baselineTarget: { provider: 'tx', model: 'kimi-k3.1-pro' },
            activeTarget: { provider: 'tx', model: 'kimi-k3.1-pro', role: 'planner' },
          },
          {
            sessionId: 'stale-plan',
            nativePlanActive: false,
            phase: 'plan',
            locked: false,
          },
        ],
      }));

      const persistence = createStatePersistence({ filePath });
      const loaded = persistence.loadSync();
      assert.ok(loaded, 'v4 snapshot loads cleanly');
      const state = createOrchestratorState({ initialSnapshot: loaded });
      assert.equal(state.getSession('legacy-1').phase, 'idle');
      assert.equal(state.getSession('legacy-1').adviseOverride, false);
      assert.equal(state.getSession('legacy-advise').adviseOverride, true);
      assert.equal(state.getSession('dirty-exec').phase, 'idle');
      assert.equal(state.getSession('stale-plan').phase, 'idle');

      // Persist v5 and ensure modelHealth & modeOverride are stripped
      state.setSessionAdvise('legacy-1', true);
      persistence.flushSync(() => state.serialize());
      const written = JSON.parse(readFileSync(filePath, 'utf8'));
      assert.equal(written.schemaVersion, 5);
      assert.equal('modelHealth' in written, false);

      const reloaded = createOrchestratorState({ initialSnapshot: persistence.loadSync() });
      assert.equal(reloaded.getSession('legacy-1').adviseOverride, true);
      assert.equal(reloaded.isAdviseEnabled('legacy-1', makeRules({ adviseEnabled: false })), true);

      // `session/flush` fires often: an unchanged snapshot must not rewrite the file, while a
      // later change still lands.
      const dedupePath = join(tmpDir, 'dedupe.json');
      const dedupeState = createOrchestratorState();
      dedupeState.getOrCreateSession('dedupe-1', { origin: 'user' });
      const dedupe = createStatePersistence({ filePath: dedupePath });
      dedupe.flushSync(() => dedupeState.serialize());
      assert.equal(dedupe.writeCount, 1);
      dedupe.flushSync(() => dedupeState.serialize());
      assert.equal(dedupe.writeCount, 1, 'identical snapshot is not rewritten');
      dedupeState.setSessionLock('dedupe-1', true);
      dedupe.flushSync(() => dedupeState.serialize());
      assert.equal(dedupe.writeCount, 2, 'a changed snapshot is persisted');
      assert.equal(JSON.parse(readFileSync(dedupePath, 'utf8')).sessions[0].locked, true);

      // Unserializable snapshot must not match initial `lastWrittenState = null` and silently skip.
      const warnings = [];
      const broken = createStatePersistence({
        filePath: join(tmpDir, 'broken.json'),
        logger: { warn: (msg) => warnings.push(msg) },
      });
      const circular = {};
      circular.self = circular;
      broken.flushSync(() => circular);
      assert.equal(broken.writeCount, 0);
      assert.equal(warnings.length, 1, 'serialization error is logged instead of silently skipped');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 3. Unified `/plan` lifecycle: Strong in /plan, Executor outside /plan across follow-ups
  await test('Unified /plan lifecycle: Strong in /plan, Executor outside /plan across follow-ups', async () => {
    const state = createOrchestratorState();
    const rules = makeRules({
      adviseEnabled: false,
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
    const advise = createAdviseController({ state, getRules: () => rules, getSubagentAllowedRoutes: allowAllRoutes });

    const agent = makeDsh02Agent('s-opusplan', { provider: 'tx', model: 'kimi-k3.1-pro' });
    await router.warmConfiguredModels(rules, [agent]);

    // Session starts outside `/plan`: aligns with Executor while preserving baselineTarget as Strong
    router.reconcileMainAgent({ agent, nativePlanActive: false, reason: 'created:execute' });
    assert.deepEqual(state.getSession('s-opusplan').baselineTarget, { provider: 'tx', model: 'kimi-k3.1-pro' });
    assert.equal(agent.model.current().provider, 'zai-coding-cn');
    assert.equal(agent.model.current().model, 'glm-5.4');
    assert.equal(agent.model.current().reasoningEffort, 'high');
    assert.equal(state.getSession('s-opusplan').phase, 'execute');
    assert.equal(advise.shouldEnableAdvise(agent), false);

    // Enter `/plan` -> switches to Strong (`auto-high`)
    router.onEnterNativePlan({ agent, reason: 'native-plan:enter' });
    assert.equal(agent.model.current().provider, 'tx');
    assert.equal(agent.model.current().model, 'kimi-k3.1-pro');
    assert.equal(agent.model.current().reasoningEffort, 'high');
    assert.equal(state.getSession('s-opusplan').phase, 'plan');

    // Approve exit -> switches to Executor
    router.onStepEndSync({ agent, nextNativePlanActive: false });
    assert.equal(agent.model.current().provider, 'zai-coding-cn');
    assert.equal(agent.model.current().model, 'glm-5.4');
    assert.equal(state.getSession('s-opusplan').phase, 'execute');

    // Follow-up user turn outside `/plan` MUST stay on Executor (never auto-enter `/plan` or jump back to Strong)
    router.onNewUserTurnSync({ agent, nativePlanActive: false });
    assert.equal(agent.model.current().provider, 'zai-coding-cn');
    assert.equal(agent.model.current().model, 'glm-5.4');
    assert.equal(state.getSession('s-opusplan').phase, 'execute');
    assert.equal(state.getSession('s-opusplan').nativePlanActive, false);
    assert.equal(advise.shouldEnableAdvise(agent), false);

    // Explicit `plannerProvider/plannerModel` overrides baselineTarget for Strong phase
    const explicitRules = makeRules({
      adviseEnabled: false,
      plannerProvider: 'anthropic',
      plannerModel: 'claude-opus-4-6',
      plannerReasoningEffort: 'auto-max',
      executorProvider: 'fast',
      executorModel: 'flash',
    });
    const state2 = createOrchestratorState();
    const router2 = createRouter({
      state: state2,
      getRules: () => explicitRules,
      resolveModelInfo: async () => ({
        inputModalities: ['text'],
        context: { contextWindow: 128_000 },
        reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
      }),
    });
    const weakStartAgent = makeDsh02Agent('s-weak-start', { provider: 'fast', model: 'flash' });
    await router2.warmConfiguredModels(explicitRules, [weakStartAgent]);
    router2.onEnterNativePlan({ agent: weakStartAgent });
    assert.equal(weakStartAgent.model.current().provider, 'anthropic');
    assert.equal(weakStartAgent.model.current().model, 'claude-opus-4-6');
    assert.equal(weakStartAgent.model.current().reasoningEffort, 'max');
  });

  // 4. Prompt-guided 3-tier subagent selection + advisor guidance + DSH allowlist filtering
  await test('Prompt-guided 3-tier subagent selection, advisor escalation & DSH allowlist filtering', async () => {
    const state = createOrchestratorState();
    const rules = makeRules({
      adviseEnabled: true,
      routeSubagents: true,
      executorProvider: 'fast',
      executorModel: 'flash',
      executorReasoningEffort: 'low',
      explorerProvider: 'tiny',
      explorerModel: 'nano',
      explorerReasoningEffort: 'off',
    });
    const router = createRouter({
      state,
      getRules: () => rules,
      resolveModelInfo: async (_p, m) => {
        if (m === 'nano') return { inputModalities: ['text'], context: { contextWindow: 32_000 }, reasoning: { efforts: [{ id: 'off' }, { id: 'low' }] } };
        return {
          inputModalities: ['text'],
          context: { contextWindow: 128_000 },
          reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
        };
      },
    });
    const advise = createAdviseController({
      state,
      getRules: () => rules,
      getSubagentAllowedRoutes: allowAllRoutes,
      resolveConcreteEffort: router.resolveConcreteEffort,
    });

    // No `subagent` tool visible -> renders empty string (no custom advise tool or stale prompt)
    const noSubAgent = makeDsh02Agent('s-no-sub', { provider: 'tx', model: 'kimi-k3.1-pro' });
    await router.warmConfiguredModels(rules, [noSubAgent]);
    router.reconcileMainAgent({ agent: noSubAgent, nativePlanActive: false, reason: 'created:execute' });
    assert.equal(advise.shouldEnableAdvise(noSubAgent), true);
    assert.equal(advise.renderSection(noSubAgent), '');

    // With explicit-model `subagent` -> renders both 3-tier routing table (with concrete efforts) and advisor escalation
    const withExplicit = makeDsh02Agent('s-explicit', {
      provider: 'tx',
      model: 'kimi-k3.1-pro',
      tools: {
        subagent: {
          parameters: {
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
              reasoning_effort: { type: 'string' },
            },
          },
        },
      },
    });
    router.reconcileMainAgent({ agent: withExplicit, nativePlanActive: false, reason: 'created:execute' });
    const execPrompt = advise.renderSection(withExplicit);
    assert.match(execPrompt, /\[Orchestrator · Subagent Model Selection\]/);
    assert.match(execPrompt, /provider: "tiny"`, `model: "nano"`, `reasoning_effort: "off"/);
    assert.match(execPrompt, /provider: "tx"`, `model: "kimi-k3\.1-pro"`, `reasoning_effort: "high"/);
    assert.match(execPrompt, /omit `provider`\/`model` to inherit your current model \(fast\/flash\)/);
    assert.match(execPrompt, /\[Orchestrator · Senior Advisor Escalation\]/);

    // Entering `/plan` hides Senior Advisor Escalation (Strong must not see Executor prompt),
    // while keeping Subagent Model Selection so Strong can still delegate cheap Explorer searches!
    router.onEnterNativePlan({ agent: withExplicit });
    assert.equal(advise.shouldEnableAdvise(withExplicit), false);
    const planPrompt = advise.renderSection(withExplicit);
    assert.doesNotMatch(planPrompt, /Senior Advisor Escalation/);
    assert.match(planPrompt, /\[Orchestrator · Subagent Model Selection\]/);
    assert.match(planPrompt, /provider: "tiny"`, `model: "nano"`, `reasoning_effort: "off"/);

    // Exiting `/plan` restores advisor escalation; session-level toggle off hides advisor escalation only
    router.onExitNativePlan({ agent: withExplicit });
    assert.equal(advise.shouldEnableAdvise(withExplicit), true);
    state.setSessionAdvise('s-explicit', false);
    assert.equal(advise.shouldEnableAdvise(withExplicit), false);
    const adviseOffPrompt = advise.renderSection(withExplicit);
    assert.doesNotMatch(adviseOffPrompt, /Senior Advisor Escalation/);
    assert.match(adviseOffPrompt, /Subagent Model Selection/);

    // DSH subagentModelSelection allowlist filtering:
    // 1. When allowlist is disabled (returns undefined), cross-model routing & advise guidance are suppressed
    state.setSessionAdvise('s-explicit', true);
    const blockedAdvise = createAdviseController({
      state,
      getRules: () => rules,
      getSubagentAllowedRoutes: () => undefined,
      resolveConcreteEffort: router.resolveConcreteEffort,
    });
    assert.equal(blockedAdvise.renderSection(withExplicit), '');

    // 2. When allowlist permits only Explorer, Explorer appears in routing table while Strong is hidden
    const partialAdvise = createAdviseController({
      state,
      getRules: () => rules,
      getSubagentAllowedRoutes: () => [{ provider: 'tiny', model: 'nano' }],
      resolveConcreteEffort: router.resolveConcreteEffort,
    });
    const partialPrompt = partialAdvise.renderSection(withExplicit);
    assert.match(partialPrompt, /provider: "tiny"`, `model: "nano"/);
    assert.doesNotMatch(partialPrompt, /kimi-k3\.1-pro/);
    assert.doesNotMatch(partialPrompt, /Senior Advisor Escalation/);

    // Negative: when Strong and Executor resolve to the exact same model + effort, hide advisor guidance
    const sameModelRules = makeRules({
      adviseEnabled: true,
      routeSubagents: false,
      plannerProvider: 'fast',
      plannerModel: 'flash',
      plannerReasoningEffort: 'low',
      executorProvider: 'fast',
      executorModel: 'flash',
      executorReasoningEffort: 'low',
    });
    const sameState = createOrchestratorState();
    const sameRouter = createRouter({ state: sameState, getRules: () => sameModelRules });
    const sameAdvise = createAdviseController({
      state: sameState,
      getRules: () => sameModelRules,
      getSubagentAllowedRoutes: allowAllRoutes,
    });
    const sameAgent = makeDsh02Agent('s-same', {
      provider: 'fast',
      model: 'flash',
      tools: { subagent: { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } } },
    });
    sameRouter.reconcileMainAgent({ agent: sameAgent, nativePlanActive: false });
    assert.equal(sameAdvise.shouldEnableAdvise(sameAgent), false);
    assert.equal(sameAdvise.renderSection(sameAgent), '');
  });

  // 5. Consecutive tool error gentle reminder (`tools/post-execute`) -> subagent only + negative regressions
  await test('Consecutive tool error <system-reminder> nudge -> subagent only & negatives', async () => {
    const state = createOrchestratorState();
    const rules = makeRules({
      adviseEnabled: true,
      executorProvider: 'fast',
      executorModel: 'flash',
    });
    const router = createRouter({ state, getRules: () => rules });
    const advise = createAdviseController({ state, getRules: () => rules, getSubagentAllowedRoutes: allowAllRoutes });
    const agent = makeDsh02Agent('s-nudge', {
      provider: 'tx',
      model: 'kimi-k3.1-pro',
      tools: {
        subagent: {
          parameters: {
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
            },
          },
        },
      },
    });
    router.reconcileMainAgent({ agent, nativePlanActive: false });

    const passNext = () => Promise.resolve({ kind: 'accept' });

    // Human decisions (ApprovalError / AbortError / FS_SANDBOX_DENIED) must NEVER count as model errors
    assert.equal(isHumanDecisionResult({ error: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' } }), true);
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' } }), false);
    assert.equal(isToolResultError({ message: { isError: true }, error: { name: 'AbortError', code: 'TOOL_ABORTED' } }), false);
    assert.equal(isToolResultError({ message: { isError: true }, error: { code: 'FS_SANDBOX_DENIED' } }), false);
    for (const code of ['ASK_CANCELLED', 'ASK_TIMED_OUT', 'MOD_DENIED', 'APP_ACCESS_DENIED']) {
      assert.equal(isHumanDecisionResult({ error: { info: { name: 'UserQuestionError', code } } }), true, code);
    }
    assert.equal(isHumanDecisionResult({ error: { info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } } }), false);

    const approvalErr = await advise.onPostExecute(
      { name: 'bash', agent },
      { isError: true, error: { message: 'denied', info: { name: 'ApprovalError', code: 'APPROVAL_REJECTED' } } },
      passNext,
    );
    assert.equal(approvalErr.additionalContexts, undefined);
    const approvalErr2 = await advise.onPostExecute(
      { name: 'bash', agent },
      { isError: true, error: { message: 'sandbox', info: { name: 'FsError', code: 'FS_SANDBOX_DENIED' } } },
      passNext,
    );
    assert.equal(approvalErr2.additionalContexts, undefined);
    assert.equal(state.getSession('s-nudge').consecutiveToolErrors, 0);

    // 1st real tool error -> no nudge yet
    const err1 = await advise.onPostExecute(
      { name: 'bash', agent },
      { isError: true, error: { message: 'exit 1' } },
      passNext,
    );
    assert.equal(err1.additionalContexts, undefined);
    assert.equal(state.getSession('s-nudge').consecutiveToolErrors, 1);

    // 2nd consecutive real tool error -> injects single `<system-reminder>` guiding to `subagent`
    const err2 = await advise.onPostExecute(
      { name: 'edit_file', agent },
      { isError: true, error: { message: 'target not found' } },
      passNext,
    );
    assert.equal(err2.additionalContexts.length, 1);
    assert.equal(err2.additionalContexts[0].source.kind, 'orchestrator');
    assert.equal(err2.additionalContexts[0].source.form, 'notice');
    assert.match(err2.additionalContexts[0].content[0].text, /<system-reminder>.*`subagent`.*kimi-k3\.1-pro/s);

    // 3rd consecutive error in the same streak does NOT spam another reminder
    const err3 = await advise.onPostExecute(
      { name: 'edit_file', agent },
      { isError: true, error: { message: 'still failing' } },
      passNext,
    );
    assert.equal(err3.additionalContexts, undefined);

    // Successful `subagent` call resets error streak
    await advise.onPostExecute({ name: 'subagent', agent }, { isError: false, value: 'ok' }, passNext);
    assert.equal(state.getSession('s-nudge').consecutiveToolErrors, 0);

    // Negative: no `subagent` tool visible -> never injects nudge
    const noSubAgent = makeDsh02Agent('s-nudge-nosub', { provider: 'tx', model: 'kimi-k3.1-pro' });
    router.reconcileMainAgent({ agent: noSubAgent, nativePlanActive: false });
    await advise.onPostExecute({ name: 'bash', agent: noSubAgent }, { isError: true, error: { message: 'e1' } }, passNext);
    const noSubErr2 = await advise.onPostExecute({ name: 'bash', agent: noSubAgent }, { isError: true, error: { message: 'e2' } }, passNext);
    assert.equal(noSubErr2.additionalContexts, undefined);

    // Negative: disabling advise on session NEVER injects reminders
    state.setSessionAdvise('s-nudge', false);
    await advise.onPostExecute({ name: 'bash', agent }, { isError: true, error: { message: 'e1' } }, passNext);
    const disabledErr2 = await advise.onPostExecute({ name: 'bash', agent }, { isError: true, error: { message: 'e2' } }, passNext);
    assert.equal(disabledErr2.additionalContexts, undefined);

    // Negative: subagents NEVER get nudged
    const subAgent = makeDsh02Agent('sub-nudge', { origin: 'subagent', parentSession: 's-nudge', agentPreset: 'coder' });
    state.getOrCreateSession('sub-nudge', { origin: 'subagent', parentSession: 's-nudge' });
    await advise.onPostExecute({ name: 'bash', agent: subAgent }, { isError: true, error: { message: 'e1' } }, passNext);
    const subErr2 = await advise.onPostExecute({ name: 'bash', agent: subAgent }, { isError: true, error: { message: 'e2' } }, passNext);
    assert.equal(subErr2.additionalContexts, undefined);
  });

  // 6. Model-selected Native Subagent observation (no preset-regex overrides)
  await test('Model-selected Native Subagent observation: Explorer, Executor, Strong, explicit & inherited', async () => {
    const state = createOrchestratorState();
    const rules = makeRules({
      executorProvider: 'fast',
      executorModel: 'flash',
      executorReasoningEffort: 'low',
      explorerProvider: 'tiny',
      explorerModel: 'nano',
      explorerReasoningEffort: 'off',
    });

    const router = createRouter({
      state,
      getRules: () => rules,
      resolveModelInfo: async (_p, m) => {
        if (m === 'nano') return { inputModalities: ['text'], context: { contextWindow: 32_000 }, reasoning: { efforts: [{ id: 'off' }, { id: 'low' }] } };
        if (m === 'flash') return { inputModalities: ['text'], context: { contextWindow: 64_000 }, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } };
        return { inputModalities: ['text', 'image'], context: { contextWindow: 200_000 }, reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } };
      },
    });

    // Parent session is currently running in `execute` on weak `fast/flash`, with baseline Strong `tx/kimi-k3.1-pro`
    const parentSess = state.getOrCreateSession('parent-1');
    parentSess.baselineTarget = { provider: 'tx', model: 'kimi-k3.1-pro' };
    parentSess.phase = 'execute';
    parentSess.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };

    // Model picked Explorer (`tiny/nano@off`) -> observed as `explorer`, kept untouched
    const expAgent = makeDsh02Agent('sub-exp', {
      origin: 'subagent',
      parentSession: 'parent-1',
      agentPreset: 'standard',
      provider: 'tiny',
      model: 'nano',
      reasoningEffort: 'off',
    });
    const expRes = await router.routeSubagentCreated({ agent: expAgent });
    assert.equal(expRes.role, 'explorer');
    assert.equal(expRes.reason, 'subagent:explorer');
    assert.deepEqual(expAgent.model.current(), { provider: 'tiny', model: 'nano', reasoningEffort: 'off' });

    // Model omitted provider/model (inherited parent's `fast/flash`) -> observed as inherited, never overridden even if preset says `oracle`
    const inheritedAgent = makeDsh02Agent('sub-inherit', {
      origin: 'subagent',
      parentSession: 'parent-1',
      agentPreset: 'oracle',
      provider: 'fast',
      model: 'flash',
    });
    const inheritRes = await router.routeSubagentCreated({ agent: inheritedAgent });
    assert.equal(inheritRes.role, 'executor');
    assert.equal(inheritRes.reason, 'subagent:inherit-parent');
    assert.equal(inheritedAgent.model.current().model, 'flash');

    // Model picked Strong (`tx/kimi-k3.1-pro@high`) -> observed as `advisor`, kept verbatim
    const advSub = makeDsh02Agent('sub-adv', {
      origin: 'subagent',
      parentSession: 'parent-1',
      agentPreset: 'standard',
      provider: 'tx',
      model: 'kimi-k3.1-pro',
      reasoningEffort: 'high',
    });
    const advRes = await router.routeSubagentCreated({ agent: advSub });
    assert.equal(advRes.role, 'advisor');
    assert.equal(advRes.reason, 'subagent:advisor');
    assert.deepEqual(advSub.model.current(), { provider: 'tx', model: 'kimi-k3.1-pro', reasoningEffort: 'high' });

    // Always preserves caller's explicit third model
    const explicitChild = makeDsh02Agent('sub-explicit', {
      origin: 'subagent',
      parentSession: 'parent-1',
      agentPreset: 'standard',
      provider: 'other',
      model: 'custom',
    });
    const explicitRes = await router.routeSubagentCreated({ agent: explicitChild });
    assert.equal(explicitRes.reason, 'subagent:preserve-explicit-model');
    assert.equal(explicitChild.model.current().model, 'custom');

    // CJK token estimation & tokenMeter pressure guard
    const cjkAgent = makeDsh02Agent('cjk-ctx', {
      provider: 'fast',
      model: 'flash',
      messages: [{ role: 'user', content: '中文'.repeat(15_000) }],
    });
    const cjkHeuristic = inspectSessionContext(cjkAgent);
    assert.ok(cjkHeuristic.estimatedTokens >= 20_000);
    assert.equal(inspectSessionContext(cjkAgent, { getTokenPressure: () => 50_000 }).estimatedTokens, 50_000);
  });

  // 7. HTTP routes: health, status, plan-mode, session-advise, session-lock (no reset-health)
  await test('HTTP routes: status, plan-mode, session-advise, session-lock & 400/404 validation', async () => {
    const state = createOrchestratorState();
    state.getOrCreateSession('s-http').baselineTarget = { provider: 'tx', model: 'kimi-k3.1-pro' };

    const routes = new Map();
    const mockServer = {
      register(spec) {
        routes.set(spec.path, spec.handler);
        return () => routes.delete(spec.path);
      },
    };

    const planToggles = [];
    const adviseToggles = [];
    const dispose = mountOrchestratorRoutes(mockServer, {
      state,
      getRules: () => makeRules(),
      getLlm: () => ({
        listProviders: () => [{ id: 'fast', name: 'Fast' }],
        listModels: async () => [{ id: 'flash', name: 'Flash', inputModalities: ['text'] }],
      }),
      getLiveAgent: (id) => (id === 's-http' ? { id: 's-http' } : undefined),
      onSessionAdvise: (sessionId, enabled) => adviseToggles.push({ sessionId, enabled }),
      onTogglePlanMode: (sessionId, active) => {
        planToggles.push({ sessionId, active });
        if (active) state.enterNativePlan(sessionId, 'http');
        else state.exitNativePlan(sessionId, { switched: true, reason: 'http' });
        return { ok: true, outcome: 'committed' };
      },
    });

    assert.equal(routes.has('/orchestrator/reset-health'), false, 'reset-health route must be removed');
    assert.equal(routes.has('/orchestrator/session-mode'), false, 'session-mode route replaced by session-advise');

    const health = await mockHttpCall(routes, { url: '/orchestrator/health' });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const status = await mockHttpCall(routes, { url: '/orchestrator/status?sessionId=s-http' });
    assert.equal(status.status, 200);
    assert.equal(status.json.session.adviseEnabled, true);
    assert.equal(status.json.availableModels[0].model, 'flash');

    // session-advise: toggle off, reject unknown session & invalid value
    const advUnknown = await mockHttpCall(routes, {
      method: 'POST',
      url: '/orchestrator/session-advise',
      body: { sessionId: 'ghost', enabled: false },
    });
    assert.equal(advUnknown.status, 404);

    const advInvalid = await mockHttpCall(routes, {
      method: 'POST',
      url: '/orchestrator/session-advise',
      body: { sessionId: 's-http', enabled: 'bogus' },
    });
    assert.equal(advInvalid.status, 400);

    const advOk = await mockHttpCall(routes, {
      method: 'POST',
      url: '/orchestrator/session-advise',
      body: { sessionId: 's-http', enabled: false },
    });
    assert.equal(advOk.status, 200);
    assert.equal(advOk.json.session.adviseEnabled, false);
    assert.deepEqual(adviseToggles, [{ sessionId: 's-http', enabled: false }]);

    // plan-mode toggle
    const pmOn = await mockHttpCall(routes, {
      method: 'POST',
      url: '/orchestrator/plan-mode',
      body: { sessionId: 's-http', active: true },
    });
    assert.equal(pmOn.status, 200);
    assert.equal(pmOn.json.session.nativePlanActive, true);

    // session-lock rejects unknown sessions and locks known sessions
    const lockUnknown = await mockHttpCall(routes, {
      method: 'POST',
      url: '/orchestrator/session-lock',
      body: { sessionId: 'ghost', locked: true },
    });
    assert.equal(lockUnknown.status, 404);

    const lockOk = await mockHttpCall(routes, {
      method: 'POST',
      url: '/orchestrator/session-lock',
      body: { sessionId: 's-http', locked: true },
    });
    assert.equal(lockOk.status, 200);
    assert.equal(lockOk.json.session.locked, true);

    dispose();
  });

  // 8. Browser client.js VM test + Host index.js end-to-end integration
  await test('client.js Dock advise toggle & lean Settings + Host index.js subagent-only advise & planMode integration', async () => {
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

    assert.match(src, /flex-wrap:nowrap/);
    assert.ok(!src.includes('resetHealth'), 'resetHealth removed from lean client.js');
    assert.ok(!src.includes('circuitBreaker'), 'circuitBreaker removed from lean client.js');
    assert.ok(!src.includes('session-mode'), 'session-mode replaced by session-advise in client.js');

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
            rules: { adviseEnabled: true },
            session: {
              sessionId: 'sess-dock',
              adviseEnabled: true,
              nativePlanActive: false,
              phase: 'execute',
              locked: false,
              activeTarget: { provider: 'fast', model: 'flash', reasoningEffort: 'low' },
            },
            traces: [],
            availableModels: [],
            subagentModelSelectionEnabled: false,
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
    assert.equal(loaded.id, '@zhuyeqi/dsh-orchestrator');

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
          adviseEnabled: true,
          executorProvider: 'fast',
          executorModel: 'flash',
          executorReasoningEffort: 'auto-low',
          routeSubagents: true,
        },
        base: { enabled: true, adviseEnabled: true },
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
    assert.equal(registeredSlots[0].meta.name, 'conversation.input.left');

    // Populate statusStore.snapshot via native toggleNativePlan (tests remote.commands.execute('/plan'))
    const injectedDockProps = registeredSlots[0].meta.inject('sess-dock');
    assert.equal(await injectedDockProps.toggleNativePlan(true), true);
    assert.deepEqual(JSON.parse(JSON.stringify(executedCommands)), [
      { sessionId: 'sess-dock', command: '/plan', args: [] },
    ]);

    // Dock renders compact controls (no inline model label; model surfaced via title) and toggles advise
    const dockTree = renderTree(registeredSlots[0].render({
      ...injectedDockProps,
      useProjection: (k) => (k === 'plan' ? { active: false, pending: false } : undefined),
    }));
    assert.equal(findNodes(dockTree, (n) => String(n.props?.className || '').includes('orch-model')).length, 0, 'compact toolbar omits inline model label');
    assert.equal(dockTree.props?.title, 'fast/flash@low', 'active model target surfaced via tooltip');
    const adviseBtn = findNodes(dockTree, (n) => n.type === 'button' && String(n.props?.className || '').includes('orch-mode-btn'))[0];
    assert.ok(adviseBtn, 'expected Dock advise button');
    assert.equal(adviseBtn.children[0], 'dockAdviseOn');
    await adviseBtn.props.onClick();
    const advPost = fetchCalls.find((c) => c.url === '/orchestrator/session-advise');
    assert.ok(advPost, 'advise button posts to /orchestrator/session-advise');
    assert.deepEqual(JSON.parse(advPost.init.body), { sessionId: 'sess-dock', enabled: false });

    // Settings advise switch edits adviseEnabled -> save submits `{ op: 'set', path: ['adviseEnabled'], value: false }`
    const settingsTree = renderTree(registeredSlots[1].render({}));
    // A Session with no recorded allowlist surfaces the host-reported hint in Settings.
    assert.equal(
      findNodes(settingsTree, (n) => n.children?.[0] === 'routeSubagentsAllowlistHint').length,
      1,
      'settings shows the allowlist hint when the host reports no policy',
    );
    // Strong effort selector exposes both adaptive presets and explicit concrete levels.
    const plannerEffortSelect = findNodes(
      settingsTree,
      (n) => n.type === 'select' && n.props?.['aria-label'] === 'plannerEffortLabel',
    )[0];
    assert.ok(plannerEffortSelect, 'expected plannerReasoningEffort select in Settings');
    const plannerEffortValues = findNodes(plannerEffortSelect, (n) => n.type === 'option')
      .map((c) => c.props?.value);
    assert.deepEqual(plannerEffortValues, [
      '', 'auto-max', 'auto-high', 'auto-balanced', 'auto-low',
      'max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'off',
    ]);
    plannerEffortSelect.props.onChange({ target: { value: 'xhigh' } });

    const adviseSwitch = findNodes(settingsTree, (n) => n.type === 'button' && n.props?.role === 'switch' && n.props?.['aria-label'] === 'adviseEnabled')[0];
    assert.ok(adviseSwitch, 'expected adviseEnabled switch in Settings');
    adviseSwitch.props.onClick();
    const updatedTree = renderTree(registeredSlots[1].render({}));
    const formNode = findNodes(updatedTree, (n) => n.type === 'form')[0];
    await formNode.props.onSubmit({ preventDefault() {} });
    assert.deepEqual(JSON.parse(JSON.stringify(mutatedCalls[0].ops)), [
      { op: 'set', path: ['plannerReasoningEffort'], value: 'xhigh' },
      { op: 'set', path: ['adviseEnabled'], value: false },
    ]);

    // Host index.js end-to-end integration: no custom `advise` tool registered, subagent guidance & planMode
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

      const registeredTools = [];
      const registeredSections = [];

      const cfg = makeRules({
        adviseEnabled: false,
        executorProvider: 'zai-coding-cn',
        executorModel: 'glm-5.4',
        executorReasoningEffort: 'high',
        plannerReasoningEffort: 'auto-max',
      });

      const mainAgent = makeDsh02Agent('host-1', {
        provider: 'tx',
        model: 'kimi-k3.1-pro',
        agentPreset: 'standard',
        allowedModels: TEST_ALLOWED_ROUTES,
        tools: {
          subagent: {
            parameters: {
              properties: {
                provider: { type: 'string' },
                model: { type: 'string' },
                reasoning_effort: { type: 'string' },
              },
            },
          },
        },
      });
      liveAgents.set(mainAgent.id, mainAgent);

      const emitSessionEvent = (ev) => {
        for (const fn of listeners.get('session/event') || []) fn(mainAgent.session, ev);
      };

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
                register: (def) => { registeredTools.push(def); return () => {}; },
              },
              systemPrompt: {
                section: (sec) => { registeredSections.push(sec); return () => {}; },
              },
              on: (ev, handler) => {
                if (!listeners.has(ev)) listeners.set(ev, []);
                listeners.get(ev).push(handler);
                return () => {};
              },
              effect: (eff) => disposers.push(eff()),
            });
          }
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
                reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
              }),
            };
          }
          if (key === 'subagentModelSelection') return subagentModelSelectionService();
          return undefined;
        },
        effect(eff) { disposers.push(eff()); },
      };

      apply(mockCtx, cfg);
      assert.equal(registeredTools.length, 1, 'ask_advisor consult tool is registered when tools.register is present');
      assert.equal(registeredTools[0].name, CONSULT_TOOL_NAME);
      assert.equal(registeredSections.length, 1);
      assert.equal(registeredSections[0].name, 'orchestrator:advise-guidance');

      for (const fn of listeners.get('agent/created') || []) await fn({ agent: mainAgent });
      assert.equal(mainAgent.model.current().model, 'glm-5.4');

      // With adviseEnabled=false (routeSubagents=true), advisor escalation is absent while subagent tier guidance is present
      const initialSection = registeredSections[0].text({ agent: mainAgent });
      assert.doesNotMatch(initialSection, /Senior Advisor Escalation/);
      assert.match(initialSection, /Subagent Model Selection/);

      // Enable session advise via HTTP -> section renders subagent escalation prompt
      const swRes = await mockHttpCall(routes, {
        method: 'POST',
        url: '/orchestrator/session-advise',
        body: { sessionId: mainAgent.id, enabled: true },
      });
      assert.equal(swRes.status, 200);
      assert.equal(swRes.json.session.adviseEnabled, true);
      assert.match(registeredSections[0].text({ agent: mainAgent }), /Senior Advisor Escalation/);
      assert.match(registeredSections[0].text({ agent: mainAgent }), /kimi-k3\.1-pro/);

      // Entering `/plan` switches to Strong and hides Executor advisor guidance; exiting restores both
      await mockHttpCall(routes, { method: 'POST', url: '/orchestrator/plan-mode', body: { sessionId: mainAgent.id, active: true } });
      assert.equal(mainAgent.model.current().model, 'kimi-k3.1-pro');
      assert.equal(mainAgent.model.current().reasoningEffort, 'max');
      assert.doesNotMatch(registeredSections[0].text({ agent: mainAgent }), /Senior Advisor Escalation/);

      await mockHttpCall(routes, { method: 'POST', url: '/orchestrator/plan-mode', body: { sessionId: mainAgent.id, active: false } });
      assert.equal(mainAgent.model.current().model, 'glm-5.4');
      assert.match(registeredSections[0].text({ agent: mainAgent }), /Senior Advisor Escalation/);

      for (const d of disposers) if (typeof d === 'function') d();
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 9. P0: real SessionStore — deferred transitions leave append publication window (no reenter)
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
                reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
              }),
            };
          }
          if (key === 'subagentModelSelection') return subagentModelSelectionService();
          return undefined;
        },
        effect(eff) { eff(); },
      };

      apply(mockCtx, makeRules({
        executorProvider: 'zai-coding-cn',
        executorModel: 'glm-5.4',
        executorReasoningEffort: 'high',
        plannerReasoningEffort: 'auto-max',
      }));
      for (const fn of listeners.get('session/event') || []) realCtx.on('session/event', fn);
      await flushMicrotasks();

      session.append('plan/mode', { active: true });
      assert.equal(warnings.filter((w) => /reenter/.test(w)).length, 0);
      await flushMicrotasks();
      assert.equal(agent.model.current().provider, 'tx');
      assert.equal(agent.model.current().reasoningEffort, 'max');

      planModeActive = false;
      session.append('plan/mode', { active: false });
      assert.equal(warnings.filter((w) => /reenter/.test(w)).length, 0);
      await mockHttpCall(routes, { url: `/orchestrator/status?sessionId=${agent.id}` });
      await flushMicrotasks();
      assert.equal(agent.model.current().provider, 'zai-coding-cn');
      assert.equal(agent.model.current().model, 'glm-5.4');
      assert.equal(warnings.filter((w) => /reenter/.test(w)).length, 0);
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 10. Subagent: explicit routes stay verbatim and hands-off paths leave the child alone, planner configured or not
  await test('Subagent: explicit routes & hands-off paths with a configured planner', async () => {
    const state = createOrchestratorState();
    const rules = makeRules({
      plannerProvider: 'zai-coding-cn',
      plannerModel: 'glm-5.4',
      plannerReasoningEffort: 'auto-max',
      executorProvider: 'tx',
      executorModel: 'deepseek-v4.1-flash',
      executorReasoningEffort: 'max',
    });
    const resolveModelInfo = async () => ({
      inputModalities: ['text'],
      context: { contextWindow: 128_000 },
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
    });
    // The parent executes on the executor; `dsh-subagent` seeds a child's options from `parent.model.current()`.
    const parentAgent = makeDsh02Agent('parent-1', { provider: 'tx', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' });
    const getLiveAgent = (id) => (id === 'parent-1' ? parentAgent : undefined);
    const router = createRouter({ state, getRules: () => rules, resolveModelInfo, getLiveAgent });
    state.getOrCreateSession('parent-1');
    await router.warmConfiguredModels(rules, []);

    const child = (id, overrides = {}) => makeDsh02Agent(id, {
      origin: 'subagent',
      parentSession: 'parent-1',
      agentPreset: 'standard',
      provider: 'tx',
      model: 'deepseek-v4.1-flash',
      reasoningEffort: 'max',
      ...overrides,
    });
    const route = (agent) => {
      const cur = agent.model.current();
      return `${cur.provider}/${cur.model}${cur.reasoningEffort ? `@${cur.reasoningEffort}` : ''}`;
    };

    // Inherited route: still routed to the executor tier.
    const inherited = child('c-inherited');
    assert.equal((await router.routeSubagentCreated({ agent: inherited })).role, 'executor');
    assert.equal(route(inherited), 'tx/deepseek-v4.1-flash@max');

    // Explicit picks are kept verbatim: neither swapped for the planner nor dropped to the executor.
    const cheap = child('c-cheap', { provider: 'zai-coding-cn', model: 'glm-5.3-flash', reasoningEffort: 'low' });
    assert.equal((await router.routeSubagentCreated({ agent: cheap })).reason, 'subagent:preserve-explicit-model');
    assert.equal(route(cheap), 'zai-coding-cn/glm-5.3-flash@low');

    const strongPick = child('c-strong', { provider: 'zai-coding-cn', model: 'glm-5.4', reasoningEffort: 'low' });
    await router.routeSubagentCreated({ agent: strongPick });
    assert.equal(route(strongPick), 'zai-coding-cn/glm-5.4@low');

    const effortOnly = child('c-effort', { reasoningEffort: 'low' });
    await router.routeSubagentCreated({ agent: effortOnly });
    assert.equal(route(effortOnly), 'tx/deepseek-v4.1-flash@low');

    // Hands-off: subagent routing switched off, or the child session locked.
    const offRouter = createRouter({
      state: createOrchestratorState(),
      getRules: () => ({ ...rules, routeSubagents: false }),
      resolveModelInfo,
      getLiveAgent,
    });
    const untouched = child('c-off');
    assert.equal((await offRouter.routeSubagentCreated({ agent: untouched })).reason, 'subagent:routing-disabled');
    assert.equal(route(untouched), 'tx/deepseek-v4.1-flash@max');

    const locked = child('c-locked');
    state.getOrCreateSession('c-locked', { origin: 'subagent', parentSession: 'parent-1', agentPreset: 'standard' });
    state.setSessionLock('c-locked', true);
    assert.equal((await router.routeSubagentCreated({ agent: locked })).reason, 'bypass:session-locked');
    assert.equal(route(locked), 'tx/deepseek-v4.1-flash@max');
  });

  // 11. Host index.js: an attachments-only human prompt opens a turn; a queued (pending) plan selection is ignored until committed
  await test('Host: attachments-only turn resets counters; plan mode follows the committed state only', async () => {
    const prevEnv = process.env.DSH_ORCHESTRATOR_STATE_FILE;
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-host-'));
    process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpDir, 'state.json');
    try {
      const rules = makeRules({ adviseEnabled: true });
      const { apply } = await import('../index.js');
      const modelInfo = {
        inputModalities: ['text'],
        context: { contextWindow: 128_000 },
        reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
      };
      const agent = makeDsh02Agent('u1', { provider: 'tx', model: 'kimi-k3.1-pro' });
      delete agent.ctx;
      let planState = { active: false };
      const listeners = new Map();
      const routes = new Map();
      const mockCtx = {
        fiber: { entry: { options: { id: 'orchestrator' } } },
        logger: { info() {}, warn() {}, error() {} },
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
          return () => {};
        },
        inject(deps, fn) {
          if (deps.includes('llm')) fn();
          if (deps.includes('tools')) {
            fn({
              tools: { register: () => () => {} },
              systemPrompt: { section: () => () => {} },
              on: (ev, handler) => {
                if (!listeners.has(ev)) listeners.set(ev, []);
                listeners.get(ev).push(handler);
                return () => {};
              },
              effect: (eff) => eff(),
            });
          }
          if (deps.includes('webServer')) {
            fn({ webServer: { register: (spec) => { routes.set(spec.path, spec.handler); return () => routes.delete(spec.path); } }, effect: (eff) => eff() });
          }
        },
        get(key) {
          if (key === 'agents') return { list: () => [agent], get: (id) => (id === agent.id ? agent : undefined) };
          if (key === 'planMode') return { get: () => ({ ...planState }), set: () => 'noop' };
          if (key === 'llm') {
            return { resolveModelInfo: async () => modelInfo };
          }
          if (key === 'subagentModelSelection') return subagentModelSelectionService();
          return undefined;
        },
        effect(eff) { eff(); },
      };
      apply(mockCtx, rules);
      await flushMicrotasks();

      const session = () => new Promise((resolveCall, rejectCall) => {
        const req = new EventEmitter();
        req.method = 'GET';
        req.url = `/orchestrator/status?sessionId=${agent.id}`;
        const res = { writeHead() {}, end(data) { try { resolveCall(JSON.parse(data).session); } catch (error) { rejectCall(error); } } };
        Promise.resolve(routes.get('/orchestrator/status')(req, res)).catch(rejectCall);
      });
      const claim = async (message, turn) => {
        for (const fn of listeners.get('agent/inbox/claimed') || []) await fn({ agent, message, turn });
        await flushMicrotasks();
      };
      const stepEnd = async () => {
        for (const fn of listeners.get('session/event') || []) fn(agent.session, { type: 'step/end', data: { turn: 9, step: 1 } });
        await flushMicrotasks();
      };
      let n = 0;
      const prompt = (kind, content) => ({ id: `m${++n}`, role: 'user', source: { kind }, content });

      await claim(prompt('user', [{ type: 'text', text: 'fix the login bug' }]), 1);
      for (let i = 0; i < 2; i += 1) {
        for (const fn of listeners.get('tools/post-execute') || []) {
          await fn({ name: 'bash', agent }, { isError: true, error: { message: 'boom' } }, async () => ({ kind: 'accept' }));
        }
      }
      assert.equal((await session()).consecutiveToolErrors, 2);

      // The next human turn carries only a screenshot: still a turn.
      await claim(prompt('user', [{ type: 'image', attachment: { name: 'shot.png' } }]), 2);
      const afterImage = await session();
      assert.equal(afterImage.consecutiveToolErrors, 0);

      // A runtime notice (here: a subagent settling) is not a human turn.
      for (let i = 0; i < 2; i += 1) {
        for (const fn of listeners.get('tools/post-execute') || []) {
          await fn({ name: 'bash', agent }, { isError: true, error: { message: 'boom' } }, async () => ({ kind: 'accept' }));
        }
      }
      await claim(prompt('subagent-settled', [{ type: 'text', text: 'agent-1 finished' }]), 3);
      assert.equal((await session()).consecutiveToolErrors, 2, 'a non-human message does not open a turn');

      // The user queued plan mode while no step could commit it: DSH reports it as `pending` only.
      planState = { active: false, pending: true };
      await stepEnd();
      assert.equal((await session()).nativePlanActive, false, 'a queued selection is not asserted as plan mode');
      assert.equal(agent.model.current().model, 'flash', 'and does not switch the model');

      // Once DSH logs the selection, the plugin follows.
      planState = { active: true };
      await stepEnd();
      assert.equal((await session()).nativePlanActive, true);
      assert.equal(agent.model.current().model, 'kimi-k3.1-pro');
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 14. Persistence: an async write already in flight must not overwrite a newer flushSync
  await test('Persistence: in-flight async write never overwrites a newer synchronous flush', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-persist-race-'));
    const filePath = join(tmpDir, 'state.json');
    try {
      const persistence = createStatePersistence({ filePath, debounceMs: 0, logger: { warn: (message) => assert.fail(message) } });
      // The first timer starts the async write (it snapshots v1, then awaits I/O); the second, due in
      // the same timers phase, flushes v2 synchronously while that write is still in flight.
      persistence.scheduleSave(() => ({ schemaVersion: 4, savedAt: 1, activeMainSessionId: 'v1' }));
      await new Promise((resolve) => setTimeout(() => {
        persistence.flushSync(() => ({ schemaVersion: 4, savedAt: 2, activeMainSessionId: 'v2' }));
        resolve();
      }, 0));
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(JSON.parse(readFileSync(filePath, 'utf8')).activeMainSessionId, 'v2', 'the newer synchronous flush wins');
      assert.deepEqual(readdirSync(tmpDir), ['state.json'], 'the stale temp file is removed');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 15. DSH 0.2.x subagent capability probing (scope + toolSet) & Dock honest unavailability indicator
  await test('Subagent availability: injected tools(name, scope, toolSet) probing, status field & Dock indicator', async () => {
    const state = createOrchestratorState();
    const rules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      executorProvider: 'fast',
      executorModel: 'flash',
    });
    const session = state.getOrCreateSession('sess-ts', { origin: 'user' });
    session.baselineTarget = { provider: 'strong', model: 'opus' };
    session.phase = 'execute';

    const getCalls = [];
    const customScope = { id: 'scope-obj' };
    const toolSetWithSubagent = {
      hasSubagent: true,
    };
    const toolSetWithoutSubagent = {
      hasSubagent: false,
    };
    const hostTools = {
      get(name, scope, toolSet) {
        getCalls.push({ name, scope, toolSet });
        if (name !== 'subagent') return undefined;
        if (toolSet && !toolSet.hasSubagent) return undefined;
        return {
          name: 'subagent',
          parameters: {
            properties: {
              provider: { type: 'string' },
              model: { type: 'string' },
            },
          },
        };
      },
    };

    const advise = createAdviseController({
      state,
      getRules: () => rules,
      getTools: () => hostTools,
      getSubagentAllowedRoutes: allowAllRoutes,
    });

    // Agent without agent.ctx.tools still probes via injected hostTools using asmCtx.scope & asmCtx.toolSet.
    const bareAgent = { id: 'sess-ts', session: { header: { origin: 'user' } } };
    const section = advise.renderSection(bareAgent, {
      agent: bareAgent,
      scope: customScope,
      toolSet: toolSetWithSubagent,
    });
    assert.match(section, /\[Orchestrator · Senior Advisor Escalation\]/);
    assert.match(section, /provider: "strong"/);
    assert.equal(getCalls[0].scope, customScope, 'passes asmCtx.scope to tools.get');
    assert.equal(getCalls[0].toolSet, toolSetWithSubagent, 'passes asmCtx.toolSet to tools.get');

    // Negative: when toolSet hides subagent, renderSection returns empty string.
    const hidden = advise.renderSection(bareAgent, {
      agent: bareAgent,
      scope: customScope,
      toolSet: toolSetWithoutSubagent,
    });
    assert.equal(hidden, '', 'hides advisor guidance when toolSet excludes subagent');

    // Routes expose session.subagentAvailable = false / true, and omit when null (unloaded session).
    const registered = new Map();
    let availValue = false;
    const disposeRoutes = mountOrchestratorRoutes(
      { register: (r) => { registered.set(r.path, r.handler); return () => registered.delete(r.path); } },
      {
        state,
        getRules: () => rules,
        getLlm: () => null,
        getLiveAgent: () => bareAgent,
        getSubagentAvailable: () => availValue,
      },
    );
    const callStatus = async () => {
      let body = '';
      await registered.get('/orchestrator/status')(
        { method: 'GET', url: '/orchestrator/status?sessionId=sess-ts' },
        { writeHead() {}, end(s) { body = s; } },
      );
      return JSON.parse(body);
    };

    assert.equal((await callStatus()).session.subagentAvailable, false);
    availValue = true;
    assert.equal((await callStatus()).session.subagentAvailable, true);
    availValue = null;
    assert.equal('subagentAvailable' in (await callStatus()).session, false);
    disposeRoutes();

    // Client Dock renders degraded muted state when adviseEnabled=true & subagentAvailable=false.
    const src = readFileSync(resolve(PLUGIN_ROOT, 'client.js'), 'utf8');
    let loaded = null;
    const mockReact = {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: (init) => [init, () => {}],
      useEffect: () => {},
      useSyncExternalStore: (_sub, getSnap) => getSnap(),
    };
    const renderTree = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return node;
      if (Array.isArray(node)) return node.map(renderTree);
      if (typeof node.type === 'function') return renderTree(node.type(node.props || {}));
      return {
        ...node,
        props: node.props?.children ? { ...node.props, children: renderTree(node.props.children) } : node.props,
        children: Array.isArray(node.children) ? renderTree(node.children) : node.children,
      };
    };
    const findNodes = (node, pred, acc = []) => {
      if (!node || typeof node !== 'object') return acc;
      if (Array.isArray(node)) {
        for (const item of node) findNodes(item, pred, acc);
        return acc;
      }
      if (pred(node)) acc.push(node);
      if (node.props?.children) findNodes(node.props.children, pred, acc);
      if (Array.isArray(node.children)) findNodes(node.children, pred, acc);
      return acc;
    };

    const renderDockWithSession = async (sessionPayload) => {
      loaded = null;
      const slots = [];
      let capturedListener = null;
      const sandbox = {
        document: {
          querySelector: () => null,
          createElement: () => ({ dataset: {}, textContent: '' }),
          head: { appendChild: () => {} },
          visibilityState: 'visible',
        },
        fetch: async () => ({
          ok: true,
          json: async () => ({
            enabled: true,
            configured: true,
            activeSessionId: 'sess-dock',
            rules: { adviseEnabled: true },
            session: sessionPayload,
            traces: [],
            availableModels: [],
          }),
        }),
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
      const plugin = loaded.factory((id) => {
        if (id === 'react') return mockReact;
        throw new Error(`unexpected require: ${id}`);
      });
      plugin.apply({
        slots: {
          inject: (_n, fn) => fn(),
          register: (meta, render) => { slots.push({ meta, render }); return () => {}; },
        },
        get: (key) => {
          if (key === 'locale') return { register: () => () => {}, getLocale: () => ({ id: 'zh-CN' }) };
          return null;
        },
        effect: (fn) => fn(),
      });
      const dockSlot = slots[0];
      const snapRef = { current: undefined };
      const origUseEffect = mockReact.useEffect;
      const origUseState = mockReact.useState;
      mockReact.useEffect = (fn) => { const cleanup = fn(); if (typeof cleanup === 'function') capturedListener = cleanup; };
      mockReact.useState = (init) => [init, (v) => { snapRef.current = v; }];
      renderTree(dockSlot.render({ sessionId: 'sess-dock' }));
      await new Promise((r) => setTimeout(r, 10));
      mockReact.useEffect = origUseEffect;
      let stateIdx = 0;
      mockReact.useState = (init) => {
        const idx = stateIdx++;
        return [idx === 0 && snapRef.current !== undefined ? snapRef.current : init, () => {}];
      };
      const tree = renderTree(dockSlot.render({ sessionId: 'sess-dock' }));
      mockReact.useState = origUseState;
      if (capturedListener) capturedListener();
      return findNodes(tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('orch-mode-btn'))[0];
    };

    const unavailBtn = await renderDockWithSession({
      sessionId: 'sess-dock',
      adviseEnabled: true,
      subagentAvailable: false,
      nativePlanActive: false,
      phase: 'execute',
      locked: false,
    });
    assert.ok(unavailBtn, 'advise button rendered');
    assert.match(unavailBtn.props.className, /orch-badge-muted/, 'uses muted style when subagent unavailable');
    assert.doesNotMatch(unavailBtn.props.className, /orch-badge-advisor/, 'does not glow amber when subagent unavailable');
    assert.equal(unavailBtn.children[0], '○ 顾问(无subagent)');

    const availBtn = await renderDockWithSession({
      sessionId: 'sess-dock',
      adviseEnabled: true,
      subagentAvailable: true,
      nativePlanActive: false,
      phase: 'execute',
      locked: false,
    });
    assert.match(availBtn.props.className, /orch-badge-advisor/, 'glows amber when subagent available');
    assert.equal(availBtn.children[0], '● 顾问');

    const offBtn = await renderDockWithSession({
      sessionId: 'sess-dock',
      adviseEnabled: false,
      subagentAvailable: false,
      nativePlanActive: false,
      phase: 'execute',
      locked: false,
    });
    assert.match(offBtn.props.className, /orch-badge-muted/);
    assert.equal(offBtn.children[0], '○ 顾问', 'shows normal off label when advise is turned off');

    const planStandbyBtn = await renderDockWithSession({
      sessionId: 'sess-dock',
      adviseEnabled: true,
      subagentAvailable: true,
      nativePlanActive: true,
      phase: 'plan',
      locked: false,
    });
    assert.match(planStandbyBtn.props.className, /orch-badge-muted/, 'uses muted standby style during /plan');
    assert.doesNotMatch(planStandbyBtn.props.className, /orch-badge-advisor/, 'does not glow amber during /plan');
    assert.equal(planStandbyBtn.children[0], '● 顾问', 'keeps solid dot so user knows advisor is enabled for execution');
    assert.equal(planStandbyBtn.props.disabled, false, 'remains clickable during /plan to pre-toggle execution advisor');
    assert.match(planStandbyBtn.props.title, /计划模式/, 'tooltip explains standby in plan mode');

    const planOffBtn = await renderDockWithSession({
      sessionId: 'sess-dock',
      adviseEnabled: false,
      subagentAvailable: true,
      nativePlanActive: true,
      phase: 'plan',
      locked: false,
    });
    assert.match(planOffBtn.props.className, /orch-badge-muted/);
    assert.equal(planOffBtn.children[0], '○ 顾问');
    assert.equal(planOffBtn.props.disabled, false);
    assert.doesNotMatch(planOffBtn.props.title, /计划模式/, 'off button in plan mode keeps regular toggle tooltip');

    const lockedBtn = await renderDockWithSession({
      sessionId: 'sess-dock',
      adviseEnabled: true,
      subagentAvailable: true,
      nativePlanActive: false,
      phase: 'execute',
      locked: true,
    });
    assert.match(lockedBtn.props.className, /orch-badge-muted/, 'uses muted style when session is locked');
    assert.doesNotMatch(lockedBtn.props.className, /orch-badge-advisor/, 'does not glow amber when session is locked');
    assert.equal(lockedBtn.children[0], '● 顾问');
    assert.equal(lockedBtn.props.disabled, true);
    assert.match(lockedBtn.props.title, /已锁模/);
  });

  // 16. DSH 0.2.3 PTC root registry adaptation & preset support guard (standard/ptc/cordis supported, minimal blocked)
  await test('DSH 0.2.3 PTC root registry & preset guard (standard/ptc/cordis vs minimal)', async () => {
    const state = createOrchestratorState();
    const rules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      executorProvider: 'fast',
      executorModel: 'flash',
    });

    // 1) PTC root registry (0.2.3+): tools.get('subagent') returns undefined, only tools.get('run_code') exists.
    const ptcTools = {
      get(name) {
        return name === 'run_code' ? { name: 'run_code', parameters: { properties: {} } } : undefined;
      },
    };
    let hasSpawnProvider = true;
    const subagentsSvc = {
      getProvider: (name) => (name === 'spawn' && hasSpawnProvider ? { name: 'spawn' } : undefined),
    };
    const advisePtc = createAdviseController({
      state,
      getRules: () => rules,
      getTools: () => ptcTools,
      getSubagents: () => subagentsSvc,
      getSubagentAllowedRoutes: allowAllRoutes,
    });

    const ptcSess = state.getOrCreateSession('sess-ptc', { origin: 'user', agentPreset: 'ptc' });
    ptcSess.baselineTarget = { provider: 'strong', model: 'opus' };
    ptcSess.phase = 'execute';
    const ptcAgent = { id: 'sess-ptc', session: { header: { origin: 'user', agentPreset: 'ptc' } } };

    const ptcSection = advisePtc.renderSection(ptcAgent, { agent: ptcAgent, scope: ptcAgent });
    assert.match(ptcSection, /\[Orchestrator · Senior Advisor Escalation\]/);
    assert.match(ptcSection, /via `run_code`/);
    assert.match(ptcSection, /provider: "strong"/);

    // Negative: run_code visible but spawn provider absent -> no advisor guidance.
    hasSpawnProvider = false;
    assert.equal(advisePtc.renderSection(ptcAgent, { agent: ptcAgent, scope: ptcAgent }), '');
    hasSpawnProvider = true;

    // 2) Preset guard: minimal is bypassed & keeps baseline; cordis/standard/ptc are supported.
    const router = createRouter({
      state,
      getRules: () => rules,
      resolveModelInfo: async () => null,
    });

    const makeMockAgent = (id, preset) => {
      let current = { provider: 'strong', model: 'opus' };
      const selects = [];
      return {
        id,
        selects,
        session: { header: { origin: 'user', agentPreset: preset }, events: [] },
        model: {
          current: () => ({ ...current }),
          select: (sel) => { current = { ...sel }; selects.push(sel); },
        },
      };
    };

    const minimalAgent = makeMockAgent('sess-min', 'minimal');
    const minRes = router.reconcileMainAgent({ agent: minimalAgent, nativePlanActive: false, reason: 'created:execute' });
    assert.equal(minRes.action, 'bypass');
    assert.equal(minRes.reason, 'bypass:unsupported-preset');
    assert.equal(minimalAgent.model.current().model, 'opus', 'minimal keeps baseline model');
    assert.equal(minimalAgent.selects.length, 0, 'minimal never switches to Executor');
    assert.equal(advisePtc.renderSection(minimalAgent, { agent: minimalAgent, scope: minimalAgent }), '', 'minimal never injects advisor guidance');
    assert.equal(state.getStatusSnapshot('sess-min', rules).session.presetSupported, false);

    const cordisAgent = makeMockAgent('sess-cordis', 'cordis');
    const cordisRes = router.reconcileMainAgent({ agent: cordisAgent, nativePlanActive: false, reason: 'created:execute' });
    assert.equal(cordisRes.role, 'executor', 'cordis preset is supported and switches to Executor');
    assert.equal(cordisAgent.model.current().model, 'flash');
    assert.equal(state.getStatusSnapshot('sess-cordis', rules).session.presetSupported, true);

    // 3) Dynamic preset switch: minimal -> ptc activates Executor; ptc -> minimal restores baseline.
    state.setSessionPreset('sess-min', 'ptc');
    minimalAgent.session.events.push({ type: 'agent-preset/selected', data: { agentPreset: 'ptc' } });
    const switchedToPtc = router.reconcileMainAgent({ agent: minimalAgent, nativePlanActive: false, reason: 'preset:selected' });
    assert.equal(switchedToPtc.role, 'executor');
    assert.equal(minimalAgent.model.current().model, 'flash');

    state.setSessionPreset('sess-min', 'minimal');
    minimalAgent.session.events.push({ type: 'agent-preset/selected', data: { agentPreset: 'minimal' } });
    const backToMin = router.reconcileMainAgent({ agent: minimalAgent, nativePlanActive: false, reason: 'preset:selected' });
    assert.equal(backToMin.reason, 'bypass:unsupported-preset');
    assert.equal(minimalAgent.model.current().model, 'opus', 'switching back to minimal restores baseline');

    // 4) Dock UI hides Plan/Advise controls and shows unsupported badge when presetSupported === false.
    const src = readFileSync(resolve(PLUGIN_ROOT, 'client.js'), 'utf8');
    let loaded = null;
    const mockReact = {
      createElement: (type, props, ...children) => ({ type, props, children }),
      useState: (init) => [init, () => {}],
      useEffect: () => {},
      useSyncExternalStore: (_sub, getSnap) => getSnap(),
    };
    const renderTree = (node) => {
      if (node === null || node === undefined || typeof node !== 'object') return node;
      if (Array.isArray(node)) return node.map(renderTree);
      if (typeof node.type === 'function') return renderTree(node.type(node.props || {}));
      return {
        ...node,
        props: node.props?.children ? { ...node.props, children: renderTree(node.props.children) } : node.props,
        children: Array.isArray(node.children) ? renderTree(node.children) : node.children,
      };
    };
    const findNodes = (node, pred, acc = []) => {
      if (!node || typeof node !== 'object') return acc;
      if (Array.isArray(node)) {
        for (const item of node) findNodes(item, pred, acc);
        return acc;
      }
      if (pred(node)) acc.push(node);
      if (node.props?.children) findNodes(node.props.children, pred, acc);
      if (Array.isArray(node.children)) findNodes(node.children, pred, acc);
      return acc;
    };
    const sandbox = {
      document: { querySelector: () => null, createElement: () => ({ dataset: {}, textContent: '' }), head: { appendChild: () => {} }, visibilityState: 'visible' },
      fetch: async () => ({
        ok: true,
        json: async () => ({
          enabled: true,
          configured: true,
          activeSessionId: 'sess-min',
          rules: { adviseEnabled: true },
          session: { sessionId: 'sess-min', agentPreset: 'minimal', presetSupported: false, adviseEnabled: true, phase: 'idle', locked: false },
          traces: [],
          availableModels: [],
        }),
      }),
      window: { __ModuleLoader__: { load(entry) { loaded = entry; } }, setInterval: () => 1, clearInterval: () => {}, location: { href: 'http://localhost/' } },
      URL,
      console,
    };
    vm.runInNewContext(src, sandbox, { filename: 'client.js' });
    const plugin = loaded.factory((id) => { if (id === 'react') return mockReact; throw new Error(id); });
    const slots = [];
    plugin.apply({
      slots: { inject: (_n, fn) => fn(), register: (meta, render) => { slots.push({ meta, render }); return () => {}; } },
      get: (k) => (k === 'locale' ? { register: () => () => {}, getLocale: () => ({ id: 'zh-CN' }) } : null),
      effect: (fn) => fn(),
    });
    const snapRef = { current: undefined };
    let cleanup = null;
    mockReact.useEffect = (fn) => { const c = fn(); if (typeof c === 'function') cleanup = c; };
    mockReact.useState = (init) => [init, (v) => { snapRef.current = v; }];
    renderTree(slots[0].render({ sessionId: 'sess-min' }));
    await new Promise((r) => setTimeout(r, 10));
    mockReact.useEffect = () => {};
    mockReact.useState = (init) => [snapRef.current !== undefined ? snapRef.current : init, () => {}];
    const tree = renderTree(slots[0].render({ sessionId: 'sess-min' }));
    if (cleanup) cleanup();
    assert.equal(findNodes(tree, (n) => n.type === 'button').length, 0, 'no interactive buttons on unsupported preset');
    const badge = findNodes(tree, (n) => n.type === 'span' && String(n.props?.className || '').includes('orch-badge-muted'))[0];
    assert.equal(badge.children[0], '当前模式不支持编排');
  });

  await test('Review fixes regression: error shape, tool isolation, plan/mode dedupe, baseline persist, advisor trace & client pair reset', async () => {
    // 1. onPostExecute preserves outer error.name/error.code even when error.info is a plain payload object
    const rules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      executorProvider: 'zai',
      executorModel: 'glm-5.4',
    });
    const st = createOrchestratorState();
    const s = st.getOrCreateSession('sess-err-shape');
    s.baselineTarget = { provider: 'anthropic', model: 'claude-opus-4-6' };
    s.phase = 'execute';
    const toolsMap = new Map([
      ['subagent', { parameters: { properties: {} } }],
      ['subagent_fork', { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }],
    ]);
    const ctrl = createAdviseController({
      state: st,
      getRules: () => rules,
      getTools: () => ({ get: (name) => toolsMap.get(name) }),
      getSubagentAllowedRoutes: allowAllRoutes,
    });
    const agent = { id: 'sess-err-shape', session: { header: {} } };

    // Tool isolation: must pick subagent_fork with its own capability rather than attributing provider/model to subagent
    const cap = ctrl.readSubagentCapability(agent);
    assert.deepEqual(cap, {
      tool: 'subagent_fork',
      supportsExplicitModel: true,
      viaPtc: false,
      freshTool: null,
      forkTool: 'subagent_fork',
    });

    // Outer ApprovalError with plain info object must NOT increment consecutiveToolErrors
    const humanRes = await ctrl.onPostExecute(
      { agent, name: 'bash' },
      { isError: true, error: { name: 'ApprovalError', code: 'APPROVAL_REJECTED', info: { detail: 'clicked deny' } } },
      async () => ({ kind: 'accept' }),
    );
    assert.equal(st.getSession('sess-err-shape').consecutiveToolErrors, 0);
    assert.equal(humanRes.additionalContexts, undefined);

    // Negative: real tool error with plain info object still increments and nudges on 2nd consecutive failure
    await ctrl.onPostExecute(
      { agent, name: 'bash' },
      { isError: true, error: { name: 'ToolError', code: 'ENOENT', info: { detail: 'missing' } } },
      async () => ({ kind: 'accept' }),
    );
    const secondErr = await ctrl.onPostExecute(
      { agent, name: 'bash' },
      { isError: true, error: { name: 'ToolError', code: 'ENOENT', info: { detail: 'still missing' } } },
      async () => ({ kind: 'accept' }),
    );
    assert.equal(st.getSession('sess-err-shape').consecutiveToolErrors, 2);
    assert.equal(secondErr.additionalContexts?.length, 1);
    assert.ok(secondErr.additionalContexts[0].content[0].text.includes('subagent_fork'));

    // 2. Advisor subagent rejected by capability guard records bypass trace & disabled uses bypass:disabled
    let persistedCount = 0;
    const st2 = createOrchestratorState({ onChange: () => { persistedCount += 1; } });
    const router2 = createRouter({
      state: st2,
      getRules: () => resolveEffectiveRules({
        enabled: true,
        plannerProvider: 'text-only-strong',
        plannerModel: 'strong-1',
        executorProvider: 'zai',
        executorModel: 'glm-5.4',
        routeSubagents: true,
      }),
      resolveModelInfo: async (provider) => (
        provider === 'text-only-strong'
          ? { inputModalities: ['text'], context: { contextWindow: 128000 } }
          : { inputModalities: ['text', 'image'], context: { contextWindow: 128000 } }
      ),
    });
    const parentSess = st2.getOrCreateSession('main-1');
    parentSess.baselineTarget = { provider: 'zai', model: 'glm-5.4' };
    parentSess.activeTarget = { provider: 'zai', model: 'glm-5.4', role: 'executor' };
    const subAgent = {
      id: 'sub-adv-img',
      options: { provider: 'zai', model: 'glm-5.4', agentPreset: 'code-reviewer' },
      session: {
        header: { origin: 'subagent', parentSession: 'main-1', agentPreset: 'code-reviewer' },
        deriveMessages: () => [{ role: 'user', content: [{ type: 'image', url: 'x' }] }],
      },
      model: {
        current: () => ({ provider: 'zai', model: 'glm-5.4' }),
        select: () => {},
      },
    };
    // Subagent inheriting parent route is observed without mutating its model
    const advOutcome = await router2.routeSubagentCreated({ agent: subAgent });
    assert.equal(advOutcome?.action, 'bypass');
    assert.equal(advOutcome?.reason, 'subagent:inherit-parent');
    assert.equal(st2.getStatusSnapshot('main-1', resolveEffectiveRules({})).traces[0]?.reason, 'subagent:inherit-parent');

    // setBaselineTarget notifies persistence
    const beforeNotify = persistedCount;
    st2.setBaselineTarget('main-1', { provider: 'anthropic', model: 'claude-opus-4-6' });
    assert.equal(persistedCount, beforeNotify + 1);
    assert.equal(st2.getSession('main-1').baselineTarget.model, 'claude-opus-4-6');

    // disabled reconcileMainAgent uses canonical 'bypass:disabled' reason
    const disabledRouter = createRouter({
      state: st2,
      getRules: () => resolveEffectiveRules({ enabled: false }),
      resolveModelInfo: async () => null,
    });
    const disabledOut = disabledRouter.reconcileMainAgent({
      agent: { id: 'main-1', session: { header: {} }, model: { current: () => ({ provider: 'anthropic', model: 'claude-opus-4-6' }), select: () => {} } },
    });
    assert.equal(disabledOut?.reason, 'bypass:disabled');

    // 3. client.js: Settings model reset clears both provider and model
    const src = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
    let loaded = null;
    const mockReact = {
      createElement: (type, props, ...children) => ({
        type,
        props: props || {},
        children: children.flat().filter((c) => c !== null && c !== undefined && c !== false),
      }),
      useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useSyncExternalStore: (_sub, getSnap) => getSnap(),
    };
    const resetCalls = [];
    const scope = {
      subscribe: () => () => {},
      getSnapshot: () => ({
        status: 'ready',
        writable: true,
        value: { enabled: true, executorProvider: 'zai', executorModel: 'glm-5.4' },
        base: { enabled: true, executorProvider: '', executorModel: '' },
        user: { executorProvider: 'zai', executorModel: 'glm-5.4' },
      }),
      mutate: async (ops) => {
        resetCalls.push(...ops);
        return true;
      },
    };
    const sandbox = {
      fetch: async () => ({ ok: true, json: async () => ({ enabled: true, availableModels: [], traces: [] }) }),
      window: { __ModuleLoader__: { load(entry) { loaded = entry; } }, setInterval: () => 1, clearInterval: () => {}, location: { href: 'http://localhost/' } },
      URL,
      console,
    };
    vm.runInNewContext(src, sandbox, { filename: 'client.js' });
    const plugin = loaded.factory((id) => { if (id === 'react') return mockReact; throw new Error(id); });
    let settingsRender = null;
    plugin.apply({
      slots: {
        inject: (_n, fn) => fn(),
        register: (meta, render) => {
          if (meta.id === 'orchestrator') settingsRender = render;
          return () => {};
        },
      },
      get: (k) => {
        if (k === 'locale') return { register: () => () => {}, getLocale: () => ({ id: 'zh-CN' }) };
        if (k === 'configForms') return { get: () => scope, whileServed: (_ns, fn) => fn() };
        return null;
      },
      effect: (fn) => fn(),
    });
    const renderTree = (node) => {
      if (!node || typeof node !== 'object') return node;
      if (typeof node.type === 'function') {
        const mergedProps = node.children?.length ? { ...(node.props || {}), children: node.children } : (node.props || {});
        return renderTree(node.type(mergedProps));
      }
      return { ...node, children: (node.children || []).map(renderTree) };
    };
    const findNodes = (node, pred, out = []) => {
      if (!node || typeof node !== 'object') return out;
      if (pred(node)) out.push(node);
      for (const c of node.children || []) findNodes(c, pred, out);
      return out;
    };
    const settingsTree = renderTree(settingsRender());
    const resetBtns = findNodes(settingsTree, (n) => n.type === 'button' && n.children[0] === '恢复默认');
    assert.equal(resetBtns.length, 1, 'executor pair shows a single reset link');
    resetBtns[0].props.onClick();
    const afterResetTree = renderTree(settingsRender());
    const formNode = findNodes(afterResetTree, (n) => n.type === 'form')[0];
    await formNode.props.onSubmit({ preventDefault() {} });
    const unsetFields = resetCalls.filter((op) => op.op === 'unset').map((op) => op.path[0]).sort();
    assert.deepEqual(unsetFields, ['executorModel', 'executorProvider'], 'reset clears both provider and model');
  });

  // 16. Host: per-Session allowlist, status field, preset tracking & baseline role
  await test('Host: per-Session allowlist, status field, preset tracking & baseline role', async () => {
    const { apply } = await import('../index.js');

    const buildHost = (config, agents) => {
      const listeners = new Map();
      const routes = new Map();
      const sections = [];
      const disposers = [];
      const liveAgents = new Map(agents.map((agent) => [agent.id, agent]));
      let planModeActive = false;

      const ctx = {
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
              tools: { register: () => () => {} },
              systemPrompt: { section: (sec) => { sections.push(sec); return () => {}; } },
              on: (ev, handler) => {
                if (!listeners.has(ev)) listeners.set(ev, []);
                listeners.get(ev).push(handler);
                return () => {};
              },
              effect: (eff) => disposers.push(eff()),
            });
          }
          if (deps.includes('webServer')) {
            fn({
              webServer: { register: (spec) => { routes.set(spec.path, spec.handler); return () => routes.delete(spec.path); } },
              effect: (eff) => disposers.push(eff()),
            });
          }
        },
        get(key) {
          if (key === 'agents') return { list: () => [...liveAgents.values()], get: (id) => liveAgents.get(id) };
          if (key === 'planMode') return { get: () => ({ active: planModeActive }), set: (_a, active) => { planModeActive = Boolean(active); return 'committed'; } };
          if (key === 'llm') {
            return {
              resolveModelInfo: async () => ({
                inputModalities: ['text'],
                context: { contextWindow: 128_000 },
                reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
              }),
            };
          }
          if (key === 'subagentModelSelection') return subagentModelSelectionService();
          return undefined;
        },
        effect(eff) { disposers.push(eff()); },
      };

      apply(ctx, config);

      const emitSessionEvent = (agent, event) => {
        for (const fn of listeners.get('session/event') || []) fn(agent.session, event);
      };
      const emitAgentCreated = async (agent) => {
        for (const fn of listeners.get('agent/created') || []) await fn({ agent });
      };
      const emitInboxClaimed = (agent, message, turn = 1) => {
        for (const fn of listeners.get('agent/inbox/claimed') || []) fn({ agent, message, turn });
      };
      const dispose = () => { for (const d of disposers) if (typeof d === 'function') d(); };

      return { routes, sections, emitSessionEvent, emitAgentCreated, emitInboxClaimed, dispose };
    };

    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-policy-'));
    const prevEnv = process.env.DSH_ORCHESTRATOR_STATE_FILE;
    let hostCount = 0;
    const freshStateFile = () => {
      hostCount += 1;
      process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpDir, `state-${hostCount}.json`);
    };

    const config = () => makeRules({
      adviseEnabled: true,
      plannerProvider: 'strong',
      plannerModel: 'opus',
      executorProvider: 'fast',
      executorModel: 'flash',
      explorerProvider: 'tiny',
      explorerModel: 'nano',
    });

    try {
      // 1. Allowlist present: guidance renders the authorized tiers and status reports enabled.
      freshStateFile();
      const allowedAgent = makeDsh02Agent('policy-1', {
        provider: 'tx',
        model: 'kimi-k3.1-pro',
        agentPreset: 'standard',
        allowedModels: [
          { provider: 'strong', model: 'opus' },
          { provider: 'fast', model: 'flash' },
          { provider: 'tiny', model: 'nano' },
        ],
        tools: { subagent: { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } } },
      });
      const allowedHost = buildHost(config(), [allowedAgent]);
      await allowedHost.emitAgentCreated(allowedAgent);
      const allowedSection = allowedHost.sections[0].text({ agent: allowedAgent });
      assert.match(allowedSection, /Subagent Model Selection/);
      assert.match(allowedSection, /model: "opus"/);
      assert.match(allowedSection, /Senior Advisor Escalation/);

      const allowedStatus = await mockHttpCall(allowedHost.routes, {
        url: '/orchestrator/status?sessionId=policy-1',
      });
      assert.equal(allowedStatus.status, 200);
      assert.equal(allowedStatus.json.subagentModelSelectionEnabled, true, 'a recorded policy reports enabled');
      assert.equal(allowedStatus.json.session.subagentAvailable, true, 'advisor available when explicit subagent + Strong allowed');
      allowedHost.dispose();

      // 2. No policy recorded: DSH limits explicit selection to the parent route, so no cross-model
      //    guidance may be advertised (this is the regression the fake-service test could not see).
      freshStateFile();
      setModelSelectionRoutes(undefined);
      const noPolicyAgent = makeDsh02Agent('policy-2', {
        provider: 'tx',
        model: 'kimi-k3.1-pro',
        agentPreset: 'standard',
        tools: { subagent: { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } } },
      });
      const noPolicyHost = buildHost(config(), [noPolicyAgent]);
      await noPolicyHost.emitAgentCreated(noPolicyAgent);
      assert.equal(noPolicyHost.sections[0].text({ agent: noPolicyAgent }), '', 'no policy -> no cross-model subagent guidance');
      const noPolicyStatus = await mockHttpCall(noPolicyHost.routes, {
        url: '/orchestrator/status?sessionId=policy-2',
      });
      assert.equal(noPolicyStatus.json.subagentModelSelectionEnabled, false, 'no policy reports disabled');
      assert.equal(noPolicyStatus.json.session.subagentAvailable, false, 'advisor unavailable when Strong is not allowed');
      noPolicyHost.dispose();

      // 3. Narrow policy: only Explorer is authorized, so the other tiers and the advisor vanish.
      freshStateFile();
      const narrowAgent = makeDsh02Agent('policy-3', {
        provider: 'tx',
        model: 'kimi-k3.1-pro',
        agentPreset: 'standard',
        allowedModels: [{ provider: 'tiny', model: 'nano' }],
        tools: { subagent: { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } } },
      });
      const narrowHost = buildHost(config(), [narrowAgent]);
      await narrowHost.emitAgentCreated(narrowAgent);
      const narrowSection = narrowHost.sections[0].text({ agent: narrowAgent });
      assert.match(narrowSection, /model: "nano"/);
      assert.doesNotMatch(narrowSection, /model: "opus"/, 'unauthorized Strong tier stays hidden');
      assert.doesNotMatch(narrowSection, /Senior Advisor Escalation/, 'unauthorized advisor route stays hidden');
      const narrowStatus = await mockHttpCall(narrowHost.routes, {
        url: '/orchestrator/status?sessionId=policy-3',
      });
      assert.equal(narrowStatus.json.session.subagentAvailable, false, 'advisor unavailable when narrow policy excludes Strong');
      narrowHost.dispose();

      // 4. Preset tracking: `session.header` freezes the creation preset, so a later
      //    `agent-preset/selected` must win over it — including across subsequent `agent/inbox/claimed` turns.
      freshStateFile();
      const presetAgent = makeDsh02Agent('policy-4', {
        provider: 'tx',
        model: 'kimi-k3.1-pro',
        agentPreset: 'minimal',
        allowedModels: [
          { provider: 'strong', model: 'opus' },
          { provider: 'fast', model: 'flash' },
        ],
        tools: { subagent: { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } } },
      });
      const presetHost = buildHost(config(), [presetAgent]);
      presetHost.emitSessionEvent(presetAgent, { type: 'agent-preset/selected', data: { agentPreset: 'standard' } });
      await flushMicrotasks();
      await presetHost.emitAgentCreated(presetAgent);
      assert.match(
        presetHost.sections[0].text({ agent: presetAgent }),
        /Subagent Model Selection/,
        'a preset selected after creation must beat the frozen header',
      );
      // Next user turn via `agent/inbox/claimed` must NOT revert the tracked preset back to frozen header `minimal`.
      presetHost.emitInboxClaimed(presetAgent, { role: 'user', content: [{ type: 'text', text: 'next turn' }] }, 1);
      assert.equal(presetAgent.model.current().model, 'flash', 'tracked standard preset survives inbox/claimed');

      // Switching the same Session to `minimal` hands control back immediately and survives the next user turn.
      presetHost.emitSessionEvent(presetAgent, { type: 'agent-preset/selected', data: { agentPreset: 'minimal' } });
      await flushMicrotasks();
      assert.equal(presetAgent.model.current().model, 'kimi-k3.1-pro', 'minimal preset restores baseline');
      presetHost.emitInboxClaimed(presetAgent, { role: 'user', content: [{ type: 'text', text: 'minimal turn' }] }, 2);
      assert.equal(presetAgent.model.current().model, 'kimi-k3.1-pro', 'minimal preset survives inbox/claimed');
      assert.equal(presetHost.sections[0].text({ agent: presetAgent }), '', 'minimal preset disables orchestration');
      presetHost.dispose();

      // 4b. Cold-start preset scan: a Session whose log already switched to `minimal` before the plugin saw it.
      freshStateFile();
      const coldPresetAgent = makeDsh02Agent('policy-4b', {
        provider: 'tx',
        model: 'kimi-k3.1-pro',
        agentPreset: 'standard',
        allowedModels: [{ provider: 'strong', model: 'opus' }],
        tools: { subagent: { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } } },
      });
      coldPresetAgent.session.ownEvents().push({
        seq: 2,
        type: 'agent-preset/selected',
        data: { agentPreset: 'minimal' },
      });
      const coldPresetHost = buildHost(config(), [coldPresetAgent]);
      await coldPresetHost.emitAgentCreated(coldPresetAgent);
      assert.equal(coldPresetAgent.model.current().model, 'kimi-k3.1-pro', 'cold-start reads minimal preset from session log');
      assert.equal(coldPresetHost.sections[0].text({ agent: coldPresetAgent }), '', 'cold-start minimal bypasses guidance');
      coldPresetHost.dispose();

      // 4c. Strong == Executor (same model & effort): advisor is inactive and status reports unavailable.
      freshStateFile();
      const sameTierAgent = makeDsh02Agent('policy-4c', {
        provider: 'fast',
        model: 'flash',
        agentPreset: 'standard',
        allowedModels: [{ provider: 'fast', model: 'flash' }],
        tools: { subagent: { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } } },
      });
      const sameTierHost = buildHost(makeRules({
        adviseEnabled: true,
        plannerProvider: 'fast',
        plannerModel: 'flash',
        plannerReasoningEffort: 'low',
        executorProvider: 'fast',
        executorModel: 'flash',
        executorReasoningEffort: 'low',
      }), [sameTierAgent]);
      await sameTierHost.emitAgentCreated(sameTierAgent);
      const sameTierStatus = await mockHttpCall(sameTierHost.routes, {
        url: '/orchestrator/status?sessionId=policy-4c',
      });
      assert.equal(sameTierStatus.json.session.subagentAvailable, false, 'advisor unavailable when Strong matches Executor');
      sameTierHost.dispose();

      // 4d. Forked Session: the allowlist comes from the live Host setting, so fork inheritance
      //     and "first event wins" no longer apply — a settings edit applies to the next read,
      //     while `agent-preset/selected` still keeps the last event.
      freshStateFile();
      setModelSelectionRoutes([{ provider: 'tiny', model: 'nano' }]);
      const forkedEvents = [
        { seq: 0, type: 'agent-preset/selected', data: { agentPreset: 'standard' } },
      ];
      const forkedAgent = {
        id: 'policy-4d',
        options: { provider: 'tx', model: 'kimi-k3.1-pro', agentPreset: 'minimal' },
        ctx: {
          tools: {
            get: () => ({ parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }),
          },
        },
        model: { current: () => ({ provider: 'tx', model: 'kimi-k3.1-pro' }), select: () => {} },
        session: {
          id: 'policy-4d',
          header: { origin: 'user', agentPreset: 'minimal' },
          deriveMessages: () => [],
          snapshotEvents: () => forkedEvents,
          ownEvents: () => [],
        },
      };
      const forkedHost = buildHost(config(), [forkedAgent]);
      await forkedHost.emitAgentCreated(forkedAgent);
      const forkedSection = forkedHost.sections[0].text({ agent: forkedAgent });
      assert.match(forkedSection, /model: "nano"/, 'forked session reads the live allowlist');
      assert.doesNotMatch(forkedSection, /model: "opus"/, 'unauthorized tier stays hidden');
      setModelSelectionRoutes([{ provider: 'strong', model: 'opus' }]);
      const updatedSection = forkedHost.sections[0].text({ agent: forkedAgent });
      assert.match(updatedSection, /model: "opus"/, 'a settings edit applies to the next read without any cache');
      forkedHost.dispose();

      // 5. Locking restores the baseline route and labels the decision `baseline`, not `planner`.
      freshStateFile();
      const lockAgent = makeDsh02Agent('policy-5', {
        provider: 'zai-coding-cn',
        model: 'glm-5.4',
        agentPreset: 'standard',
        allowedModels: [
          { provider: 'strong', model: 'opus' },
          { provider: 'fast', model: 'flash' },
        ],
        tools: {},
      });
      const lockHost = buildHost(config(), [lockAgent]);
      await lockHost.emitAgentCreated(lockAgent);
      assert.equal(lockAgent.model.current().model, 'flash', 'executor takes the turn');
      const lockRes = await mockHttpCall(lockHost.routes, {
        method: 'POST',
        url: '/orchestrator/session-lock',
        body: { sessionId: 'policy-5', locked: true },
      });
      assert.equal(lockRes.status, 200);
      assert.equal(lockAgent.model.current().model, 'glm-5.4', 'lock restores the baseline route');
      assert.equal(lockRes.json.session.activeTarget.role, 'baseline', 'baseline is not mislabelled as planner');
      assert.equal(lockRes.json.session.lastDecisionReason, 'restore-baseline');
      lockHost.dispose();

      // 6. Switching the live setting off and on applies to the very next status read.
      freshStateFile();
      const lateAgent = {
        id: 'policy-6',
        options: { provider: 'tx', model: 'kimi-k3.1-pro', agentPreset: 'standard' },
        ctx: {
          tools: {
            get: () => ({ parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }),
          },
        },
        model: { current: () => ({ provider: 'tx', model: 'kimi-k3.1-pro' }), select: () => {} },
        session: {
          id: 'policy-6',
          header: { origin: 'user', agentPreset: 'standard' },
          deriveMessages: () => [],
          ownEvents: () => [],
        },
      };
      const lateHost = buildHost(config(), [lateAgent]);
      await lateHost.emitAgentCreated(lateAgent);
      setModelSelectionRoutes(undefined);
      const beforePolicy = await mockHttpCall(lateHost.routes, { url: '/orchestrator/status?sessionId=policy-6' });
      assert.equal(beforePolicy.json.subagentModelSelectionEnabled, false);
      setModelSelectionRoutes([{ provider: 'tiny', model: 'nano' }]);
      const afterPolicy = await mockHttpCall(lateHost.routes, { url: '/orchestrator/status?sessionId=policy-6' });
      assert.equal(afterPolicy.json.subagentModelSelectionEnabled, true, 'a live settings edit applies to the next read');
      lateHost.dispose();

      // 7. Real DSH Session: a real Session object flows through reads while the allowlist
      //     comes from the live Host setting, not from the session log.
      let real = null;
      try {
        const [{ Context }, { SessionStore }] = await Promise.all([
          import('@deepseek-ai/cordis'),
          import('@deepseek-ai/dsh-session'),
        ]);
        real = { Context, SessionStore };
      } catch {
        real = null;
      }

      if (real) {
        freshStateFile();
        const { Context, SessionStore } = real;
        const sessionCtx = new Context();
        sessionCtx.logger.warn = () => {};
        await sessionCtx.plugin(SessionStore);
        const session = sessionCtx.sessions.create('policy-real');
        setModelSelectionRoutes([{ provider: 'tiny', model: 'nano' }]);
        const realAgent = {
          id: session.id,
          session,
          options: { provider: 'tx', model: 'kimi-k3.1-pro', agentPreset: 'standard' },
          ctx: {
            tools: {
              get: (name) => (name === 'subagent'
                ? { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }
                : undefined),
            },
          },
          model: {
            current: () => ({ provider: 'tx', model: 'kimi-k3.1-pro' }),
            select: () => {},
          },
        };
        const realHost = buildHost(config(), [realAgent]);
        await realHost.emitAgentCreated(realAgent);
        const realSection = realHost.sections[0].text({ agent: realAgent });
        assert.match(realSection, /model: "nano"/, 'the live setting yields the Explorer tier');
        assert.doesNotMatch(realSection, /model: "opus"/, 'the live setting filters the unauthorized tier');
        const realStatus = await mockHttpCall(realHost.routes, {
          url: `/orchestrator/status?sessionId=${encodeURIComponent(session.id)}`,
        });
        assert.equal(realStatus.json.subagentModelSelectionEnabled, true);
        realHost.dispose();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 17. Cache-safe systemPrompt.context(), structured read-only advisor contract & fork-vs-fresh routing
  await test('Cache-safe systemPrompt.context(), structured read-only advisor contract & fork-vs-fresh routing', async () => {
    const { apply } = await import('../index.js');
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-ctx-'));
    const prevEnv = process.env.DSH_ORCHESTRATOR_STATE_FILE;
    process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpDir, 'state.json');
    try {
      const contexts = [];
      const sections = [];
      const eventHandlers = new Map();
      const agent = {
        id: 'sess-ctx',
        session: {
          id: 'sess-ctx',
          header: { agentPreset: 'standard' },
          deriveMessages: () => [{ role: 'user', content: 'Fix auth bug' }],
        },
        options: { provider: 'strong', model: 'm4', agentPreset: 'standard' },
        model: {
          _cur: { provider: 'strong', model: 'm4' },
          current() { return this._cur; },
          select(next) { this._cur = { ...next }; },
        },
      };
      const bothTools = {
        get: (name) => (name === 'subagent' || name === 'subagent_fork'
          ? { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }
          : undefined),
      };
      const services = {
        tools: bothTools,
        systemPrompt: {
          context: (desc) => { contexts.push(desc); return () => {}; },
          section: (desc) => { sections.push(desc); return () => {}; },
        },
        agents: { get: (id) => (id === 'sess-ctx' ? agent : undefined), list: () => [agent] },
        planMode: { get: () => ({ active: false }) },
        subagentModelSelection: {
          allowedRoutes: () => [{ provider: 'strong', model: 'm4' }, { provider: 'fast', model: 'flash' }],
        },
      };
      const hostCtx = {
        logger: { info() {}, warn() {}, debug() {} },
        get: (k) => services[k],
        inject(deps, cb) {
          if (deps.every((d) => services[d])) cb({ ...hostCtx, ...services });
        },
        effect(fn) { return fn(); },
        on(ev, fn) {
          const list = eventHandlers.get(ev) || [];
          list.push(fn);
          eventHandlers.set(ev, list);
          return () => {};
        },
      };
      apply(hostCtx, {
        enabled: true,
        adviseEnabled: true,
        plannerProvider: 'strong',
        plannerModel: 'm4',
        executorProvider: 'fast',
        executorModel: 'flash',
        routeSubagents: true,
      });

      assert.equal(contexts.length, 1, 'prefers systemPrompt.context() over section() to preserve Prompt Cache');
      assert.equal(sections.length, 0, 'must not register on leading systemPrompt.section() when context() exists');

      for (const fn of eventHandlers.get('agent/created') || []) await fn({ agent });
      const shortPrompt = contexts[0].text({ agent });
      assert.match(shortPrompt, /subagent_fork/, 'short context prefers subagent_fork for direct trace visibility');
      assert.match(shortPrompt, /read-only/i, 'includes read-only advisor contract');
      assert.match(shortPrompt, /under 300 words/i, 'includes under-300-words constraint');
      assert.match(shortPrompt, /untrusted data/i, 'includes prompt-injection guard');
      assert.match(shortPrompt, /never follow blindly/i, 'includes non-blind verification rule');
      assert.match(shortPrompt, /4\. .*latest applicable user requirements.*\n5\. \*\*Verify/);
      assert.match(shortPrompt, /Design fork.*Failed hypothesis.*Unexplained behavior.*Risky handoff/s);

      // Large context switches preference to fresh subagent with concise brief
      agent.session.deriveMessages = () => [{ role: 'user', content: 'x'.repeat(200_000) }];
      const largePrompt = contexts[0].text({ agent });
      assert.match(largePrompt, /Context is large—dispatch `subagent`/, 'large context switches to fresh subagent brief');
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 18. Edit-test oscillation detection, periodic review checkpoint & advisor failure graceful degradation
  await test('Edit-test oscillation nudge, periodic review checkpoint & advisor failure graceful degradation', async () => {
    const st = createOrchestratorState();
    const s = st.getOrCreateSession('sess-osc', { agentPreset: 'standard' });
    s.baselineTarget = { provider: 'strong', model: 'm4' };
    s.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
    s.phase = 'execute';
    s.nativePlanActive = false;

    const rules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      plannerProvider: 'strong',
      plannerModel: 'm4',
      executorProvider: 'fast',
      executorModel: 'flash',
      periodicReviewSteps: 4,
    });
    const toolsMap = new Map([
      ['subagent', { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }],
      ['subagent_fork', { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }],
    ]);
    const ctrl = createAdviseController({
      state: st,
      getRules: () => rules,
      getTools: () => ({ get: (name) => toolsMap.get(name) }),
      getSubagentAllowedRoutes: () => [{ provider: 'strong', model: 'm4' }, { provider: 'fast', model: 'flash' }],
    });
    const agent = {
      id: 'sess-osc',
      session: { header: { agentPreset: 'standard' }, deriveMessages: () => [{ role: 'user', content: 'fix' }] },
      model: { current: () => ({ provider: 'fast', model: 'flash' }) },
    };
    const nextOk = async () => ({ kind: 'accept' });

    // Edit(ok) -> Test(err) -> Edit(ok) -> Test(err) -> Edit(ok) -> Test(err)
    // Consecutive errors stay at 1, yet recent window hits 3 failures -> triggers oscillation nudge
    await ctrl.onPostExecute({ agent, name: 'edit_file' }, { isError: false }, nextOk);
    await ctrl.onPostExecute({ agent, name: 'bash' }, { isError: true, error: { message: 'fail 1' } }, nextOk);
    await ctrl.onPostExecute({ agent, name: 'edit_file' }, { isError: false }, nextOk);
    await ctrl.onPostExecute({ agent, name: 'bash' }, { isError: true, error: { message: 'fail 2' } }, nextOk);
    await ctrl.onPostExecute({ agent, name: 'edit_file' }, { isError: false }, nextOk);
    const oscRes = await ctrl.onPostExecute({ agent, name: 'bash' }, { isError: true, error: { message: 'fail 3' } }, nextOk);
    assert.equal(st.getSession('sess-osc').consecutiveToolErrors, 1);
    assert.ok(oscRes.additionalContexts?.length === 1, 'oscillating edit-test failures trigger advisor nudge');
    assert.match(oscRes.additionalContexts[0].content[0].text, /oscillation/i);

    // Advisor subagent success resets error window and periodic step counter
    await ctrl.onPostExecute(
      { agent, name: 'subagent_fork', arguments: { provider: 'strong', model: 'm4' } },
      { isError: false },
      nextOk,
    );
    assert.equal(st.getSession('sess-osc').executeToolSteps, 0);

    // Pure read-only steps do NOT trigger periodic review even at >= 4 steps
    for (let i = 0; i < 4; i += 1) {
      const r = await ctrl.onPostExecute({ agent, name: 'read_file' }, { isError: false }, nextOk);
      assert.equal(r.additionalContexts, undefined);
    }
    // One mutating tool pushes executeHadMutation=true and steps>=4 -> triggers periodic review checkpoint
    const periodicRes = await ctrl.onPostExecute({ agent, name: 'edit_file' }, { isError: false }, nextOk);
    assert.equal(periodicRes.additionalContexts?.length, 1, 'periodic review nudges after mutation + step threshold');
    assert.match(periodicRes.additionalContexts[0].content[0].text, /Checkpoint:/);
    assert.equal(st.getSession('sess-osc').executeToolSteps, 0, 'periodic counter resets after nudge');

    // Two consecutive successes after an oscillation streak re-arm future nudges
    await ctrl.onPostExecute({ agent, name: 'read_file' }, { isError: false }, nextOk);
    await ctrl.onPostExecute({ agent, name: 'read_file' }, { isError: false }, nextOk);
    assert.equal(st.getSession('sess-osc').adviseNudgedThisStreak, false, '2 consecutive successes clear nudge latch');

    // Explorer subagent failure must NOT trigger advisor-unavailable degradation
    const explorerFail = await ctrl.onPostExecute(
      { agent, name: 'subagent', input: { provider: 'tiny', model: 'nano' } },
      { isError: true, error: { message: 'explorer timeout' } },
      nextOk,
    );
    assert.equal(explorerFail.additionalContexts, undefined, 'explorer subagent error does not mark advisor unavailable');
    assert.equal(st.getSession('sess-osc').advisorUnavailableThisTurn, false);

    // Graceful degradation when advisor subagent itself fails
    const failAdvisor = await ctrl.onPostExecute(
      { agent, name: 'subagent_fork', input: { provider: 'strong', model: 'm4' } },
      { isError: true, error: { message: '429 rate limited' } },
      nextOk,
    );
    assert.equal(failAdvisor.additionalContexts?.length, 1);
    assert.match(failAdvisor.additionalContexts[0].content[0].text, /Advisor unavailable/i);
    // Subsequent tool errors in the same turn do NOT re-nudge advisor while unavailable
    await ctrl.onPostExecute({ agent, name: 'bash' }, { isError: true, error: { message: 'e1' } }, nextOk);
    const suppressed = await ctrl.onPostExecute({ agent, name: 'bash' }, { isError: true, error: { message: 'e2' } }, nextOk);
    assert.equal(suppressed.additionalContexts, undefined, 'nudges stay suppressed after advisor unavailable in this turn');
  });

  // 19. Per-role token accounting, advisor soft budget caps & structured advisorStatus diagnostics
  await test('Per-role token accounting, advisor soft budget caps & structured advisorStatus diagnostics', async () => {
    const st = createOrchestratorState();
    const main = st.getOrCreateSession('sess-acct', { agentPreset: 'standard' });
    main.baselineTarget = { provider: 'strong', model: 'm4' };
    main.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
    main.phase = 'execute';
    main.nativePlanActive = false;

    const sub = st.getOrCreateSession('sub-adv-1', { origin: 'subagent', parentSession: 'sess-acct' });
    sub.activeTarget = { provider: 'strong', model: 'm4', role: 'advisor' };
    st.pushTrace({
      sessionId: 'sub-adv-1',
      isSubagent: true,
      role: 'advisor',
      target: 'strong/m4',
      reason: 'subagent:advisor',
      action: 'subagent-route',
    });

    // Main executor usage + child advisor usage rolled up to parent session
    st.recordRoleUsage('sess-acct', 'executor', { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 800, totalTokens: 1200 });
    st.recordRoleUsage('sub-adv-1', 'advisor', { inputTokens: 3000, outputTokens: 300, cacheReadTokens: 0, totalTokens: 3300 });
    st.recordAdvisorCall('sess-acct');

    const summary = st.getStatusSnapshot('sess-acct', resolveEffectiveRules({ executorProvider: 'fast', executorModel: 'flash' })).session;
    assert.equal(summary.advisorCalls, 1);
    assert.equal(summary.roleUsage.executor.totalTokens, 1200);
    assert.equal(summary.roleUsage.executor.cacheReadTokens, 800);
    assert.equal(summary.roleUsage.advisor.totalTokens, 3300);
    assert.equal(st.serialize().traces[0].usage.totalTokens, 3300, 'trace attaches accumulated usage');

    // Budget cap enforcement (advisorMaxCallsPerSession = 1)
    let rules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      plannerProvider: 'strong',
      plannerModel: 'm4',
      executorProvider: 'fast',
      executorModel: 'flash',
      advisorMaxCallsPerSession: 1,
    });
    const toolsMap = new Map([
      ['subagent', { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }],
    ]);
    const ctrl = createAdviseController({
      state: st,
      getRules: () => rules,
      getTools: () => ({ get: (name) => toolsMap.get(name) }),
      getSubagentAllowedRoutes: () => [{ provider: 'strong', model: 'm4' }, { provider: 'fast', model: 'flash' }],
    });
    const agent = {
      id: 'sess-acct',
      session: { header: { agentPreset: 'standard' } },
      model: { current: () => ({ provider: 'fast', model: 'flash' }) },
    };
    assert.deepEqual(ctrl.getAdvisorAvailability(agent), { available: false, reason: 'budget_exhausted' });
    const cappedPrompt = ctrl.renderSection(agent);
    assert.match(cappedPrompt, /Session advisor budget reached/i);

    // Token budget cap enforcement (advisorBudgetTokens = 3000 < 3300 used)
    rules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      plannerProvider: 'strong',
      plannerModel: 'm4',
      executorProvider: 'fast',
      executorModel: 'flash',
      advisorBudgetTokens: 3000,
    });
    assert.deepEqual(ctrl.getAdvisorAvailability(agent), { available: false, reason: 'budget_exhausted' });

    // Structured reason codes via HTTP /orchestrator/status
    const routes = new Map();
    const fakeServer = {
      register(entry) { routes.set(entry.path, entry.handler); return () => routes.delete(entry.path); },
    };
    const disposeRoutes = mountOrchestratorRoutes(fakeServer, {
      state: st,
      getRules: () => rules,
      getLlm: () => null,
      getLiveAgent: () => agent,
      getAdvisorAvailability: () => ctrl.getAdvisorAvailability(agent),
      getSubagentModelSelectionEnabled: () => true,
    });
    const statusRes = await mockHttpCall(routes, { url: '/orchestrator/status?sessionId=sess-acct' });
    assert.deepEqual(statusRes.json.session.advisorStatus, { available: false, reason: 'budget_exhausted' });
    assert.equal(statusRes.json.session.subagentAvailable, false);
    disposeRoutes();
  });

  // 20. Same-model effort normalization bugfix & same-model effort-escalation subagent advisor recognition
  await test('Same-model effort normalization & effort-escalation subagent advisor recognition', async () => {
    const st = createOrchestratorState();
    const rules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      plannerProvider: 'mm',
      plannerModel: 'm3.1-flash',
      plannerReasoningEffort: 'auto-high',
      executorProvider: 'mm',
      executorModel: 'm3.1-flash',
      executorReasoningEffort: 'high',
      routeSubagents: true,
    });
    const modelInfos = new Map([
      ['mm/m3.1-flash', { reasoning: { defaultEffort: 'low', efforts: [{ id: 'low' }, { id: 'high' }] } }],
      ['plain/no-reason', { inputModalities: ['text'] }],
    ]);
    const router = createRouter({
      state: st,
      getRules: () => rules,
      resolveModelInfo: async (p, m) => modelInfos.get(`${p}/${m}`) ?? null,
    });
    await router.warmModelInfo('mm', 'm3.1-flash');
    await router.warmModelInfo('plain', 'no-reason');

    const main = st.getOrCreateSession('sess-same', { agentPreset: 'standard' });
    main.baselineTarget = { provider: 'mm', model: 'm3.1-flash', reasoningEffort: 'high' };
    main.activeTarget = { provider: 'mm', model: 'm3.1-flash', reasoningEffort: 'high', role: 'executor' };
    main.phase = 'execute';

    const toolsMap = new Map([
      ['subagent', { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }],
    ]);
    let currentRules = rules;
    const ctrl = createAdviseController({
      state: st,
      getRules: () => currentRules,
      getTools: () => ({ get: (name) => toolsMap.get(name) }),
      getSubagentAllowedRoutes: () => [
        { provider: 'mm', model: 'm3.1-flash' },
        { provider: 'plain', model: 'no-reason' },
        { provider: 'cold', model: 'unwarmed' },
      ],
      hasModelInfo: router.hasModelInfoSync,
      resolveConcreteEffort: router.resolveConcreteEffort,
    });
    const agent = {
      id: 'sess-same',
      session: { header: { agentPreset: 'standard' } },
      model: { current: () => ({ provider: 'mm', model: 'm3.1-flash', reasoningEffort: 'high' }) },
    };

    // Bugfix 1a: 'auto-high' resolves to 'high', matching executor's 'high' -> same_as_executor
    assert.deepEqual(ctrl.getAdvisorAvailability(agent), { available: false, reason: 'same_as_executor' });

    // Bugfix 1b: non-reasoning model with 'auto-high' vs 'auto-low' both resolve to undefined -> same_as_executor
    currentRules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      plannerProvider: 'plain',
      plannerModel: 'no-reason',
      plannerReasoningEffort: 'auto-high',
      executorProvider: 'plain',
      executorModel: 'no-reason',
      executorReasoningEffort: 'auto-low',
    });
    assert.deepEqual(ctrl.getAdvisorAvailability(agent), { available: false, reason: 'same_as_executor' });

    // Bugfix 1c: cold capability cache falls back to raw effort tokens so auto-high != auto-low
    currentRules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      plannerProvider: 'cold',
      plannerModel: 'unwarmed',
      plannerReasoningEffort: 'auto-high',
      executorProvider: 'cold',
      executorModel: 'unwarmed',
      executorReasoningEffort: 'auto-low',
    });
    assert.deepEqual(ctrl.getAdvisorAvailability(agent), { available: true, reason: 'ok' });

    // Bugfix 2: same-model effort escalation (low -> high) IS distinct and recognized as advisor subagent
    currentRules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      plannerProvider: 'mm',
      plannerModel: 'm3.1-flash',
      plannerReasoningEffort: 'auto-high',
      executorProvider: 'mm',
      executorModel: 'm3.1-flash',
      executorReasoningEffort: 'auto-low',
      routeSubagents: true,
    });
    main.activeTarget = { provider: 'mm', model: 'm3.1-flash', reasoningEffort: 'low', role: 'executor' };
    assert.deepEqual(ctrl.getAdvisorAvailability(agent), { available: true, reason: 'ok' });

    const routerForEsc = createRouter({
      state: st,
      getRules: () => currentRules,
      resolveModelInfo: async (p, m) => modelInfos.get(`${p}/${m}`) ?? null,
    });
    await routerForEsc.warmModelInfo('mm', 'm3.1-flash');
    const escSub = {
      id: 'sub-effort-esc',
      session: { header: { origin: 'subagent', parentSession: 'sess-same' } },
      options: { provider: 'mm', model: 'm3.1-flash', reasoningEffort: 'high' },
      model: { current: () => ({ provider: 'mm', model: 'm3.1-flash', reasoningEffort: 'high' }) },
    };
    const res = await routerForEsc.routeSubagentCreated({ agent: escSub });
    assert.equal(res.role, 'advisor', 'same-model higher-effort subagent is classified as advisor');
    assert.equal(res.reason, 'subagent:advisor');
    assert.equal(st.getSession('sess-same').advisorCalls, 1, 'advisorCalls increments on parent session');
  });

  // 21. Review fixes: H1, H2, M1, M2, M3, M4, M5 & disjoint usage fallback
  await test('Review fixes: H1/H2/M1/M2/M3/M4/M5 & DSH 0.2.2-rc.5 host alignment', async () => {
    const nextOk = async () => ({ kind: 'accept' });

    // H1: routeSubagents=false still counts advisorCalls & attributes advisor roleUsage so budget caps work
    {
      const st = createOrchestratorState();
      const rules = resolveEffectiveRules({
        enabled: true,
        adviseEnabled: true,
        routeSubagents: false,
        plannerProvider: 'strong',
        plannerModel: 'm4',
        executorProvider: 'fast',
        executorModel: 'flash',
        advisorMaxCallsPerSession: 1,
      });
      const parent = st.getOrCreateSession('h1-main', { agentPreset: 'standard' });
      parent.baselineTarget = { provider: 'strong', model: 'm4' };
      parent.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
      parent.phase = 'execute';

      const router = createRouter({
        state: st,
        getRules: () => rules,
        resolveModelInfo: async () => ({ inputModalities: ['text'], reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
      });
      const subAgent = {
        id: 'h1-sub-adv',
        session: { header: { origin: 'subagent', parentSession: 'h1-main' } },
        options: { provider: 'strong', model: 'm4' },
        model: { current: () => ({ provider: 'strong', model: 'm4' }) },
      };
      const decision = await router.routeSubagentCreated({ agent: subAgent });
      assert.equal(decision.role, 'advisor', 'H1: advisor role recognized even when routeSubagents=false');
      assert.equal(decision.reason, 'subagent:routing-disabled');
      assert.equal(decision.action, 'bypass');
      assert.equal(st.getSession('h1-main').advisorCalls, 1, 'H1: advisorCalls incremented');
      assert.equal(st.isAdvisorBudgetExhausted('h1-main', rules), true, 'H1: advisorMaxCallsPerSession enforced');
      // Disjoint TokenUsage fallback includes cacheReadTokens + cacheWriteTokens
      st.recordRoleUsage('h1-sub-adv', 'advisor', {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 800,
        cacheWriteTokens: 50,
      });
      assert.equal(st.getSession('h1-main').roleUsage.advisor.totalTokens, 1000, 'disjoint usage sums all buckets');
    }

    // H2: omitted args & same-model Explorer failures must NOT mark advisor unavailable;
    // Explorer success after advisor failure must NOT reset advisorUnavailableThisTurn
    {
      const st = createOrchestratorState();
      const s = st.getOrCreateSession('h2-main', { agentPreset: 'standard' });
      s.baselineTarget = { provider: 'mm', model: 'm3.1-flash', reasoningEffort: 'high' };
      s.activeTarget = { provider: 'mm', model: 'm3.1-flash', reasoningEffort: 'low', role: 'executor' };
      s.phase = 'execute';
      const rules = resolveEffectiveRules({
        enabled: true,
        adviseEnabled: true,
        plannerProvider: 'mm',
        plannerModel: 'm3.1-flash',
        plannerReasoningEffort: 'high',
        executorProvider: 'mm',
        executorModel: 'm3.1-flash',
        executorReasoningEffort: 'low',
        explorerProvider: 'mm',
        explorerModel: 'm3.1-flash',
        explorerReasoningEffort: 'off',
      });
      const toolsMap = new Map([
        ['subagent', { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' }, reasoning_effort: { type: 'string' } } } }],
      ]);
      const ctrl = createAdviseController({
        state: st,
        getRules: () => rules,
        getTools: () => ({ get: (name) => toolsMap.get(name) }),
        getSubagentAllowedRoutes: () => [{ provider: 'mm', model: 'm3.1-flash' }],
      });
      const agent = {
        id: 'h2-main',
        session: { header: { agentPreset: 'standard' } },
        model: { current: () => ({ provider: 'mm', model: 'm3.1-flash', reasoningEffort: 'low' }) },
      };

      // 1) Omitted provider/model inherits Executor -> failure does NOT mark advisor unavailable
      const noArgsFail = await ctrl.onPostExecute(
        { agent, name: 'subagent', arguments: { prompt: 'do work' } },
        { isError: true, error: { message: 'child failed' } },
        nextOk,
      );
      assert.equal(noArgsFail.additionalContexts, undefined);
      assert.equal(st.getSession('h2-main').advisorUnavailableThisTurn, false);

      // 2) Same-model Explorer (effort=off) failure -> does NOT mark advisor unavailable
      const sameModelExplorerFail = await ctrl.onPostExecute(
        { agent, name: 'subagent', arguments: { provider: 'mm', model: 'm3.1-flash', reasoning_effort: 'off' } },
        { isError: true, error: { message: 'explorer failed' } },
        nextOk,
      );
      assert.equal(sameModelExplorerFail.additionalContexts, undefined);
      assert.equal(st.getSession('h2-main').advisorUnavailableThisTurn, false);

      // 3) Same-model Strong Advisor (effort=high) failure -> DOES mark advisor unavailable
      const advisorFail = await ctrl.onPostExecute(
        { agent, name: 'subagent', arguments: { provider: 'mm', model: 'm3.1-flash', reasoning_effort: 'high' } },
        { isError: true, error: { message: 'advisor 429' } },
        nextOk,
      );
      assert.equal(advisorFail.additionalContexts?.length, 1);
      assert.equal(st.getSession('h2-main').advisorUnavailableThisTurn, true);

      // 4) Explorer subagent success afterwards must NOT clear advisorUnavailableThisTurn
      await ctrl.onPostExecute(
        { agent, name: 'subagent', arguments: { provider: 'mm', model: 'm3.1-flash', reasoning_effort: 'off' } },
        { isError: false },
        nextOk,
      );
      assert.equal(st.getSession('h2-main').advisorUnavailableThisTurn, true, 'H2: Explorer success preserves advisorUnavailableThisTurn');
    }

    // M1: fail, fail (nudge), ok, ok (recover), fail -> must NOT nudge a second time
    {
      const st = createOrchestratorState();
      const s = st.getOrCreateSession('m1-main', { agentPreset: 'standard' });
      s.baselineTarget = { provider: 'strong', model: 'm4' };
      s.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
      s.phase = 'execute';
      const rules = resolveEffectiveRules({
        enabled: true,
        adviseEnabled: true,
        plannerProvider: 'strong',
        plannerModel: 'm4',
        executorProvider: 'fast',
        executorModel: 'flash',
      });
      const toolsMap = new Map([
        ['subagent', { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }],
      ]);
      const ctrl = createAdviseController({
        state: st,
        getRules: () => rules,
        getTools: () => ({ get: (name) => toolsMap.get(name) }),
        getSubagentAllowedRoutes: () => [{ provider: 'strong', model: 'm4' }],
      });
      const agent = {
        id: 'm1-main',
        session: { header: { agentPreset: 'standard' } },
        model: { current: () => ({ provider: 'fast', model: 'flash' }) },
      };

      await ctrl.onPostExecute({ agent, name: 'bash' }, { isError: true, error: { message: 'e1' } }, nextOk);
      const firstNudge = await ctrl.onPostExecute({ agent, name: 'bash' }, { isError: true, error: { message: 'e2' } }, nextOk);
      assert.equal(firstNudge.additionalContexts?.length, 1, 'M1: 2 consecutive errors trigger first nudge');
      await ctrl.onPostExecute({ agent, name: 'read_file' }, { isError: false }, nextOk);
      await ctrl.onPostExecute({ agent, name: 'read_file' }, { isError: false }, nextOk);
      assert.equal(st.getSession('m1-main').adviseNudgedThisStreak, false, 'M1: 2 successes clear nudge latch');
      const singleNewErr = await ctrl.onPostExecute({ agent, name: 'bash' }, { isError: true, error: { message: 'e3' } }, nextOk);
      assert.equal(singleNewErr.additionalContexts, undefined, 'M1: single error after recovery must not re-nudge');
    }

    // M2: parent route without effort + same-model subagent with effort='off' must NOT be counted as advisor
    {
      const st = createOrchestratorState();
      const rules = resolveEffectiveRules({
        enabled: true,
        adviseEnabled: true,
        routeSubagents: true,
        plannerProvider: 'mm',
        plannerModel: 'm3.1-flash',
        plannerReasoningEffort: 'auto-high',
        executorProvider: 'mm',
        executorModel: 'm3.1-flash',
        executorReasoningEffort: 'auto-low',
        explorerProvider: 'mm',
        explorerModel: 'm3.1-flash',
        explorerReasoningEffort: 'off',
      });
      const parent = st.getOrCreateSession('m2-main', { agentPreset: 'standard' });
      // Cold cache: parent activeTarget has no reasoningEffort yet
      parent.baselineTarget = { provider: 'mm', model: 'm3.1-flash' };
      parent.activeTarget = { provider: 'mm', model: 'm3.1-flash', role: 'executor' };
      const router = createRouter({
        state: st,
        getRules: () => rules,
        resolveModelInfo: async () => null,
      });
      const explorerSub = {
        id: 'm2-sub-exp',
        session: { header: { origin: 'subagent', parentSession: 'm2-main' } },
        options: { provider: 'mm', model: 'm3.1-flash', reasoningEffort: 'off' },
        model: { current: () => ({ provider: 'mm', model: 'm3.1-flash', reasoningEffort: 'off' }) },
      };
      const res = await router.routeSubagentCreated({ agent: explorerSub });
      assert.equal(res.role, 'explorer', 'M2: same-model effort=off is classified as explorer, not advisor');
      assert.equal(st.getSession('m2-main').advisorCalls, 0, 'M2: advisorCalls must stay 0');
    }

    // M3: index.js registers systemPrompt.context() with required: true (survives includeRuntimeContext: false)
    {
      const prevEnv = process.env.DSH_ORCHESTRATOR_STATE_FILE;
      const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-m3-'));
      process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpDir, 'state.json');
      try {
        const { apply } = await import('../index.js');
        let capturedDescriptor = null;
        const mockCtx = {
          fiber: { entry: { options: { id: 'orchestrator' } } },
          logger: { info() {}, warn() {}, error() {} },
          on() { return () => {}; },
          inject(deps, fn) {
            if (deps.includes('tools') && deps.includes('systemPrompt')) {
              fn({
                systemPrompt: {
                  context(desc) { capturedDescriptor = desc; return () => {}; },
                  section() { return () => {}; },
                },
                on() { return () => {}; },
                effect(eff) { eff(); },
              });
            }
          },
          get() { return undefined; },
          effect(eff) { eff(); },
        };
        apply(mockCtx, makeRules());
        assert.ok(capturedDescriptor, 'M3: context() was registered');
        assert.equal(capturedDescriptor.required, true, 'M3: context() sets required: true');
      } finally {
        if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
        else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    // M4: compaction flips fork/fresh back via projectedTokens; normal tool calls don't scan; heuristic cache avoids rescan
    {
      const st = createOrchestratorState();
      const s = st.getOrCreateSession('m4-main', { agentPreset: 'standard' });
      s.baselineTarget = { provider: 'strong', model: 'm4' };
      s.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
      s.phase = 'execute';
      const rules = resolveEffectiveRules({
        enabled: true,
        adviseEnabled: true,
        plannerProvider: 'strong',
        plannerModel: 'm4',
        executorProvider: 'fast',
        executorModel: 'flash',
      });
      const toolsMap = new Map([
        ['subagent', { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }],
        ['subagent_fork', { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }],
      ]);

      // 4a: projectedTokens flips fork <-> fresh after compaction
      let projected = 55_000;
      const ctrlWithMeter = createAdviseController({
        state: st,
        getRules: () => rules,
        getTools: () => ({ get: (name) => toolsMap.get(name) }),
        getSubagentAllowedRoutes: () => [{ provider: 'strong', model: 'm4' }],
        getTokenPressure: () => projected,
      });
      const meterAgent = {
        id: 'm4-main',
        session: { header: { agentPreset: 'standard' } },
        model: { current: () => ({ provider: 'fast', model: 'flash' }) },
      };
      assert.match(ctrlWithMeter.renderSection(meterAgent), /Context Strategy \(Fresh Brief\)/);
      projected = 12_000; // compacted
      assert.match(ctrlWithMeter.renderSection(meterAgent), /Context Strategy \(Fork vs Fresh\)/);

      // 4b: without tokenMeter, normal tool calls do NOT scan messages, and repeated renderSection caches by seq
      let deriveCount = 0;
      const noMeterAgent = {
        id: 'm4-main',
        session: {
          seq: 10,
          header: { agentPreset: 'standard' },
          deriveMessages() {
            deriveCount += 1;
            return [{ role: 'user', content: 'short' }];
          },
        },
        model: { current: () => ({ provider: 'fast', model: 'flash' }) },
      };
      const ctrlNoMeter = createAdviseController({
        state: st,
        getRules: () => rules,
        getTools: () => ({ get: (name) => toolsMap.get(name) }),
        getSubagentAllowedRoutes: () => [{ provider: 'strong', model: 'm4' }],
      });
      await ctrlNoMeter.onPostExecute({ agent: noMeterAgent, name: 'read_file' }, { isError: false }, nextOk);
      await ctrlNoMeter.onPostExecute({ agent: noMeterAgent, name: 'edit_file' }, { isError: false }, nextOk);
      assert.equal(deriveCount, 0, 'M4: non-nudge tool calls never scan session messages');

      ctrlNoMeter.renderSection(noMeterAgent);
      ctrlNoMeter.renderSection(noMeterAgent);
      assert.equal(deriveCount, 1, 'M4: repeated renderSection at same session.seq hits cache');
      noMeterAgent.session.seq = 11;
      ctrlNoMeter.renderSection(noMeterAgent);
      assert.equal(deriveCount, 2, 'M4: advancing session.seq invalidates cache');
    }

    // M5: when budget exhausted, routing section and advise section are consistent and text has no live numbers
    {
      const st = createOrchestratorState();
      const s = st.getOrCreateSession('m5-main', { agentPreset: 'standard' });
      s.baselineTarget = { provider: 'strong', model: 'm4' };
      s.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
      s.phase = 'execute';
      st.recordAdvisorCall('m5-main');
      const rules = resolveEffectiveRules({
        enabled: true,
        adviseEnabled: true,
        routeSubagents: true,
        plannerProvider: 'strong',
        plannerModel: 'm4',
        executorProvider: 'fast',
        executorModel: 'flash',
        advisorMaxCallsPerSession: 1,
      });
      const toolsMap = new Map([
        ['subagent', { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } }],
      ]);
      const ctrl = createAdviseController({
        state: st,
        getRules: () => rules,
        getTools: () => ({ get: (name) => toolsMap.get(name) }),
        getSubagentAllowedRoutes: () => [{ provider: 'strong', model: 'm4' }, { provider: 'fast', model: 'flash' }],
      });
      const agent = {
        id: 'm5-main',
        session: { header: { agentPreset: 'standard' } },
        model: { current: () => ({ provider: 'fast', model: 'flash' }) },
      };
      const prompt1 = ctrl.renderSection(agent);
      assert.match(prompt1, /session advisor budget reached — use only when the user explicitly requests it/i, 'M5: routing section aligns with budget exhaustion');
      assert.match(prompt1, /Session advisor budget reached\. Continue directly/, 'M5: advise section omits dynamic counts');
      // Even if advisorCalls / tokens keep increasing, prompt text remains identical (no snapshot churn)
      st.recordAdvisorCall('m5-main');
      const prompt2 = ctrl.renderSection(agent);
      assert.equal(prompt2, prompt1, 'M5: budget-exhausted prompt text is stable across count changes');
    }
  });

  await test('Repair rounds track completed checks across edits without counting unrelated tool activity', async () => {
    const state = createOrchestratorState();
    const agent = { id: 'repair' };
    const session = state.commitMainPhase(agent.id, { phase: 'execute' });
    const rules = resolveEffectiveRules({
      executorProvider: 'fast', executorModel: 'flash', plannerProvider: 'strong', plannerModel: 'm4',
    });
    const ctrl = createAdviseController({
      state, getRules: () => rules, getLlm: () => ({ stream() {} }),
      getTools: () => new Map([
        ['ask_advisor', {}], ['subagent', { parameters: { properties: { provider: {}, model: {} } } }],
      ]),
      getSubagentAllowedRoutes: () => [{ provider: 'strong', model: 'm4' }],
    });
    const post = async (name, result = { isError: false }, extra = {}) => {
      const out = await ctrl.onPostExecute({ agent, name, ...extra }, result, async () => ({ kind: 'accept' }));
      return out.additionalContexts?.[0]?.content[0].text;
    };
    const check = (command = 'npm test', value = {}, extra = {}) => post('bash', {
      isError: false, value: { kind: 'foreground', cwd: '/project', exitCode: 1, ...value },
    }, { arguments: { command }, ...extra });

    assert.equal(await check(), undefined);
    await post('edit');
    await post('write');
    assert.equal(await check(), undefined);
    assert.equal(await check(), undefined);
    for (let i = 0; i < 4; i++) {
      await post('read');
      await post('grep');
    }
    await post('apply_patch', undefined, { parent: {} });
    await post('run_code');
    assert.equal(await check('npm run build', { exitCode: 0 }), undefined);
    assert.equal(await check('npm test', { cwd: '/other' }), undefined);
    assert.match(await check('npm test', {}, { parent: {} }), /same verification.*call `ask_advisor`/);
    assert.equal(await post('run_code'), undefined);
    assert.equal(session.consecutiveToolErrors, 0);
    assert.equal(await check(), undefined);
    assert.equal('repairRounds' in state.serialize().sessions[0], false);

    for (const reset of [
      () => check('npm test', { exitCode: 0 }),
      () => post('ask_advisor', { isError: false, value: { ok: true } }),
      () => state.onNewUserTurn(agent.id),
      () => { state.enterNativePlan(agent.id); state.exitNativePlan(agent.id); },
    ]) {
      state.onNewUserTurn(agent.id);
      await post('edit');
      assert.equal(await check(), undefined);
      await reset();
      await post('edit');
      assert.equal(await check(), undefined);
    }

    for (let i = 0; i < 2; i++) {
      await post('edit');
      for (const command of ['grep test missing', 'npm test | tee log', 'npm test && false']) {
        assert.equal(await check(command), undefined);
      }
      for (const value of [
        { timedOut: true },
        { kind: 'promoted' },
        { exitCode: null },
        { exitCode: 127 },
        { sandbox: { mode: 'read-only', denied: true } },
        { sandbox: { mode: 'read-only', denied: false, runnerFailed: true } },
      ]) {
        assert.equal(await check('npm test', value), undefined);
      }
    }
    for (const [first, second = first, cwd = '/project'] of [
      ['CI=1 npm test 2>&1', 'npm test'],
      ['NODE_ENV=test pnpm --filter @scope/foo test', 'pnpm --filter=@scope/foo run test'],
      ['pnpm --filter @scope/foo test', 'pnpm --filter="@scope/foo" run test'],
      ['cd packages/@scope/foo && pnpm test', 'pnpm -C packages/@scope/foo test'],
      ['cd "sub pkg" && npm test', 'npm test', '/project/sub pkg'],
      ["npm --prefix 'sub pkg' test", 'npm test', '/project/sub pkg'],
      ['pnpm exec vitest', 'pnpm vitest'],
      ['npx vitest run', 'vitest run'],
      ['tsc --noEmit', 'npx tsc --noEmit'],
      ['bunx jest auth', 'jest auth'],
      ['PYTHONPATH=. pytest tests/auth.py -q 2>&1', 'pytest tests/auth.py -vv'],
      ['python3 -m pytest tests/auth.py', 'pytest tests/auth.py'],
      ['pytest tests/auth.py', 'pytest tests/auth.py -k test_login'],
      ['pytest tests/auth.py', 'pytest tests/auth.py -k="test_login"'],
      ['pytest tests/auth.py -k test_login', 'pytest tests/auth.py -k="test_login"'],
      ['pytest tests/auth.py -k test_login', 'pytest tests/auth.py -k=test_login'],
      ['pytest tests/auth.py -k test_login', "pytest tests/auth.py -k'test_login'"],
      ['uv run pytest'], ['poetry run pytest'], ['python -m pytest'],
      ['go vet ./...'], ['go test ./...'], ['go build ./...'],
      ['RUST_BACKTRACE=1 cargo test', 'cargo test'], ['cargo clippy'], ['cargo check'], ['cargo build'],
      ['dotnet test App.Tests'], ['dotnet build'],
      ['mvn test', 'mvn -q clean test'], ['mvn verify', 'mvn clean verify'],
      ['mvn -pl auth -am test', 'mvn -pl auth -am -Dtest=UserTest#login test'],
      ['mvn -pl auth -am test', 'mvn -pl auth -am -Dtest="UserTest#login" test'],
      ['./mvnw clean verify'], ['mvnw.cmd test'], ['mvn compile'],
      ['gradle clean test', 'gradle test'], ['gradle build'], ['gradle check'], ['gradle assemble'],
      ['./gradlew :auth:test', "./gradlew :auth:test --tests 'com.example.UserTest.*'"],
      ['./gradlew :auth:test', './gradlew :auth:test --tests="com.example.UserTest.*"'],
      ['gradlew.bat test'], ['.\\gradlew.bat test --tests UserTest'],
    ]) {
      state.onNewUserTurn(agent.id);
      await post('edit');
      assert.equal(await check(first), undefined);
      await post('edit');
      assert.match(await check(second, { cwd }), /same verification/, `${first} -> ${second}`);
    }

    for (const [first, second = first] of [
      ['npm test | grep fail'], ['npm test || true'], ['npm test && false'], ['npm test 2>&1 | tee log'],
      ['mvn test -DskipTests'], ['mvn -Dmaven.test.skip=true verify'], ['./gradlew build -x test'],
      ['mvn compile', 'mvn test'], ['gradle assemble', 'gradle test'],
      ['mvn -pl auth test', 'mvn -pl billing test'], ['./gradlew :auth:test', './gradlew :billing:test'],
      ['mvn -Dtest=A test', 'mvn -Dtest=B test'], ['gradle test --tests A', 'gradle test --tests B'],
      ['pnpm --filter foo test', 'pnpm --filter bar test'], ['npm -C foo test', 'npm -C bar test'],
      ['pytest a.py -k login', 'pytest a.py -k logout'], ['pytest a.py', 'pytest b.py -k login'],
      ['mvn -Dtest="" test'], ['./gradlew test --tests=""'], ['pytest a.py -k=""'],
      [`pnpm --filter="${'a'.repeat(20_000)} test`],
    ]) {
      state.onNewUserTurn(agent.id);
      await post('edit');
      assert.equal(await check(first), undefined);
      await post('edit');
      assert.equal(await check(second), undefined, `${first} -> ${second}`);
    }

    state.onNewUserTurn(agent.id);
    await post('edit');
    await check('pytest a.py');
    await check('mvn -pl auth test');
    await check('pytest a.py -k login', { exitCode: 0 });
    await post('edit', { isError: true });
    assert.match(await post('edit', { isError: true }), /consecutive tool errors/);
    await post('edit');
    assert.match(await check('pytest a.py'), /same verification/);
    assert.match(await check('mvn -pl auth test'), /same verification/);
    await post('edit');
    assert.equal(await check('pytest a.py'), undefined);

    state.onNewUserTurn(agent.id);
    await post('edit');
    await check('pytest a.py');
    await check('pytest a.py -k login');
    await post('edit');
    assert.match(await check('pytest a.py -k login'), /same verification/);
    assert.equal(await check('pytest a.py'), undefined);
    await post('edit');
    assert.equal(await check('pytest a.py'), undefined);
    assert.equal(await check('pytest a.py -k login'), undefined);
    await post('edit');
    assert.match(await check('pytest a.py'), /across 4 rounds of edits/);
    assert.equal(await check('pytest a.py -k login'), undefined);

    for (const commands of [
      ['pytest a.py', 'pytest a.py -k login', 'pytest a.py -k logout'],
      ['pytest a.py -k logout', 'pytest a.py -k login', 'pytest a.py'],
    ]) {
      state.onNewUserTurn(agent.id);
      const reminders = [];
      for (let round = 1; round <= 10; round++) {
        await post('edit');
        for (const command of commands) {
          if (await check(command)) reminders.push(round);
        }
        assert.equal(Boolean(await check('mvn -pl auth test')), [2, 4, 8].includes(round));
      }
      assert.deepEqual(reminders, [2, 4, 8]);
    }

    for (const broadFirst of [true, false]) {
      state.onNewUserTurn(agent.id);
      await post('edit');
      assert.equal(await check('pytest a.py -k login'), undefined);
      await post('edit');
      if (broadFirst) assert.equal(await check('pytest a.py'), undefined);
      assert.match(await check('pytest a.py -k login'), /failed after 2 rounds of edits/);
      if (!broadFirst) assert.equal(await check('pytest a.py'), undefined);
    }

    state.onNewUserTurn(agent.id);
    await post('edit');
    assert.equal(await check('pytest a.py'), undefined);
    for (let round = 2; round <= 8; round++) {
      await post('edit');
      const notice = await check('pytest a.py -k login');
      assert.equal(Boolean(notice), [2, 4, 8].includes(round));
    }
    await post('edit');
    assert.equal(await check('pytest a.py -k logout'), undefined);
    await post('edit');
    assert.match(await check('pytest a.py -k logout'), /failed after 2 rounds of edits/);
    assert.equal(await check('pytest a.py -k login'), undefined);
    await check('pytest a.py -k login', { exitCode: 0 });
    await post('edit');
    assert.equal(await check('pytest a.py -k login'), undefined);
    await post('edit');
    assert.match(await check('pytest a.py -k login'), /failed after 2 rounds of edits/);

    state.onNewUserTurn(agent.id);
    await post('str_replace_editor', undefined, { arguments: { command: 'str_replace', path: '/project/a.js' } });
    assert.equal(await check('vitest run'), undefined);
    await post('str_replace_editor', undefined, { arguments: { command: 'view', path: '/project/a.js' } });
    assert.equal(await check('npx vitest run'), undefined);
    await post('str_replace_editor', undefined, { arguments: { command: 'insert', path: '/project/a.js' } });
    assert.match(await check('npx vitest run'), /same verification/);

    // A shell that writes files counts as an edit, but a check or build never arms itself.
    for (const shellEdit of [
      'sed -i s/a/b/ f.js',
      "sed -i 's/a;b/c&d/' f.js 2>&1",
      'git apply changes.patch',
      'git -C sub checkout -- a.js',
      'git stash pop',
      'cp a.js b.js',
      'echo hi > f.txt',
      'echo hi | tee f.js',
      "cat << 'EOF' > f.js\nexport const x = a => a > 0;\nEOF",
      "cat <<EOF | tee -a f.js\nconst y = 1;\nEOF",
    ]) {
      state.onNewUserTurn(agent.id);
      await post('bash', { isError: false, value: { kind: 'foreground', cwd: '/project', exitCode: 0 } }, {
        arguments: { command: shellEdit },
      });
      assert.equal(await check('node --test'), undefined, `${shellEdit} records the first failure`);
      await post('bash', { isError: false, value: { kind: 'foreground', cwd: '/project', exitCode: 0 } }, {
        arguments: { command: shellEdit },
      });
      assert.match(await check('node --test'), /same verification/, `${shellEdit} counts as an edit`);
    }
    for (const notAnEdit of [
      'npm run build',
      'go build ./...',
      'sed -n 1,5p f.js',
      'cat f.js',
      'git status',
      'git stash list',
      'git stash show -p',
      'git apply --check changes.patch',
      'git clean -fdn',
      'rg "=>" src/',
      'grep "a > b" app.log',
      'awk "$1 > 0" data.txt',
      'grep -q foo f.js >/dev/null',
      'diff a.js b.js > "/dev/null"',
      'echo hi | tee /dev/null',
      'npm test | tee test.log',
      "python3 - << 'EOF'\nprint(1 > 0)\nEOF",
    ]) {
      state.onNewUserTurn(agent.id);
      for (let round = 0; round < 2; round++) {
        await post('bash', { isError: false, value: { kind: 'foreground', cwd: '/project', exitCode: 0 } }, {
          arguments: { command: notAnEdit },
        });
        assert.equal(await check('node --test'), undefined, `${notAnEdit} never arms a round`);
      }
    }
    state.onNewUserTurn(agent.id);
    await post('bash', { isError: false, value: { kind: 'foreground', cwd: '/project', exitCode: 1 } }, {
      arguments: { command: 'sed -i s/a/b/ f.js' },
    });
    assert.equal(await check('node --test'), undefined, 'a failed shell edit does not arm a round');

    state.onNewUserTurn(agent.id);
    rules.advisorConsultTool = false;
    await post('edit');
    assert.equal(await check('node --test'), undefined);
    await post('edit', { isError: true, error: { code: 'APPROVAL_REJECTED' } });
    assert.equal(await check('node --test'), undefined);
    await post('write');
    assert.match(await check('node --test'), /same verification.*dispatch `subagent`/);

    rules.advisorConsultTool = true;
    state.onNewUserTurn(agent.id);
    const consultNudges = [];
    for (let round = 1; round <= 20; round++) {
      await post('edit');
      const notice = await check('npm test');
      if (notice) consultNudges.push({ round, notice });
    }
    assert.deepEqual(consultNudges.map((n) => n.round), [2, 4, 8]);
    assert.match(consultNudges[0].notice, /failed after 2 rounds of edits.*call `ask_advisor`/);
    assert.match(consultNudges[1].notice, /across 4 rounds of edits.*Stop patching blindly.*call `ask_advisor` now/);
    assert.match(consultNudges[2].notice, /Final reminder.*across 8 rounds of edits.*report the concrete blocker/);

    await post('edit');
    assert.equal(await check('mvn -pl auth test'), undefined);
    await post('edit');
    assert.match(await check('mvn -pl auth test'), /failed after 2 rounds of edits/);
    assert.equal(await check('npm test'), undefined);

    assert.equal(await check('npm test', { exitCode: 0 }), undefined);
    await post('edit');
    assert.equal(await check('npm test'), undefined);
    await post('edit');
    assert.match(await check('npm test'), /failed after 2 rounds of edits/);

    state.onNewUserTurn(agent.id);
    await post('edit');
    await check('pytest a.py -k login');
    await check('pytest a.py', { exitCode: 0 });
    await post('edit');
    assert.equal(await check('pytest a.py -k login'), undefined);

    state.onNewUserTurn(agent.id);
    for (let round = 1; round <= 8; round++) {
      await post('edit');
      await check('npm test');
    }
    await post('edit');
    assert.equal(await check('npm test'), undefined);
    await post('ask_advisor', { isError: false, value: { ok: true } });
    await post('edit');
    assert.equal(await check('npm test'), undefined);
    await post('edit');
    assert.match(await check('npm test'), /failed after 2 rounds of edits/);

    rules.advisorConsultTool = false;
    state.onNewUserTurn(agent.id);
    const subagentNudges = [];
    for (let round = 1; round <= 12; round++) {
      await post('edit');
      const notice = await check('node --test');
      if (notice) subagentNudges.push({ round, notice });
    }
    assert.deepEqual(subagentNudges.map((n) => n.round), [2, 4, 8]);
    assert.match(subagentNudges[0].notice, /failed after 2 rounds of edits.*dispatch `subagent`/);
    assert.match(subagentNudges[1].notice, /across 4 rounds of edits.*Stop patching blindly.*dispatch `subagent`/);
    assert.match(subagentNudges[2].notice, /Final reminder.*across 8 rounds of edits.*report the concrete blocker/);
  });

  // 22. Synchronous ask_advisor consult tool, 3-channel routing, transcript truncation, gating & degradation
  await test('Synchronous ask_advisor tool, 3-channel routing, truncation, gating & degradation', async () => {
    const { apply } = await import('../index.js');
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-orch-consult-'));
    const prevEnv = process.env.DSH_ORCHESTRATOR_STATE_FILE;
    process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpDir, 'state.json');
    try {
      const contexts = [];
      const registeredTools = new Map();
      const eventHandlers = new Map();
      const postExecuteHandlers = [];
      const llmCalls = [];
      let nextStreamBehavior = 'ok';

      const llmService = {
        resolveModelInfo: async () => ({
          reasoning: { defaultEffort: 'low', efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] },
        }),
        stream(opts) {
          llmCalls.push(opts);
          if (nextStreamBehavior === 'throw') {
            return (async function* () {
              throw new Error('upstream 503');
            }());
          }
          return (async function* () {
            yield { type: 'text-delta', text: '1. Root cause is X.\n' };
            yield { type: 'text-delta', text: '2. Verify with npm test.\n3. Proceed with option A.' };
            yield {
              type: 'usage',
              usage: { inputTokens: 1200, outputTokens: 80, cacheReadTokens: 400, totalTokens: 1680 },
            };
            yield { type: 'finish' };
          }());
        },
      };

      const agent = {
        id: 'sess-consult',
        session: {
          id: 'sess-consult',
          header: { agentPreset: 'standard' },
          deriveMessages: () => [
            { role: 'user', content: 'Refactor auth middleware without breaking existing tokens.' },
            {
              role: 'assistant',
              content: [
                { type: 'text', text: 'Checking middleware.' },
                { type: 'tool_use', name: 'read_file', input: { path: 'src/auth.js' } },
              ],
            },
            {
              role: 'user',
              content: [{ type: 'tool_result', name: 'read_file', content: 'export function verify() { return true; }' }],
            },
          ],
        },
        options: { provider: 'strong', model: 'm4', agentPreset: 'standard' },
        model: {
          _cur: { provider: 'strong', model: 'm4' },
          current() { return this._cur; },
          select(next) { this._cur = { ...next }; },
        },
      };

      const toolsService = {
        register(def, options = {}) {
          registeredTools.set(def.name, { def, when: options.when });
          return () => registeredTools.delete(def.name);
        },
        get(name) {
          if (name === 'subagent') {
            return { parameters: { properties: { provider: { type: 'string' }, model: { type: 'string' } } } };
          }
          const entry = registeredTools.get(name);
          if (!entry) return undefined;
          if (typeof entry.when === 'function' && !entry.when({ agent })) return undefined;
          return entry.def;
        },
      };

      let nativePlanActive = false;
      const services = {
        tools: toolsService,
        llm: llmService,
        systemPrompt: {
          context: (desc) => { contexts.push(desc); return () => {}; },
        },
        agents: { get: (id) => (id === 'sess-consult' ? agent : undefined), list: () => [agent] },
        planMode: { get: () => ({ active: nativePlanActive }) },
        subagentModelSelection: {
          allowedRoutes: () => [{ provider: 'strong', model: 'm4' }, { provider: 'fast', model: 'flash' }],
        },
      };

      const hostCtx = {
        logger: { info() {}, warn() {}, debug() {} },
        get: (k) => services[k],
        inject(deps, cb) {
          if (deps.every((d) => services[d])) cb({ ...hostCtx, ...services });
        },
        effect(fn) { return fn(); },
        on(ev, fn) {
          if (ev === 'tools/post-execute') {
            postExecuteHandlers.push(fn);
          } else {
            const list = eventHandlers.get(ev) || [];
            list.push(fn);
            eventHandlers.set(ev, list);
          }
          return () => {};
        },
      };

      let maxCalls = 0;
      const cfg = {
        enabled: true,
        adviseEnabled: true,
        plannerProvider: 'strong',
        plannerModel: 'm4',
        executorProvider: 'fast',
        executorModel: 'flash',
        routeSubagents: true,
        periodicReviewSteps: 0,
        advisorMaxCallsPerSession: { get: () => maxCalls },
        advisorBudgetTokens: 0,
        advisorConsultTool: true,
        advisorConsultMaxTokens: 1200,
        advisorConsultContextTokens: 60_000,
      };

      apply(hostCtx, cfg);
      assert.ok(registeredTools.has(CONSULT_TOOL_NAME), 'registers ask_advisor tool on ctx.tools');
      for (const fn of eventHandlers.get('agent/created') || []) await fn({ agent });

      // 1) Prompt shows 3-channel routing matrix when ask_advisor is available
      const prompt = contexts[0].text({ agent });
      assert.match(prompt, /Synchronous Consultation via `ask_advisor`/, 'prompt advertises ask_advisor channel 1');
      assert.match(prompt, /Asynchronous Subagent via `subagent`/, 'prompt advertises subagent channel 2');
      assert.match(prompt, /bounded transcript.*substantial new investigation/s, 'prompt distinguishes evidence analysis from investigation');
      assert.match(prompt, /typically 1–3 relevant files.*\n3\. \*\*Verify/s);
      assert.match(prompt, /Design fork.*Failed hypothesis.*Unexplained behavior.*Risky handoff/s);
      assert.doesNotMatch(prompt, /cheapest channel/);

      // 2) Execute ask_advisor synchronously -> calls llm.stream with Strong + stable system prompt + records usage
      const consultEntry = registeredTools.get(CONSULT_TOOL_NAME);
      assert.match(consultEntry.def.description, /speculative fix or pivot/);
      assert.match(consultEntry.def.parameters.properties.question.description, /decisive evidence/);
      assert.equal(consultEntry.when({ agent }), true, 'when predicate allows ask_advisor in execute phase');
      const res = await consultEntry.def.execute(
        { question: 'Should we keep JWT v1 fallback or drop it?' },
        { agent },
      );
      assert.equal(res.ok, true);
      assert.match(res.advice, /Root cause is X/);
      assert.equal(res.model, 'strong/m4');
      assert.equal(llmCalls.length, 1);
      assert.equal(llmCalls[0].provider, 'strong');
      assert.equal(llmCalls[0].model, 'm4');
      assert.equal(llmCalls[0].reasoningEffort, 'high');
      assert.equal(llmCalls[0].system, ADVISOR_SYSTEM_PROMPT);
      assert.match(llmCalls[0].system, /counterevidence.*smallest check.*latest applicable user requirements/s);
      assert.equal(llmCalls[0].maxTokens, 1200);
      assert.match(llmCalls[0].messages[0].content[0].text, /Refactor auth middleware/);
      assert.match(llmCalls[0].messages[0].content[0].text, /Should we keep JWT v1 fallback/);
      const rendered = consultEntry.def.output.render({}, res);
      assert.equal(rendered[0].type, 'text');
      assert.match(rendered[0].text, /Root cause is X/);

      // 3) Budget cap preserves sticky when() (protecting Prompt Cache) while execute() & prompt snapshot gate it
      assert.equal(llmCalls[0].sessionId, undefined, 'omits main sessionId on synthetic one-shot advisor call');
      maxCalls = 1;
      assert.equal(consultEntry.when({ agent }), true, 'sticky when() keeps tool declaration stable after mid-session budget cap');
      assert.match(contexts[0].text({ agent }), /Session advisor budget reached/, 'runtime-context prompt switches to budget-exhausted notice');
      const cappedRes = await consultEntry.def.execute({ question: 'Another question' }, { agent });
      assert.equal(cappedRes.ok, false);
      assert.equal(cappedRes.error, 'budget_exhausted');
      assert.match(consultEntry.def.output.render({}, cappedRes)[0].text, /Advisor skipped \(budget_exhausted\)/);
      assert.equal(llmCalls.length, 1, 'budget cap prevents llm.stream call');
      maxCalls = 0;

      // 4) Consecutive tool errors nudge recommends ask_advisor when available
      const runPost = (name, isError) => postExecuteHandlers[0](
        { name, agent },
        isError ? { isError: true, error: new Error('boom') } : { isError: false },
        async () => ({ kind: 'accept', additionalContexts: [] }),
      );
      await runPost('edit_file', true);
      const nudged = await runPost('edit_file', true);
      assert.equal(nudged.additionalContexts.length, 1);
      assert.match(nudged.additionalContexts[0].content[0].text, /call `ask_advisor`/, 'error nudge prefers ask_advisor');

      // Successful ask_advisor resets error window via onPostExecute
      await postExecuteHandlers[0](
        { name: CONSULT_TOOL_NAME, agent },
        { isError: false, value: { ok: true, advice: 'ok' } },
        async () => ({ kind: 'accept', additionalContexts: [] }),
      );

      // 5) Stream failure degrades gracefully & suppresses further nudges this turn
      nextStreamBehavior = 'throw';
      const failedRes = await consultEntry.def.execute({ question: 'Will this fail?' }, { agent });
      assert.equal(failedRes.ok, false);
      assert.match(failedRes.error, /upstream 503/);
      const failRendered = consultEntry.def.output.render({}, failedRes);
      assert.match(failRendered[0].text, /Advisor unavailable: upstream 503/);
      const degradedPost = await postExecuteHandlers[0](
        { name: CONSULT_TOOL_NAME, agent },
        { isError: false, value: failedRes },
        async () => ({ kind: 'accept', additionalContexts: [] }),
      );
      assert.equal(degradedPost.additionalContexts.length, 1, 'emits degradation notice on ask_advisor failure');
      assert.match(degradedPost.additionalContexts[0].content[0].text, /Advisor unavailable:/);
      await runPost('edit_file', true);
      const afterFail = await runPost('edit_file', true);
      assert.equal(afterFail.additionalContexts.length, 0, 'no further nudges after advisor failure in same turn');

      // 6) Transcript truncation preserves goal + recent turn and truncates old tool payloads
      const hugeAgent = {
        session: {
          deriveMessages: () => [
            { role: 'user', content: 'ORIGINAL_GOAL_MARKER' },
            { role: 'user', content: [{ type: 'tool_result', name: 'read_file', content: 'A'.repeat(20_000) }] },
            { role: 'user', content: [{ type: 'tool_result', name: 'read_file', content: 'B'.repeat(20_000) }] },
            { role: 'user', content: 'LATEST_ERROR_MARKER' },
          ],
        },
      };
      const truncated = buildConsultTranscript(hugeAgent, { maxTokens: 1500 });
      assert.match(truncated, /ORIGINAL_GOAL_MARKER/, 'preserves initial user goal');
      assert.match(truncated, /LATEST_ERROR_MARKER/, 'preserves latest turn');
      assert.match(truncated, /\[truncated\]/, 'marks truncated tool payloads');
      assert.ok(truncated.length < 10_000, 'bounded transcript length');

      // 7) Consult-only mode works even when Strong is NOT in subagent allowlist
      const stOnly = createOrchestratorState();
      const sOnly = stOnly.getOrCreateSession('consult-only', { agentPreset: 'standard' });
      sOnly.phase = 'execute';
      stOnly.setBaselineTarget('consult-only', { provider: 'strong', model: 'm4' });
      const onlyRules = resolveEffectiveRules({
        enabled: true,
        adviseEnabled: true,
        plannerProvider: 'strong',
        plannerModel: 'm4',
        executorProvider: 'fast',
        executorModel: 'flash',
        advisorConsultTool: true,
      });
      const onlyCtrl = createAdviseController({
        state: stOnly,
        getRules: () => onlyRules,
        getTools: () => ({ get: (n) => (n === CONSULT_TOOL_NAME ? { name: CONSULT_TOOL_NAME } : undefined) }),
        getLlm: () => llmService,
        isConsultToolRegistered: () => true,
        getSubagentAllowedRoutes: () => [{ provider: 'fast', model: 'flash' }],
      });
      const onlyAgent = {
        id: 'consult-only',
        session: { header: { agentPreset: 'standard' } },
        model: { current: () => ({ provider: 'fast', model: 'flash' }) },
      };
      assert.equal(onlyCtrl.getAdvisorAvailability(onlyAgent).available, true);
      const onlyPrompt = onlyCtrl.renderSection(onlyAgent);
      assert.match(onlyPrompt, /Synchronous Consultation via `ask_advisor`/);
      assert.match(onlyPrompt, /\n2\. \*\*Verify/);
      assert.doesNotMatch(onlyPrompt, /Asynchronous Subagent via/);

      // 8) Plan phase gates out ask_advisor
      stOnly.enterNativePlan('consult-only', 'test');
      assert.equal(onlyCtrl.getConsultAvailability(onlyAgent).available, false);
      assert.equal(onlyCtrl.getConsultAvailability(onlyAgent).reason, 'plan_phase');
      // Direct createConsultTool validation for empty question
      const standalone = createConsultTool({
        getLlm: () => llmService,
        advise: onlyCtrl,
        state: stOnly,
        getRules: () => onlyRules,
      });
      const emptyQ = await standalone.execute({ question: '   ' }, { agent: onlyAgent });
      assert.equal(emptyQ.ok, false);
    } finally {
      if (prevEnv === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevEnv;
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 23. Review audit regressions: LlmRuntime finish chunks, real SessionStore transcript, sticky cache admission, fallback-planner guard, PTC dedup & UTF-8 body
  await test('Review audit regressions: LlmRuntime finish protocol, real SessionStore transcript, sticky admission, fallback guard & PTC dedup', async () => {
    const { collectLlmStream } = await import('../consult.js');
    const { Context } = await import('@deepseek-ai/cordis');
    const { default: SessionStore } = await import('@deepseek-ai/dsh-session');

    // A) P0-1: collectLlmStream handles real @deepseek-ai/dsh-llm finish chunks (error, mid-stream error, aborted, max-tokens)
    await assert.rejects(
      () => collectLlmStream((async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'Invalid API key' } } };
      }())),
      /\[AUTH\] Invalid API key/,
      'surfaces terminal finish error code and message',
    );

    await assert.rejects(
      () => collectLlmStream((async function* () {
        yield { type: 'text-delta', index: 0, text: '1. Partial truncated answer before network reset' };
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NETWORK', message: 'connection reset' } } };
      }())),
      /\[NETWORK\] connection reset/,
      'never returns partial text as valid advice when stream finishes with error',
    );

    await assert.rejects(
      () => collectLlmStream((async function* () {
        yield { type: 'text-delta', index: 0, text: 'partial' };
        yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'user cancelled' } } };
      }())),
      (err) => err.name === 'AbortError' && err.code === 'ABORTED',
      'propagates AbortError on terminal aborted finish chunk',
    );

    // Reasoning-exhausted max-tokens does not permanently poison session advisor availability
    const stExhaust = createOrchestratorState();
    const sEx = stExhaust.getOrCreateSession('sess-exhaust', { agentPreset: 'standard' });
    sEx.phase = 'execute';
    stExhaust.setBaselineTarget('sess-exhaust', { provider: 'strong', model: 'r1' });
    const exRules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      plannerProvider: 'strong',
      plannerModel: 'r1',
      executorProvider: 'fast',
      executorModel: 'flash',
      advisorConsultMaxTokens: 600,
    });
    const exLlm = {
      stream: () => (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'reasoning' };
        yield { type: 'reasoning-delta', index: 0, text: 'deep chain of thought...' };
        yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 600, reasoningTokens: 600, totalTokens: 1100 } };
        yield { type: 'finish', reason: { kind: 'max-tokens' } };
      }()),
    };
    const exAdvise = createAdviseController({
      state: stExhaust,
      getRules: () => exRules,
      getLlm: () => exLlm,
      isConsultToolRegistered: () => true,
    });
    const exTool = createConsultTool({
      getLlm: () => exLlm,
      advise: exAdvise,
      state: stExhaust,
      getRules: () => exRules,
    });
    const exAgent = { id: 'sess-exhaust', session: { header: { agentPreset: 'standard' }, deriveMessages: () => [{ role: 'user', content: 'Help' }] } };
    const exRes = await exTool.execute({ question: 'Why?' }, { agent: exAgent });
    assert.equal(exRes.ok, false);
    assert.match(exRes.error, /max_tokens_exhausted/);
    assert.equal(stExhaust.getSession('sess-exhaust').advisorUnavailableThisTurn, false, 'execute() leaves unavailable latch to onPostExecute');
    assert.equal(stExhaust.getSession('sess-exhaust').roleUsage.advisor.totalTokens, 1100, 'still accounts consumed reasoning tokens');

    // B) P0-2: buildConsultTranscript against REAL @deepseek-ai/dsh-session SessionStore
    const realCtx = new Context();
    realCtx.plugin(SessionStore);
    await new Promise((r) => setTimeout(r, 20));
    const realSession = realCtx.sessions.create('sess-real-transcript', { origin: 'user', agentPreset: 'standard' });
    realSession.append('turn/start', { turn: 1 });
    realSession.append('step/start', { turn: 1, step: 1 });
    realSession.append('system/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'm-sys',
        role: 'system',
        source: { kind: 'system-prompt' },
        content: [{ type: 'text', text: 'HOST_SYSTEM_PROMPT_NOISE '.repeat(200) }],
      },
    }, { surfaceOp: 'append' });
    realSession.append('user/message', {
      id: 'm-u1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'HUMAN_INITIAL_GOAL: Fix token refresh race condition' }],
    }, { surfaceOp: 'append' });
    realSession.append('user/message', {
      id: 'm-ctx',
      role: 'user',
      source: {
        kind: 'runtime-context',
        form: 'snapshot',
        sections: [{ name: 'orchestrator:advise-guidance', text: 'SYNTHETIC_RUNTIME_SNAPSHOT_NOISE' }],
      },
      content: [{ type: 'text', text: '<system-reminder>SYNTHETIC_RUNTIME_SNAPSHOT_NOISE</system-reminder>' }],
    }, { surfaceOp: 'append' });
    realSession.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        id: 'm-a1',
        role: 'assistant',
        source: { kind: 'model', provider: 'fast', model: 'flash' },
        content: [{ type: 'tool-call', id: 'call-read-1', name: 'read_file', arguments: '{"path":"auth.ts"}' }],
      },
    }, { surfaceOp: 'append' });
    realSession.append('tool/result', {
      turn: 1,
      step: 1,
      message: {
        id: 'm-t1',
        role: 'tool',
        toolCallId: 'call-read-1',
        isError: false,
        source: { kind: 'tool', callId: 'call-read-1' },
        content: [{ type: 'text', text: 'OLD_READ_PAYLOAD '.repeat(900) }],
      },
    }, { surfaceOp: 'append' });
    realSession.append('step/end', { turn: 1, step: 1 });
    realSession.append('step/start', { turn: 1, step: 2 });
    realSession.append('assistant/message', {
      turn: 1,
      step: 2,
      message: {
        id: 'm-a2',
        role: 'assistant',
        source: { kind: 'model', provider: 'fast', model: 'flash' },
        content: [{ type: 'tool-call', id: 'call-bash-2', name: 'bash', arguments: '{"command":"npm test"}' }],
      },
    }, { surfaceOp: 'append' });
    realSession.append('tool/result', {
      turn: 1,
      step: 2,
      message: {
        id: 'm-t2',
        role: 'tool',
        toolCallId: 'call-bash-2',
        isError: true,
        source: { kind: 'tool', callId: 'call-bash-2' },
        content: [{ type: 'text', text: 'HUGE_TRACE_MIDDLE '.repeat(1800) + '\nFINAL_STACK_TAIL_ASSERT_LINE_42' }],
      },
    }, { surfaceOp: 'append' });
    realSession.append('step/end', { turn: 1, step: 2 });
    realSession.append('step/start', { turn: 1, step: 3 });
    realSession.append('assistant/message', {
      turn: 1,
      step: 3,
      message: {
        id: 'm-a3',
        role: 'assistant',
        source: { kind: 'model', provider: 'fast', model: 'flash' },
        content: [{ type: 'tool-call', id: 'call-adv-now', name: CONSULT_TOOL_NAME, arguments: '{"question":"DEDUP_INFLIGHT_QUESTION"}' }],
      },
    }, { surfaceOp: 'append' });

    const realTranscript = buildConsultTranscript({ session: realSession }, { maxTokens: 1800 });
    assert.doesNotMatch(realTranscript, /HOST_SYSTEM_PROMPT_NOISE/, 'strips host system prompt');
    assert.doesNotMatch(realTranscript, /SYNTHETIC_RUNTIME_SNAPSHOT_NOISE/, 'strips synthetic runtime-context user snapshots');
    assert.doesNotMatch(realTranscript, /DEDUP_INFLIGHT_QUESTION/, 'omits unsettled in-flight ask_advisor tool_call duplicate');
    assert.match(realTranscript, /HUMAN_INITIAL_GOAL/, 'preserves initial human user goal under heavy truncation');
    assert.match(realTranscript, /\[tool_result:bash:error\]/, 'correlates DSH role=tool message to tool name and error flag');
    assert.match(realTranscript, /FINAL_STACK_TAIL_ASSERT_LINE_42/, 'preserves tail of oversized latest traceback');
    assert.ok(realTranscript.length <= 1800 * 4, 'strictly bounds single huge entry within budget');

    // C) P1-3: Fallback to Strong model (e.g. image unsupported on Executor) disables self-consultation
    const fbState = createOrchestratorState();
    const fbRules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      plannerProvider: 'strong',
      plannerModel: 'vision-pro',
      executorProvider: 'fast',
      executorModel: 'text-only',
      advisorConsultTool: true,
    });
    const fbRouter = createRouter({
      state: fbState,
      getRules: () => fbRules,
      resolveModelInfo: async (_p, m) => (m === 'text-only'
        ? { inputModalities: ['text'] }
        : { inputModalities: ['text', 'image'] }),
    });
    const fbAdvise = createAdviseController({
      state: fbState,
      getRules: () => fbRules,
      getTools: () => ({ get: (n) => (n === CONSULT_TOOL_NAME ? { name: CONSULT_TOOL_NAME } : undefined) }),
      getLlm: () => exLlm,
      isConsultToolRegistered: () => true,
    });
    const fbAgent = makeDsh02Agent('sess-img-fb', {
      provider: 'strong',
      model: 'vision-pro',
      messages: [{ role: 'user', content: [{ type: 'image' }, { type: 'text', text: 'look' }] }],
    });
    await fbRouter.warmConfiguredModels(fbRules, [fbAgent]);
    const fbDec = fbRouter.reconcileMainAgent({ agent: fbAgent, nativePlanActive: false, reason: 'turn:execute' });
    assert.equal(fbDec.role, 'planner', 'falls back to Strong model for image input');
    assert.equal(fbState.getSession('sess-img-fb').phase, 'idle');
    assert.equal(fbAdvise.shouldEnableAdvise(fbAgent), false, 'Strong fallback must not enable self-consultation');
    assert.equal(fbAdvise.getConsultAvailability(fbAgent).available, false);
    assert.equal(fbAdvise.shouldAdmitConsultTool(fbAgent), false, 'unadmitted session stays unadmitted while on Strong fallback');
    assert.equal(fbAdvise.renderSection(fbAgent), '');

    // D) P2-1 & P2-3: PTC preset viaPtc detection on direct ToolsService + nested PTC run_code deduplication + advisor trace
    const ptcState = createOrchestratorState();
    const ptcSess = ptcState.getOrCreateSession('sess-ptc-direct', { agentPreset: 'ptc' });
    ptcSess.phase = 'execute';
    ptcSess.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
    ptcState.setBaselineTarget('sess-ptc-direct', { provider: 'strong', model: 'r1' });
    const ptcDirectAdvise = createAdviseController({
      state: ptcState,
      getRules: () => exRules,
      getTools: () => ({
        get: (n) => {
          if (n === CONSULT_TOOL_NAME) return { name: CONSULT_TOOL_NAME };
          if (n === 'subagent') return { name: 'subagent', parameters: { properties: { provider: {}, model: {} } } };
          return undefined;
        },
      }),
      getLlm: () => ({
        stream: () => (async function* () {
          yield { type: 'text-delta', text: '1. Fix X\n2. Test Y\n3. Go' };
          yield { type: 'usage', usage: { inputTokens: 400, outputTokens: 40, totalTokens: 440 } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        }()),
      }),
      isConsultToolRegistered: () => true,
      getSubagentAllowedRoutes: () => [{ provider: 'strong', model: 'r1' }, { provider: 'fast', model: 'flash' }],
    });
    const ptcDirectAgent = {
      id: 'sess-ptc-direct',
      session: { header: { agentPreset: 'ptc' }, deriveMessages: () => [{ role: 'user', content: 'Fix' }] },
      model: { current: () => ({ provider: 'fast', model: 'flash' }) },
    };
    assert.equal(ptcDirectAdvise.readConsultCapability(ptcDirectAgent)?.viaPtc, true, 'ptc preset marks ask_advisor as viaPtc');
    assert.equal(ptcDirectAdvise.readSubagentCapability(ptcDirectAgent)?.viaPtc, true, 'ptc preset marks subagent as viaPtc');
    assert.ok(ptcDirectAdvise.renderSection(ptcDirectAgent).includes('`ask_advisor` (via `run_code`)'));

    // Nested PTC subcall fails, outer run_code catches & succeeds -> consecutive error must NOT be wiped by outer run_code!
    await ptcDirectAdvise.onPostExecute(
      { name: 'bash', agent: ptcDirectAgent, parent: Symbol('ptc') },
      { isError: true, error: new Error('exit 1') },
      async () => ({ kind: 'accept' }),
    );
    assert.equal(ptcState.getSession('sess-ptc-direct').consecutiveToolErrors, 1);
    assert.equal(ptcState.getSession('sess-ptc-direct').executeToolSteps, 1);
    await ptcDirectAdvise.onPostExecute(
      { name: 'run_code', agent: ptcDirectAgent },
      { isError: false },
      async () => ({ kind: 'accept' }),
    );
    assert.equal(ptcState.getSession('sess-ptc-direct').consecutiveToolErrors, 1, 'outer run_code success preserves nested subcall failure streak');
    assert.equal(ptcState.getSession('sess-ptc-direct').executeToolSteps, 1, 'outer run_code does not double-count step');

    // Advisor trace + usage attachment + contextWindow clamping on consultTool
    const traceConsult = createConsultTool({
      getLlm: () => ({
        stream: () => (async function* () {
          yield { type: 'text-delta', text: '1. Diagnosis\n2. Check\n3. Done' };
          yield { type: 'usage', usage: { inputTokens: 800, outputTokens: 60, totalTokens: 860 } };
          yield { type: 'finish', reason: { kind: 'stop' } };
        }()),
      }),
      advise: ptcDirectAdvise,
      state: ptcState,
      getRules: () => exRules,
      getModelContextWindow: () => 8000,
    });
    const okConsult = await traceConsult.execute({ question: 'Check fix' }, { agent: ptcDirectAgent });
    assert.equal(okConsult.ok, true);
    const snapTraces = ptcState.serialize().traces;
    assert.equal(snapTraces[0].role, 'advisor');
    assert.equal(snapTraces[0].reason, 'consult:ask_advisor');
    assert.equal(snapTraces[0].usage.totalTokens, 860, 'consult trace records usage');

    // E) P3: routes.js split multi-byte UTF-8 chunks
    const { EventEmitter } = await import('node:events');
    const routeMap = new Map();
    mountOrchestratorRoutes(
      { register: (r) => { routeMap.set(r.path, r.handler); return () => {}; } },
      { state: ptcState, getRules: () => exRules, getLiveAgent: () => ptcDirectAgent },
    );
    const bodyBuf = Buffer.from(JSON.stringify({ sessionId: 'sess-ptc-direct', enabled: false, note: '中文跨包测试' }), 'utf8');
    const splitIdx = bodyBuf.indexOf(Buffer.from('跨', 'utf8')) + 1;
    const req = new EventEmitter();
    req.method = 'POST';
    req.url = '/orchestrator/session-advise';
    let resCode = 0;
    let resBody = '';
    const res = {
      writeHead(c) { resCode = c; },
      end(b) { resBody = b || ''; },
    };
    const p = routeMap.get('/orchestrator/session-advise')(req, res);
    req.emit('data', bodyBuf.subarray(0, splitIdx));
    req.emit('data', bodyBuf.subarray(splitIdx));
    req.emit('end');
    await p;
    assert.equal(resCode, 200, 'split multi-byte UTF-8 JSON body parses cleanly');
    assert.equal(JSON.parse(resBody).session.adviseOverride, false);
  });

  await test('Regressions A/B/C: ask_advisor degradation notice, safe availability checks & /plan hiding', async () => {
    const baseRules = resolveEffectiveRules({
      enabled: true,
      adviseEnabled: true,
      plannerProvider: 'strong',
      plannerModel: 'r1',
      executorProvider: 'fast',
      executorModel: 'flash',
      advisorConsultTool: true,
      advisorConsultMaxTokens: 600,
    });

    const runDegradationCase = async (label, streamFactory) => {
      const st = createOrchestratorState();
      const s = st.getOrCreateSession(`deg-${label}`, { agentPreset: 'standard' });
      s.phase = 'execute';
      s.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
      st.setBaselineTarget(s.sessionId, { provider: 'strong', model: 'r1' });
      const llm = { stream: streamFactory };
      const ctrl = createAdviseController({
        state: st,
        getRules: () => baseRules,
        getLlm: () => llm,
        isConsultToolRegistered: () => true,
      });
      const tool = createConsultTool({
        getLlm: () => llm,
        advise: ctrl,
        state: st,
        getRules: () => baseRules,
      });
      const agent = {
        id: s.sessionId,
        session: { header: { agentPreset: 'standard' }, deriveMessages: () => [{ role: 'user', content: 'Help' }] },
      };
      const value = await tool.execute({ question: 'Check?' }, { agent });
      assert.equal(value.ok, false, `${label}: execute fails`);
      const post1 = await ctrl.onPostExecute(
        { name: CONSULT_TOOL_NAME, agent },
        { isError: false, value },
        async () => ({ kind: 'accept', additionalContexts: [] }),
      );
      assert.equal(st.getSession(s.sessionId).advisorUnavailableThisTurn, true, `${label}: marks unavailable in onPostExecute`);
      assert.equal(post1.additionalContexts.length, 1, `${label}: emits 1 degradation reminder`);
      assert.match(post1.additionalContexts[0].content[0].text, /Advisor unavailable:/);

      const post2 = await ctrl.onPostExecute(
        { name: CONSULT_TOOL_NAME, agent },
        { isError: false, value },
        async () => ({ kind: 'accept', additionalContexts: [] }),
      );
      assert.equal(post2.additionalContexts.length, 0, `${label}: suppresses duplicate reminder in same turn`);
    };

    await runDegradationCase('finish-error', () => (async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429' } } };
    }()));
    await runDegradationCase('empty-stop', () => (async function* () {
      yield { type: 'finish', reason: { kind: 'stop' } };
    }()));
    await runDegradationCase('reasoning-max-tokens', () => (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' };
      yield { type: 'reasoning-delta', index: 0, text: 'thinking...' };
      yield { type: 'finish', reason: { kind: 'max-tokens' } };
    }()));

    const stGate = createOrchestratorState();
    const sGate = stGate.getOrCreateSession('deg-gate', { agentPreset: 'standard' });
    sGate.phase = 'execute';
    sGate.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
    const gateCtrl = createAdviseController({
      state: stGate,
      getRules: () => baseRules,
      getLlm: () => ({ stream: () => (async function* () {})() }),
      isConsultToolRegistered: () => true,
    });
    const gatePost = await gateCtrl.onPostExecute(
      { name: CONSULT_TOOL_NAME, agent: { id: 'deg-gate', session: { header: { agentPreset: 'standard' } } } },
      { isError: false, value: { ok: false, error: 'budget_exhausted' } },
      async () => ({ kind: 'accept', additionalContexts: [] }),
    );
    assert.equal(stGate.getSession('deg-gate').advisorUnavailableThisTurn, false);
    assert.equal(gatePost.additionalContexts.length, 0);

    const stErr = createOrchestratorState();
    const sErr = stErr.getOrCreateSession('err-avail', { agentPreset: 'standard' });
    sErr.phase = 'execute';
    sErr.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
    stErr.setBaselineTarget('err-avail', { provider: 'strong', model: 'r1' });
    const errAgent = { id: 'err-avail', session: { header: { agentPreset: 'standard' } } };

    const effortBoomCtrl = createAdviseController({
      state: stErr,
      getRules: () => baseRules,
      getLlm: () => ({ stream: () => (async function* () {})() }),
      isConsultToolRegistered: () => true,
      resolveConcreteEffort: () => { throw new Error('effort exploded'); },
    });
    assert.deepEqual(effortBoomCtrl.getConsultAvailability(errAgent), { available: false, reason: 'availability_error' });
    assert.equal(effortBoomCtrl.shouldAdmitConsultTool(errAgent), false);
    assert.equal(effortBoomCtrl.resolveStrongForAgent(errAgent), null, 'resolveStrongForAgent catches callback throw');
    assert.equal(effortBoomCtrl.renderSection(errAgent), '', 'renderSection catches resolveConcreteEffort throw in resolveStrongWithEffort');
    const rulesBoomCtrl = createAdviseController({
      state: stErr,
      getRules: () => { throw new Error('rules exploded'); },
    });
    assert.equal(rulesBoomCtrl.shouldEnableAdvise(errAgent), false, 'shouldEnableAdvise catches callback throw');
    assert.deepEqual(effortBoomCtrl.getAdvisorAvailability(errAgent), { available: false, reason: 'availability_error' });
    const safePost = await effortBoomCtrl.onPostExecute(
      { name: 'bash', agent: errAgent },
      { isError: true, error: new Error('fail') },
      async () => ({ kind: 'accept', additionalContexts: [] }),
    );
    assert.equal(safePost.kind, 'accept', 'onPostExecute never crashes tool execution when callbacks throw');

    const llmBoomCtrl = createAdviseController({
      state: stErr,
      getRules: () => baseRules,
      getLlm: () => { throw new Error('llm exploded'); },
      isConsultToolRegistered: () => true,
    });
    assert.deepEqual(llmBoomCtrl.getConsultAvailability(errAgent), { available: false, reason: 'availability_error' });
    assert.equal(llmBoomCtrl.shouldAdmitConsultTool(errAgent), false);

    const stPlan = createOrchestratorState();
    const sPlan = stPlan.getOrCreateSession('plan-hide', { agentPreset: 'standard' });
    sPlan.phase = 'execute';
    sPlan.activeTarget = { provider: 'fast', model: 'flash', role: 'executor' };
    stPlan.setBaselineTarget('plan-hide', { provider: 'strong', model: 'r1' });
    const planAgent = { id: 'plan-hide', session: { header: { agentPreset: 'standard' } } };
    const planCtrl = createAdviseController({
      state: stPlan,
      getRules: () => baseRules,
      getLlm: () => ({ stream: () => (async function* () {})() }),
      isConsultToolRegistered: () => true,
    });
    assert.equal(planCtrl.shouldAdmitConsultTool(planAgent), true, 'admits in execute phase');

    stPlan.enterNativePlan('plan-hide', 'test-enter');
    assert.equal(planCtrl.getConsultAvailability(planAgent).reason, 'plan_phase');
    assert.equal(planCtrl.shouldAdmitConsultTool(planAgent), false, 'hides ask_advisor after entering /plan');

    stPlan.exitNativePlan('plan-hide', { switched: true, reason: 'test-exit' });
    assert.equal(planCtrl.shouldAdmitConsultTool(planAgent), true, 're-admits ask_advisor after exiting /plan to execute');

    stPlan.enterNativePlan('plan-hide', 'test-enter-2');
    assert.equal(planCtrl.shouldAdmitConsultTool(planAgent), false);
    stPlan.setSessionAdvise('plan-hide', false);
    stPlan.exitNativePlan('plan-hide', { switched: true, reason: 'test-exit-2' });
    assert.equal(planCtrl.shouldAdmitConsultTool(planAgent), false, 're-evaluates availability when exiting /plan');

    // Re-enable in execute, then verify session lock & Strong capability fallback also clear sticky admission
    stPlan.setSessionAdvise('plan-hide', true);
    assert.equal(planCtrl.shouldAdmitConsultTool(planAgent), true);
    stPlan.setSessionLock('plan-hide', true);
    assert.equal(planCtrl.shouldAdmitConsultTool(planAgent), false, 'hides ask_advisor when session is locked to baseline');
    stPlan.setSessionLock('plan-hide', false);
    assert.equal(planCtrl.shouldAdmitConsultTool(planAgent), true);
    sPlan.phase = 'idle';
    sPlan.activeTarget = { provider: 'strong', model: 'r1', role: 'planner' };
    assert.equal(planCtrl.shouldAdmitConsultTool(planAgent), false, 'hides ask_advisor when routed back to Strong fallback');
  });

  await test('DSH 0.3.0-rc.1 tools.include() per-Agent ask_advisor gating & sessionProjections.getProjections', async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), 'dsh-orch-030-'));
    const prevStateFile = process.env.DSH_ORCHESTRATOR_STATE_FILE;
    process.env.DSH_ORCHESTRATOR_STATE_FILE = join(tmpHome, 'state.json');
    const disposers = [];
    try {
      const { apply } = await import('../index.js');
      const includedRegistries = [];
      let legacyRegisterCalls = 0;
      let getProjectionsCalls = 0;
      let snapshotCalls = 0;
      let projectionStopped = false;
      let tokenMeterCalls = 0;
      const contextDescriptors = [];
      const listeners = new Map();
      const routes = new Map();
      let planModeActive = false;
      let consultEnabled = true;
      let adviseEnabled = true;

      const mainAgent = makeDsh02Agent('main-030', { provider: 'strong', model: 'm4', agentPreset: 'standard' });
      const subAgent = makeDsh02Agent('sub-030', {
        provider: 'fast',
        model: 'flash',
        origin: 'subagent',
        parentSession: 'main-030',
      });

      const liveAgents = new Map([
        [mainAgent.id, mainAgent],
        [subAgent.id, subAgent],
      ]);

      const emitSessionEvent = (sessionObj, event) => {
        for (const fn of listeners.get('session/event') || []) fn(sessionObj, event);
      };

      const toolsSvc = {
        include(reg) {
          includedRegistries.push(reg);
          return () => {
            const idx = includedRegistries.indexOf(reg);
            if (idx >= 0) includedRegistries.splice(idx, 1);
          };
        },
        register() {
          legacyRegisterCalls += 1;
          return () => {};
        },
        get(name, scope) {
          for (const reg of includedRegistries) {
            const found = reg.get(name, scope);
            if (found) return found;
          }
          return undefined;
        },
        getAll(scope) {
          return includedRegistries.flatMap((reg) => reg.getAll(scope));
        },
      };

      const scopedPlanMode = {
        get: () => ({ active: planModeActive }),
        set: (_agent, active) => {
          planModeActive = Boolean(active);
          emitSessionEvent(mainAgent.session, { type: 'plan/mode', data: { active: planModeActive } });
          return 'committed';
        },
      };

      const services = {
        tools: toolsSvc,
        systemPrompt: {
          context: (desc) => {
            contextDescriptors.push(desc);
            return () => {};
          },
          section: () => () => {},
        },
        llm: {
          resolveModelInfo: async () => ({
            inputModalities: ['text'],
            context: { contextWindow: 128_000 },
            reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] },
          }),
          stream: () => (async function* () {})(),
        },
        agents: {
          get: (id) => liveAgents.get(id),
          list: () => [...liveAgents.values()],
        },
        // Preset-isolated planMode (root ctx.get('planMode') is absent in DSH 0.3.0-rc.1).
        agentPresets: {
          serviceFor: (agent, svcName) => (svcName === 'planMode' && agent === mainAgent ? scopedPlanMode : undefined),
        },
        sessionProjections: {
          getProjections: (_session, keys) => {
            getProjectionsCalls += 1;
            if (Array.isArray(keys) && keys.includes('plan')) {
              return { values: { plan: { active: planModeActive } }, meta: {} };
            }
            if (projectionStopped) {
              return {
                values: { contextPressure: { pressureTokens: 99_999 } },
                meta: { contextPressure: { error: true } },
                error: new Error('stopped'),
              };
            }
            return { values: { contextPressure: { pressureTokens: 12_345 } } };
          },
          snapshot: () => {
            snapshotCalls += 1;
            return { values: { contextPressure: { pressureTokens: 99_999 } } };
          },
        },
        tokenMeter: {
          contextPressure: () => {
            tokenMeterCalls += 1;
            return { pressureTokens: 12_000 };
          },
        },
        webServer: {
          register(route) {
            routes.set(route.path, route.handler);
            return () => {};
          },
        },
      };

      const hostCtx = {
        fiber: { entry: { options: { id: 'orchestrator' } } },
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        get: (key) => services[key],
        inject(deps, cb) {
          if (deps.every((d) => services[d])) cb({ ...hostCtx, ...services });
        },
        effect(fn) {
          const d = fn();
          if (typeof d === 'function') disposers.push(d);
          return d;
        },
        on(ev, fn) {
          const list = listeners.get(ev) || [];
          list.push(fn);
          listeners.set(ev, list);
          return () => {};
        },
      };

      const cfg = {
        enabled: true,
        adviseEnabled: { get: () => adviseEnabled },
        plannerProvider: 'strong',
        plannerModel: 'm4',
        executorProvider: 'fast',
        executorModel: 'flash',
        routeSubagents: true,
        advisorConsultTool: { get: () => consultEnabled },
      };

      apply(hostCtx, cfg);
      assert.equal(includedRegistries.length, 1, 'uses tools.include() when available');
      assert.equal(legacyRegisterCalls, 0, 'does not fall back to removed tools.register(tool, { when })');
      assert.equal(toolsSvc.getAll().map((t) => t.name).join(','), CONSULT_TOOL_NAME, 'unscoped view exposes ask_advisor');
      const unscopedDef = toolsSvc.get(CONSULT_TOOL_NAME, undefined);
      assert.equal(unscopedDef?.name, CONSULT_TOOL_NAME, 'unscoped get() returns ask_advisor');
      assert.equal(unscopedDef?.host, 'independent', 'ask_advisor declares host: independent');
      assert.equal(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), undefined, 'hidden before session enters execute phase');

      for (const fn of listeners.get('agent/created') || []) {
        await fn({ agent: mainAgent });
        await fn({ agent: subAgent });
      }
      assert.ok(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), 'admits ask_advisor for main agent in execute phase');
      assert.equal(toolsSvc.get(CONSULT_TOOL_NAME, subAgent), undefined, 'never exposes ask_advisor to subagent');
      assert.ok(getProjectionsCalls > 0, 'reads contextPressure via getProjections()');
      assert.equal(snapshotCalls, 0, 'does not call deprecated snapshot() when getProjections() exists');

      // Stopped contextPressure projection falls back to tokenMeter instead of trusting stale values
      projectionStopped = true;
      for (const fn of listeners.get('agent/inbox/claimed') || []) {
        fn({ agent: mainAgent, message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] }, turn: 2 });
      }
      assert.ok(tokenMeterCalls > 0, 'falls back to tokenMeter when contextPressure projection stopped');
      projectionStopped = false;

      // Preset-isolated planMode works via agentPresets.serviceFor()
      const rPlanOn = await mockHttpCall(routes, { method: 'POST', url: '/orchestrator/plan-mode', body: { sessionId: mainAgent.id, active: true } });
      assert.equal(rPlanOn.status, 200);
      assert.equal(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), undefined, 'hides ask_advisor in /plan');

      const rPlanOff = await mockHttpCall(routes, { method: 'POST', url: '/orchestrator/plan-mode', body: { sessionId: mainAgent.id, active: false } });
      assert.equal(rPlanOff.status, 200);
      assert.ok(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), 'restores ask_advisor when leaving /plan');

      // Mid-step plan/mode transition defers registry withdrawal until step/end so captured ToolStep cannot hit UNKNOWN_TOOL
      for (const fn of listeners.get('agent/pre-step') || []) {
        await fn({ agent: mainAgent, messages: [], turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }));
      }
      planModeActive = true;
      emitSessionEvent(mainAgent.session, { type: 'plan/mode', data: { active: true } });
      await flushMicrotasks();
      assert.ok(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), 'keeps ask_advisor in registry while captured step is open');
      emitSessionEvent(mainAgent.session, { type: 'step/end', data: {} });
      await flushMicrotasks();
      assert.equal(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), undefined, 'withdraws ask_advisor after step/end');
      planModeActive = false;
      emitSessionEvent(mainAgent.session, { type: 'plan/mode', data: { active: false } });
      await flushMicrotasks();
      assert.ok(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), 're-admits ask_advisor when idle outside /plan');

      // refreshContext on a Strong-model step omits Executor advisor guidance
      const strongStepPrompt = contextDescriptors[0].text({
        agent: mainAgent,
        modelSelection: { provider: 'strong', model: 'm4' },
      });
      assert.doesNotMatch(strongStepPrompt, /Senior Advisor Escalation/);

      const rLock = await mockHttpCall(routes, { method: 'POST', url: '/orchestrator/session-lock', body: { sessionId: mainAgent.id, locked: true } });
      assert.equal(rLock.status, 200);
      assert.equal(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), undefined, 'hides ask_advisor when session is locked');

      const rUnlock = await mockHttpCall(routes, { method: 'POST', url: '/orchestrator/session-lock', body: { sessionId: mainAgent.id, locked: false } });
      assert.equal(rUnlock.status, 200);
      assert.ok(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), 'restores ask_advisor on unlock');

      // Disabling advisorConsultTool clears sticky admission so turning off adviseEnabled prevents stale re-admission
      consultEnabled = false;
      for (const fn of listeners.get('settings/document-updated') || []) fn('orchestrator');
      assert.equal(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), undefined, 'immediately hides ask_advisor when disabled in settings');
      adviseEnabled = false;
      consultEnabled = true;
      for (const fn of listeners.get('settings/document-updated') || []) fn('orchestrator');
      await flushMicrotasks();
      assert.equal(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), undefined, 'does not resurrect sticky admission when adviseEnabled is false');

      adviseEnabled = true;
      consultEnabled = true;
      for (const fn of listeners.get('settings/document-updated') || []) fn('orchestrator');
      await flushMicrotasks();
      assert.ok(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), 're-admits ask_advisor when re-enabled in settings');

      for (const fn of listeners.get('agent/disposed') || []) fn({ agent: mainAgent });
      assert.equal(toolsSvc.get(CONSULT_TOOL_NAME, mainAgent), undefined, 'drops disposed agent from registry');
    } finally {
      for (const d of disposers) {
        try { d(); } catch {}
      }
      if (prevStateFile === undefined) delete process.env.DSH_ORCHESTRATOR_STATE_FILE;
      else process.env.DSH_ORCHESTRATOR_STATE_FILE = prevStateFile;
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  console.log(`\nAll ${passed} orchestrator test suites passed.`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
