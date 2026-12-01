/**
 * Core routing engine: maps session state, subagent presets, model capabilities,
 * prompt-cache economics, and failure fallbacks onto DSH `agent.model.select()`
 * (DSH 0.2.x pre-step selection) with legacy `LlmCallConfig` fallback.
 *
 * @module dsh-plugin-orchestrator/router
 */

import { randomUUID } from 'node:crypto';
import { evaluateSwitchCost } from './cache-guard.js';

export const SYNTHETIC_FALLBACK_PREFIX = '[orchestrator:fallback]';

const CAPABILITY_CACHE_TTL_MS = 60_000;
const EXPLORER_PRESET_RE = /research|explore|search|read|inspect|audit|review|summar/i;
const RECOVERABLE_ERROR_CODES = new Set([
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

const LOWER_EFFORT_ORDER = ['off', 'none', 'minimal', 'low', 'medium'];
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
 * Preserves extra slashes inside model names (e.g. OpenRouter `'openrouter/deepseek/deepseek-chat'`).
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

/**
 * Sanitize a requested `reasoningEffort` against DSH `ModelInfo.reasoning`.
 *
 * DSH's `dsh-llm` throws `UNSUPPORTED_REASONING_EFFORT` if a caller passes an effort
 * to a model without reasoning support, or an effort id absent from `info.reasoning.efforts`.
 * This coerces unsupported values to the nearest supported effort (or `undefined` when
 * reasoning is unsupported) so cross-provider switching never crashes.
 */
export function coerceReasoningEffort(requested, modelInfo) {
  const clean = typeof requested === 'string' ? requested.trim() : '';
  if (!clean) return undefined;

  if (clean.startsWith('auto-')) {
    if (!modelInfo || typeof modelInfo !== 'object' || !modelInfo.reasoning) return undefined;
    const efforts = Array.isArray(modelInfo.reasoning.efforts)
      ? modelInfo.reasoning.efforts.map((e) => (typeof e === 'string' ? e : e?.id)).filter(Boolean)
      : [];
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

  if (!modelInfo.reasoning) {
    return undefined;
  }

  const efforts = Array.isArray(modelInfo.reasoning.efforts)
    ? modelInfo.reasoning.efforts.map((e) => (typeof e === 'string' ? e : e?.id)).filter(Boolean)
    : [];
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

/** Classify whether a native subagent should use `explorer` or `executor`. */
export function classifySubagentRole(agent) {
  const preset = agent?.session?.header?.agentPreset ?? agent?.options?.agentPreset ?? '';
  return EXPLORER_PRESET_RE.test(String(preset)) ? 'explorer' : 'executor';
}

/**
 * Build the ordered candidate list for a target role (`executor` or `explorer`).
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

/** Estimate token count and detect image parts across the session transcript. */
export function inspectSessionContext(agent) {
  let chars = 0;
  let hasImage = false;
  const surface = typeof agent?.session?.deriveMessages === 'function'
    ? agent.session.deriveMessages()
    : (agent?.session?.messages ?? []);

  if (Array.isArray(surface)) {
    for (const msg of surface) {
      if (!msg || typeof msg !== 'object') continue;
      if (typeof msg.content === 'string') {
        chars += msg.content.length;
        continue;
      }
      if (!Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          chars += part.text.length;
        } else if (part.type === 'tool_use' || part.type === 'tool-call' || part.type === 'tool_result') {
          chars += JSON.stringify(part).length;
        } else if (part.type === 'image' || part.type === 'image_url' || part.type === 'inline_data') {
          hasImage = true;
          chars += 1200;
        }
      }
    }
  }

  return {
    estimatedTokens: Math.max(500, Math.ceil(chars / 3.2)),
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

function findLowerEffort(info, currentEffort) {
  const efforts = Array.isArray(info?.reasoning?.efforts)
    ? info.reasoning.efforts.map((e) => (typeof e === 'string' ? e : e?.id)).filter(Boolean)
    : [];
  if (efforts.length === 0) return undefined;

  const curRank = EFFORT_RANK.get(currentEffort) ?? EFFORT_RANK.get(info?.reasoning?.defaultEffort) ?? 4;
  for (const candidate of LOWER_EFFORT_ORDER) {
    if (!efforts.includes(candidate)) continue;
    const rank = EFFORT_RANK.get(candidate);
    if (rank !== undefined && rank < curRank) return candidate;
  }
  return undefined;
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
 * Create the request & error-recovery router bound to shared state and model metadata lookup.
 */
export function createRouter({ state, resolveModelInfo, getRules, logger }) {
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

  function pickCapableCandidateSync(candidates, startIndex, ctxInfo, now) {
    for (let idx = startIndex; idx < candidates.length; idx += 1) {
      const candidate = candidates[idx];
      const info = getModelInfoSync(candidate.provider, candidate.model, now);
      if (ctxInfo.hasImage && Array.isArray(info?.inputModalities) && !info.inputModalities.includes('image')) {
        continue;
      }
      const win = info?.context?.contextWindow;
      if (typeof win === 'number' && win > 0 && ctxInfo.estimatedTokens > win * 0.85) {
        continue;
      }
      const effort = coerceReasoningEffort(candidate.reasoningEffort, info);
      return {
        candidate: {
          ...candidate,
          ...(effort ? { reasoningEffort: effort } : { reasoningEffort: undefined }),
        },
        index: idx,
        rejectReason: null,
      };
    }
    const first = candidates[startIndex];
    const firstInfo = first ? getModelInfoSync(first.provider, first.model, now) : null;
    let rejectReason = 'capability:unavailable';
    if (ctxInfo.hasImage && Array.isArray(firstInfo?.inputModalities) && !firstInfo.inputModalities.includes('image')) {
      rejectReason = 'capability:image-unsupported';
    } else if (typeof firstInfo?.context?.contextWindow === 'number' && ctxInfo.estimatedTokens > firstInfo.context.contextWindow * 0.85) {
      rejectReason = 'capability:context-window';
    }
    return { candidate: null, index: startIndex, rejectReason };
  }

  function recordDecision(session, { role, target, reason, action, cacheBreakdown = null, now, skipTrace = false }) {
    session.activeTarget = {
      provider: target.provider,
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      role,
    };
    session.lastDecision = { role, target: `${target.provider}/${target.model}`, reason, action, cacheBreakdown };
    if (!skipTrace) {
      state.pushTrace({
        ts: now,
        sessionId: session.sessionId,
        isSubagent: session.isSubagent,
        role,
        target: `${target.provider}/${target.model}`,
        reason,
        action,
        cacheBreakdown,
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

  function evaluateRouteSync({ agent, session, baseline, rules, now, consumeStep = false }) {
    const plannerOutcome = (reason, overrideEffort = undefined, cacheBreakdown = null) => {
      const target = makePlannerTarget(baseline, rules, overrideEffort, now);
      return {
        role: 'planner',
        target,
        reason,
        action: overrideEffort ? 'stay-planner-low-effort' : 'planner',
        cacheBreakdown,
      };
    };

    if (!rules.enabled) {
      return {
        role: 'planner',
        target: toSelectionObject(baseline),
        reason: 'disabled',
        action: 'bypass',
        cacheBreakdown: null,
        skipTrace: true,
      };
    }
    if (session.locked) {
      return plannerOutcome('bypass:session-locked');
    }
    if (!rules.executorProvider || !rules.executorModel) {
      return plannerOutcome('bypass:executor-unconfigured');
    }

    if (session.isSubagent) {
      if (!rules.routeSubagents) {
        return plannerOutcome('subagent:routing-disabled');
      }
      const parent = session.parentSession ? state.getSession(session.parentSession) : null;
      const explicitDifferent = Boolean(
        !rules.overrideExplicitSubagentModel
        && parent?.baselineTarget
        && !sameTarget(baseline, parent.baselineTarget),
      );
      if (explicitDifferent) {
        return plannerOutcome('subagent:preserve-explicit-model');
      }

      const role = classifySubagentRole(agent);
      const candidates = buildCandidates(role, rules);
      if (candidates.length === 0) {
        return plannerOutcome('bypass:unconfigured');
      }
      const ctxInfo = inspectSessionContext(agent);
      const picked = pickCapableCandidateSync(candidates, 0, ctxInfo, now);
      if (!picked.candidate) {
        return plannerOutcome(picked.rejectReason);
      }
      if (sameTarget(picked.candidate, baseline)) {
        return plannerOutcome('bypass:same-as-main-model');
      }
      return {
        role: picked.candidate.role,
        target: picked.candidate,
        reason: `subagent:${picked.candidate.role}`,
        action: 'subagent-route',
        cacheBreakdown: null,
      };
    }

    if (session.phase === 'plan' || session.phase === 'plan-review') {
      if (session.phase === 'plan' && session.planApprovedForBurst) {
        if (session.executeSteps >= rules.maxExecuteSteps) {
          state.escalateToPlanner(session.sessionId, `max-execute-steps:${session.executeSteps}`);
          logger?.info?.(`orchestrator: session ${session.sessionId} burst reached ${session.executeSteps} steps; escalating to Planner checkpoint`);
          return plannerOutcome('checkpoint:max-execute-steps');
        }
        if (consumeStep) session.executeSteps += 1;
      }
      session.lastTurnEndedIn = 'plan';
      return plannerOutcome(
        session.turnDowngradedEffort ? 'cache-guard:preserve-cache-low-effort' : `phase:${session.phase}`,
        session.phase === 'plan' ? session.turnDowngradedEffort : undefined,
      );
    }

    // Execute phase: check step checkpoint cap first
    if (session.executeSteps >= rules.maxExecuteSteps) {
      state.escalateToPlanner(session.sessionId, `max-execute-steps:${session.executeSteps}`);
      logger?.info?.(`orchestrator: session ${session.sessionId} reached ${session.executeSteps} execute steps; escalating to Planner checkpoint`);
      return plannerOutcome('checkpoint:max-execute-steps');
    }

    const candidates = buildCandidates(session.preferredTier, rules);
    const startIdx = Math.min(session.fallbackIndex, Math.max(0, candidates.length - 1));
    if (candidates.length === 0) {
      return plannerOutcome('bypass:no-candidates');
    }

    const ctxInfo = inspectSessionContext(agent);
    const picked = pickCapableCandidateSync(candidates, startIdx, ctxInfo, now);
    if (!picked.candidate) {
      state.escalateToPlanner(session.sessionId, picked.rejectReason, { nextPhase: 'plan' });
      return plannerOutcome(picked.rejectReason);
    }

    if (sameTarget(picked.candidate, baseline)) {
      return plannerOutcome('bypass:same-as-main-model');
    }

    // Prompt Cache & Switching Cost Guard (evaluated on entry to Execute burst)
    if (session.cacheCheckPending) {
      session.cacheCheckPending = false;
      const plannerInfo = getModelInfoSync(baseline.provider, baseline.model, now);
      const lowerEffort = findLowerEffort(plannerInfo, baseline.reasoningEffort);
      const evaluation = evaluateSwitchCost({
        contextTokens: ctxInfo.estimatedTokens,
        expectedSteps: session.expectedSteps,
        requireReview: session.requireReview,
        tier: picked.candidate.role,
        plannerTarget: baseline,
        executorTarget: picked.candidate,
        session,
        rules,
        plannerCapabilities: { lowerEffort },
        now,
      });

      if (evaluation.decision === 'stay-planner-low-effort') {
        session.phase = 'plan';
        session.planApprovedForBurst = true;
        session.turnDowngradedEffort = evaluation.downgradedEffort;
        session.lastTurnEndedIn = 'plan';
        return plannerOutcome(evaluation.reason, evaluation.downgradedEffort, evaluation.breakdown);
      }
      if (evaluation.decision === 'stay-planner') {
        session.phase = 'plan';
        session.planApprovedForBurst = true;
        session.lastTurnEndedIn = 'plan';
        return plannerOutcome(evaluation.reason, undefined, evaluation.breakdown);
      }

      session.switchesThisTurn += 1;
      if (consumeStep) session.executeSteps += 1;
      session.lastTurnEndedIn = 'execute';
      return {
        role: picked.candidate.role,
        target: picked.candidate,
        reason: evaluation.reason,
        action: 'execute-switch',
        cacheBreakdown: evaluation.breakdown,
      };
    }

    if (consumeStep) session.executeSteps += 1;
    session.lastTurnEndedIn = 'execute';
    return {
      role: picked.candidate.role,
      target: picked.candidate,
      reason: session.triageContinued ? 'execute:triage-continue' : 'execute:step',
      action: 'execute-step',
      cacheBreakdown: null,
    };
  }

  /**
   * Synchronously select the next step's model on `agent.model` BEFORE DSH `preStep()`
   * freezes `agent.model.current()`. Safe to invoke inside `agent/inbox/claimed`,
   * `session/event`, `agent/turn-stopping`, and `agent/request-error`.
   */
  function prepareNextStepSelectionSync({ agent, trigger = 'pre-step', now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const header = agent?.session?.header ?? {};
    const session = state.getOrCreateSession(agent.id, {
      origin: header.origin,
      parentSession: header.parentSession,
      agentPreset: header.agentPreset ?? agent?.options?.agentPreset,
    });

    const current = readAgentCurrentSelection(agent);
    if (!session.baselineTarget && current) {
      session.baselineTarget = { ...current };
    }
    const baseline = session.baselineTarget || current;
    if (!baseline) return null;

    const outcome = evaluateRouteSync({
      agent,
      session,
      baseline,
      rules,
      now,
      consumeStep: false,
    });

    applySelectionToAgent(agent, session, outcome.target);
    if (!outcome.skipTrace) {
      recordDecision(session, {
        role: outcome.role,
        target: outcome.target,
        reason: outcome.reason,
        action: outcome.action,
        cacheBreakdown: outcome.cacheBreakdown,
        now,
      });
      session._tracedSelectionTrigger = trigger;
    } else {
      session.activeTarget = {
        provider: outcome.target.provider,
        model: outcome.target.model,
        reasoningEffort: outcome.target.reasoningEffort,
        role: outcome.role,
      };
    }
    return outcome;
  }

  /**
   * Async variant that warms model capability / reasoning metadata before selecting
   * on `agent.model`. Used in `agent/created`, `orchestrator_handoff_to_executor`,
   * and `orchestrator_escalate_to_planner`.
   */
  async function prepareNextStepSelection({ agent, trigger = 'async', now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const header = agent?.session?.header ?? {};
    const session = state.getOrCreateSession(agent.id, {
      origin: header.origin,
      parentSession: header.parentSession,
      agentPreset: header.agentPreset ?? agent?.options?.agentPreset,
    });

    const current = readAgentCurrentSelection(agent);
    if (!session.baselineTarget && current) {
      session.baselineTarget = { ...current };
    }
    const baseline = session.baselineTarget || current;
    if (!baseline) return null;

    const warmTargets = [[baseline.provider, baseline.model]];
    const roleForCandidates = session.isSubagent
      ? classifySubagentRole(agent)
      : session.preferredTier;
    for (const c of buildCandidates(roleForCandidates, rules)) {
      warmTargets.push([c.provider, c.model]);
    }
    await Promise.all(warmTargets.map(([p, m]) => warmModelInfo(p, m, now)));

    return prepareNextStepSelectionSync({ agent, trigger, now });
  }

  /** Immediately restore an agent back to its Planner baseline (e.g. on lock or disable). */
  function restoreBaselineOnAgent(agent) {
    if (!agent?.id) return false;
    const session = state.getSession(agent.id);
    if (!session?.baselineTarget) return false;
    const applied = applySelectionToAgent(agent, session, session.baselineTarget);
    session.activeTarget = {
      ...session.baselineTarget,
      role: 'planner',
    };
    return applied;
  }

  /**
   * Handle `agent/request`.
   *
   * On DSH 0.2.x (where `agent.model.select` exists), DSH strictly forbids changing
   * `provider`, `model`, or `reasoningEffort` inside `agent/request` after step
   * preparation fixed `selection`. In that mode we NEVER mutate those fields — we
   * observe the fixed `baseConfig`, update step/trace state, and return `baseConfig`.
   *
   * On legacy runtimes without `agent.model.select`, we compute and return the
   * routed `LlmCallConfig` directly.
   */
  async function decideRequest({ agent, turn, step, baseConfig, now = Date.now() }) {
    const rules = getRules();
    const header = agent?.session?.header ?? {};
    const session = state.getOrCreateSession(agent.id, {
      origin: header.origin,
      parentSession: header.parentSession,
      agentPreset: header.agentPreset ?? agent?.options?.agentPreset,
    });

    if (!session.baselineTarget && baseConfig?.provider && baseConfig?.model) {
      session.baselineTarget = toSelectionObject(baseConfig);
    }

    const stepKey = `${turn}:${step}`;
    const isNewStep = session.lastStepKey !== stepKey;
    if (isNewStep) {
      session.lastStepKey = stepKey;
      session.stepRetryCount = 0;
    }

    if (!rules.enabled) {
      return baseConfig;
    }

    // Modern DSH 0.2.x path: model selection was already fixed before preStep().
    // Never mutate provider/model/reasoningEffort here — observe and return baseConfig verbatim.
    if (typeof agent?.model?.select === 'function') {
      const actualTarget = toSelectionObject(baseConfig) || session.activeTarget || session.baselineTarget;
      let role = 'planner';
      if (session.activeTarget && sameTarget(session.activeTarget, actualTarget)) {
        role = session.activeTarget.role || 'planner';
      } else if (session.baselineTarget && !sameTarget(session.baselineTarget, actualTarget)) {
        role = session.isSubagent ? classifySubagentRole(agent) : (session.preferredTier || 'executor');
      }

      if (isNewStep && !session.isSubagent) {
        if ((session.phase === 'execute' && role !== 'planner') || (session.phase === 'plan' && session.planApprovedForBurst)) {
          session.executeSteps += 1;
          session.lastTurnEndedIn = session.phase === 'execute' ? 'execute' : 'plan';
        } else {
          session.lastTurnEndedIn = 'plan';
        }
      }

      const alreadyTraced = Boolean(session._tracedSelectionTrigger);
      session._tracedSelectionTrigger = '';
      if (actualTarget) {
        recordDecision(session, {
          role,
          target: actualTarget,
          reason: session.lastDecision?.reason || (role === 'planner' ? `phase:${session.phase}` : 'execute:step'),
          action: session.lastDecision?.action || (role === 'planner' ? 'planner' : 'execute-step'),
          cacheBreakdown: session.lastDecision?.cacheBreakdown ?? null,
          now,
          skipTrace: alreadyTraced,
        });
      }
      return baseConfig;
    }

    // Legacy runtime path (no agent.model.select): warm metadata & return routed config.
    const baseline = session.baselineTarget || toSelectionObject(baseConfig);
    const warmTargets = [[baseline.provider, baseline.model]];
    const roleForCandidates = session.isSubagent ? classifySubagentRole(agent) : session.preferredTier;
    for (const c of buildCandidates(roleForCandidates, rules)) {
      warmTargets.push([c.provider, c.model]);
    }
    await Promise.all(warmTargets.map(([p, m]) => warmModelInfo(p, m, now)));

    const outcome = evaluateRouteSync({
      agent,
      session,
      baseline,
      rules,
      now,
      consumeStep: true,
    });
    if (!outcome.skipTrace) {
      recordDecision(session, {
        role: outcome.role,
        target: outcome.target,
        reason: outcome.reason,
        action: outcome.action,
        cacheBreakdown: outcome.cacheBreakdown,
        now,
      });
    }
    return buildConfig(baseConfig, outcome.target);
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

  function decideErrorRecovery({ agent, turn, step, failure, now = Date.now() }) {
    const rules = getRules();
    if (!rules.enabled) return undefined;

    const session = state.getSession(agent?.id);
    if (!session || session.locked) return undefined;

    const activeRole = session.activeTarget?.role;
    if (!activeRole || activeRole === 'planner') return undefined;

    const code = typeof failure?.code === 'string' ? failure.code : '';
    if (code && !RECOVERABLE_ERROR_CODES.has(code)) return undefined;

    const stepKey = `${turn}:${step}`;
    if (session.lastStepKey !== stepKey) {
      session.lastStepKey = stepKey;
      session.stepRetryCount = 0;
    }

    const candidates = buildCandidates(session.isSubagent ? classifySubagentRole(agent) : session.preferredTier, rules);
    const attemptCap = candidates.length + 1;
    if ((session.fallbackAttemptsThisTurn || 0) >= attemptCap || session.stepRetryCount >= attemptCap) {
      return undefined;
    }
    session.stepRetryCount += 1;
    session.fallbackAttemptsThisTurn = (session.fallbackAttemptsThisTurn || 0) + 1;

    const hasPreStepSelect = typeof agent?.model?.select === 'function';
    const nextFallback = session.fallbackIndex + 1;
    if (nextFallback < candidates.length) {
      session.fallbackIndex = nextFallback;
      const nextTarget = candidates[nextFallback];
      logger?.warn?.(
        `orchestrator: ${session.sessionId} request failed (${code || 'error'}); falling back to ${nextTarget.provider}/${nextTarget.model}`,
      );
      state.pushTrace({
        ts: now,
        sessionId: session.sessionId,
        isSubagent: session.isSubagent,
        role: nextTarget.role,
        target: `${nextTarget.provider}/${nextTarget.model}`,
        reason: `fallback:${code || 'error'}`,
        action: 'fallback-retry',
      });
      if (hasPreStepSelect) {
        const outcome = prepareNextStepSelectionSync({ agent, trigger: 'fallback', now });
        const targetLabel = outcome?.target
          ? `${outcome.target.provider}/${outcome.target.model}`
          : `${nextTarget.provider}/${nextTarget.model}`;
        // DSH 0.2.x `{ kind: 'retry' }` reuses the frozen step selection; cancel the aborted
        // turn cleanly and queue a synthetic followup so the next turn picks up the fallback model.
        triggerModernFallbackTurn(agent, code, targetLabel);
        return undefined;
      }
      return { kind: 'retry' };
    }

    if (!session.isSubagent) {
      state.escalateToPlanner(session.sessionId, `executor-failed:${code || 'error'}`, { nextPhase: 'plan' });
      logger?.warn?.(`orchestrator: all executor fallbacks exhausted for ${session.sessionId}; escalating to Planner`);
      if (hasPreStepSelect) {
        const outcome = prepareNextStepSelectionSync({ agent, trigger: 'fallback-escalate', now });
        const targetLabel = outcome?.target
          ? `${outcome.target.provider}/${outcome.target.model}`
          : 'Planner';
        triggerModernFallbackTurn(agent, code, targetLabel);
        return undefined;
      }
      return { kind: 'retry' };
    }

    session.locked = true;
    if (hasPreStepSelect) {
      restoreBaselineOnAgent(agent);
      return undefined;
    }
    return { kind: 'retry' };
  }

  return {
    invalidateCapabilityCache,
    warmModelInfo,
    warmConfiguredModels,
    prepareNextStepSelection,
    prepareNextStepSelectionSync,
    restoreBaselineOnAgent,
    decideRequest,
    decideErrorRecovery,
  };
}
