/**
 * Orchestrator runtime state machine and v1–v4 -> v5 cross-restart hydration.
 *
 * Pure ESM with zero DSH package dependencies so unit tests run directly in Node.
 * @module dsh-plugin-orchestrator/state
 */

const MAX_TRACES = 15;
const MAX_PERSISTED_SESSIONS = 100;
const SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const VALID_PHASES = new Set(['idle', 'plan', 'execute']);

/**
 * Shipped DSH presets that intentionally omit plan-mode, subagent delegation, and external prompt
 * sections (`persona.complete: true`). Orchestrator stays hands-off on these presets.
 */
export const UNSUPPORTED_MAIN_PRESETS = new Set(['minimal']);

export function isSupportedMainPreset(presetId) {
  if (typeof presetId !== 'string') return true;
  const normalized = presetId.trim().toLowerCase();
  if (!normalized) return true;
  return !UNSUPPORTED_MAIN_PRESETS.has(normalized);
}

/**
 * Normalize the flat configuration fields.
 * Legacy fields in user config (e.g. defaultMode, maxAdvisePerTurn, circuitBreaker) are safely migrated or ignored.
 */
export function resolveEffectiveRules(rawRules = {}) {
  let adviseEnabled = true;
  if (typeof rawRules.adviseEnabled === 'boolean') {
    adviseEnabled = rawRules.adviseEnabled;
  } else if (rawRules.defaultMode === 'plan-executor') {
    adviseEnabled = false;
  }

  return {
    enabled: rawRules.enabled !== false,
    adviseEnabled,
    plannerProvider: str(rawRules.plannerProvider),
    plannerModel: str(rawRules.plannerModel),
    plannerReasoningEffort: str(rawRules.plannerReasoningEffort),
    executorProvider: str(rawRules.executorProvider),
    executorModel: str(rawRules.executorModel),
    executorReasoningEffort: str(rawRules.executorReasoningEffort, 'auto-low'),
    explorerProvider: str(rawRules.explorerProvider),
    explorerModel: str(rawRules.explorerModel),
    explorerReasoningEffort: str(rawRules.explorerReasoningEffort, 'off'),
    routeSubagents: rawRules.routeSubagents !== false,
  };
}

export function normalizeAdviseOverride(value, legacyModeOverride = undefined) {
  if (typeof value === 'boolean') return value;
  if (legacyModeOverride === 'plan-executor') return false;
  if (legacyModeOverride === 'advise-executor') return true;
  return null;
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
  if (rawPhase === 'escalated' || rawPhase === 'plan-review' || rawPhase === 'adaptive-burst') {
    return 'idle';
  }
  return 'idle';
}

