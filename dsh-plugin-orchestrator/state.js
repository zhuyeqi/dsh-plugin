/**
 * Orchestrator runtime state machine, circuit-breaker health integration,
 * and v1/v2 -> v3 cross-restart hydration.
 *
 * Pure ESM with zero DSH package dependencies so unit tests run directly in Node.
 * @module dsh-plugin-orchestrator/state
 */

import { createHealthTracker } from './health.js';

const MAX_TRACES = 15;
const MAX_PERSISTED_SESSIONS = 100;
const SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const VALID_PHASES = new Set(['idle', 'plan', 'execute', 'escalated']);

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

function normalizePhase(rawPhase, nativePlanActive) {
  if (nativePlanActive) return 'plan';
  if (rawPhase === 'plan') return 'idle';
  if (VALID_PHASES.has(rawPhase)) return rawPhase;
  if (rawPhase === 'plan-review') return 'escalated';
  if (rawPhase === 'adaptive-burst') return 'idle';
  return 'idle';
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
    consecutiveToolErrors: 0,
    effortBumpedOnError: false,
    fallbackIndex: 0,
    fallbackAttemptsThisTurn: 0,
    stepRetryCount: 0,
    lastStepKey: '',
    stepStartedAt: 0,
    lastTurn: null,
    // Turn whose executor run outcome was already recorded; persisted so a
    // restart cannot double-count the same turn.
    lastExecuteOutcomeTurn: null,
    baselineTarget: null,
    activeTarget: null,
    lastDecisionReason: '',
    lastDecision: null,
    lastUpdatedAt: Date.now(),
  };
}

function hydrateSessionRecord(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.sessionId !== 'string' || !raw.sessionId) return null;
  const nativePlanActive = raw.nativePlanActive === true;
  const s = createSessionRecord(raw.sessionId, { isSubagent: false, nativePlanActive });
  s.phase = normalizePhase(raw.phase, nativePlanActive);
  s.locked = raw.locked === true;
  s.executeSteps = posInt(raw.executeSteps, 0, 0, 1000);
  s.consecutiveToolErrors = posInt(raw.consecutiveToolErrors, 0, 0, 100);
  s.effortBumpedOnError = raw.effortBumpedOnError === true;
  s.fallbackIndex = posInt(raw.fallbackIndex, 0, 0, 50);
  s.fallbackAttemptsThisTurn = posInt(raw.fallbackAttemptsThisTurn, 0, 0, 50);
  s.baselineTarget = raw.baselineTarget && typeof raw.baselineTarget === 'object' ? { ...raw.baselineTarget } : null;
  s.activeTarget = raw.activeTarget && typeof raw.activeTarget === 'object' ? { ...raw.activeTarget } : null;
  s.lastDecisionReason = typeof raw.lastDecisionReason === 'string' ? raw.lastDecisionReason : '';
  s.lastDecision = raw.lastDecision && typeof raw.lastDecision === 'object' ? raw.lastDecision : null;
  s.lastExecuteOutcomeTurn = Number.isSafeInteger(raw.lastExecuteOutcomeTurn) && raw.lastExecuteOutcomeTurn >= 0
    ? raw.lastExecuteOutcomeTurn
    : null;
  s.lastTurn = s.lastExecuteOutcomeTurn;
  // v3 repair: `execute` always carries an executor target. A persisted planner
  // target there is the fingerprint of a /plan exit that committed the phase
  // before `agent.model.select()` threw ("session append cannot reenter"), from
  // before the selection moved out of the append publication.
  if (s.phase === 'execute' && s.activeTarget?.role === 'planner') {
    s.phase = 'idle';
    if (!s.lastDecisionReason) s.lastDecisionReason = 'repair:planner-target-in-execute';
  }
  s.lastUpdatedAt = Number(raw.lastUpdatedAt) || Date.now();
  return s;
}

/**
 * Create an isolated (optionally hydrated & change-notifying) orchestrator state store.
 */
