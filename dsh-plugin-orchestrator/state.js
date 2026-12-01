/**
 * Orchestrator runtime state machine, per-model prompt-cache ledger,
 * cross-restart serialization/hydration, and token/cost-savings accounting.
 *
 * Pure JS with zero DSH package dependencies so unit tests run directly in Node.
 * @module dsh-plugin-orchestrator/state
 */

const MAX_TRACES = 25;
const MAX_PERSISTED_SESSIONS = 100;
const SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const EMA_ALPHA = 0.35;

/** Built-in industry-calibrated preset overrides applied when `profile !== 'custom'`. */
export const PROFILE_PRESETS = Object.freeze({
  balanced: Object.freeze({
    triageMode: 'rules',
    planWritePolicy: 'strict',
    minSwitchSavingsRatio: 0.18,
    maxExecuteSteps: 10,
    maxConsecutiveErrors: 2,
    allowSameModelEffortDowngrade: true,
    maxSwitchesPerTurn: 2,
  }),
  economy: Object.freeze({
    triageMode: 'rules',
    planWritePolicy: 'strict',
    minSwitchSavingsRatio: 0.08,
    maxExecuteSteps: 16,
    maxConsecutiveErrors: 3,
    allowSameModelEffortDowngrade: true,
    maxSwitchesPerTurn: 3,
  }),
  quality: Object.freeze({
    triageMode: 'always-plan',
    planWritePolicy: 'strict',
    minSwitchSavingsRatio: 0.25,
    maxExecuteSteps: 6,
    maxConsecutiveErrors: 2,
    allowSameModelEffortDowngrade: true,
    maxSwitchesPerTurn: 1,
  }),
});

/**
 * Resolve effective rules by overlaying the selected preset onto raw config.
 * When `profile === 'custom'` (or unknown), raw values pass through verbatim.
 */
export function resolveEffectiveRules(rawRules = {}) {
  const profile = typeof rawRules.profile === 'string' ? rawRules.profile : 'balanced';
  const preset = profile !== 'custom' ? PROFILE_PRESETS[profile] : undefined;
  return {
    enabled: rawRules.enabled !== false,
    profile,
    executorProvider: str(rawRules.executorProvider),
    executorModel: str(rawRules.executorModel),
    executorReasoningEffort: str(rawRules.executorReasoningEffort, 'low'),
    executorFallbacks: Array.isArray(rawRules.executorFallbacks)
      ? rawRules.executorFallbacks.map((s) => str(s)).filter(Boolean)
      : [],
    explorerProvider: str(rawRules.explorerProvider),
    explorerModel: str(rawRules.explorerModel),
    explorerReasoningEffort: str(rawRules.explorerReasoningEffort, 'off'),
    plannerReasoningEffort: str(rawRules.plannerReasoningEffort),
    routeSubagents: rawRules.routeSubagents !== false,
    overrideExplicitSubagentModel: rawRules.overrideExplicitSubagentModel === true,
    triageMode: str(rawRules.triageMode, 'rules'),
    planWritePolicy: str(rawRules.planWritePolicy, 'strict'),
    planAllowedTools: Array.isArray(rawRules.planAllowedTools)
      ? rawRules.planAllowedTools.map((s) => str(s)).filter(Boolean)
      : [],
    workerMaxConcurrency: posInt(rawRules.workerMaxConcurrency, 3, 1, 8),
    workerIdleTtlMs: posInt(rawRules.workerIdleTtlMs, 600_000, 30_000, 3_600_000),
    maxDelegationDepth: posInt(rawRules.maxDelegationDepth, 2, 1, 4),
    maxExecuteSteps: posInt(rawRules.maxExecuteSteps, 10, 1, 100),
    maxConsecutiveErrors: posInt(rawRules.maxConsecutiveErrors, 2, 1, 20),
    cacheReadDiscount: clampNum(rawRules.cacheReadDiscount, 0.1, 0, 1),
    cacheWriteMultiplier: clampNum(rawRules.cacheWriteMultiplier, 1.0, 0.5, 5),
    outputInputRatio: clampNum(rawRules.outputInputRatio, 4.0, 0.5, 30),
    cacheTtlMs: posInt(rawRules.cacheTtlMs, 300_000, 10_000, 3_600_000),
    minSwitchSavingsRatio: clampNum(rawRules.minSwitchSavingsRatio, 0.18, 0, 0.9),
    allowSameModelEffortDowngrade: rawRules.allowSameModelEffortDowngrade !== false,
    maxSwitchesPerTurn: posInt(rawRules.maxSwitchesPerTurn, 2, 1, 10),
    costRatioPlanner: clampNum(rawRules.costRatioPlanner, 10, 0.01, 1000),
    costRatioExecutor: clampNum(rawRules.costRatioExecutor, 1, 0.01, 1000),
    costRatioExplorer: clampNum(rawRules.costRatioExplorer, 0.5, 0.01, 1000),
    ...(preset || {}),
  };
}

