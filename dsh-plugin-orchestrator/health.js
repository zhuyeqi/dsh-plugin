/**
 * Telemetry-driven Circuit Breaker & Self-Tuning Model Health Ledger.
 *
 * Tracks per-model runtime reliability across sessions and restarts:
 *   - Sliding-window + consecutive failure detection -> automatic `open` cooldown
 *   - Single-flight `half-open` probe after cooldown -> `closed` on recovery or re-trip with backoff
 *   - Observed EMA latency & real cache hit ratio (`cachedTokens / inputTokens`)
 *   - Executor rework ratio (`reworkCount / executionRuns`) to guide Cache Guard away from flaky models
 *
 * Pure ESM with zero external dependencies.
 * @module dsh-plugin-orchestrator/health
 */

export const RECOVERABLE_ERROR_CODES = new Set([
  'RATE_LIMIT',
  'TIMEOUT',
  'TRANSPORT',
  'UNKNOWN_MODEL',
  'MISSING_CREDENTIAL',
  'UNSUPPORTED_REASONING_EFFORT',
  'OVERLOADED',
  'SERVER_ERROR',
  'EMPTY_RESPONSE',
]);

const FAILURE_WINDOW_MS = 300_000;
const HEALTH_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_HEALTH_MODELS = 64;
const EMA_ALPHA = 0.3;
const PROBE_LOCK_MS = 5_000;
const MAX_COOLDOWN_MS = 300_000;
const REWORK_MIN_RUNS = 4;
const REWORK_UNRELIABLE_RATIO = 0.4;

function createEmptyRecord(modelKey, now = Date.now()) {
  return {
    modelKey,
    consecutiveFailures: 0,
    recentFailureTimestamps: [],
    openUntil: 0,
    tripCount: 0,
    halfOpenProbeInFlight: false,
    totalSuccesses: 0,
    emaLatencyMs: null,
    observedCacheHitRate: null,
    cacheSamples: 0,
    executionRuns: 0,
    reworkCount: 0,
    lastErrorCode: '',
    lastErrorAt: 0,
    lastUpdatedAt: now,
  };
}

function hydrateRecord(modelKey, raw) {
  if (!raw || typeof raw !== 'object' || !modelKey) return null;
  const rec = createEmptyRecord(modelKey, Number(raw.lastUpdatedAt) || Date.now());
  rec.consecutiveFailures = Math.max(0, Math.trunc(Number(raw.consecutiveFailures) || 0));
  rec.recentFailureTimestamps = Array.isArray(raw.recentFailureTimestamps)
    ? raw.recentFailureTimestamps.map(Number).filter((ts) => Number.isFinite(ts) && ts > 0).slice(-20)
    : [];
  rec.openUntil = Math.max(0, Number(raw.openUntil) || 0);
  rec.tripCount = Math.max(0, Math.trunc(Number(raw.tripCount) || 0));
  // Never persist an in-flight probe lock across process restarts
  rec.halfOpenProbeInFlight = false;
  rec.totalSuccesses = Math.max(0, Math.trunc(Number(raw.totalSuccesses) || 0));
  rec.emaLatencyMs = Number.isFinite(Number(raw.emaLatencyMs)) && Number(raw.emaLatencyMs) > 0
    ? Math.round(Number(raw.emaLatencyMs))
    : null;
  rec.observedCacheHitRate = Number.isFinite(Number(raw.observedCacheHitRate))
    ? Math.min(1, Math.max(0, Number(raw.observedCacheHitRate)))
    : null;
  rec.cacheSamples = Math.max(0, Math.trunc(Number(raw.cacheSamples) || 0));
  rec.executionRuns = Math.max(0, Math.trunc(Number(raw.executionRuns) || 0));
  rec.reworkCount = Math.max(0, Math.trunc(Number(raw.reworkCount) || 0));
  rec.lastErrorCode = typeof raw.lastErrorCode === 'string' ? raw.lastErrorCode : '';
  rec.lastErrorAt = Math.max(0, Number(raw.lastErrorAt) || 0);
  return rec;
}

function pruneWindow(timestamps, now) {
  return timestamps.filter((ts) => now - ts <= FAILURE_WINDOW_MS);
}

function updateEma(prev, sample, alpha = EMA_ALPHA) {
  if (prev === null || prev === undefined) return sample;
  return prev * (1 - alpha) + sample * alpha;
}

/**
 * Create an isolated, serializable health & circuit-breaker tracker.
 */
