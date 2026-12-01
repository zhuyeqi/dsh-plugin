/**
 * Orchestrator runtime state machine, per-model prompt-cache & telemetry ledger,
 * circuit-breaker health integration, and v1->v2 cross-restart hydration.
 *
 * Pure ESM with zero DSH package dependencies so unit tests run directly in Node.
 * @module dsh-plugin-orchestrator/state
 */

import { createHealthTracker } from './health.js';

const MAX_TRACES = 25;
const MAX_PERSISTED_SESSIONS = 100;
const SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_CACHE_TTL_MS = 300_000;
const EMA_ALPHA = 0.35;

const REF_COST_PLANNER = 5;
const REF_COST_EXECUTOR = 1;
const REF_COST_EXPLORER = 0.5;
const REF_CACHE_READ_DISCOUNT = 0.1;
const REF_OUTPUT_INPUT_RATIO = 4.0;

const VALID_PHASES = new Set(['idle', 'plan', 'execute', 'adaptive-burst', 'escalated']);

/**
 * Normalize the 15 flat configuration fields.
 * Unknown/legacy fields in user config are safely ignored.
 */
export function resolveEffectiveRules(rawRules = {}) {
  return {
    enabled: rawRules.enabled !== false,
    executorProvider: str(rawRules.executorProvider),
    executorModel: str(rawRules.executorModel),
    executorReasoningEffort: str(rawRules.executorReasoningEffort, 'auto-low'),
    executorFallbacks: Array.isArray(rawRules.executorFallbacks)
      ? rawRules.executorFallbacks.map((s) => str(s)).filter(Boolean)
      : [],
    explorerProvider: str(rawRules.explorerProvider),
    explorerModel: str(rawRules.explorerModel),
    explorerReasoningEffort: str(rawRules.explorerReasoningEffort, 'off'),
    plannerReasoningEffort: str(rawRules.plannerReasoningEffort),
    adaptiveEffort: rawRules.adaptiveEffort !== false,
    circuitBreaker: rawRules.circuitBreaker !== false,
    routeSubagents: rawRules.routeSubagents !== false,
    overrideExplicitSubagentModel: rawRules.overrideExplicitSubagentModel === true,
    maxExecuteSteps: posInt(rawRules.maxExecuteSteps, 10, 1, 100),
    maxConsecutiveErrors: posInt(rawRules.maxConsecutiveErrors, 2, 1, 20),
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

function normalizePhase(rawPhase, nativePlanActive) {
  if (VALID_PHASES.has(rawPhase)) return rawPhase;
  if (rawPhase === 'plan-review') return 'escalated';
  return nativePlanActive ? 'plan' : 'idle';
}

function createSessionRecord(sessionId, meta = {}) {
  return {
    sessionId,
    isSubagent: meta.origin === 'subagent' || meta.isSubagent === true,
    parentSession: typeof meta.parentSession === 'string' ? meta.parentSession : undefined,
    agentPreset: typeof meta.agentPreset === 'string' ? meta.agentPreset : undefined,
    nativePlanActive: meta.nativePlanActive === true,
    phase: meta.nativePlanActive === true ? 'plan' : 'idle',
    locked: false,
    executeSteps: 0,
    cleanToolStreak: 0,
    consecutiveToolErrors: 0,
    effortBumpedOnError: false,
    switchesThisTurn: 0,
    fallbackIndex: 0,
    fallbackAttemptsThisTurn: 0,
    stepRetryCount: 0,
    lastStepKey: '',
    stepStartedAt: 0,
    baselineTarget: null,
    activeTarget: null,
    turnDowngradedEffort: undefined,
    lastDecisionReason: '',
    lastSwitchDecision: null,
    lastDecision: null,
    lastUpdatedAt: Date.now(),
    modelCache: new Map(),
    ledger: emptyLedger(),
  };
}

function hydrateSessionRecord(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.sessionId !== 'string' || !raw.sessionId) return null;
  const nativePlanActive = raw.nativePlanActive === true;
  const s = createSessionRecord(raw.sessionId, { isSubagent: false, nativePlanActive });
  s.phase = normalizePhase(raw.phase, nativePlanActive);
  s.locked = raw.locked === true;
  s.executeSteps = posInt(raw.executeSteps, 0, 0, 1000);
  s.cleanToolStreak = posInt(raw.cleanToolStreak, 0, 0, 1000);
  s.consecutiveToolErrors = posInt(raw.consecutiveToolErrors, 0, 0, 100);
  s.effortBumpedOnError = raw.effortBumpedOnError === true;
  s.switchesThisTurn = posInt(raw.switchesThisTurn, 0, 0, 50);
  s.fallbackIndex = posInt(raw.fallbackIndex, 0, 0, 50);
  s.fallbackAttemptsThisTurn = posInt(raw.fallbackAttemptsThisTurn, 0, 0, 50);
  s.baselineTarget = raw.baselineTarget && typeof raw.baselineTarget === 'object' ? { ...raw.baselineTarget } : null;
  s.activeTarget = raw.activeTarget && typeof raw.activeTarget === 'object' ? { ...raw.activeTarget } : null;
  s.turnDowngradedEffort = typeof raw.turnDowngradedEffort === 'string' ? raw.turnDowngradedEffort : undefined;
  s.lastDecisionReason = typeof raw.lastDecisionReason === 'string' ? raw.lastDecisionReason : '';
  s.lastSwitchDecision = raw.lastSwitchDecision && typeof raw.lastSwitchDecision === 'object'
    ? raw.lastSwitchDecision
    : null;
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

function roleCostUnits(roleLedger, unitPrice) {
  const uncachedIn = roleLedger.inputTokens * unitPrice;
  const cachedIn = roleLedger.cachedTokens * unitPrice * REF_CACHE_READ_DISCOUNT;
  const out = (roleLedger.outputTokens + roleLedger.reasoningTokens) * unitPrice * REF_OUTPUT_INPUT_RATIO;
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

  const health = createHealthTracker({
    initialSnapshot: initialSnapshot?.modelHealth ?? null,
    onChange: notify,
  });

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

  function enterNativePlan(sessionId, reason = 'native-plan:enter') {
    const s = getOrCreateSession(sessionId);
    s.nativePlanActive = true;
    s.phase = 'plan';
    s.executeSteps = 0;
    s.consecutiveToolErrors = 0;
    s.cleanToolStreak = 0;
    s.effortBumpedOnError = false;
    s.fallbackIndex = 0;
    s.turnDowngradedEffort = undefined;
    s.lastDecisionReason = reason;
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function exitNativePlan(sessionId, { decision = 'switch-executor', downgradedEffort = undefined, reason = 'native-plan:approved' } = {}) {
    const s = getOrCreateSession(sessionId);
    s.nativePlanActive = false;
    s.phase = decision === 'switch-executor' ? 'execute' : 'adaptive-burst';
    s.executeSteps = 0;
    s.consecutiveToolErrors = 0;
    s.cleanToolStreak = 0;
    s.effortBumpedOnError = false;
    s.fallbackIndex = 0;
    s.turnDowngradedEffort = decision === 'stay-planner-low-effort' ? downgradedEffort : undefined;
    if (decision === 'switch-executor') {
      s.switchesThisTurn += 1;
    }
    s.lastDecisionReason = reason;
    s.lastSwitchDecision = { decision, reason, at: Date.now() };
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function escalateToPlanner(sessionId, reason = 'escalated') {
    const s = getOrCreateSession(sessionId);
    s.phase = 'escalated';
    s.executeSteps = 0;
    s.cleanToolStreak = 0;
    s.fallbackIndex = 0;
    s.effortBumpedOnError = false;
    s.turnDowngradedEffort = undefined;
    s.lastDecisionReason = reason;
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function onNewUserTurn(sessionId, { nativePlanActive } = {}) {
    const s = getOrCreateSession(sessionId);
    if (typeof nativePlanActive === 'boolean') {
      s.nativePlanActive = nativePlanActive;
    }
    s.switchesThisTurn = 0;
    s.fallbackIndex = 0;
    s.fallbackAttemptsThisTurn = 0;
    s.stepRetryCount = 0;
    s.lastStepKey = '';
    s.consecutiveToolErrors = 0;
    s.cleanToolStreak = 0;
    s.effortBumpedOnError = false;
    s.turnDowngradedEffort = undefined;
    if (s.nativePlanActive) {
      s.phase = 'plan';
    } else if (s.phase !== 'execute' && s.phase !== 'adaptive-burst') {
      s.phase = 'idle';
    } else {
      // Fresh user message ends any prior burst unless still inside an execute phase; keep clean idle baseline
      s.phase = 'idle';
      s.executeSteps = 0;
    }
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function recordToolOutcome(sessionId, isError = false) {
    const s = getSession(sessionId);
    if (!s || s.isSubagent) {
      return { consecutiveToolErrors: 0, cleanToolStreak: 0 };
    }
    if (isError) {
      s.consecutiveToolErrors += 1;
      s.cleanToolStreak = 0;
    } else {
      s.consecutiveToolErrors = 0;
      s.effortBumpedOnError = false;
      s.cleanToolStreak += 1;
    }
    s.lastUpdatedAt = Date.now();
    notify();
    return {
      consecutiveToolErrors: s.consecutiveToolErrors,
      cleanToolStreak: s.cleanToolStreak,
    };
  }

  function setSessionLock(sessionId, locked) {
    const s = getOrCreateSession(sessionId);
    s.locked = Boolean(locked);
    if (s.locked) {
      s.turnDowngradedEffort = undefined;
      s.effortBumpedOnError = false;
      s.lastDecisionReason = 'bypass:session-locked';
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
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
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

  function computeSavingsSummary(targetLedger = globalLedger) {
    const p = targetLedger.planner;
    const e = targetLedger.executor;
    const x = targetLedger.explorer;
    const calls = p.calls + e.calls + x.calls;
    const offloadedCalls = e.calls + x.calls;

    const plannerTokens = roleTotalTokens(p);
    const executorTokens = roleTotalTokens(e);
    const explorerTokens = roleTotalTokens(x);
    const offloadedTokens = executorTokens + explorerTokens;

    const totalUncachedIn = p.inputTokens + e.inputTokens + x.inputTokens;
    const totalCachedIn = p.cachedTokens + e.cachedTokens + x.cachedTokens;
    const totalInput = totalUncachedIn + totalCachedIn;
    const cacheHitRatePct = totalInput > 0
      ? Math.round((totalCachedIn / totalInput) * 1000) / 10
      : 0;

    const actualCostUnits =
      roleCostUnits(p, REF_COST_PLANNER) +
      roleCostUnits(e, REF_COST_EXECUTOR) +
      roleCostUnits(x, REF_COST_EXPLORER);

    const baselineCostUnits =
      roleCostUnits(p, REF_COST_PLANNER) +
      roleCostUnits(e, REF_COST_PLANNER) +
      roleCostUnits(x, REF_COST_PLANNER);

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
      totalCachedTokens: totalCachedIn,
      cacheHitRatePct,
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
        nativePlanActive: s.nativePlanActive,
        phase: s.phase,
        locked: s.locked,
        executeSteps: s.executeSteps,
        cleanToolStreak: s.cleanToolStreak,
        consecutiveToolErrors: s.consecutiveToolErrors,
        effortBumpedOnError: s.effortBumpedOnError,
        switchesThisTurn: s.switchesThisTurn,
        fallbackIndex: s.fallbackIndex,
        fallbackAttemptsThisTurn: s.fallbackAttemptsThisTurn,
        baselineTarget: s.baselineTarget,
        activeTarget: s.activeTarget,
        turnDowngradedEffort: s.turnDowngradedEffort,
        lastDecisionReason: s.lastDecisionReason,
        lastSwitchDecision: s.lastSwitchDecision,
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
      schemaVersion: 2,
      savedAt: now,
      activeMainSessionId,
      globalLedger,
      traces: traces.slice(0, MAX_TRACES),
      providerCacheStats: providerStatsObj,
      modelHealth: health.serialize(now),
      sessions: persistedSessions.slice(0, MAX_PERSISTED_SESSIONS),
    };
  }

  function formatSessionSummary(s) {
    if (!s) return null;
    return {
      sessionId: s.sessionId,
      isSubagent: s.isSubagent,
      nativePlanActive: s.nativePlanActive,
      phase: s.phase,
      locked: s.locked,
      executeSteps: s.executeSteps,
      cleanToolStreak: s.cleanToolStreak,
      consecutiveToolErrors: s.consecutiveToolErrors,
      effortBumpedOnError: s.effortBumpedOnError,
      baselineTarget: s.baselineTarget,
      activeTarget: s.activeTarget,
      lastDecisionReason: s.lastDecisionReason,
      lastDecision: s.lastDecision,
      savings: computeSavingsSummary(s.ledger),
      lastUpdatedAt: s.lastUpdatedAt,
    };
  }

  function getStatusSnapshot(requestedSessionId, rules, availableModels = []) {
    const resolvedId = (requestedSessionId && sessions.has(requestedSessionId))
      ? requestedSessionId
      : activeMainSessionId;

    const mainSessions = [];
    for (const s of sessions.values()) {
      if (!s.isSubagent) mainSessions.push(formatSessionSummary(s));
    }
    mainSessions.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);

    return {
      enabled: rules.enabled,
      configured: Boolean(rules.executorProvider && rules.executorModel),
      persisted: true,
      activeSessionId: resolvedId,
      session: resolvedId ? formatSessionSummary(sessions.get(resolvedId)) : null,
      sessions: mainSessions.slice(0, 10),
      savings: computeSavingsSummary(),
      modelHealth: health.getHealthSummary(),
      traces: traces.slice(0, 15),
      availableModels,
      rules: {
        executorTarget: rules.executorProvider && rules.executorModel
          ? `${rules.executorProvider}/${rules.executorModel}`
          : '',
        explorerTarget: rules.explorerProvider && rules.explorerModel
          ? `${rules.explorerProvider}/${rules.explorerModel}`
          : '',
        adaptiveEffort: rules.adaptiveEffort,
        circuitBreaker: rules.circuitBreaker,
        routeSubagents: rules.routeSubagents,
        maxExecuteSteps: rules.maxExecuteSteps,
        maxConsecutiveErrors: rules.maxConsecutiveErrors,
      },
    };
  }

  return {
    health,
    getOrCreateSession,
    getSession,
    disposeSession,
    enterNativePlan,
    exitNativePlan,
    escalateToPlanner,
    onNewUserTurn,
    recordToolOutcome,
    setSessionLock,
    recordUsage,
    computeSavingsSummary,
    computeSavings: (_rules, ledger) => computeSavingsSummary(ledger),
    pushTrace,
    resetStats,
    serialize,
    getStatusSnapshot,
  };
}