function str(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

function posInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function clampNum(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function emptyRoleLedger() {
  return {
    calls: 0,
    inputTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
}

function normalizeRoleLedger(src) {
  if (!src || typeof src !== 'object') return emptyRoleLedger();
  return {
    calls: Math.max(0, Math.trunc(Number(src.calls) || 0)),
    inputTokens: Math.max(0, Number(src.inputTokens) || 0),
    cachedTokens: Math.max(0, Number(src.cachedTokens) || 0),
    outputTokens: Math.max(0, Number(src.outputTokens) || 0),
    reasoningTokens: Math.max(0, Number(src.reasoningTokens) || 0),
  };
}

function emptyLedger() {
  return {
    planner: emptyRoleLedger(),
    executor: emptyRoleLedger(),
    explorer: emptyRoleLedger(),
  };
}

function normalizeLedger(src) {
  if (!src || typeof src !== 'object') return emptyLedger();
  return {
    planner: normalizeRoleLedger(src.planner),
    executor: normalizeRoleLedger(src.executor),
    explorer: normalizeRoleLedger(src.explorer),
  };
}

function normalizeCacheEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    lastUsedAt: Number(raw.lastUsedAt) || 0,
    cachedPrefixTokens: Math.max(0, Number(raw.cachedPrefixTokens) || 0),
    lastTotalInputTokens: Math.max(0, Number(raw.lastTotalInputTokens) || 0),
    repeatCalls: Math.max(0, Math.trunc(Number(raw.repeatCalls) || 0)),
    zeroCacheRepeats: Math.max(0, Math.trunc(Number(raw.zeroCacheRepeats) || 0)),
    observedCacheSupport: raw.observedCacheSupport === true
      ? true
      : raw.observedCacheSupport === false
        ? false
        : null,
    emaOutputTokens: Number.isFinite(Number(raw.emaOutputTokens)) ? Number(raw.emaOutputTokens) : 1200,
    emaDeltaTokens: Number.isFinite(Number(raw.emaDeltaTokens)) ? Number(raw.emaDeltaTokens) : 1500,
  };
}

function createSessionRecord(sessionId, meta = {}) {
  return {
    sessionId,
    isSubagent: meta.origin === 'subagent' || meta.isSubagent === true,
    parentSession: typeof meta.parentSession === 'string' ? meta.parentSession : undefined,
    agentPreset: typeof meta.agentPreset === 'string' ? meta.agentPreset : undefined,
    phase: 'plan',
    locked: false,
    planSummary: '',
    verifyNote: '',
    expectedSteps: 4,
    requireReview: false,
    preferredTier: 'executor',
    triageContinued: false,
    executeSteps: 0,
    consecutiveToolErrors: 0,
    switchesThisTurn: 0,
    reviewDispatched: false,
    lastTurnEndedIn: null,
    baselineTarget: null,
    activeTarget: null,
    turnDowngradedEffort: undefined,
    pendingEscalationNote: '',
    cacheCheckPending: false,
    planApprovedForBurst: false,
    fallbackIndex: 0,
    fallbackAttemptsThisTurn: 0,
    stepRetryCount: 0,
    lastStepKey: '',
    lastDecision: null,
    lastUpdatedAt: Date.now(),
    modelCache: new Map(),
    ledger: emptyLedger(),
  };
}

function hydrateSessionRecord(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.sessionId !== 'string' || !raw.sessionId) return null;
  const s = createSessionRecord(raw.sessionId, { isSubagent: false });
  s.phase = raw.phase === 'execute' || raw.phase === 'plan-review' ? raw.phase : 'plan';
  s.locked = raw.locked === true;
  s.planSummary = typeof raw.planSummary === 'string' ? raw.planSummary : '';
  s.verifyNote = typeof raw.verifyNote === 'string' ? raw.verifyNote : '';
  s.expectedSteps = posInt(raw.expectedSteps, 4, 1, 30);
  s.requireReview = raw.requireReview === true;
  s.preferredTier = raw.preferredTier === 'explorer' ? 'explorer' : 'executor';
  s.triageContinued = raw.triageContinued === true;
  s.executeSteps = posInt(raw.executeSteps, 0, 0, 1000);
  s.consecutiveToolErrors = posInt(raw.consecutiveToolErrors, 0, 0, 100);
  s.switchesThisTurn = posInt(raw.switchesThisTurn, 0, 0, 50);
  s.reviewDispatched = raw.reviewDispatched === true;
  s.lastTurnEndedIn = typeof raw.lastTurnEndedIn === 'string' ? raw.lastTurnEndedIn : null;
  s.baselineTarget = raw.baselineTarget && typeof raw.baselineTarget === 'object' ? { ...raw.baselineTarget } : null;
  s.activeTarget = raw.activeTarget && typeof raw.activeTarget === 'object' ? { ...raw.activeTarget } : null;
  s.turnDowngradedEffort = typeof raw.turnDowngradedEffort === 'string' ? raw.turnDowngradedEffort : undefined;
  s.pendingEscalationNote = typeof raw.pendingEscalationNote === 'string' ? raw.pendingEscalationNote : '';
  s.cacheCheckPending = raw.cacheCheckPending === true;
  s.planApprovedForBurst = raw.planApprovedForBurst === true;
  s.fallbackIndex = posInt(raw.fallbackIndex, 0, 0, 50);
  s.lastDecision = raw.lastDecision && typeof raw.lastDecision === 'object' ? raw.lastDecision : null;
  s.lastUpdatedAt = Number(raw.lastUpdatedAt) || Date.now();
  s.ledger = normalizeLedger(raw.ledger);

  if (raw.modelCache && typeof raw.modelCache === 'object') {
    for (const [k, v] of Object.entries(raw.modelCache)) {
      const entry = normalizeCacheEntry(v);
      if (entry) s.modelCache.set(k, entry);
    }
  }
  return s;
}