export function createOrchestratorState({ initialSnapshot = null, onChange = undefined } = {}) {
  const sessions = new Map();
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
    if (Array.isArray(initialSnapshot.traces)) {
      traces = initialSnapshot.traces.slice(0, MAX_TRACES).map((tr) => ({
        ts: tr.ts ?? Date.now(),
        sessionId: tr.sessionId,
        isSubagent: Boolean(tr.isSubagent),
        role: tr.role,
        target: tr.target,
        reason: tr.reason,
        action: tr.action,
      }));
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

  function getOrCreateSession(sessionId, meta = {}) {
    if (!sessionId) throw new Error('orchestrator: sessionId is required');
    let record = sessions.get(sessionId);
    if (!record) {
      record = createSessionRecord(sessionId, meta);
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
    s.effortBumpedOnError = false;
    s.fallbackIndex = 0;
    s.lastExecuteOutcomeTurn = null;
    s.lastDecisionReason = reason;
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function exitNativePlan(sessionId, { switched = true, reason = 'native-plan:approved' } = {}) {
    const s = getOrCreateSession(sessionId);
    s.nativePlanActive = false;
    s.phase = switched ? 'execute' : 'idle';
    s.executeSteps = 0;
    s.consecutiveToolErrors = 0;
    s.effortBumpedOnError = false;
    s.fallbackIndex = 0;
    if (switched) s.lastExecuteOutcomeTurn = null;
    s.lastDecisionReason = reason;
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function syncNativePlan(sessionId, active) {
    const s = sessions.get(sessionId);
    if (!s || s.isSubagent) return null;
    const nextActive = Boolean(active);
    if (nextActive) {
      if (!s.nativePlanActive || s.phase !== 'plan') {
        s.nativePlanActive = true;
        s.phase = 'plan';
        s.lastUpdatedAt = Date.now();
        notify();
      }
    } else if (s.nativePlanActive || s.phase === 'plan') {
      s.nativePlanActive = false;
      if (s.phase === 'plan') s.phase = 'idle';
      s.lastUpdatedAt = Date.now();
      notify();
    }
    return s;
  }

  function escalateToPlanner(sessionId, reason = 'escalated') {
    const s = getOrCreateSession(sessionId);
    s.phase = 'escalated';
    s.executeSteps = 0;
    s.fallbackIndex = 0;
    s.effortBumpedOnError = false;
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
    s.fallbackIndex = 0;
    s.fallbackAttemptsThisTurn = 0;
    s.stepRetryCount = 0;
    s.lastStepKey = '';
    s.consecutiveToolErrors = 0;
    s.effortBumpedOnError = false;
    s.executeSteps = 0;
    s.lastExecuteOutcomeTurn = null;
    s.phase = s.nativePlanActive ? 'plan' : 'idle';
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function recordToolOutcome(sessionId, isError = false) {
    const s = getSession(sessionId);
    if (!s || s.isSubagent) {
      return { consecutiveToolErrors: 0 };
    }
    if (isError) {
      s.consecutiveToolErrors += 1;
    } else {
      s.consecutiveToolErrors = 0;
      s.effortBumpedOnError = false;
    }
    s.lastUpdatedAt = Date.now();
    notify();
    return {
      consecutiveToolErrors: s.consecutiveToolErrors,
    };
  }

  function setSessionLock(sessionId, locked) {
    const s = getOrCreateSession(sessionId);
    s.locked = Boolean(locked);
    if (s.locked) {
      s.effortBumpedOnError = false;
      s.lastDecisionReason = 'bypass:session-locked';
    }
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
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
    });
    if (traces.length > MAX_TRACES) traces = traces.slice(0, MAX_TRACES);
    notify();
  }

  function serialize(now = Date.now()) {
    const persistedSessions = [];
    for (const s of sessions.values()) {
      if (s.isSubagent) continue;
      if (!s.locked && now - s.lastUpdatedAt > SESSION_RETENTION_MS) continue;
      persistedSessions.push({
        sessionId: s.sessionId,
        nativePlanActive: s.nativePlanActive,
        phase: s.phase,
        locked: s.locked,
        executeSteps: s.executeSteps,
        consecutiveToolErrors: s.consecutiveToolErrors,
        effortBumpedOnError: s.effortBumpedOnError,
        fallbackIndex: s.fallbackIndex,
        fallbackAttemptsThisTurn: s.fallbackAttemptsThisTurn,
        baselineTarget: s.baselineTarget,
        activeTarget: s.activeTarget,
        lastDecisionReason: s.lastDecisionReason,
        lastDecision: s.lastDecision,
        lastExecuteOutcomeTurn: s.lastExecuteOutcomeTurn,
        lastUpdatedAt: s.lastUpdatedAt,
      });
    }
    persistedSessions.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);

    return {
      schemaVersion: 3,
      savedAt: now,
      activeMainSessionId,
      traces: traces.slice(0, MAX_TRACES),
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
      consecutiveToolErrors: s.consecutiveToolErrors,
      effortBumpedOnError: s.effortBumpedOnError,
      baselineTarget: s.baselineTarget,
      activeTarget: s.activeTarget,
      lastDecisionReason: s.lastDecisionReason,
      lastDecision: s.lastDecision,
      lastUpdatedAt: s.lastUpdatedAt,
    };
  }

  function getActiveSessionId() {
    return activeMainSessionId;
  }

  function getStatusSnapshot(requestedSessionId, rules, availableModels = []) {
    const hasRequested = typeof requestedSessionId === 'string' && requestedSessionId.length > 0;
    const sessionRecord = hasRequested
      ? (sessions.has(requestedSessionId) ? sessions.get(requestedSessionId) : null)
      : (activeMainSessionId ? sessions.get(activeMainSessionId) : null);

    const mainSessions = [];
    for (const s of sessions.values()) {
      if (!s.isSubagent) mainSessions.push(formatSessionSummary(s));
    }
    mainSessions.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);

    return {
      enabled: rules.enabled,
      configured: Boolean(rules.executorProvider && rules.executorModel),
      activeSessionId: activeMainSessionId,
      session: sessionRecord ? formatSessionSummary(sessionRecord) : null,
      sessions: mainSessions.slice(0, 10),
      modelHealth: health.getHealthSummary(),
      traces: traces.slice(0, MAX_TRACES),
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
    getActiveSessionId,
    disposeSession,
    enterNativePlan,
    exitNativePlan,
    syncNativePlan,
    escalateToPlanner,
    onNewUserTurn,
    recordToolOutcome,
    setSessionLock,
    pushTrace,
    serialize,
    getStatusSnapshot,
  };
}
