/**
 * Orchestrator runtime state machine and v1–v4 -> v5 cross-restart hydration.
 *
 * Pure ESM with zero DSH package dependencies so unit tests run directly in Node.
 * @module dsh-orchestrator/state
 */

const MAX_TRACES = 15;
const MAX_PERSISTED_SESSIONS = 100;
const SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const VALID_PHASES = new Set(['idle', 'plan', 'execute']);
const RECENT_TOOL_WINDOW = 6;
export const REPAIR_NUDGE_ROUNDS = [2, 4, 8];
const KNOWN_USAGE_ROLES = new Set(['planner', 'executor', 'advisor', 'explorer', 'baseline']);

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
    periodicReviewSteps: posInt(rawRules.periodicReviewSteps, 0, 0, 100),
    advisorMaxCallsPerSession: posInt(rawRules.advisorMaxCallsPerSession, 0, 0, 100),
    advisorBudgetTokens: posInt(rawRules.advisorBudgetTokens, 0, 0, 10_000_000),
    advisorConsultTool: rawRules.advisorConsultTool !== false,
    advisorConsultMaxTokens: posInt(rawRules.advisorConsultMaxTokens, 4096, 200, 16_000),
    advisorConsultContextTokens: posInt(rawRules.advisorConsultContextTokens, 60_000, 4_000, 200_000),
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

function nonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function normalizeUsageBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const steps = nonNegInt(raw.steps);
  const inputTokens = nonNegInt(raw.inputTokens);
  const outputTokens = nonNegInt(raw.outputTokens);
  const cacheReadTokens = nonNegInt(raw.cacheReadTokens);
  const cacheWriteTokens = nonNegInt(raw.cacheWriteTokens);
  const reasoningTokens = nonNegInt(raw.reasoningTokens);
  const totalTokens = nonNegInt(raw.totalTokens) || (inputTokens + outputTokens);
  if (steps === 0 && totalTokens === 0 && inputTokens === 0 && outputTokens === 0) return null;
  return {
    steps,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
  };
}

function hydrateRoleUsage(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [role, bucket] of Object.entries(raw)) {
    if (!KNOWN_USAGE_ROLES.has(role)) continue;
    const normalized = normalizeUsageBucket(bucket);
    if (normalized) out[role] = normalized;
  }
  return out;
}