function createSessionRecord(sessionId, meta = {}) {
  return {
    sessionId,
    isSubagent: meta.origin === 'subagent' || meta.isSubagent === true,
    parentSession: typeof meta.parentSession === 'string' ? meta.parentSession : undefined,
    agentPreset: typeof meta.agentPreset === 'string' ? meta.agentPreset : undefined,
    adviseOverride: normalizeAdviseOverride(meta.adviseOverride, meta.modeOverride),
    nativePlanActive: meta.nativePlanActive === true,
    phase: meta.nativePlanActive === true ? 'plan' : 'idle',
    locked: false,
    consecutiveToolErrors: 0,
    adviseNudgedThisStreak: false,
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
  const s = createSessionRecord(raw.sessionId, {
    isSubagent: false,
    agentPreset: raw.agentPreset,
    nativePlanActive,
    adviseOverride: raw.adviseOverride,
    modeOverride: raw.modeOverride,
  });
  s.phase = normalizePhase(raw.phase, nativePlanActive);
  s.locked = raw.locked === true;
  s.consecutiveToolErrors = posInt(raw.consecutiveToolErrors, 0, 0, 100);
  s.adviseNudgedThisStreak = raw.adviseNudgedThisStreak === true;
  s.baselineTarget = raw.baselineTarget && typeof raw.baselineTarget === 'object' ? { ...raw.baselineTarget } : null;
  s.activeTarget = raw.activeTarget && typeof raw.activeTarget === 'object' ? { ...raw.activeTarget } : null;
  s.lastDecisionReason = typeof raw.lastDecisionReason === 'string' ? raw.lastDecisionReason : '';
  s.lastDecision = raw.lastDecision && typeof raw.lastDecision === 'object' ? raw.lastDecision : null;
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
        ...(tr.usage ? { usage: { ...tr.usage } } : {}),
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
      if (!record.agentPreset && typeof meta.agentPreset === 'string') record.agentPreset = meta.agentPreset;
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

  function isAdviseEnabled(sessionId, rules) {
    const s = sessionId ? sessions.get(sessionId) : undefined;
    if (typeof s?.adviseOverride === 'boolean') return s.adviseOverride;
    return rules?.adviseEnabled !== false;
  }

  function setSessionAdvise(sessionId, enabled) {
    const s = getOrCreateSession(sessionId);
    s.adviseOverride = typeof enabled === 'boolean' ? enabled : null;
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function commitMainPhase(sessionId, { phase, nativePlanActive = undefined, reason = undefined } = {}) {
    const s = getOrCreateSession(sessionId);
    if (typeof nativePlanActive === 'boolean') {
      s.nativePlanActive = nativePlanActive;
    }
    if (VALID_PHASES.has(phase)) {
      s.phase = phase;
    }
    if (typeof reason === 'string') {
      s.lastDecisionReason = reason;
    }
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function enterNativePlan(sessionId, reason = 'native-plan:enter') {
    const s = getOrCreateSession(sessionId);
    s.nativePlanActive = true;
    s.phase = 'plan';
    s.consecutiveToolErrors = 0;
    s.adviseNudgedThisStreak = false;
    s.lastDecisionReason = reason;
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function exitNativePlan(sessionId, { switched = true, reason = 'native-plan:approved' } = {}) {
    const s = getOrCreateSession(sessionId);
    s.nativePlanActive = false;
    s.phase = switched ? 'execute' : 'idle';
    s.consecutiveToolErrors = 0;
    s.adviseNudgedThisStreak = false;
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

  function onNewUserTurn(sessionId, { nativePlanActive } = {}) {
    const s = getOrCreateSession(sessionId);
    if (typeof nativePlanActive === 'boolean') {
      s.nativePlanActive = nativePlanActive;
    }
    s.consecutiveToolErrors = 0;
    s.adviseNudgedThisStreak = false;
    // Keep `execute` across non-/plan follow-up turns (Claude Code opusplan semantics).
    s.phase = s.nativePlanActive ? 'plan' : s.phase;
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
      s.adviseNudgedThisStreak = false;
    }
    s.lastUpdatedAt = Date.now();
    notify();
    return {
      consecutiveToolErrors: s.consecutiveToolErrors,
    };
  }

  function markAdviseNudged(sessionId) {
    const s = getSession(sessionId);
    if (!s || s.isSubagent) return false;
    s.adviseNudgedThisStreak = true;
    s.lastUpdatedAt = Date.now();
    notify();
    return true;
  }

  function setSessionPreset(sessionId, agentPreset) {
    if (!sessionId || typeof agentPreset !== 'string') return null;
    const clean = agentPreset.trim();
    if (!clean) return null;
    const s = getOrCreateSession(sessionId, { agentPreset: clean });
    if (s.agentPreset !== clean) {
      s.agentPreset = clean;
      s.lastUpdatedAt = Date.now();
      notify();
    }
    return s;
  }

  function setSessionLock(sessionId, locked) {
    const s = getOrCreateSession(sessionId);
    s.locked = Boolean(locked);
    if (s.locked) {
      s.lastDecisionReason = 'bypass:session-locked';
    }
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function setBaselineTarget(sessionId, target) {
    const s = getSession(sessionId);
    if (!s || s.isSubagent || !target?.provider || !target?.model) return null;
    s.baselineTarget = {
      provider: target.provider,
      model: target.model,
      ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
    };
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
      ...(entry.usage ? { usage: { ...entry.usage } } : {}),
    });
    if (traces.length > MAX_TRACES) traces = traces.slice(0, MAX_TRACES);
    notify();
  }

  function serialize(now = Date.now()) {
    const persistedSessions = [];
    for (const s of sessions.values()) {
      if (s.isSubagent) continue;
      if (!s.locked && s.adviseOverride === null && now - s.lastUpdatedAt > SESSION_RETENTION_MS) continue;
      persistedSessions.push({
        sessionId: s.sessionId,
        ...(s.agentPreset ? { agentPreset: s.agentPreset } : {}),
        adviseOverride: s.adviseOverride,
        nativePlanActive: s.nativePlanActive,
        phase: s.phase,
        locked: s.locked,
        consecutiveToolErrors: s.consecutiveToolErrors,
        adviseNudgedThisStreak: s.adviseNudgedThisStreak,
        baselineTarget: s.baselineTarget,
        activeTarget: s.activeTarget,
        lastDecisionReason: s.lastDecisionReason,
        lastDecision: s.lastDecision,
        lastUpdatedAt: s.lastUpdatedAt,
      });
    }
    persistedSessions.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);

    return {
      schemaVersion: 5,
      savedAt: now,
      activeMainSessionId,
      traces: traces.slice(0, MAX_TRACES),
      sessions: persistedSessions.slice(0, MAX_PERSISTED_SESSIONS),
    };
  }

  function formatSessionSummary(s, rules) {
    if (!s) return null;
    return {
      sessionId: s.sessionId,
      isSubagent: s.isSubagent,
      ...(s.agentPreset ? { agentPreset: s.agentPreset } : {}),
      presetSupported: s.isSubagent ? true : isSupportedMainPreset(s.agentPreset),
      adviseOverride: s.adviseOverride,
      adviseEnabled: isAdviseEnabled(s.sessionId, rules),
      nativePlanActive: s.nativePlanActive,
      phase: s.phase,
      locked: s.locked,
      consecutiveToolErrors: s.consecutiveToolErrors,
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
      if (!s.isSubagent) mainSessions.push(formatSessionSummary(s, rules));
    }
    mainSessions.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt);

    return {
      enabled: rules.enabled,
      configured: Boolean(rules.executorProvider && rules.executorModel),
      activeSessionId: activeMainSessionId,
      session: sessionRecord ? formatSessionSummary(sessionRecord, rules) : null,
      sessions: mainSessions.slice(0, 10),
      traces: traces.slice(0, MAX_TRACES),
      availableModels,
      rules: {
        adviseEnabled: rules.adviseEnabled,
        plannerTarget: rules.plannerProvider && rules.plannerModel
          ? `${rules.plannerProvider}/${rules.plannerModel}`
          : '',
        executorTarget: rules.executorProvider && rules.executorModel
          ? `${rules.executorProvider}/${rules.executorModel}`
          : '',
        explorerTarget: rules.explorerProvider && rules.explorerModel
          ? `${rules.explorerProvider}/${rules.explorerModel}`
          : '',
        routeSubagents: rules.routeSubagents,
      },
    };
  }

  return {
    getOrCreateSession,
    getSession,
    getActiveSessionId,
    disposeSession,
    isAdviseEnabled,
    setSessionAdvise,
    commitMainPhase,
    enterNativePlan,
    exitNativePlan,
    syncNativePlan,
    onNewUserTurn,
    recordToolOutcome,
    markAdviseNudged,
    setSessionPreset,
    setSessionLock,
    setBaselineTarget,
    pushTrace,
    serialize,
    getStatusSnapshot,
  };
}
