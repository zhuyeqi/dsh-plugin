/**
 * Focused DSH 0.2.x routing engine:
 *   1. Deterministic `/plan` fusion (`planMode` / `plan/mode`): Strong in `/plan`, Executor outside `/plan`
 *   2. Strong Planner/Advisor vs Executor switching via `agent.model.select()`
 *   3. Subagent route observation & concrete effort resolution for model-selected 3-tier routing
 *
 * @module dsh-orchestrator/router
 */

import { isSupportedMainPreset } from './state.js';

const CAPABILITY_CACHE_TTL_MS = 60_000;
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
        } else if (part.type === 'tool_use' || part.type === 'tool-call' || part.type === 'tool_result' || part.type === 'tool-result') {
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

/**
 * Find the first (or last, when `fromEnd` is true) event of `type` in a DSH Session log.
 *
 * Prefers `snapshotEvents()` — DSH caches it and includes the fork-inherited prefix, matching how
 * `SessionProjection` folds events — falling back to `ownEvents()` / `eventAt()`.
 */
export function findSessionEvent(session, type, { fromEnd = false } = {}) {
  if (!session || !type) return null;
  try {
    const events = typeof session.snapshotEvents === 'function'
      ? session.snapshotEvents()
      : typeof session.ownEvents === 'function'
        ? session.ownEvents()
        : null;
    if (Array.isArray(events)) {
      if (fromEnd) {
        for (let i = events.length - 1; i >= 0; i -= 1) {
          if (events[i]?.type === type) return events[i];
        }
      } else {
        for (let i = 0; i < events.length; i += 1) {
          if (events[i]?.type === type) return events[i];
        }
      }
      return null;
    }
    if (typeof session.eventAt === 'function' && typeof session.seq === 'number') {
      if (fromEnd) {
        for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
          const ev = session.eventAt(seq);
          if (ev?.type === type) return ev;
        }
      } else {
        for (let seq = 0; seq < session.seq; seq += 1) {
          const ev = session.eventAt(seq);
          if (ev?.type === type) return ev;
        }
      }
    }
  } catch {
    // Unreadable log: callers treat null as absent.
  }
  return null;
}

/**
 * Resolve the Agent's current preset.
 *
 * `session.header` is frozen creation metadata, so a preset selected later in the Session never
 * reaches it. Prefer the tracked state record (updated from every `agent-preset/selected` event);
 * on cold start (before the plugin has tracked the Session), scan the Session log for the latest
 * `agent-preset/selected` (matching DSH's `agentPresetProjectionDefinition`) before falling back
 * to the creation header.
 */
