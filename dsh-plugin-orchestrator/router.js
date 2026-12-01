/**
 * Focused DSH 0.2.x routing engine:
 *   1. Native `/plan` bidirectional fusion (`planMode` / `plan/mode` transitions via `agent.model.select()`)
 *   2. Deterministic Executor switching & error effort scaling (1st error +1 tier, consecutive error escalate)
 *   3. Telemetry-driven Circuit Breaker + Fallback recovery & capability guards
 *   4. Native Subagent auto-routing (Explorer for read-only, Executor for edits)
 *
 * @module dsh-plugin-orchestrator/router
 */

import { randomUUID } from 'node:crypto';
import { RECOVERABLE_ERROR_CODES } from './health.js';

export const SYNTHETIC_FALLBACK_PREFIX = '[orchestrator:fallback]';

const CAPABILITY_CACHE_TTL_MS = 60_000;
const EXPLORER_PRESET_RE = /research|explore|search|read|inspect|audit|review|summar/i;
const CJK_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/g;

const EFFORT_RANK = new Map([
  ['off', 0],
  ['none', 0],
  ['minimal', 1],
  ['low', 2],
  ['medium', 3],
  ['high', 4],
  ['xhigh', 5],
  ['max', 6],
]);

/**
 * Parse `'provider/model'` or `'provider/model@effort'` strings.
 */
export function parseModelRef(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const atIdx = trimmed.lastIndexOf('@');
  const base = atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
  const effort = atIdx > 0 ? trimmed.slice(atIdx + 1).trim() : '';
  const slashIdx = base.indexOf('/');
  if (slashIdx <= 0 || slashIdx >= base.length - 1) return null;
  return {
    provider: base.slice(0, slashIdx).trim(),
    model: base.slice(slashIdx + 1).trim(),
    ...(effort ? { reasoningEffort: effort } : {}),
  };
}