function cloneRoleUsage(roleUsage) {
  const out = {};
  if (!roleUsage || typeof roleUsage !== 'object') return out;
  for (const [role, bucket] of Object.entries(roleUsage)) {
    if (bucket && typeof bucket === 'object') out[role] = { ...bucket };
  }
  return out;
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
    recentToolErrors: [],
    adviseNudgedThisStreak: false,
    advisorUnavailableThisTurn: false,
    repairRounds: null,
    executeToolSteps: 0,
    executeHadMutation: false,
    advisorCalls: 0,
    roleUsage: {},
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
  s.recentToolErrors = Array.isArray(raw.recentToolErrors)
    ? raw.recentToolErrors.slice(-RECENT_TOOL_WINDOW).map(Boolean)
    : [];
  s.adviseNudgedThisStreak = raw.adviseNudgedThisStreak === true;
  s.advisorUnavailableThisTurn = false;
  s.executeToolSteps = posInt(raw.executeToolSteps, 0, 0, 10_000);
  s.executeHadMutation = raw.executeHadMutation === true;
  s.advisorCalls = posInt(raw.advisorCalls, 0, 0, 10_000);
  s.roleUsage = hydrateRoleUsage(raw.roleUsage);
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
    s.repairRounds = null;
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
      if (s.phase !== phase) s.repairRounds = null;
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
    s.repairRounds = null;
    s.nativePlanActive = true;
    s.phase = 'plan';
    s.consecutiveToolErrors = 0;
    s.recentToolErrors = [];
    s.adviseNudgedThisStreak = false;
    s.advisorUnavailableThisTurn = false;
    s.executeToolSteps = 0;
    s.executeHadMutation = false;
    s.lastDecisionReason = reason;
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function exitNativePlan(sessionId, { switched = true, reason = 'native-plan:approved' } = {}) {
    const s = getOrCreateSession(sessionId);
    s.repairRounds = null;
    s.nativePlanActive = false;
    s.phase = switched ? 'execute' : 'idle';
    s.consecutiveToolErrors = 0;
    s.recentToolErrors = [];
    s.adviseNudgedThisStreak = false;
    s.advisorUnavailableThisTurn = false;
    s.executeToolSteps = 0;
    s.executeHadMutation = false;
    s.lastDecisionReason = reason;
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function syncNativePlan(sessionId, active) {
    const s = sessions.get(sessionId);
    if (!s || s.isSubagent) return null;
    const nextActive = Boolean(active);
    if (nextActive || s.nativePlanActive) s.repairRounds = null;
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
    s.repairRounds = null;
    if (typeof nativePlanActive === 'boolean') {
      s.nativePlanActive = nativePlanActive;
    }
    s.consecutiveToolErrors = 0;
    s.recentToolErrors = [];
    s.adviseNudgedThisStreak = false;
    s.advisorUnavailableThisTurn = false;
    // Keep `execute` across non-/plan follow-up turns (Claude Code opusplan semantics).
    s.phase = s.nativePlanActive ? 'plan' : s.phase;
    s.lastUpdatedAt = Date.now();
    notify();
    return s;
  }

  function recordRepairStep(sessionId, step) {
    const s = getSession(sessionId);
    if (!s || s.phase !== 'execute' || s.nativePlanActive || s.isSubagent || s.locked) return false;
    if (step.edited) {
      s.repairRounds ??= { revision: 0, failures: new Map(), nudgedGroups: new Set() };
      s.repairRounds.revision++;
      s.repairRounds.nudgedGroups.clear();
      return false;
    }
    if (!s.repairRounds) return false;
    const { revision, failures } = s.repairRounds;
    if (step.passed) {
      for (const [k, v] of failures) {
        if (k === step.check || v.broad === step.check) failures.delete(k);
      }
      return false;
    }
    const exact = failures.get(step.check);
    if (exact?.revision === revision) return false;
    // A broad failure can share a streak with one selector, never with its siblings.
    const broadEntry = step.broad && failures.get(step.broad);
    const entry = exact ?? { rounds: 0, nudges: 0, broad: step.broad };
    entry.rounds++;
    if (broadEntry && !broadEntry.broad) {
      entry.rounds = Math.max(entry.rounds, broadEntry.rounds + (broadEntry.revision === revision ? 0 : 1));
      entry.nudges = Math.max(entry.nudges, broadEntry.nudges);
      failures.set(step.broad, entry);
    }
    entry.revision = revision;
    failures.set(step.check, entry);
    const { rounds, nudges } = entry;
    const nextThreshold = REPAIR_NUDGE_ROUNDS[nudges];
    if (nextThreshold !== undefined && rounds >= nextThreshold) {
      if (s.repairRounds.nudgedGroups.has(step.broad ?? step.check)) {
        // Consume the covered threshold so it won't fire one edit late.
        entry.nudges++;
        return false;
      }
      return {
        check: step.check,
        broad: step.broad,
        rounds,
        nudgeNumber: nudges + 1,
        maxNudges: REPAIR_NUDGE_ROUNDS.length,
      };
    }
    return false;
  }

  function recordToolOutcome(sessionId, isError = false, { mutated = false, resetWindow = false } = {}) {
    const s = getSession(sessionId);
    if (!s || s.isSubagent) {
      return { consecutiveToolErrors: 0, recentErrorCount: 0, executeToolSteps: 0, executeHadMutation: false };
    }
    if (resetWindow) {
      s.repairRounds = null;
      s.consecutiveToolErrors = 0;
      s.recentToolErrors = [];
      s.adviseNudgedThisStreak = false;
      s.advisorUnavailableThisTurn = false;
      s.executeToolSteps = 0;
      s.executeHadMutation = false;
    } else {
      if (!Array.isArray(s.recentToolErrors)) s.recentToolErrors = [];
      s.recentToolErrors.push(Boolean(isError));
      if (s.recentToolErrors.length > RECENT_TOOL_WINDOW) {
        s.recentToolErrors = s.recentToolErrors.slice(-RECENT_TOOL_WINDOW);
      }
      if (isError) {
        s.consecutiveToolErrors += 1;
      } else {
        s.consecutiveToolErrors = 0;
        const len = s.recentToolErrors.length;
        const recovered = len === 1 || (len >= 2 && !s.recentToolErrors[len - 1] && !s.recentToolErrors[len - 2]);
        if (recovered) {
          s.adviseNudgedThisStreak = false;
        }
      }
      if (s.phase === 'execute' && !s.nativePlanActive) {
        s.executeToolSteps = (s.executeToolSteps || 0) + 1;
        if (mutated) s.executeHadMutation = true;
      }
    }
    const recentErrorCount = Array.isArray(s.recentToolErrors)
      ? s.recentToolErrors.filter(Boolean).length
      : 0;
    s.lastUpdatedAt = Date.now();
    notify();
    return {
      consecutiveToolErrors: s.consecutiveToolErrors,
      recentErrorCount,
      executeToolSteps: s.executeToolSteps || 0,
      executeHadMutation: Boolean(s.executeHadMutation),
    };
  }

  function resetPeriodicReviewCounter(sessionId) {
    const s = getSession(sessionId);
    if (!s || s.isSubagent) return false;
    s.executeToolSteps = 0;
    s.executeHadMutation = false;
    s.lastUpdatedAt = Date.now();
    notify();
    return true;
  }

  function markAdviseNudged(sessionId, repeatedCheck) {
    const s = getSession(sessionId);
    if (!s || s.isSubagent) return false;
    s.adviseNudgedThisStreak = true;
    if (repeatedCheck && s.repairRounds) {
      const { failures } = s.repairRounds;
      const exact = typeof repeatedCheck === 'string'
        ? repeatedCheck
        : Array.isArray(repeatedCheck) ? repeatedCheck[0] : repeatedCheck.check;
      const entry = failures.get(exact);
      if (entry) {
        s.repairRounds.nudgedGroups.add(entry.broad ?? exact);
        entry.nudges = Number.isInteger(repeatedCheck.nudgeNumber)
          ? Math.max(entry.nudges, repeatedCheck.nudgeNumber)
          : entry.nudges + 1;
      }
    }
    // Clear already-nudged failures so recovering and hitting one later error
    // does not immediately re-trigger an oscillation nudge from stale errors.
    s.recentToolErrors = [];
    s.lastUpdatedAt = Date.now();
    notify();
    return true;
  }

  function markAdvisorUnavailable(sessionId) {
    const s = getSession(sessionId);
    if (!s || s.isSubagent) return false;
    s.advisorUnavailableThisTurn = true;
    s.adviseNudgedThisStreak = true;
    s.lastUpdatedAt = Date.now();
    notify();
    return true;
  }

  function recordAdvisorCall(sessionId) {
    const s = getSession(sessionId);
    if (!s || s.isSubagent) return 0;
    s.advisorCalls = (s.advisorCalls || 0) + 1;
    s.executeToolSteps = 0;
    s.executeHadMutation = false;
    s.lastUpdatedAt = Date.now();
    notify();
    return s.advisorCalls;
  }

  function recordRoleUsage(sessionId, role, rawUsage) {
    if (!sessionId || !rawUsage || typeof rawUsage !== 'object') return null;
    const s = getSession(sessionId);
    if (!s) return null;
    const targetSession = s.isSubagent && s.parentSession ? getSession(s.parentSession) : s;
    if (!targetSession) return null;

    const bucketRole = KNOWN_USAGE_ROLES.has(role) ? role : (s.isSubagent ? 'executor' : 'baseline');
    const inputTokens = nonNegInt(rawUsage.inputTokens);
    const outputTokens = nonNegInt(rawUsage.outputTokens);
    const cacheReadTokens = nonNegInt(rawUsage.cacheReadTokens);
    const cacheWriteTokens = nonNegInt(rawUsage.cacheWriteTokens);
    const reasoningTokens = nonNegInt(rawUsage.reasoningTokens);
    const totalTokens = nonNegInt(rawUsage.totalTokens)
      || (inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens);
    if (totalTokens === 0 && inputTokens === 0 && outputTokens === 0) return null;

    if (!targetSession.roleUsage || typeof targetSession.roleUsage !== 'object') {
      targetSession.roleUsage = {};
    }
    const prev = targetSession.roleUsage[bucketRole] || {
      steps: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    };
    const nextBucket = {
      steps: prev.steps + 1,
      inputTokens: prev.inputTokens + inputTokens,
      outputTokens: prev.outputTokens + outputTokens,
      cacheReadTokens: prev.cacheReadTokens + cacheReadTokens,
      cacheWriteTokens: prev.cacheWriteTokens + cacheWriteTokens,
      reasoningTokens: prev.reasoningTokens + reasoningTokens,
      totalTokens: prev.totalTokens + totalTokens,
    };
    targetSession.roleUsage[bucketRole] = nextBucket;

    const matchTrace = traces.find((tr) => tr.sessionId === sessionId && tr.role === bucketRole);
    if (matchTrace) {
      const tu = matchTrace.usage || { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 };
      matchTrace.usage = {
        inputTokens: (tu.inputTokens || 0) + inputTokens,
        outputTokens: (tu.outputTokens || 0) + outputTokens,
        cacheReadTokens: (tu.cacheReadTokens || 0) + cacheReadTokens,
        totalTokens: (tu.totalTokens || 0) + totalTokens,
      };
    }

    targetSession.lastUpdatedAt = Date.now();
    notify();
    return nextBucket;
  }

  function isAdvisorBudgetExhausted(sessionId, rules) {
    const s = sessionId ? sessions.get(sessionId) : undefined;
    if (!s || s.isSubagent) return false;
    const maxCalls = Number(rules?.advisorMaxCallsPerSession) || 0;
    if (maxCalls > 0 && (s.advisorCalls || 0) >= maxCalls) return true;
    const budgetTokens = Number(rules?.advisorBudgetTokens) || 0;
    if (budgetTokens > 0) {
      const advisorTokens = s.roleUsage?.advisor?.totalTokens || 0;
      if (advisorTokens >= budgetTokens) return true;
    }
    return false;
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
      s.repairRounds = null;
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
        recentToolErrors: Array.isArray(s.recentToolErrors) ? s.recentToolErrors.slice(-RECENT_TOOL_WINDOW) : [],
        adviseNudgedThisStreak: s.adviseNudgedThisStreak,
        executeToolSteps: s.executeToolSteps || 0,
        executeHadMutation: Boolean(s.executeHadMutation),
        advisorCalls: s.advisorCalls || 0,
        roleUsage: cloneRoleUsage(s.roleUsage),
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
      executeToolSteps: s.executeToolSteps || 0,
      advisorCalls: s.advisorCalls || 0,
      roleUsage: cloneRoleUsage(s.roleUsage),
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
        periodicReviewSteps: rules.periodicReviewSteps,
        advisorMaxCallsPerSession: rules.advisorMaxCallsPerSession,
        advisorBudgetTokens: rules.advisorBudgetTokens,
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
    recordRepairStep,
    recordToolOutcome,
    resetPeriodicReviewCounter,
    markAdviseNudged,
    markAdvisorUnavailable,
    recordAdvisorCall,
    recordRoleUsage,
    isAdvisorBudgetExhausted,
    setSessionPreset,
    setSessionLock,
    setBaselineTarget,
    pushTrace,
    serialize,
    getStatusSnapshot,
  };
}