function readAgentPresetId(agent, trackedPreset = undefined) {
  if (typeof trackedPreset === 'string' && trackedPreset.trim()) return trackedPreset.trim();
  const ev = findSessionEvent(agent?.session, 'agent-preset/selected', { fromEnd: true });
  if (typeof ev?.data?.agentPreset === 'string' && ev.data.agentPreset.trim()) {
    return ev.data.agentPreset.trim();
  }
  const raw = agent?.session?.header?.agentPreset ?? agent?.options?.agentPreset;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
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

/**
 * Resolve Strong (Planner / Advisor) target: explicit `plannerProvider/plannerModel`
 * takes precedence, otherwise falls back to the session's initial `baselineTarget`.
 */
export function resolveStrongTarget(session, rules, fallbackSelection = null) {
  if (rules?.plannerProvider && rules?.plannerModel) {
    return {
      provider: rules.plannerProvider,
      model: rules.plannerModel,
      ...(rules.plannerReasoningEffort ? { reasoningEffort: rules.plannerReasoningEffort } : {}),
    };
  }
  const base = session?.baselineTarget || fallbackSelection || null;
  return base ? toSelectionObject(base) : null;
}

/**
 * Create the lean DSH 0.2.x router for dual-mode orchestration and 3-tier subagent routing.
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

  function hasModelInfoSync(provider, model, now = Date.now()) {
    if (!provider || !model) return false;
    return getModelInfoSync(provider, model, now) !== null;
  }

  function getModelContextWindowSync(provider, model, now = Date.now()) {
    if (!provider || !model) return undefined;
    const win = getModelInfoSync(provider, model, now)?.context?.contextWindow;
    return typeof win === "number" && Number.isFinite(win) && win > 0 ? win : undefined;
  }

  /**
   * Resolve a configured reasoning effort (concrete or `auto-*`) to a DSH-accepted concrete id
   * using cached `ModelInfo`, omitting unresolved `auto-*` tokens so DSH falls back to model default.
   */
  function resolveConcreteEffort(provider, model, configuredEffort, now = Date.now()) {
    const clean = typeof configuredEffort === 'string' ? configuredEffort.trim() : '';
    if (!clean) return undefined;
    const info = getModelInfoSync(provider, model, now);
    if (!info) return clean.startsWith('auto-') ? undefined : clean;
    return coerceReasoningEffort(clean, info);
  }

  async function warmConfiguredModels(rules, agents = []) {
    const targets = [];
    if (rules.plannerProvider && rules.plannerModel) {
      targets.push([rules.plannerProvider, rules.plannerModel]);
    }
    if (rules.executorProvider && rules.executorModel) {
      targets.push([rules.executorProvider, rules.executorModel]);
    }
    if (rules.explorerProvider && rules.explorerModel) {
      targets.push([rules.explorerProvider, rules.explorerModel]);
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
      agentPreset: readAgentPresetId(agent, state.getSession(agent.id)?.agentPreset),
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

  function makePlannerTarget(session, baseline, rules, overrideEffort, now) {
    const strong = resolveStrongTarget(session, rules, baseline);
    if (!strong) return null;
    const info = getModelInfoSync(strong.provider, strong.model, now);
    const requestedEffort = overrideEffort !== undefined
      ? overrideEffort
      : (rules.plannerReasoningEffort || strong.reasoningEffort);
    const effort = coerceReasoningEffort(requestedEffort, info);
    return {
      provider: strong.provider,
      model: strong.model,
      ...(effort ? { reasoningEffort: effort } : {}),
    };
  }

  // A cold capability cache (info null) cannot reject: both guards below read as "unknown → allow".
  // Callers that must enforce them await warmModelInfo()/warmConfiguredModels() first.
  function checkCandidateCapability(candidate, { hasImage = false, estimatedTokens = 500, now = Date.now() }) {
    const info = getModelInfoSync(candidate.provider, candidate.model, now);
    if (hasImage && Array.isArray(info?.inputModalities) && !info.inputModalities.includes('image')) {
      return { ok: false, rejectReason: 'capability:image-unsupported' };
    }
    const win = info?.context?.contextWindow;
    const headRoom = typeof win === 'number' && win > 0 ? Math.min(win * 0.85, Math.max(0, win - 8192)) : 0;
    if (typeof win === 'number' && win > 0 && estimatedTokens > headRoom) {
      return { ok: false, rejectReason: 'capability:context-window' };
    }
    const effort = coerceReasoningEffort(candidate.reasoningEffort, info);
    return {
      ok: true,
      target: {
        provider: candidate.provider,
        model: candidate.model,
        ...(effort ? { reasoningEffort: effort } : {}),
      },
    };
  }

  function applyPlannerOutcome(agent, session, baseline, rules, { reason, action = 'planner', overrideEffort = undefined, now, skipTrace = false }) {
    const target = makePlannerTarget(session, baseline, rules, overrideEffort, now);
    if (!target) return null;
    const { applied, error } = tryApplySelection(agent, session, target, { reason });
    if (error) return null;
    const unchanged = Boolean(
      !applied
      && session.activeTarget?.role === 'planner'
      && sameSelection(session.activeTarget, target),
    );
    recordDecision(session, {
      role: 'planner',
      target,
      reason,
      action,
      now,
      skipTrace: skipTrace || unchanged,
    });
    if (!skipTrace && !unchanged) session._tracedSelectionTrigger = action;
    return { role: 'planner', target, reason, action };
  }

  /**
   * Deterministic main-agent model reconciliation.
   * Outside `/plan`, runs Executor; inside `/plan`, runs the Strong model at `plannerReasoningEffort || 'auto-high'`.
   */
  function reconcileMainAgent({ agent, nativePlanActive = undefined, reason = 'reconcile', action = undefined, now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const { session, baseline } = ensureSessionAndBaseline(agent, nativePlanActive);
    if (!baseline) {
      if (typeof nativePlanActive === 'boolean') state.syncNativePlan(agent.id, nativePlanActive);
      return null;
    }

    const planActive = typeof nativePlanActive === 'boolean'
      ? nativePlanActive
      : session.nativePlanActive === true;

    const presetSupported = isSupportedMainPreset(session.agentPreset);
    if (!rules.enabled || session.locked || !presetSupported) {
      state.syncNativePlan(agent.id, presetSupported ? planActive : false);
      // When locked, disabled, or on an unsupported preset (e.g. `minimal`), keep the session baseline verbatim.
      const restoreTarget = toSelectionObject(baseline);
      if (!restoreTarget) return null;
      const bypassReason = !presetSupported
        ? 'bypass:unsupported-preset'
        : (session.locked ? 'bypass:session-locked' : 'bypass:disabled');
      const { applied, error } = tryApplySelection(agent, session, restoreTarget, {
        reason: bypassReason,
      });
      if (error) return null;
      const unchanged = Boolean(!applied && session.activeTarget?.role === 'baseline' && sameSelection(session.activeTarget, restoreTarget));
      if (!presetSupported) {
        state.commitMainPhase(agent.id, { phase: 'idle', nativePlanActive: false, reason: bypassReason });
      }
      recordDecision(session, {
        role: 'baseline',
        target: restoreTarget,
        reason: bypassReason,
        action: 'bypass',
        now,
        skipTrace: !rules.enabled || !presetSupported || unchanged,
      });
      return { role: 'baseline', target: restoreTarget, reason: bypassReason, action: 'bypass' };
    }

    if (planActive) {
      const planEffort = rules.plannerReasoningEffort || 'auto-high';
      const outcome = applyPlannerOutcome(agent, session, baseline, rules, {
        reason,
        action: action || 'native-plan-enter',
        overrideEffort: planEffort,
        now,
      });
      if (!outcome) {
        state.syncNativePlan(agent.id, true);
        return null;
      }
      state.enterNativePlan(agent.id, reason);
      return outcome;
    }

    // Outside `/plan`: deterministically run Executor.
    if (!rules.executorProvider || !rules.executorModel) {
      state.commitMainPhase(agent.id, { phase: 'idle', nativePlanActive: false, reason: 'bypass:executor-unconfigured' });
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: 'bypass:executor-unconfigured',
        action: 'planner',
        now,
      });
    }

    const ctxInfo = inspectSessionContext(agent, { getTokenPressure });
    const execCheck = checkCandidateCapability({
      provider: rules.executorProvider,
      model: rules.executorModel,
      reasoningEffort: rules.executorReasoningEffort,
    }, { ...ctxInfo, now });

    if (!execCheck.ok) {
      state.commitMainPhase(agent.id, { phase: 'idle', nativePlanActive: false, reason: execCheck.rejectReason });
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: execCheck.rejectReason,
        action: 'fallback-planner',
        now,
      });
    }

    const { applied, error } = tryApplySelection(agent, session, execCheck.target, { reason });
    if (error) {
      state.syncNativePlan(agent.id, false);
      session.lastDecisionReason = 'bypass:apply-failed';
      return null;
    }

    const unchanged = Boolean(
      !applied
      && session.phase === 'execute'
      && session.activeTarget?.role === 'executor'
      && sameSelection(session.activeTarget, execCheck.target),
    );
    state.commitMainPhase(agent.id, {
      phase: 'execute',
      nativePlanActive: false,
      reason: unchanged ? session.lastDecisionReason || reason : reason,
    });
    const act = action || 'execute-switch';
    recordDecision(session, {
      role: 'executor',
      target: execCheck.target,
      reason: unchanged ? (session.lastDecisionReason || reason) : reason,
      action: act,
      now,
      skipTrace: unchanged,
    });
    if (!unchanged) session._tracedSelectionTrigger = act;
    return {
      role: 'executor',
      target: execCheck.target,
      reason,
      action: act,
    };
  }

  function onEnterNativePlan({ agent, reason = 'native-plan:enter', now = Date.now() }) {
    if (!agent?.id) return null;
    const session = state.getSession(agent.id);
    if (session?.nativePlanActive && session?.phase === 'plan' && session?.activeTarget?.role === 'planner') {
      return null;
    }
    return reconcileMainAgent({
      agent,
      nativePlanActive: true,
      reason,
      action: 'native-plan-enter',
      now,
    });
  }

  function onExitNativePlan({ agent, reason = 'native-plan:approved', now = Date.now() }) {
    if (!agent?.id) return null;
    const session = state.getSession(agent.id);
    if (session && !session.nativePlanActive && session.phase === 'execute' && session.activeTarget?.role === 'executor') {
      return null;
    }
    return reconcileMainAgent({
      agent,
      nativePlanActive: false,
      reason,
      action: 'execute-switch',
      now,
    });
  }

  function onNewUserTurnSync({ agent, nativePlanActive = false, now = Date.now() }) {
    if (!agent?.id) return null;
    ensureSessionAndBaseline(agent, nativePlanActive);
    state.onNewUserTurn(agent.id, { nativePlanActive });
    return reconcileMainAgent({
      agent,
      nativePlanActive,
      reason: nativePlanActive ? 'native-plan:turn' : 'turn:execute',
      action: nativePlanActive ? 'native-plan-enter' : 'execute-switch',
      now,
    });
  }

  /**
   * Drift repair at a step boundary: bring the model and the plan flags back in line with the plan
   * mode DSH has committed. A selection the user has merely queued is invisible here; DSH logs it at
   * the next pre-step and the `plan/mode` event does the switch.
   */
  function onStepEndSync({ agent, nextNativePlanActive = undefined, now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const session = state.getSession(agent.id);
    if (!session || session.isSubagent || session.locked || !rules.enabled || !isSupportedMainPreset(session.agentPreset)) return null;

    if (typeof nextNativePlanActive === 'boolean') {
      if (!session.nativePlanActive && nextNativePlanActive) {
        return onEnterNativePlan({ agent, reason: 'native-plan:enter', now });
      }
      if (session.nativePlanActive && !nextNativePlanActive) {
        return onExitNativePlan({ agent, reason: 'native-plan:approved', now });
      }
    }
    return null;
  }

  /**
   * Observe a newly created native subagent on `agent/created`.
   * Subagent model selection is driven by the calling model via prompt-guided explicit routes
   * (or parent inheritance when omitted); the router records the chosen tier without overriding it.
   */
  async function routeSubagentCreated({ agent, now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const { session, baseline } = ensureSessionAndBaseline(agent, false);
    if (!baseline) return null;

    await warmModelInfo(baseline.provider, baseline.model, now);
    if (!session.isSubagent) {
      return reconcileMainAgent({
        agent,
        nativePlanActive: false,
        reason: 'created:execute',
        action: 'execute-switch',
        now,
      });
    }

    const target = toSelectionObject(baseline);
    if (!target) return null;

    if (!rules.enabled || session.locked) {
      const reason = session.locked ? 'bypass:session-locked' : 'bypass:disabled';
      recordDecision(session, { role: 'baseline', target, reason, action: 'bypass', now, skipTrace: !rules.enabled });
      session._tracedSelectionTrigger = 'bypass';
      return { role: 'baseline', target, reason, action: 'bypass' };
    }

    const parent = session.parentSession ? state.getSession(session.parentSession) : null;
    const parentAgent = session.parentSession && typeof getLiveAgent === 'function'
      ? getLiveAgent(session.parentSession)
      : null;
    const parentStrong = resolveStrongTarget(parent || session, rules, parent?.baselineTarget || baseline);
    const inheritedRoute = (parentAgent ? readAgentCurrentSelection(parentAgent) : null)
      ?? parent?.activeTarget
      ?? parent?.baselineTarget
      ?? null;
    const routingDisabled = !rules.routeSubagents;

    if (inheritedRoute && !sameSelection(baseline, inheritedRoute)) {
      let role = 'explicit';
      let reason = 'subagent:preserve-explicit-model';
      let action = 'bypass';

      const explorerMatchesModel = Boolean(
        rules.explorerProvider && rules.explorerModel
        && sameTarget(baseline, { provider: rules.explorerProvider, model: rules.explorerModel }),
      );
      const explorerConcreteEffort = explorerMatchesModel
        ? resolveConcreteEffort(
            rules.explorerProvider,
            rules.explorerModel,
            rules.explorerReasoningEffort || 'off',
            now,
          )
        : undefined;
      const isSameModelExplorer = Boolean(
        explorerMatchesModel
        && sameTarget(baseline, inheritedRoute)
        && explorerConcreteEffort
        && baseline.reasoningEffort === explorerConcreteEffort,
      );

      const strongConcreteEffort = parentStrong
        ? resolveConcreteEffort(
            parentStrong.provider,
            parentStrong.model,
            rules.plannerReasoningEffort || parentStrong.reasoningEffort || 'auto-high',
            now,
          )
        : undefined;
      const baselineRank = baseline.reasoningEffort ? (EFFORT_RANK.get(baseline.reasoningEffort) ?? -1) : -1;
      const inheritedRank = inheritedRoute.reasoningEffort ? (EFFORT_RANK.get(inheritedRoute.reasoningEffort) ?? -1) : -1;
      const isStrongEffortEscalation = Boolean(
        parentStrong
        && !isSameModelExplorer
        && sameTarget(baseline, parentStrong)
        && sameTarget(baseline, inheritedRoute)
        && baseline.reasoningEffort
        && (
          (strongConcreteEffort && baseline.reasoningEffort === strongConcreteEffort)
          || (baselineRank >= 0 && inheritedRank >= 0 && baselineRank > inheritedRank)
        ),
      );

      if (!sameTarget(baseline, inheritedRoute)) {
        if (explorerMatchesModel) {
          role = 'explorer';
          reason = 'subagent:explorer';
          action = 'subagent-route';
        } else if (parentStrong && sameTarget(baseline, parentStrong)) {
          role = 'advisor';
          reason = 'subagent:advisor';
          action = 'subagent-route';
        } else if (rules.executorProvider && rules.executorModel
          && sameTarget(baseline, { provider: rules.executorProvider, model: rules.executorModel })) {
          role = 'executor';
          reason = 'subagent:executor';
          action = 'subagent-route';
        }
      } else if (isSameModelExplorer) {
        role = 'explorer';
        reason = 'subagent:explorer';
        action = 'subagent-route';
      } else if (isStrongEffortEscalation) {
        role = 'advisor';
        reason = 'subagent:advisor';
        action = 'subagent-route';
      }

      if (routingDisabled) {
        reason = 'subagent:routing-disabled';
        action = 'bypass';
      }

      recordDecision(session, { role, target, reason, action, now });
      if (role === 'advisor' && session.parentSession && typeof state.recordAdvisorCall === 'function') {
        state.recordAdvisorCall(session.parentSession);
      }
      session._tracedSelectionTrigger = action;
      return { role, target, reason, action };
    }

    const inheritedRole = routingDisabled ? 'baseline' : (parent?.activeTarget?.role || 'executor');
    const reason = routingDisabled ? 'subagent:routing-disabled' : 'subagent:inherit-parent';
    recordDecision(session, { role: inheritedRole, target, reason, action: 'bypass', now });
    session._tracedSelectionTrigger = 'bypass';
    return { role: inheritedRole, target, reason, action: 'bypass' };
  }

  /**
   * Put the Agent back on the Session's own baseline route. The decision is labelled `baseline`
   * rather than `planner`: the baseline may well be the Executor route, and calling it the Strong
   * model in the trace and the Dock misreports what the next step actually runs.
   */
  function restoreBaselineOnAgent(agent) {
    if (!agent?.id) return false;
    const session = state.getSession(agent.id);
    if (!session?.baselineTarget) return false;
    const { applied, error } = tryApplySelection(agent, session, session.baselineTarget, { reason: 'restore-baseline' });
    if (error) return false;
    const target = toSelectionObject(session.baselineTarget);
    if (!target) return false;
    recordDecision(session, {
      role: 'baseline',
      target,
      reason: 'restore-baseline',
      action: 'bypass',
      now: Date.now(),
      skipTrace: !applied,
    });
    return applied;
  }

  /**
   * Observe `agent/request`. The step's route was fixed by `agent.model.select()` before step
   * preparation, so this only records which tier serves the step; it never mutates the config —
   * the loop rejects a proposal that changes provider, model, or reasoning effort.
   */
  async function decideRequest({ agent, baseConfig, now = Date.now() }) {
    const rules = getRules();
    const { session } = ensureSessionAndBaseline(agent);
    if (!session.baselineTarget && baseConfig?.provider && baseConfig?.model) {
      session.baselineTarget = toSelectionObject(baseConfig);
    }
    if (!rules.enabled) return baseConfig;
    if (!session.isSubagent && !isSupportedMainPreset(session.agentPreset)) return baseConfig;

    const actualTarget = toSelectionObject(baseConfig) || session.activeTarget || session.baselineTarget;
    if (!actualTarget) return baseConfig;

    // The step runs the session's own route instead of the Executor it was switched to: none of this
    // plugin is in effect, so do not label it a routing decision.
    if (
      !session.isSubagent
      && session.phase === 'execute'
      && session.activeTarget?.role === 'executor'
      && session.baselineTarget
      && sameTarget(actualTarget, session.baselineTarget)
      && !sameTarget(session.activeTarget, actualTarget)
    ) {
      return baseConfig;
    }

    let role = 'planner';
    if (session.activeTarget && sameTarget(session.activeTarget, actualTarget)) {
      role = session.activeTarget.role || 'planner';
    } else if (session.baselineTarget && !sameTarget(session.baselineTarget, actualTarget)) {
      role = session.isSubagent ? 'explicit' : 'executor';
    }

    const alreadyTraced = Boolean(session._tracedSelectionTrigger);
    session._tracedSelectionTrigger = '';
    const unchanged = Boolean(
      session.activeTarget
      && session.activeTarget.role === role
      && sameSelection(session.activeTarget, actualTarget),
    );
    recordDecision(session, {
      role,
      target: actualTarget,
      reason: session.lastDecision?.reason || (role === 'planner' ? `phase:${session.phase}` : 'execute:step'),
      action: session.lastDecision?.action || (role === 'planner' ? 'planner' : 'execute-step'),
      now,
      skipTrace: alreadyTraced || unchanged,
    });
    return baseConfig;
  }

  return {
    invalidateCapabilityCache,
    warmModelInfo,
    warmConfiguredModels,
    hasModelInfoSync,
    getModelContextWindowSync,
    resolveConcreteEffort,
    resolveStrongTarget: (session, rules, fallbackSelection) => resolveStrongTarget(session, rules, fallbackSelection),
    reconcileMainAgent,
    onEnterNativePlan,
    onExitNativePlan,
    onNewUserTurnSync,
    onStepEndSync,
    routeSubagentCreated,
    restoreBaselineOnAgent,
    decideRequest,
  };
}