function listSupportedEfforts(modelInfo) {
  if (!modelInfo || typeof modelInfo !== 'object' || !modelInfo.reasoning) return [];
  const raw = Array.isArray(modelInfo.reasoning.efforts)
    ? modelInfo.reasoning.efforts.map((e) => (typeof e === 'string' ? e : e?.id)).filter(Boolean)
    : [];
  const seen = new Set();
  const out = [];
  for (const id of raw) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Sanitize a requested `reasoningEffort` (concrete or `auto-*` preset) against DSH `ModelInfo.reasoning`.
 */
export function coerceReasoningEffort(requested, modelInfo) {
  const clean = typeof requested === 'string' ? requested.trim() : '';
  if (!clean) return undefined;

  if (clean.startsWith('auto-')) {
    const efforts = listSupportedEfforts(modelInfo);
    if (efforts.length === 0) return undefined;

    if (clean === 'auto-max') {
      let best = efforts[efforts.length - 1];
      let bestRank = -1;
      for (const id of efforts) {
        const rank = EFFORT_RANK.get(id) ?? -1;
        if (rank > bestRank) {
          bestRank = rank;
          best = id;
        }
      }
      return best;
    }

    if (clean === 'auto-high') {
      if (efforts.includes('high')) return 'high';
      return coerceReasoningEffort('high', modelInfo);
    }

    if (clean === 'auto-balanced') {
      if (efforts.includes('medium')) return 'medium';
      const def = modelInfo.reasoning.defaultEffort;
      if (def && efforts.includes(def)) return def;
      const thinkingEfforts = efforts.filter((id) => (EFFORT_RANK.get(id) ?? 1) > 0);
      if (thinkingEfforts.length > 0) {
        return thinkingEfforts[Math.floor((thinkingEfforts.length - 1) / 2)];
      }
      return efforts[0];
    }

    if (clean === 'auto-low') {
      if (efforts.includes('low')) return 'low';
      if (efforts.includes('minimal')) return 'minimal';
      const thinkingEfforts = efforts.filter((id) => (EFFORT_RANK.get(id) ?? 1) > 0);
      if (thinkingEfforts.length > 0) {
        let lowest = thinkingEfforts[0];
        let lowRank = EFFORT_RANK.get(lowest) ?? Infinity;
        for (const id of thinkingEfforts) {
          const r = EFFORT_RANK.get(id) ?? Infinity;
          if (r < lowRank) {
            lowRank = r;
            lowest = id;
          }
        }
        return lowest;
      }
      return efforts[0];
    }

    return undefined;
  }

  if (!modelInfo || typeof modelInfo !== 'object') return clean;
  if (!modelInfo.reasoning) return undefined;

  const efforts = listSupportedEfforts(modelInfo);
  if (efforts.length === 0) return undefined;
  if (efforts.includes(clean)) return clean;

  const reqRank = EFFORT_RANK.get(clean);
  if (reqRank === undefined) {
    const def = modelInfo.reasoning.defaultEffort;
    return def && efforts.includes(def) ? def : undefined;
  }

  let best = undefined;
  let bestDist = Infinity;
  let bestRank = Infinity;
  for (const id of efforts) {
    const rank = EFFORT_RANK.get(id);
    if (rank === undefined) continue;
    const dist = Math.abs(rank - reqRank);
    const preferTie = reqRank <= 2 ? rank < bestRank : rank > bestRank;
    if (dist < bestDist || (dist === bestDist && preferTie)) {
      best = id;
      bestDist = dist;
      bestRank = rank;
    }
  }
  return best;
}

function sortedEffortsAscending(modelInfo) {
  const efforts = listSupportedEfforts(modelInfo);
  return efforts
    .filter((id) => EFFORT_RANK.has(id))
    .sort((a, b) => (EFFORT_RANK.get(a) ?? 0) - (EFFORT_RANK.get(b) ?? 0));
}

/**
 * Step reasoning effort UP by one supported tier on the same model (for error self-healing).
 * Returns `undefined` if already at maximum or reasoning is unsupported.
 */
export function stepEffortUp(currentEffort, modelInfo) {
  const ordered = sortedEffortsAscending(modelInfo);
  if (ordered.length === 0) return undefined;
  const effective = currentEffort || modelInfo?.reasoning?.defaultEffort || ordered[0];
  const curRank = EFFORT_RANK.get(effective);
  if (curRank === undefined) return ordered[ordered.length - 1];
  for (const id of ordered) {
    if ((EFFORT_RANK.get(id) ?? 0) > curRank) return id;
  }
  return undefined;
}

/** Classify whether a native subagent should use `explorer` or `executor`. */
export function classifySubagentRole(agent) {
  const preset = agent?.session?.header?.agentPreset ?? agent?.options?.agentPreset ?? '';
  return EXPLORER_PRESET_RE.test(String(preset)) ? 'explorer' : 'executor';
}

/**
 * Build ordered candidate list for a role (`executor` or `explorer`).
 */
export function buildCandidates(role, rules) {
  const list = [];
  const seen = new Set();
  const pushTarget = (targetRole, provider, model, effort) => {
    if (!provider || !model) return;
    const key = `${provider}/${model}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({
      role: targetRole,
      provider,
      model,
      ...(effort ? { reasoningEffort: effort } : {}),
    });
  };

  if (role === 'explorer') {
    pushTarget('explorer', rules.explorerProvider, rules.explorerModel, rules.explorerReasoningEffort);
  }
  pushTarget('executor', rules.executorProvider, rules.executorModel, rules.executorReasoningEffort);

  for (const raw of rules.executorFallbacks || []) {
    const parsed = parseModelRef(raw);
    if (parsed) {
      pushTarget('executor', parsed.provider, parsed.model, parsed.reasoningEffort ?? rules.executorReasoningEffort);
    }
  }
  return list;
}

function countTextMetrics(text) {
  if (typeof text !== 'string' || !text) return { cjk: 0, other: 0 };
  const cjkMatches = text.match(CJK_RE);
  const cjk = cjkMatches ? cjkMatches.length : 0;
  return { cjk, other: text.length - cjk };
}

/** Estimate token count (CJK-aware + optional host tokenMeter pressure) and detect image parts. */
export function inspectSessionContext(agent, { getTokenPressure = undefined } = {}) {
  let cjkChars = 0;
  let otherChars = 0;
  let imageCount = 0;
  let hasImage = false;
  const surface = typeof agent?.session?.deriveMessages === 'function'
    ? agent.session.deriveMessages()
    : (agent?.session?.messages ?? []);

  if (Array.isArray(surface)) {
    for (const msg of surface) {
      if (!msg || typeof msg !== 'object') continue;
      if (typeof msg.content === 'string') {
        const m = countTextMetrics(msg.content);
        cjkChars += m.cjk;
        otherChars += m.other;
        continue;
      }
      if (!Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          const m = countTextMetrics(part.text);
          cjkChars += m.cjk;
          otherChars += m.other;
        } else if (part.type === 'tool_use' || part.type === 'tool-call' || part.type === 'tool_result') {
          const m = countTextMetrics(JSON.stringify(part));
          cjkChars += m.cjk;
          otherChars += m.other;
        } else if (part.type === 'image' || part.type === 'image_url' || part.type === 'inline_data') {
          hasImage = true;
          imageCount += 1;
        }
      }
    }
  }

  const heuristicTokens = Math.max(500, Math.ceil(cjkChars / 1.5 + otherChars / 3.8) + imageCount * 400);
  let measured = 0;
  if (typeof getTokenPressure === 'function') {
    try {
      measured = Number(getTokenPressure(agent)) || 0;
    } catch {
      measured = 0;
    }
  }

  return {
    estimatedTokens: Number.isFinite(measured) && measured > 0
      ? Math.max(measured, heuristicTokens)
      : heuristicTokens,
    hasImage,
  };
}

function sameTarget(a, b) {
  if (!a || !b) return false;
  return a.provider === b.provider && a.model === b.model;
}

function sameSelection(a, b) {
  if (!a || !b) return false;
  return a.provider === b.provider
    && a.model === b.model
    && (a.reasoningEffort || undefined) === (b.reasoningEffort || undefined);
}

function toSelectionObject(target) {
  if (!target?.provider || !target?.model) return null;
  return {
    provider: target.provider,
    model: target.model,
    ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
  };
}

function readAgentCurrentSelection(agent) {
  const cur = typeof agent?.model?.current === 'function' ? agent.model.current() : undefined;
  if (cur?.provider && cur?.model) {
    return toSelectionObject(cur);
  }
  const opts = agent?.options;
  if (opts?.provider && opts?.model) {
    return toSelectionObject(opts);
  }
  return null;
}

function buildConfig(baseConfig, target) {
  const next = {
    ...baseConfig,
    provider: target.provider,
    model: target.model,
  };
  if (target.reasoningEffort) {
    next.reasoningEffort = target.reasoningEffort;
  } else {
    delete next.reasoningEffort;
  }
  return next;
}

/**
 * Create the DSH 0.2.x pre-step router, adaptive effort controller, and circuit-breaker coordinator.
 */
export function createRouter({
  state,
  resolveModelInfo,
  getRules,
  logger,
  getLiveAgent = undefined,
  getTokenPressure = undefined,
}) {
  const capabilityCache = new Map();
  const inFlightLookups = new Map();
  const health = state.health;

  function invalidateCapabilityCache() {
    capabilityCache.clear();
  }

  async function warmModelInfo(provider, model, now = Date.now()) {
    if (!provider || !model || typeof resolveModelInfo !== 'function') return null;
    const key = `${provider}/${model}`;
    const cached = capabilityCache.get(key);
    if (cached && now - cached.ts <= CAPABILITY_CACHE_TTL_MS) return cached.info;
    if (inFlightLookups.has(key)) return inFlightLookups.get(key);

    const promise = Promise.resolve()
      .then(() => resolveModelInfo(provider, model))
      .then((info) => {
        const normalized = info ?? null;
        capabilityCache.set(key, { info: normalized, ts: Date.now() });
        return normalized;
      })
      .catch(() => null)
      .finally(() => {
        inFlightLookups.delete(key);
      });

    inFlightLookups.set(key, promise);
    return promise;
  }

  function getModelInfoSync(provider, model, now = Date.now()) {
    if (!provider || !model) return null;
    const key = `${provider}/${model}`;
    const cached = capabilityCache.get(key);
    if (!cached) {
      void warmModelInfo(provider, model, now);
      return null;
    }
    if (now - cached.ts > CAPABILITY_CACHE_TTL_MS) {
      void warmModelInfo(provider, model, now);
    }
    return cached.info;
  }

  async function warmConfiguredModels(rules, agents = []) {
    const targets = [];
    for (const c of buildCandidates('explorer', rules)) {
      targets.push([c.provider, c.model]);
    }
    for (const agent of agents) {
      const cur = readAgentCurrentSelection(agent);
      if (cur) targets.push([cur.provider, cur.model]);
    }
    const seen = new Set();
    const tasks = [];
    for (const [provider, model] of targets) {
      const key = `${provider}/${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      tasks.push(warmModelInfo(provider, model));
    }
    await Promise.all(tasks);
  }

  function ensureSessionAndBaseline(agent, nativePlanActive = undefined) {
    const header = agent?.session?.header ?? {};
    const session = state.getOrCreateSession(agent.id, {
      origin: header.origin,
      parentSession: header.parentSession,
      agentPreset: header.agentPreset ?? agent?.options?.agentPreset,
      nativePlanActive,
    });
    const current = readAgentCurrentSelection(agent);
    if (!session.baselineTarget && current) {
      session.baselineTarget = { ...current };
    }
    return { session, baseline: session.baselineTarget || current };
  }

  function applySelectionToAgent(agent, session, target) {
    if (typeof agent?.model?.select !== 'function') return false;
    const selection = toSelectionObject(target);
    if (!selection) return false;
    const current = readAgentCurrentSelection(agent);
    if (sameSelection(current, selection)) return false;

    session._applyingModelSelect = true;
    try {
      agent.model.select(selection);
      return true;
    } finally {
      session._applyingModelSelect = false;
    }
  }

  /**
   * Apply a selection without letting a failed `agent.model.select()` (the append
   * can still throw: detached session, non-JSON payload, upstream guard) skip the
   * state commit or corrupt the phase. Callers commit phase state only when no
   * error is reported.
   */
  function tryApplySelection(agent, session, target, { reason = 'selection' } = {}) {
    try {
      return { applied: applySelectionToAgent(agent, session, target), error: null };
    } catch (error) {
      session._applyingModelSelect = false;
      logger?.warn?.(
        `orchestrator: session ${session?.sessionId ?? agent?.id ?? '?'} failed to apply model selection (${reason}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return { applied: false, error };
    }
  }

  function recordDecision(session, { role, target, reason, action, now, skipTrace = false }) {
    session.activeTarget = {
      provider: target.provider,
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      role,
    };
    session.lastDecisionReason = reason;
    session.lastDecision = { role, target: `${target.provider}/${target.model}`, reason, action };
    if (!skipTrace) {
      state.pushTrace({
        ts: now,
        sessionId: session.sessionId,
        isSubagent: session.isSubagent,
        role,
        target: `${target.provider}/${target.model}`,
        reason,
        action,
      });
    }
  }

  function makePlannerTarget(baseline, rules, overrideEffort, now) {
    const info = getModelInfoSync(baseline.provider, baseline.model, now);
    const requestedEffort = overrideEffort !== undefined
      ? overrideEffort
      : (rules.plannerReasoningEffort || baseline.reasoningEffort);
    const effort = coerceReasoningEffort(requestedEffort, info);
    return {
      provider: baseline.provider,
      model: baseline.model,
      ...(effort ? { reasoningEffort: effort } : {}),
    };
  }

  /**
   * Filter candidates through telemetry Circuit Breaker + Capability Guard.
   */
  function selectHealthyCandidate(candidates, startIndex, { hasImage = false, estimatedTokens = 500, rules, now = Date.now(), skipKeys = null }) {
    const skippedOpenKeys = [];
    let lastCapReject = 'capability:unavailable';

    for (let idx = startIndex; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx];
      const key = `${candidate.provider}/${candidate.model}`;
      if (skipKeys && skipKeys.has(key)) continue;

      const gate = health.canRouteTo(key, { enabled: rules.circuitBreaker, now });
      if (!gate.allowed) {
        skippedOpenKeys.push(key);
        continue;
      }

      const info = getModelInfoSync(candidate.provider, candidate.model, now);
      if (hasImage && Array.isArray(info?.inputModalities) && !info.inputModalities.includes('image')) {
        lastCapReject = 'capability:image-unsupported';
        continue;
      }
      const win = info?.context?.contextWindow;
      const headRoom = typeof win === 'number' && win > 0 ? Math.min(win * 0.85, Math.max(0, win - 8192)) : 0;
      if (typeof win === 'number' && win > 0 && estimatedTokens > headRoom) {
        lastCapReject = 'capability:context-window';
        continue;
      }

      const effort = coerceReasoningEffort(candidate.reasoningEffort, info);
      return {
        candidate: {
          ...candidate,
          ...(effort ? { reasoningEffort: effort } : { reasoningEffort: undefined }),
        },
        index: idx,
        skippedOpenKeys,
        isProbe: gate.isProbe,
        rejectReason: null,
      };
    }

    const rejectReason = skippedOpenKeys.length > 0 && lastCapReject === 'capability:unavailable'
      ? `circuit-breaker:all-open(${skippedOpenKeys.join(',')})`
      : lastCapReject;
    return {
      candidate: null,
      index: startIndex,
      skippedOpenKeys,
      isProbe: false,
      rejectReason,
    };
  }

  function applyPlannerOutcome(agent, session, baseline, rules, { reason, action = 'planner', overrideEffort = undefined, now, skipTrace = false }) {
    const target = makePlannerTarget(baseline, rules, overrideEffort, now);
    const { error } = tryApplySelection(agent, session, target, { reason });
    if (error) return null;
    recordDecision(session, { role: 'planner', target, reason, action, now, skipTrace });
    session._tracedSelectionTrigger = action;
    return { role: 'planner', target, reason, action };
  }

  /**
   * Native `/plan` entry: ensure strong Planner baseline with strong thinking effort.
   */
  function onEnterNativePlan({ agent, reason = 'native-plan:enter', now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const { session, baseline } = ensureSessionAndBaseline(agent);
    if (!baseline) {
      state.enterNativePlan(agent.id, reason);
      return null;
    }
    if (!rules.enabled || session.locked) {
      // Still mirror DSH's plan truth; only the selection is bypassed.
      state.syncNativePlan(agent.id, true);
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: session.locked ? 'bypass:session-locked' : 'disabled',
        action: 'bypass',
        now,
        skipTrace: !rules.enabled,
      });
    }
    if (session.nativePlanActive && session.phase === 'plan' && session.activeTarget?.role === 'planner') {
      return null;
    }
    const planEffort = rules.plannerReasoningEffort || 'auto-high';
    const outcome = applyPlannerOutcome(agent, session, baseline, rules, {
      reason,
      action: 'native-plan-enter',
      overrideEffort: planEffort,
      now,
    });
    if (!outcome) {
      // Selection failed: record the plan truth without claiming new counters.
      state.syncNativePlan(agent.id, true);
      return null;
    }
    // Commit the phase only after the durable selection landed, so a failed
    // `model.select()` can no longer leave `phase=plan` with an executor model.
    state.enterNativePlan(agent.id, reason);
    return outcome;
  }

  /**
   * Native `/plan` exit (e.g. user approved `exit_plan_mode` or toggled `/plan off`):
   * deterministically switches to the user's configured healthy & capable Executor
   * (honoring explicit model + reasoning effort, even when same-model effort overrides apply).
   */
  function onExitNativePlan({ agent, reason = 'native-plan:approved', now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const { session, baseline } = ensureSessionAndBaseline(agent);
    if (!baseline) {
      state.syncNativePlan(agent.id, false);
      return null;
    }

    if (!rules.enabled || session.locked) {
      state.exitNativePlan(agent.id, {
        switched: false,
        reason: session.locked ? 'bypass:session-locked' : 'disabled',
      });
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: session.locked ? 'bypass:session-locked' : 'disabled',
        action: 'bypass',
        now,
        skipTrace: !rules.enabled,
      });
    }

    if (!session.nativePlanActive && session.phase === 'execute' && session.activeTarget?.role === 'executor') {
      return null;
    }

    const candidates = buildCandidates('executor', rules);
    if (candidates.length === 0) {
      state.exitNativePlan(agent.id, { switched: false, reason: 'bypass:executor-unconfigured' });
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: 'bypass:executor-unconfigured',
        action: 'planner',
        now,
      });
    }

    const ctxInfo = inspectSessionContext(agent, { getTokenPressure });
    const picked = selectHealthyCandidate(candidates, 0, { ...ctxInfo, rules, now });
    if (!picked.candidate) {
      state.exitNativePlan(agent.id, { switched: false, reason: picked.rejectReason });
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: picked.rejectReason,
        action: 'fallback-planner',
        now,
      });
    }

    const probeKey = `${picked.candidate.provider}/${picked.candidate.model}`;
    if (picked.isProbe) {
      health.claimProbe(probeKey, now);
    }

    const cbNote = picked.skippedOpenKeys.length > 0
      ? `circuit-breaker:skipped(${picked.skippedOpenKeys.join(',')});`
      : '';
    const fullReason = `${cbNote}${reason}`;

    // Select BEFORE committing the phase: a throw here must not leave
    // `phase=execute` (Dock: “已切换执行”) while the model is still the Planner.
    const { error } = tryApplySelection(agent, session, picked.candidate, { reason: fullReason });
    if (error) {
      if (picked.isProbe) health.releaseProbe(probeKey);
      // DSH plan mode is off; mirror that without claiming an executor phase.
      state.syncNativePlan(agent.id, false);
      session.lastDecisionReason = 'bypass:apply-failed';
      return null;
    }

    state.exitNativePlan(agent.id, { switched: true, reason: fullReason });
    session.fallbackIndex = picked.index;
    recordDecision(session, {
      role: picked.candidate.role,
      target: picked.candidate,
      reason: fullReason,
      action: 'execute-switch',
      now,
    });
    session._tracedSelectionTrigger = 'execute-switch';
    return {
      role: picked.candidate.role,
      target: picked.candidate,
      reason: fullReason,
      action: 'execute-switch',
    };
  }

  /** Resolve the turn a recorded outcome belongs to, falling back to the last seen turn. */
  function resolveOutcomeTurn(session, turn) {
    if (typeof turn === 'number' && Number.isFinite(turn)) return turn;
    return typeof session?.lastTurn === 'number' && Number.isFinite(session.lastTurn)
      ? session.lastTurn
      : undefined;
  }

  function recordExecuteRunOutcome(session, { reworked, turn = undefined, now = Date.now(), modelKeyOverride = '' }) {
    if (!session || session.isSubagent) return;
    const outcomeTurn = resolveOutcomeTurn(session, turn);
    if (outcomeTurn !== undefined && session.lastExecuteOutcomeTurn === outcomeTurn) return;
    const key = modelKeyOverride || (
      session.activeTarget?.role !== 'planner'
      && session.activeTarget?.provider
      && session.activeTarget?.model
        ? `${session.activeTarget.provider}/${session.activeTarget.model}`
        : ''
    );
    if (!key) return;
    health.recordExecutionOutcome(key, { reworked, now });
    if (outcomeTurn !== undefined) session.lastExecuteOutcomeTurn = outcomeTurn;
  }

  /**
   * Map DSH's `turn/end` reason onto executor-rework telemetry.
   * `null` means "do not count this turn at all".
   */
  function classifyTurnOutcome(reasonKind) {
    switch (reasonKind) {
      case undefined:
      case 'completed':
      case 'max-tokens':
        return false;
      case 'error':
        return true;
      case 'aborted':
      case 'blocked':
      case 'interrupted':
      case 'forked':
        return null;
      default:
        // Unknown future kinds: stay conservative rather than counting a clean run.
        return null;
    }
  }

  function onTurnEndSync({ sessionId, reasonKind = undefined, turn = undefined, now = Date.now() }) {
    if (!sessionId) return;
    const session = state.getSession(sessionId);
    if (!session || session.isSubagent) return;
    if (session.phase !== 'execute' || session.executeSteps <= 0) return;
    const reworked = classifyTurnOutcome(reasonKind);
    if (reworked === null) return;
    recordExecuteRunOutcome(session, { reworked, turn, now });
  }

  /**
   * Turn entry handler (runs synchronously in `agent/inbox/claimed` or fallback `agent/pre-step`).
   * Deterministic: `/plan` active uses `auto-high` (or configured Planner effort), normal turns
   * keep the user's Planner baseline without heuristic downgrades.
   */
  function onNewUserTurnSync({ agent, nativePlanActive = false, now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const { session, baseline } = ensureSessionAndBaseline(agent, nativePlanActive);
    if (!baseline) return null;

    if (!rules.enabled || session.locked) {
      state.syncNativePlan(agent.id, nativePlanActive);
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: session.locked ? 'bypass:session-locked' : 'disabled',
        action: 'bypass',
        now,
        skipTrace: !rules.enabled,
      });
    }

    state.onNewUserTurn(agent.id, { nativePlanActive });

    if (nativePlanActive) {
      const planEffort = rules.plannerReasoningEffort || 'auto-high';
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: 'native-plan:turn',
        action: 'native-plan-enter',
        overrideEffort: planEffort,
        now,
      });
    }

    return applyPlannerOutcome(agent, session, baseline, rules, {
      reason: 'turn:planner-baseline',
      action: 'planner',
      now,
    });
  }

  /**
   * Step-end transition handler: runs in a microtask after `step/end` publishes;
   * mid-turn switches land one step later.
   * Strictly deterministic event transitions:
   *   1. Pending native `/plan` transitions (enter -> strong Planner; Approve exit -> Executor)
   *   2. Hold strong Planner while inside `/plan`
   *   3. Consecutive tool errors >= threshold -> escalate to strong Planner
   *   4. First tool error -> bump effort +1 tier on the SAME model
   *   5. Execute step checkpoint -> escalate to strong Planner
   */
  function onStepEndSync({ agent, turn = undefined, nextNativePlanActive = undefined, now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const session = state.getSession(agent.id);
    if (!session || session.isSubagent || session.locked || !rules.enabled) return null;

    const baseline = session.baselineTarget || readAgentCurrentSelection(agent);
    if (!baseline) return null;

    // 1. Native `/plan` transition takes top priority (e.g. `exit_plan_mode` Approved!)
    if (typeof nextNativePlanActive === 'boolean') {
      if (!session.nativePlanActive && nextNativePlanActive) {
        return onEnterNativePlan({ agent, reason: 'native-plan:pending-enter', now });
      }
      if (session.nativePlanActive && !nextNativePlanActive) {
        return onExitNativePlan({ agent, reason: 'native-plan:approved', now });
      }
    }

    // 2. While inside native `/plan`, hold Planner at plan effort
    if (session.phase === 'plan' || session.nativePlanActive) {
      return null;
    }

    // 3. Consecutive error escalation / recovery
    if (session.consecutiveToolErrors >= rules.maxConsecutiveErrors) {
      if (session.phase === 'execute') {
        recordExecuteRunOutcome(session, { reworked: true, turn, now });
        const outcome = applyPlannerOutcome(agent, session, baseline, rules, {
          reason: `escalate:consecutive-errors(${session.consecutiveToolErrors})`,
          action: 'escalate-planner',
          overrideEffort: rules.plannerReasoningEffort || 'auto-high',
          now,
        });
        if (!outcome) return null;
        state.escalateToPlanner(agent.id, `consecutive-tool-errors:${session.consecutiveToolErrors}`);
        logger?.warn?.(`orchestrator: session ${agent.id} hit ${session.consecutiveToolErrors} consecutive tool errors; escalating to Planner`);
        return outcome;
      }
      if (rules.adaptiveEffort && session.phase === 'idle') {
        return applyPlannerOutcome(agent, session, baseline, rules, {
          reason: `adaptive:restore-effort-on-errors(${session.consecutiveToolErrors})`,
          action: 'adaptive-effort-up',
          overrideEffort: rules.plannerReasoningEffort || 'auto-high',
          now,
        });
      }
    }

    // 4. First tool error -> bump reasoning effort UP one tier on the SAME model (preserves KV cache!)
    if (session.consecutiveToolErrors === 1 && rules.adaptiveEffort && !session.effortBumpedOnError) {
      const current = readAgentCurrentSelection(agent) || session.activeTarget || baseline;
      const info = getModelInfoSync(current.provider, current.model, now);
      const higher = stepEffortUp(current.reasoningEffort, info);
      if (higher) {
        const bumpedTarget = { provider: current.provider, model: current.model, reasoningEffort: higher };
        const bumped = tryApplySelection(agent, session, bumpedTarget, { reason: 'adaptive-effort-up' });
        if (bumped.error) return null;
        session.effortBumpedOnError = true;
        const role = session.activeTarget?.role || (session.phase === 'execute' ? 'executor' : 'planner');
        recordDecision(session, {
          role,
          target: bumpedTarget,
          reason: `adaptive:effort-up-on-error(${current.reasoningEffort || 'default'}->${higher})`,
          action: 'adaptive-effort-up',
          now,
        });
        session._tracedSelectionTrigger = 'adaptive-effort-up';
        return { role, target: bumpedTarget, action: 'adaptive-effort-up' };
      }
    }

    // 5. Execute step checkpoint
    if (session.phase === 'execute' && session.executeSteps >= rules.maxExecuteSteps) {
      recordExecuteRunOutcome(session, { reworked: false, turn, now });
      const outcome = applyPlannerOutcome(agent, session, baseline, rules, {
        reason: `checkpoint:max-execute-steps(${session.executeSteps})`,
        action: 'checkpoint-planner',
        overrideEffort: rules.plannerReasoningEffort || 'auto-high',
        now,
      });
      if (!outcome) return null;
      state.escalateToPlanner(agent.id, `max-execute-steps:${session.executeSteps}`);
      logger?.info?.(`orchestrator: session ${agent.id} reached ${session.executeSteps} execute steps; checkpointing on Planner`);
      return outcome;
    }

    return null;
  }

  /**
   * Native subagent creation handler: routes read-only presets to Explorer and write presets to Executor,
   * honoring Circuit Breaker & Capability Guards.
   */
  async function routeSubagentCreated({ agent, now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const { session, baseline } = ensureSessionAndBaseline(agent, false);
    if (!baseline) return null;

    await warmModelInfo(baseline.provider, baseline.model, now);
    if (!rules.enabled || session.locked || !session.isSubagent) {
      if (rules.enabled && !session.locked && !session.isSubagent && rules.plannerReasoningEffort) {
        return applyPlannerOutcome(agent, session, baseline, rules, {
          reason: 'created:planner-effort',
          action: 'planner',
          now,
        });
      }
      return null;
    }

    if (!rules.routeSubagents) {
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: 'subagent:routing-disabled',
        action: 'bypass',
        now,
      });
    }
    if (!rules.executorProvider || !rules.executorModel) {
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: 'bypass:executor-unconfigured',
        action: 'bypass',
        now,
      });
    }

    const parent = session.parentSession ? state.getSession(session.parentSession) : null;
    const parentAgent = session.parentSession && typeof getLiveAgent === 'function'
      ? getLiveAgent(session.parentSession)
      : null;
    const parentInherited = [
      parent?.activeTarget,
      parentAgent ? readAgentCurrentSelection(parentAgent) : null,
      parent?.baselineTarget,
    ].filter(Boolean);
    const explicitDifferent = Boolean(
      !rules.overrideExplicitSubagentModel
      && parentInherited.length > 0
      && !parentInherited.some((t) => sameTarget(baseline, t)),
    );
    if (explicitDifferent) {
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: 'subagent:preserve-explicit-model',
        action: 'bypass',
        now,
      });
    }

    const role = classifySubagentRole(agent);
    const candidates = buildCandidates(role, rules);
    await Promise.all(candidates.map((c) => warmModelInfo(c.provider, c.model, now)));

    const ctxInfo = inspectSessionContext(agent, { getTokenPressure });
    const picked = selectHealthyCandidate(candidates, 0, { ...ctxInfo, rules, now });
    if (!picked.candidate) {
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: picked.rejectReason,
        action: 'bypass',
        now,
      });
    }

    if (sameTarget(picked.candidate, baseline)) {
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: 'bypass:same-as-main-model',
        action: 'bypass',
        now,
      });
    }

    const probeKey = `${picked.candidate.provider}/${picked.candidate.model}`;
    if (picked.isProbe) {
      health.claimProbe(probeKey, now);
    }

    const cbNote = picked.skippedOpenKeys.length > 0
      ? `circuit-breaker:skipped(${picked.skippedOpenKeys.join(',')});`
      : '';
    const reason = `${cbNote}subagent:${picked.candidate.role}`;
    const { error } = tryApplySelection(agent, session, picked.candidate, { reason });
    if (error) {
      if (picked.isProbe) health.releaseProbe(probeKey);
      return null;
    }
    session.fallbackIndex = picked.index;
    recordDecision(session, {
      role: picked.candidate.role,
      target: picked.candidate,
      reason,
      action: 'subagent-route',
      now,
    });
    session._tracedSelectionTrigger = 'subagent-route';
    return { role: picked.candidate.role, target: picked.candidate, reason, action: 'subagent-route' };
  }

  /** Immediately restore an agent back to its Planner baseline (e.g. on lock or disable). */
  function restoreBaselineOnAgent(agent) {
    if (!agent?.id) return false;
    const session = state.getSession(agent.id);
    if (!session?.baselineTarget) return false;
    const { applied, error } = tryApplySelection(agent, session, session.baselineTarget, { reason: 'restore-baseline' });
    if (error) return false;
    session.activeTarget = {
      ...session.baselineTarget,
      role: 'planner',
    };
    return applied;
  }

  /**
   * Observe `agent/request`.
   * On DSH 0.2.x (`agent.model.select` exists), NEVER mutates `provider`/`model`/`reasoningEffort`;
   * records step start time & selection snapshot and returns `baseConfig` verbatim.
   */
  async function decideRequest({ agent, turn, step, baseConfig, now = Date.now() }) {
    const rules = getRules();
    const { session } = ensureSessionAndBaseline(agent);
    if (!session.baselineTarget && baseConfig?.provider && baseConfig?.model) {
      session.baselineTarget = toSelectionObject(baseConfig);
    }

    const stepKey = `${turn}:${step}`;
    const isNewStep = session.lastStepKey !== stepKey;
    if (isNewStep) {
      session.lastStepKey = stepKey;
      session.stepRetryCount = 0;
    }
    session.stepStartedAt = now;

    if (!rules.enabled) {
      return baseConfig;
    }

    if (typeof agent?.model?.select === 'function') {
      const actualTarget = toSelectionObject(baseConfig) || session.activeTarget || session.baselineTarget;
      // Deferred microtask switches land after the current step already captured
      // the previous Planner selection; do not clobber `activeTarget` back to
      // Planner or count that lagged Planner step as an execute step.
      if (
        !session.isSubagent
        && session.phase === 'execute'
        && session.activeTarget?.role === 'executor'
        && session.baselineTarget
        && actualTarget
        && sameTarget(actualTarget, session.baselineTarget)
        && !sameTarget(session.activeTarget, actualTarget)
      ) {
        return baseConfig;
      }

      let role = 'planner';
      if (session.activeTarget && sameTarget(session.activeTarget, actualTarget)) {
        role = session.activeTarget.role || 'planner';
      } else if (session.baselineTarget && !sameTarget(session.baselineTarget, actualTarget)) {
        role = session.isSubagent ? classifySubagentRole(agent) : 'executor';
      }

      if (isNewStep && !session.isSubagent && session.phase === 'execute' && role !== 'planner') {
        session.executeSteps += 1;
      }

      const alreadyTraced = Boolean(session._tracedSelectionTrigger);
      session._tracedSelectionTrigger = '';
      if (actualTarget) {
        const prevTarget = session.activeTarget;
        const unchanged = Boolean(
          prevTarget
          && prevTarget.role === role
          && sameSelection(prevTarget, actualTarget),
        );
        recordDecision(session, {
          role,
          target: actualTarget,
          reason: session.lastDecision?.reason || (role === 'planner' ? `phase:${session.phase}` : 'execute:step'),
          action: session.lastDecision?.action || (role === 'planner' ? 'planner' : 'execute-step'),
          now,
          skipTrace: alreadyTraced || unchanged,
        });
      }
      return baseConfig;
    }

    // Legacy mock runtime without agent.model.select
    const target = session.activeTarget || session.baselineTarget || toSelectionObject(baseConfig);
    return target ? buildConfig(baseConfig, target) : baseConfig;
  }

  function triggerModernFallbackTurn(agent, code, targetLabel) {
    if (typeof agent?.cancel !== 'function' || typeof agent?.followup !== 'function') return false;
    agent.cancel({ kind: 'hook', reason: 'orchestrator-fallback' }, { keepInbox: true });
    agent.followup({
      id: randomUUID(),
      role: 'user',
      source: { kind: 'orchestrator', form: 'fallback' },
      content: [{
        type: 'text',
        text: `${SYNTHETIC_FALLBACK_PREFIX} Previous model request failed (${code || 'error'}). Switched to ${targetLabel}; continue from the current state without repeating completed work.`,
      }],
    });
    return true;
  }

  /**
   * Handle `agent/request-error` AFTER `dsh-llm-retry` has exhausted same-model retries.
   * Updates Circuit Breaker health telemetry and switches to the next healthy fallback
   * via `agent.model.select()` + `cancel({ kind: 'hook' }, { keepInbox: true })` + `followup(...)`.
   */
  function decideErrorRecovery({ agent, turn, step, failure, now = Date.now() }) {
    const rules = getRules();
    if (!rules.enabled) return undefined;

    const session = state.getSession(agent?.id);
    if (!session) return undefined;

    const activeTarget = session.activeTarget || readAgentCurrentSelection(agent);
    const failedKey = activeTarget?.provider && activeTarget?.model
      ? `${activeTarget.provider}/${activeTarget.model}`
      : '';
    const code = typeof failure?.code === 'string' ? failure.code : '';
    const isRecoverable = !code || RECOVERABLE_ERROR_CODES.has(code);

    // Unsupported effort is a parameter mismatch, not a broken model: retry on
    // the SAME model without `reasoningEffort` instead of opening a circuit breaker.
    if (code === 'UNSUPPORTED_REASONING_EFFORT' && activeTarget?.provider && activeTarget?.model && activeTarget?.reasoningEffort) {
      if (session.locked) return undefined;
      const stepKey = `${turn}:${step}`;
      if (session.lastStepKey !== stepKey) {
        session.lastStepKey = stepKey;
        session.stepRetryCount = 0;
      }
      if (session.stepRetryCount >= 2 || (session.fallbackAttemptsThisTurn || 0) >= 4) {
        return undefined;
      }
      session.stepRetryCount += 1;
      session.fallbackAttemptsThisTurn = (session.fallbackAttemptsThisTurn || 0) + 1;

      const stripped = { provider: activeTarget.provider, model: activeTarget.model };
      const hasPreStepSelect = typeof agent?.model?.select === 'function';
      if (hasPreStepSelect) {
        const { error } = tryApplySelection(agent, session, stripped, { reason: 'fallback:strip-unsupported-effort' });
        if (error) return undefined;
      }
      const keptRole = activeTarget.role || (session.phase === 'execute' ? 'executor' : 'planner');
      recordDecision(session, {
        role: keptRole,
        target: stripped,
        reason: 'fallback:strip-unsupported-effort',
        action: 'fallback-retry',
        now,
      });
      session._tracedSelectionTrigger = 'fallback';
      if (hasPreStepSelect) {
        triggerModernFallbackTurn(agent, code, `${stripped.provider}/${stripped.model}`);
        return undefined;
      }
      return { kind: 'retry' };
    }

    // Always record telemetry in Health Ledger (even if session is locked or active role is planner)
    if (failedKey && isRecoverable) {
      const tripped = health.recordFailure(failedKey, code || 'ERROR', now);
      if (tripped.tripped) {
        logger?.warn?.(
          `orchestrator: circuit breaker OPEN for ${failedKey} (${tripped.cooldownMs}ms, code=${code || 'error'})`,
        );
      }
    }

    if (session.locked) return undefined;
    const activeRole = activeTarget?.role;
    if (!activeRole || activeRole === 'planner') return undefined;
    if (!isRecoverable) return undefined;

    const stepKey = `${turn}:${step}`;
    if (session.lastStepKey !== stepKey) {
      session.lastStepKey = stepKey;
      session.stepRetryCount = 0;
    }

    const role = session.isSubagent ? classifySubagentRole(agent) : 'executor';
    const candidates = buildCandidates(role, rules);
    const attemptCap = candidates.length + 1;
    if ((session.fallbackAttemptsThisTurn || 0) >= attemptCap || session.stepRetryCount >= attemptCap) {
      return undefined;
    }
    session.stepRetryCount += 1;
    session.fallbackAttemptsThisTurn = (session.fallbackAttemptsThisTurn || 0) + 1;

    const hasPreStepSelect = typeof agent?.model?.select === 'function';
    const ctxInfo = inspectSessionContext(agent, { getTokenPressure });
    const skipKeys = new Set(failedKey ? [failedKey] : []);
    const picked = selectHealthyCandidate(candidates, session.fallbackIndex + 1, {
      ...ctxInfo,
      rules,
      now,
      skipKeys,
    });

    if (picked.candidate) {
      const probeKey = `${picked.candidate.provider}/${picked.candidate.model}`;
      if (picked.isProbe) {
        health.claimProbe(probeKey, now);
      }
      const targetLabel = `${picked.candidate.provider}/${picked.candidate.model}`;
      logger?.warn?.(
        `orchestrator: ${session.sessionId} request failed (${code || 'error'}); falling back to ${targetLabel}`,
      );
      if (hasPreStepSelect) {
        const { error } = tryApplySelection(agent, session, picked.candidate, { reason: `fallback:${code || 'error'}` });
        if (error) {
          if (picked.isProbe) health.releaseProbe(probeKey);
          return undefined;
        }
      }
      session.fallbackIndex = picked.index;
      recordDecision(session, {
        role: picked.candidate.role,
        target: picked.candidate,
        reason: `fallback:${code || 'error'}`,
        action: 'fallback-retry',
        now,
      });
      session._tracedSelectionTrigger = 'fallback';
      if (hasPreStepSelect) {
        triggerModernFallbackTurn(agent, code, targetLabel);
        return undefined;
      }
      return { kind: 'retry' };
    }

    // All fallbacks exhausted or circuit-open -> escalate non-subagent back to Planner baseline
    if (!session.isSubagent && session.baselineTarget) {
      recordExecuteRunOutcome(session, { reworked: true, turn, now, modelKeyOverride: failedKey });
      const outcome = applyPlannerOutcome(agent, session, session.baselineTarget, rules, {
        reason: `fallback-escalate:${code || 'error'}`,
        action: 'escalate-planner',
        overrideEffort: rules.plannerReasoningEffort || 'auto-high',
        now,
      });
      if (!outcome) return undefined;
      state.escalateToPlanner(session.sessionId, `executor-failed:${code || 'error'}`);
      logger?.warn?.(`orchestrator: all executor fallbacks exhausted for ${session.sessionId}; escalating to Planner`);
      if (hasPreStepSelect) {
        const targetLabel = `${outcome.target.provider}/${outcome.target.model}`;
        triggerModernFallbackTurn(agent, code, targetLabel);
        return undefined;
      }
      return { kind: 'retry' };
    }

    session.locked = true;
    return undefined;
  }

  return {
    invalidateCapabilityCache,
    warmModelInfo,
    warmConfiguredModels,
    onEnterNativePlan,
    onExitNativePlan,
    onNewUserTurnSync,
    onStepEndSync,
    onTurnEndSync,
    routeSubagentCreated,
    restoreBaselineOnAgent,
    decideRequest,
    decideErrorRecovery,
  };
}