function addRoleUsage(bucket, usage) {
  bucket.calls += 1;
  bucket.inputTokens += Math.max(0, Number(usage.promptTokens) || 0);
  bucket.cachedTokens += Math.max(0, Number(usage.cachedTokens) || 0);
  bucket.outputTokens += Math.max(0, Number(usage.outputTokens) || 0);
  bucket.reasoningTokens += Math.max(0, Number(usage.reasoningTokens) || 0);
}

function roleCostUnits(roleLedger, unitPrice, rules) {
  const uncachedIn = roleLedger.inputTokens * unitPrice * rules.cacheWriteMultiplier;
  const cachedIn = roleLedger.cachedTokens * unitPrice * rules.cacheReadDiscount;
  const out = (roleLedger.outputTokens + roleLedger.reasoningTokens) * unitPrice * rules.outputInputRatio;
  return uncachedIn + cachedIn + out;
}

function roleTotalTokens(roleLedger) {
  return roleLedger.inputTokens + roleLedger.cachedTokens + roleLedger.outputTokens + roleLedger.reasoningTokens;
}

function modelKey(provider, model) {
  return `${provider || '?'}/${model || '?'}`;
}

function updateEma(prev, sample) {
  if (prev === undefined || prev === null) return sample;
  return Math.round(prev * (1 - EMA_ALPHA) + sample * EMA_ALPHA);
}

/**
 * Create an isolated (optionally hydrated & change-notifying) orchestrator state store.
 */