export function createHealthTracker({ initialSnapshot = null, onChange = undefined } = {}) {
  const records = new Map();

  function notify() {
    if (typeof onChange === 'function') onChange();
  }

  if (initialSnapshot && typeof initialSnapshot === 'object') {
    for (const [key, raw] of Object.entries(initialSnapshot)) {
      const hydrated = hydrateRecord(key, raw);
      if (hydrated) records.set(key, hydrated);
    }
  }

  function getOrCreateRecord(modelKey, now = Date.now()) {
    let rec = records.get(modelKey);
    if (!rec) {
      rec = createEmptyRecord(modelKey, now);
      records.set(modelKey, rec);
    }
    return rec;
  }

  function getRecord(modelKey) {
    return modelKey ? records.get(modelKey) : undefined;
  }

  function getAllRecords() {
    return [...records.values()];
  }

  function peekState(modelKey, now = Date.now()) {
    const rec = modelKey ? records.get(modelKey) : undefined;
    if (!rec || rec.openUntil <= 0) return 'closed';
    if (rec.openUntil > now) return 'open';
    return 'half-open';
  }

  function canRouteTo(modelKey, { enabled = true, now = Date.now() } = {}) {
    if (!enabled || !modelKey) {
      return { allowed: true, state: 'closed', isProbe: false };
    }
    const rec = records.get(modelKey);
    if (!rec || rec.openUntil <= 0) {
      return { allowed: true, state: 'closed', isProbe: false };
    }
    if (rec.openUntil > now) {
      return {
        allowed: false,
        state: 'open',
        isProbe: false,
        retryAfterMs: rec.openUntil - now,
      };
    }
    // Cooldown expired: allow exactly one probe in flight
    if (!rec.halfOpenProbeInFlight) {
      rec.halfOpenProbeInFlight = true;
      return { allowed: true, state: 'half-open', isProbe: true };
    }
    return {
      allowed: false,
      state: 'half-open',
      isProbe: false,
      retryAfterMs: PROBE_LOCK_MS,
    };
  }

  function recordSuccess(modelKey, { latencyMs = 0, inputTokens = 0, cachedTokens = 0, now = Date.now() } = {}) {
    if (!modelKey) return;
    const rec = getOrCreateRecord(modelKey, now);
    rec.consecutiveFailures = 0;
    rec.openUntil = 0;
    rec.halfOpenProbeInFlight = false;
    rec.tripCount = 0;
    rec.totalSuccesses += 1;

    if (Number.isFinite(latencyMs) && latencyMs > 0) {
      rec.emaLatencyMs = Math.round(updateEma(rec.emaLatencyMs, latencyMs));
    }

    const uncached = Math.max(0, Number(inputTokens) || 0);
    const cached = Math.max(0, Number(cachedTokens) || 0);
    const totalIn = uncached + cached;
    if (totalIn >= 500) {
      const hitRatio = Math.min(1, Math.max(0, cached / totalIn));
      const nextRate = updateEma(rec.observedCacheHitRate, hitRatio);
      rec.observedCacheHitRate = Math.round(nextRate * 1000) / 1000;
      rec.cacheSamples += 1;
    }

    rec.lastUpdatedAt = now;
    notify();
  }

  function recordFailure(modelKey, errorCode = '', now = Date.now()) {
    if (!modelKey) {
      return { tripped: false, state: 'closed', openUntil: 0, cooldownMs: 0 };
    }
    const rec = getOrCreateRecord(modelKey, now);
    const wasHalfOpen = rec.openUntil > 0 && rec.openUntil <= now;

    rec.recentFailureTimestamps = pruneWindow(rec.recentFailureTimestamps, now);
    rec.recentFailureTimestamps.push(now);
    rec.consecutiveFailures += 1;
    rec.halfOpenProbeInFlight = false;
    rec.lastErrorCode = typeof errorCode === 'string' ? errorCode : '';
    rec.lastErrorAt = now;
    rec.lastUpdatedAt = now;

    const shouldTrip = wasHalfOpen
      || rec.consecutiveFailures >= 2
      || rec.recentFailureTimestamps.length >= 3;

    let tripped = false;
    let cooldownMs = 0;
    if (shouldTrip) {
      const baseMs = (errorCode === 'RATE_LIMIT' || errorCode === 'OVERLOADED') ? 90_000 : 60_000;
      const mult = Math.min(4, 2 ** Math.min(2, rec.tripCount));
      cooldownMs = Math.min(MAX_COOLDOWN_MS, baseMs * mult);
      rec.openUntil = now + cooldownMs;
      rec.tripCount += 1;
      tripped = true;
    }

    notify();
    return {
      tripped,
      state: peekState(modelKey, now),
      openUntil: rec.openUntil,
      cooldownMs,
    };
  }

  function recordExecutionOutcome(modelKey, { reworked = false, now = Date.now() } = {}) {
    if (!modelKey) return;
    const rec = getOrCreateRecord(modelKey, now);
    rec.executionRuns += 1;
    if (reworked) rec.reworkCount += 1;
    // Gently decay older history so recent reliability dominates
    if (rec.executionRuns > 40) {
      rec.executionRuns = Math.round(rec.executionRuns * 0.5);
      rec.reworkCount = Math.round(rec.reworkCount * 0.5);
    }
    rec.lastUpdatedAt = now;
    notify();
  }

  function isExecutorReliable(modelKey) {
    const rec = modelKey ? records.get(modelKey) : undefined;
    if (!rec || rec.executionRuns < REWORK_MIN_RUNS) return true;
    return (rec.reworkCount / rec.executionRuns) < REWORK_UNRELIABLE_RATIO;
  }

  function getEffectiveCacheReadDiscount(modelKey) {
    const rec = modelKey ? records.get(modelKey) : undefined;
    if (!rec || rec.totalSuccesses < 2 || rec.observedCacheHitRate === null) return null;
    if (rec.cacheSamples >= 3 && rec.observedCacheHitRate < 0.05) {
      return 1.0;
    }
    return rec.observedCacheHitRate;
  }

  function getHealthSummary(now = Date.now()) {
    const out = [];
    for (const rec of records.values()) {
      const recent = pruneWindow(rec.recentFailureTimestamps, now);
      const state = peekState(rec.modelKey, now);
      const cooldownRemainingMs = state === 'open' ? Math.max(0, rec.openUntil - now) : 0;
      const reworkRate = rec.executionRuns > 0
        ? Math.round((rec.reworkCount / rec.executionRuns) * 1000) / 1000
        : 0;
      out.push({
        modelKey: rec.modelKey,
        state,
        consecutiveFailures: rec.consecutiveFailures,
        recentFailures: recent.length,
        openUntil: rec.openUntil,
        cooldownRemainingMs,
        emaLatencyMs: rec.emaLatencyMs,
        observedCacheHitRate: rec.observedCacheHitRate,
        executionRuns: rec.executionRuns,
        reworkCount: rec.reworkCount,
        reworkRate,
        totalSuccesses: rec.totalSuccesses,
        lastErrorCode: rec.lastErrorCode,
        lastErrorAt: rec.lastErrorAt,
      });
    }
    out.sort((a, b) => {
      const rank = { open: 0, 'half-open': 1, closed: 2 };
      if (rank[a.state] !== rank[b.state]) return rank[a.state] - rank[b.state];
      return (b.totalSuccesses + b.recentFailures) - (a.totalSuccesses + a.recentFailures);
    });
    return out;
  }

  function resetHealth() {
    for (const rec of records.values()) {
      rec.consecutiveFailures = 0;
      rec.recentFailureTimestamps = [];
      rec.openUntil = 0;
      rec.tripCount = 0;
      rec.halfOpenProbeInFlight = false;
      rec.lastErrorCode = '';
    }
    notify();
  }

  function serialize(now = Date.now()) {
    const list = [...records.values()]
      .filter((rec) => now - rec.lastUpdatedAt <= HEALTH_RETENTION_MS)
      .sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt)
      .slice(0, MAX_HEALTH_MODELS);

    const out = {};
    for (const rec of list) {
      out[rec.modelKey] = {
        consecutiveFailures: rec.consecutiveFailures,
        recentFailureTimestamps: pruneWindow(rec.recentFailureTimestamps, now),
        openUntil: rec.openUntil,
        tripCount: rec.tripCount,
        totalSuccesses: rec.totalSuccesses,
        emaLatencyMs: rec.emaLatencyMs,
        observedCacheHitRate: rec.observedCacheHitRate,
        cacheSamples: rec.cacheSamples,
        executionRuns: rec.executionRuns,
        reworkCount: rec.reworkCount,
        lastErrorCode: rec.lastErrorCode,
        lastErrorAt: rec.lastErrorAt,
        lastUpdatedAt: rec.lastUpdatedAt,
      };
    }
    return out;
  }

  return {
    getRecord,
    getAllRecords,
    getHealthSummary,
    recordSuccess,
    recordFailure,
    recordExecutionOutcome,
    canRouteTo,
    peekState,
    isExecutorReliable,
    getEffectiveCacheReadDiscount,
    resetHealth,
    serialize,
  };
}