export function createOrchestratorState({ initialSnapshot = null, onChange = undefined } = {}) {
  const sessions = new Map();
  const providerCacheStats = new Map();
  let globalLedger = emptyLedger();
  let traces = [];
  let activeMainSessionId = null;

  function notify() {
    if (typeof onChange === 'function') onChange();
  }

  // Hydrate from persisted snapshot when provided
  if (initialSnapshot && typeof initialSnapshot === 'object') {
    globalLedger = normalizeLedger(initialSnapshot.globalLedger);
    if (Array.isArray(initialSnapshot.traces)) {
      traces = initialSnapshot.traces.slice(0, MAX_TRACES);
    }
    if (initialSnapshot.providerCacheStats && typeof initialSnapshot.providerCacheStats === 'object') {
      for (const [k, v] of Object.entries(initialSnapshot.providerCacheStats)) {
        const entry = normalizeCacheEntry(v);
        if (entry) providerCacheStats.set(k, entry);
      }
    }
    if (Array.isArray(initialSnapshot.sessions)) {
      for (const raw of initialSnapshot.sessions) {
        const hydrated = hydrateSessionRecord(raw);
        if (hydrated) sessions.set(hydrated.sessionId, hydrated);
      }
    }
    if (typeof initialSnapshot.activeMainSessionId === 'string' && sessions.has(initialSnapshot.activeMainSessionId)) {
      activeMainSessionId = initialSnapshot.activeMainSessionId;
    }
  }

  function seedModelCacheFromProviderStats(record) {
    if (record.isSubagent) return;
    for (const [key, stat] of providerCacheStats.entries()) {
      if (!record.modelCache.has(key)) {
        // Inherit provider-level cache capability & output/delta priors without claiming warm prefix
        record.modelCache.set(key, {
          lastUsedAt: 0,
          cachedPrefixTokens: 0,
          lastTotalInputTokens: 0,
          repeatCalls: stat.repeatCalls,
          zeroCacheRepeats: stat.zeroCacheRepeats,
          observedCacheSupport: stat.observedCacheSupport,
          emaOutputTokens: stat.emaOutputTokens,
          emaDeltaTokens: stat.emaDeltaTokens,
        });
      }
    }
  }

  function getOrCreateSession(sessionId, meta = {}) {
    if (!sessionId) throw new Error('orchestrator: sessionId is required');
    let record = sessions.get(sessionId);
    if (!record) {
      record = createSessionRecord(sessionId, meta);
      seedModelCacheFromProviderStats(record);
      sessions.set(sessionId, record);
    } else {
      if (meta.origin === 'subagent' || meta.isSubagent === true) record.isSubagent = true;
      if (typeof meta.parentSession === 'string') record.parentSession = meta.parentSession;
      if (typeof meta.agentPreset === 'string') record.agentPreset = meta.agentPreset;
    }
    if (!record.isSubagent) activeMainSessionId = sessionId;
    record.lastUpdatedAt = Date.now();
    return record;
  }

  function getSession(sessionId) {
    return sessionId ? sessions.get(sessionId) : undefined;
  }

  /**
   * On agent disposal: delete ephemeral subagents, but retain main sessions so
   * long-running tasks recover their phase, lock, plan, and cache ledger across restarts.
   */
  function disposeSession(sessionId) {
    const record = sessions.get(sessionId);
    if (!record) return false;
    if (record.isSubagent) {
      sessions.delete(sessionId);
      return true;
    }
    record.lastUpdatedAt = Date.now();
    notify();
    return false;
  }

  function onNewUserTurn(sessionId, { route = 'plan', reason = 'new-turn' } = {}) {
    const s = getOrCreateSession(sessionId);
    s.executeSteps = 0;
    s.consecutiveToolErrors = 0;
    s.switchesThisTurn = 0;
    s.reviewDispatched = false;
    s.fallbackIndex = 0;
    s.fallbackAttemptsThisTurn = 0;
    s.stepRetryCount = 0;
    s.lastStepKey = '';
    s.pendingEscalationNote = '';
    s.turnDowngradedEffort = undefined;
    s.planApprovedForBurst = false;

    if (route === 'execute' && !s.locked) {
      s.phase = 'execute';
      s.triageContinued = true;
      s.cacheCheckPending = false;
    } else {
      s.phase = 'plan';
      s.triageContinued = false;
      s.cacheCheckPending = false;
      s.requireReview = false;
      s.planSummary = '';
      s.verifyNote = '';
      s.expectedSteps = 4;
      s.preferredTier = 'executor';
    }
    s.lastUpdatedAt = Date.now();
    notify();
    return { phase: s.phase, reason };
  }

  function handoffToExecutor(sessionId, payload = {}) {
    const s = getOrCreateSession(sessionId);
    if (s.locked) {
      return { ok: false, reason: 'session-locked' };
    }
    s.phase = 'execute';
    s.planSummary = typeof payload.plan === 'string' ? payload.plan.trim() : '';
    s.verifyNote = typeof payload.verify === 'string' ? payload.verify.trim() : '';
    s.expectedSteps = posInt(payload.expectedSteps, 4, 1, 30);
    s.requireReview = payload.requireReview === true;
    s.preferredTier = payload.tier === 'explorer' ? 'explorer' : 'executor';
    s.executeSteps = 0;
    s.consecutiveToolErrors = 0;
    s.fallbackIndex = 0;
    s.fallbackAttemptsThisTurn = 0;
    s.reviewDispatched = false;
    s.triageContinued = false;
    s.cacheCheckPending = true;
    s.pendingEscalationNote = '';
    s.turnDowngradedEffort = undefined;
    s.planApprovedForBurst = false;
    s.lastUpdatedAt = Date.now();
    notify();
    return { ok: true, phase: s.phase };
  }

  function escalateToPlanner(sessionId, reason, { progress = '', blocker = '', nextPhase = 'plan-review' } = {}) {
    const s = getOrCreateSession(sessionId);
    s.phase = nextPhase;
    s.lastTurnEndedIn = 'escalated';
    s.consecutiveToolErrors = 0;
    s.cacheCheckPending = false;
    s.turnDowngradedEffort = undefined;
    s.planApprovedForBurst = false;
    const parts = [`Escalated to Planner (${reason || 'unspecified'}).`];
    if (progress) parts.push(`Progress: ${progress}`);
    if (blocker) parts.push(`Blocker: ${blocker}`);
    s.pendingEscalationNote = parts.join(' ');
    s.lastUpdatedAt = Date.now();
    notify();
    return { ok: true, phase: s.phase, note: s.pendingEscalationNote };
  }

  function recordToolResult(sessionId, { isError = false, maxConsecutiveErrors = 3 } = {}) {
    const s = getSession(sessionId);
    if (!s || s.isSubagent || s.phase !== 'execute') {
      return { escalated: false };
    }
    if (!isError) {
      if (s.consecutiveToolErrors !== 0) {
        s.consecutiveToolErrors = 0;
        notify();
      }
      return { escalated: false };
    }
    s.consecutiveToolErrors += 1;
    if (s.consecutiveToolErrors >= maxConsecutiveErrors) {
      const count = s.consecutiveToolErrors;
      escalateToPlanner(sessionId, `consecutive-tool-errors:${count}`);
      return { escalated: true, consecutiveToolErrors: count };
    }
    notify();
    return { escalated: false, consecutiveToolErrors: s.consecutiveToolErrors };
  }

  function setSessionLock(sessionId, locked) {
    const s = getOrCreateSession(sessionId);
    s.locked = Boolean(locked);
    if (s.locked) {
      s.phase = 'plan';
      s.triageContinued = false;
      s.cacheCheckPending = false;
      s.turnDowngradedEffort = undefined;
    }
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function recordUsage(sessionId, {
    role = 'planner',
    provider = '',
    model = '',
    promptTokens = 0,
    cachedTokens = 0,
    outputTokens = 0,
    reasoningTokens = 0,
    cacheTtlMs = 300_000,
    now = Date.now(),
  } = {}) {
    const normalizedRole = role === 'executor' || role === 'explorer' ? role : 'planner';
    const usage = { promptTokens, cachedTokens, outputTokens, reasoningTokens };
    addRoleUsage(globalLedger[normalizedRole], usage);

    if (!sessionId) {
      notify();
      return;
    }
    const s = getOrCreateSession(sessionId);
    addRoleUsage(s.ledger[normalizedRole], usage);

    if (provider && model) {
      const key = modelKey(provider, model);
      const prev = s.modelCache.get(key);
      const totalIn = Math.max(0, Number(promptTokens) || 0) + Math.max(0, Number(cachedTokens) || 0);
      const totalOut = Math.max(0, Number(outputTokens) || 0) + Math.max(0, Number(reasoningTokens) || 0);
      const withinTtl = prev && prev.lastUsedAt > 0 ? (now - prev.lastUsedAt <= cacheTtlMs) : false;

      let repeatCalls = prev ? prev.repeatCalls : 0;
      let zeroCacheRepeats = prev ? prev.zeroCacheRepeats : 0;
      let observedCacheSupport = prev ? prev.observedCacheSupport : null;

      if (prev && withinTtl && totalIn >= 2000) {
        repeatCalls += 1;
        if ((Number(cachedTokens) || 0) > 0) {
          observedCacheSupport = true;
          zeroCacheRepeats = 0;
        } else {
          zeroCacheRepeats += 1;
          if (repeatCalls >= 2 && zeroCacheRepeats >= 2) {
            observedCacheSupport = false;
          }
        }
      }

      const rawDelta = prev && prev.lastTotalInputTokens > 0
        ? Math.max(200, totalIn - prev.lastTotalInputTokens)
        : 1500;
      const nextEntry = {
        lastUsedAt: now,
        cachedPrefixTokens: totalIn,
        lastTotalInputTokens: totalIn,
        repeatCalls,
        zeroCacheRepeats,
        observedCacheSupport,
        emaOutputTokens: updateEma(prev?.emaOutputTokens, Math.max(100, totalOut)),
        emaDeltaTokens: prev && prev.lastTotalInputTokens > 0
          ? updateEma(prev.emaDeltaTokens, rawDelta)
          : prev?.emaDeltaTokens ?? 1500,
      };
      s.modelCache.set(key, nextEntry);
      providerCacheStats.set(key, { ...nextEntry });
    }
    s.lastUpdatedAt = now;
    notify();
  }

  function computeSavings(rules, targetLedger = globalLedger) {
    const p = targetLedger.planner;
    const e = targetLedger.executor;
    const x = targetLedger.explorer;
    const calls = p.calls + e.calls + x.calls;
    const offloadedCalls = e.calls + x.calls;

    const plannerTokens = roleTotalTokens(p);
    const executorTokens = roleTotalTokens(e);
    const explorerTokens = roleTotalTokens(x);
    const offloadedTokens = executorTokens + explorerTokens;

    const actualCostUnits =
      roleCostUnits(p, rules.costRatioPlanner, rules) +
      roleCostUnits(e, rules.costRatioExecutor, rules) +
      roleCostUnits(x, rules.costRatioExplorer, rules);

    const baselineCostUnits =
      roleCostUnits(p, rules.costRatioPlanner, rules) +
      roleCostUnits(e, rules.costRatioPlanner, rules) +
      roleCostUnits(x, rules.costRatioPlanner, rules);

    const savedPercent = baselineCostUnits > 0
      ? Math.max(0, Math.round(((baselineCostUnits - actualCostUnits) / baselineCostUnits) * 1000) / 10)
      : 0;

    return {
      calls,
      offloadedCalls,
      plannerCalls: p.calls,
      executorCalls: e.calls,
      explorerCalls: x.calls,
      plannerTokens,
      executorTokens,
      explorerTokens,
      offloadedTokens,
      actualCostUnits: Math.round(actualCostUnits * 10) / 10,
      baselineCostUnits: Math.round(baselineCostUnits * 10) / 10,
      savedPercent,
    };
  }

  function pushTrace(entry) {
    traces.unshift({
      ts: entry.ts ?? Date.now(),
      sessionId: entry.sessionId,
      isSubagent: Boolean(entry.isSubagent),
      role: entry.role,
      target: entry.target,
      reason: entry.reason,
      action: entry.action,
      cacheBreakdown: entry.cacheBreakdown ?? null,
    });
    if (traces.length > MAX_TRACES) traces = traces.slice(0, MAX_TRACES);
    notify();
  }

  function resetStats() {
    globalLedger = emptyLedger();
    traces = [];
    for (const s of sessions.values()) {
      s.ledger = emptyLedger();
    }
    notify();
  }

  function serialize(now = Date.now()) {
    const persistedSessions = [];
    for (const s of sessions.values()) {
      if (s.isSubagent) continue;
      if (!s.locked && now - s.lastUpdatedAt > SESSION_RETENTION_MS) continue;
      const modelCacheObj = {};
      for (const [k, v] of s.modelCache.entries()) {
        modelCacheObj[k] = { ...v };
      }
      persistedSessions.push({
        sessionId: s.sessionId,
        phase: s.phase,
        locked: s.locked,
        planSummary: s.planSummary,
        verifyNote: s.verifyNote,
        expectedSteps: s.expectedSteps,
        requireReview: s.requireReview,
        preferredTier: s.preferredTier,
        triageContinued: s.triageContinued,
        executeSteps: s.executeSteps,
        consecutiveToolErrors: s.consecutiveToolErrors,
        switchesThisTurn: s.switchesThisTurn,
        reviewDispatched: s.reviewDispatched,
        lastTurnEndedIn: s.lastTurnEndedIn,
        baselineTarget: s.baselineTarget,
        activeTarget: s.activeTarget,
        turnDowngradedEffort: s.turnDowngradedEffort,
        pendingEscalationNote: s.pendingEscalationNote,
        cacheCheckPending: s.cacheCheckPending,
        planApprovedForBurst: s.planApprovedForBurst,
        fallbackIndex: s.fallbackIndex,
        lastDecision: s.lastDecision,
        lastUpdatedAt: s.lastUpdatedAt,
        ledger: s.ledger,
        modelCache: modelCacheObj,
      });
    }
    persistedSessions.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);

    const providerStatsObj = {};
    for (const [k, v] of providerCacheStats.entries()) {
      providerStatsObj[k] = { ...v };
    }

    return {
      schemaVersion: 1,
      savedAt: now,
      activeMainSessionId,
      globalLedger,
      traces: traces.slice(0, MAX_TRACES),
      providerCacheStats: providerStatsObj,
      sessions: persistedSessions.slice(0, MAX_PERSISTED_SESSIONS),
    };
  }

  function formatSessionSummary(s, rules) {
    if (!s) return null;
    return {
      sessionId: s.sessionId,
      isSubagent: s.isSubagent,
      phase: s.phase,
      locked: s.locked,
      executeSteps: s.executeSteps,
      consecutiveToolErrors: s.consecutiveToolErrors,
      requireReview: s.requireReview,
      lastTurnEndedIn: s.lastTurnEndedIn,
      baselineTarget: s.baselineTarget,
      activeTarget: s.activeTarget,
      lastDecision: s.lastDecision,
      savings: computeSavings(rules, s.ledger),
      lastUpdatedAt: s.lastUpdatedAt,
    };
  }

  function getStatusSnapshot(requestedSessionId, rules, availableModels = []) {
    const resolvedId = (requestedSessionId && sessions.has(requestedSessionId))
      ? requestedSessionId
      : activeMainSessionId;

    const mainSessions = [];
    for (const s of sessions.values()) {
      if (!s.isSubagent) mainSessions.push(formatSessionSummary(s, rules));
    }
    mainSessions.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);

    return {
      enabled: rules.enabled,
      profile: rules.profile,
      configured: Boolean(rules.executorProvider && rules.executorModel),
      persisted: true,
      activeSessionId: resolvedId,
      session: resolvedId ? formatSessionSummary(sessions.get(resolvedId), rules) : null,
      sessions: mainSessions.slice(0, 10),
      savings: computeSavings(rules),
      traces: traces.slice(0, 15),
      availableModels,
      rules: {
        executorTarget: rules.executorProvider && rules.executorModel
          ? `${rules.executorProvider}/${rules.executorModel}`
          : '',
        explorerTarget: rules.explorerProvider && rules.explorerModel
          ? `${rules.explorerProvider}/${rules.explorerModel}`
          : '',
        triageMode: rules.triageMode,
        planWritePolicy: rules.planWritePolicy,
        maxExecuteSteps: rules.maxExecuteSteps,
        maxConsecutiveErrors: rules.maxConsecutiveErrors,
      },
    };
  }

  return {
    getOrCreateSession,
    getSession,
    disposeSession,
    onNewUserTurn,
    handoffToExecutor,
    escalateToPlanner,
    recordToolResult,
    setSessionLock,
    recordUsage,
    computeSavings,
    pushTrace,
    resetStats,
    serialize,
    getStatusSnapshot,
  };
}
