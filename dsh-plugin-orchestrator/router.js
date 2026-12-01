/**
 * Focused DSH 0.2.x routing engine:
 *   1. Native `/plan` fusion (`planMode` / `plan/mode` transitions via `agent.model.select()`)
 *   2. Step-level Adaptive Reasoning Effort (prioritized before cross-model switches to save KV cache)
 *   3. Telemetry-driven Circuit Breaker + Self-Tuning fallback & capability guards
 *   4. Native Subagent auto-routing (Explorer for read-only, Executor for edits)
 *
 * @module dsh-plugin-orchestrator/router
 */

import { randomUUID } from 'node:crypto';
import { evaluateSwitchCost } from './cache-guard.js';
import { RECOVERABLE_ERROR_CODES } from './health.js';

export const SYNTHETIC_FALLBACK_PREFIX = '[orchestrator:fallback]';

const CAPABILITY_CACHE_TTL_MS = 60_000;
const EXPLORER_PRESET_RE = /research|explore|search|read|inspect|audit|review|summar/i;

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

const SIMPLE_MESSAGE_RE = /^(继续|继续吧|开始|开始吧|执行|执行吧|好的[，,。!！]?改吧|改吧|可以[，,。!！]?继续|确认|行|好|好的|没问题|谢谢|ok|okay|continue|proceed|go ahead|do it|lgtm|yes|ship it|run\s+(?:the\s+)?tests?|re-?run\s+(?:the\s+)?tests?|npm\s+test|pnpm\s+(?:test|build|lint))[。.!！\s]*$/i;
const COMPLEX_HINT_RE = /\b(Error|Exception|Traceback|TypeError|ReferenceError|SyntaxError|FAIL|architect|design|refactor|migrate|compare|analyze|plan)\b|(设计|架构|重构|重写|迁移|调研|分析|选型|评审|方案|报错|为什么)/i;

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

/**
 * Step reasoning effort DOWN by one supported tier on the same model (for streak savings).
 * By default avoids dropping all the way to `off`/`none` mid-task unless `allowOff` is true.
 */
export function stepEffortDown(currentEffort, modelInfo, { allowOff = false } = {}) {
  const ordered = sortedEffortsAscending(modelInfo)
    .filter((id) => allowOff || (EFFORT_RANK.get(id) ?? 0) > 0);
  if (ordered.length === 0) return undefined;
  const effective = currentEffort || modelInfo?.reasoning?.defaultEffort || ordered[ordered.length - 1];
  const curRank = EFFORT_RANK.get(effective);
  if (curRank === undefined) return ordered[0];
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const id = ordered[i];
    if ((EFFORT_RANK.get(id) ?? 0) < curRank) return id;
  }
  return undefined;
}

/**
 * Lightweight check for unambiguous short confirmations/follow-ups that can run at `auto-low`.
 */
export function isShortSimpleMessage(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const chunks = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (typeof msg.content === 'string') {
      chunks.push(msg.content);
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type !== 'text') return false;
      if (typeof part.text === 'string') chunks.push(part.text);
    }
  }
  const text = chunks.join('\n').trim();
  if (!text || text.length > 40) return false;
  if (text.includes('\n') || text.includes('```') || text.includes('?') || text.includes('？')) return false;
  if (COMPLEX_HINT_RE.test(text)) return false;
  return SIMPLE_MESSAGE_RE.test(text);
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

function estimatePlanSteps(agent, rules) {
  const cap = Math.max(1, Number(rules?.maxExecuteSteps) || 10);
  const surface = typeof agent?.session?.deriveMessages === 'function'
    ? agent.session.deriveMessages()
    : (agent?.session?.messages ?? []);
  if (!Array.isArray(surface)) return Math.min(cap, 4);

  for (let i = surface.length - 1; i >= 0; i -= 1) {
    const msg = surface[i];
    if (msg?.role !== 'assistant') continue;
    let text = '';
    if (typeof msg.content === 'string') text = msg.content;
    else if (Array.isArray(msg.content)) {
      text = msg.content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
    }
    if (!text) break;
    const numbered = text.match(/^\s*(?:\d+[.)]|[-*]\s+\[[ xX]?\])\s+/gm);
    if (numbered && numbered.length >= 2) {
      return Math.min(cap, Math.max(2, numbered.length));
    }
    break;
  }
  return Math.min(cap, 4);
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
  const efforts = listSupportedEfforts(info);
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
 * Create the DSH 0.2.x pre-step router, adaptive effort controller, and circuit-breaker coordinator.
 */
export function createRouter({ state, resolveModelInfo, getRules, logger }) {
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

  function recordDecision(session, { role, target, reason, action, cacheBreakdown = null, now, skipTrace = false }) {
    session.activeTarget = {
      provider: target.provider,
      model: target.model,
      reasoningEffort: target.reasoningEffort,
      role,
    };
    session.lastDecisionReason = reason;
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

  function applyPlannerOutcome(agent, session, baseline, rules, { reason, action = 'planner', overrideEffort = undefined, cacheBreakdown = null, now, skipTrace = false }) {
    const target = makePlannerTarget(baseline, rules, overrideEffort, now);
    applySelectionToAgent(agent, session, target);
    recordDecision(session, { role: 'planner', target, reason, action, cacheBreakdown, now, skipTrace });
    session._tracedSelectionTrigger = action;
    return { role: 'planner', target, reason, action, cacheBreakdown };
  }

  /**
   * Native `/plan` entry: ensure strong Planner baseline with strong thinking effort.
   */
  function onEnterNativePlan({ agent, reason = 'native-plan:enter', now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const { session, baseline } = ensureSessionAndBaseline(agent, true);
    if (!baseline) return null;
    if (!rules.enabled || session.locked) {
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: session.locked ? 'bypass:session-locked' : 'disabled',
        action: 'bypass',
        now,
        skipTrace: !rules.enabled,
      });
    }
    state.enterNativePlan(agent.id, reason);
    const planEffort = rules.plannerReasoningEffort || 'auto-high';
    return applyPlannerOutcome(agent, session, baseline, rules, {
      reason,
      action: 'native-plan-enter',
      overrideEffort: planEffort,
      now,
    });
  }

  /**
   * Native `/plan` exit (e.g. user approved `exit_plan_mode` or ran `/plan off`):
   * run Cache Guard + Self-Tuning + Circuit Breaker to either switch to Executor or
   * stay on Planner with downgraded effort to protect warm KV cache.
   */
  function onExitNativePlan({ agent, reason = 'native-plan:approved', now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const { session, baseline } = ensureSessionAndBaseline(agent, false);
    if (!baseline) return null;

    if (!rules.enabled || session.locked) {
      session.nativePlanActive = false;
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: session.locked ? 'bypass:session-locked' : 'disabled',
        action: 'bypass',
        now,
        skipTrace: !rules.enabled,
      });
    }

    const candidates = buildCandidates('executor', rules);
    if (candidates.length === 0) {
      state.exitNativePlan(agent.id, { decision: 'stay-planner', reason: 'bypass:executor-unconfigured' });
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: 'bypass:executor-unconfigured',
        action: 'planner',
        now,
      });
    }

    const ctxInfo = inspectSessionContext(agent);
    const picked = selectHealthyCandidate(candidates, 0, { ...ctxInfo, rules, now });
    if (!picked.candidate) {
      state.exitNativePlan(agent.id, { decision: 'stay-planner', reason: picked.rejectReason });
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: picked.rejectReason,
        action: 'fallback-planner',
        now,
      });
    }

    const plannerInfo = getModelInfoSync(baseline.provider, baseline.model, now);
    const currentEffort = readAgentCurrentSelection(agent)?.reasoningEffort || baseline.reasoningEffort;
    const lowerEffort = findLowerEffort(plannerInfo, currentEffort);

    const evaluation = evaluateSwitchCost({
      contextTokens: ctxInfo.estimatedTokens,
      expectedSteps: estimatePlanSteps(agent, rules),
      requireReview: false,
      tier: picked.candidate.role,
      plannerTarget: baseline,
      executorTarget: picked.candidate,
      session,
      rules,
      health,
      plannerCapabilities: { lowerEffort },
      now,
    });

    const cbNote = picked.skippedOpenKeys.length > 0
      ? `circuit-breaker:skipped(${picked.skippedOpenKeys.join(',')});`
      : '';

    if (evaluation.decision === 'switch-executor') {
      const fullReason = `${cbNote}${evaluation.reason}`;
      state.exitNativePlan(agent.id, { decision: 'switch-executor', reason: fullReason });
      session.fallbackIndex = picked.index;
      applySelectionToAgent(agent, session, picked.candidate);
      recordDecision(session, {
        role: picked.candidate.role,
        target: picked.candidate,
        reason: fullReason,
        action: 'execute-switch',
        cacheBreakdown: evaluation.breakdown,
        now,
      });
      session._tracedSelectionTrigger = 'execute-switch';
      return {
        role: picked.candidate.role,
        target: picked.candidate,
        reason: fullReason,
        action: 'execute-switch',
        cacheBreakdown: evaluation.breakdown,
      };
    }

    const stayReason = `${cbNote}${evaluation.reason}`;
    state.exitNativePlan(agent.id, {
      decision: evaluation.decision,
      downgradedEffort: evaluation.downgradedEffort,
      reason: stayReason,
    });
    return applyPlannerOutcome(agent, session, baseline, rules, {
      reason: stayReason,
      action: evaluation.decision === 'stay-planner-low-effort' ? 'adaptive-effort-down' : 'planner',
      overrideEffort: evaluation.downgradedEffort,
      cacheBreakdown: evaluation.breakdown,
      now,
    });
  }

  /**
   * Turn entry handler (runs synchronously in `agent/inbox/claimed` or fallback `agent/pre-step`).
   */
  function onNewUserTurnSync({ agent, messages = [], nativePlanActive = false, now = Date.now() }) {
    if (!agent?.id) return null;
    const rules = getRules();
    const { session, baseline } = ensureSessionAndBaseline(agent, nativePlanActive);
    if (!baseline) return null;

    if (!rules.enabled || session.locked) {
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

    if (rules.adaptiveEffort && isShortSimpleMessage(messages)) {
      const info = getModelInfoSync(baseline.provider, baseline.model, now);
      const lowEffort = coerceReasoningEffort('auto-low', info);
      if (lowEffort) {
        return applyPlannerOutcome(agent, session, baseline, rules, {
          reason: 'adaptive:short-turn-low-effort',
          action: 'adaptive-effort-down',
          overrideEffort: lowEffort,
          now,
        });
      }
    }

    return applyPlannerOutcome(agent, session, baseline, rules, {
      reason: 'turn:planner-baseline',
      action: 'planner',
      now,
    });
  }

  /**
   * Step-end transition handler: executes BEFORE the next step's `preStep()` calls `agent.model.current()`.
   * Handles pending native `/plan` transitions, 1st-error adaptive effort bump, consecutive-error escalation,
   * execute step checkpoints, and clean-tool-streak effort downgrades.
   */
  function onStepEndSync({ agent, nextNativePlanActive = undefined, now = Date.now() }) {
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
        const execKey = session.activeTarget ? `${session.activeTarget.provider}/${session.activeTarget.model}` : '';
        if (execKey) health.recordExecutionOutcome(execKey, { reworked: true, now });
        state.escalateToPlanner(agent.id, `consecutive-tool-errors:${session.consecutiveToolErrors}`);
        logger?.warn?.(`orchestrator: session ${agent.id} hit ${session.consecutiveToolErrors} consecutive tool errors; escalating to Planner`);
        return applyPlannerOutcome(agent, session, baseline, rules, {
          reason: `escalate:consecutive-errors(${session.consecutiveToolErrors})`,
          action: 'escalate-planner',
          overrideEffort: rules.plannerReasoningEffort || 'auto-high',
          now,
        });
      }
      if (rules.adaptiveEffort && (session.phase === 'adaptive-burst' || session.phase === 'idle')) {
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
        session.effortBumpedOnError = true;
        const bumpedTarget = { provider: current.provider, model: current.model, reasoningEffort: higher };
        applySelectionToAgent(agent, session, bumpedTarget);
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
      const execKey = session.activeTarget ? `${session.activeTarget.provider}/${session.activeTarget.model}` : '';
      if (execKey) health.recordExecutionOutcome(execKey, { reworked: false, now });
      state.escalateToPlanner(agent.id, `max-execute-steps:${session.executeSteps}`);
      logger?.info?.(`orchestrator: session ${agent.id} reached ${session.executeSteps} execute steps; checkpointing on Planner`);
      return applyPlannerOutcome(agent, session, baseline, rules, {
        reason: `checkpoint:max-execute-steps(${session.executeSteps})`,
        action: 'checkpoint-planner',
        overrideEffort: rules.plannerReasoningEffort || 'auto-high',
        now,
      });
    }

    // 6. Clean tool streak on Planner -> gently step effort DOWN one tier to cut reasoning token overhead
    if (rules.adaptiveEffort && (session.phase === 'idle' || session.phase === 'escalated')
      && session.cleanToolStreak >= 2 && session.consecutiveToolErrors === 0) {
      const current = readAgentCurrentSelection(agent) || baseline;
      const info = getModelInfoSync(current.provider, current.model, now);
      const lower = stepEffortDown(current.reasoningEffort, info, { allowOff: false });
      if (lower) {
        return applyPlannerOutcome(agent, session, baseline, rules, {
          reason: `adaptive:effort-down-streak(${current.reasoningEffort || 'default'}->${lower})`,
          action: 'adaptive-effort-down',
          overrideEffort: lower,
          now,
        });
      }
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
    const explicitDifferent = Boolean(
      !rules.overrideExplicitSubagentModel
      && parent?.baselineTarget
      && !sameTarget(baseline, parent.baselineTarget),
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

    const ctxInfo = inspectSessionContext(agent);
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

    const cbNote = picked.skippedOpenKeys.length > 0
      ? `circuit-breaker:skipped(${picked.skippedOpenKeys.join(',')});`
      : '';
    const reason = `${cbNote}subagent:${picked.candidate.role}`;
    session.fallbackIndex = picked.index;
    applySelectionToAgent(agent, session, picked.candidate);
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
    const applied = applySelectionToAgent(agent, session, session.baselineTarget);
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
    const ctxInfo = inspectSessionContext(agent);
    const skipKeys = new Set(failedKey ? [failedKey] : []);
    const picked = selectHealthyCandidate(candidates, session.fallbackIndex + 1, {
      ...ctxInfo,
      rules,
      now,
      skipKeys,
    });

    if (picked.candidate) {
      session.fallbackIndex = picked.index;
      const targetLabel = `${picked.candidate.provider}/${picked.candidate.model}`;
      logger?.warn?.(
        `orchestrator: ${session.sessionId} request failed (${code || 'error'}); falling back to ${targetLabel}`,
      );
      if (hasPreStepSelect) {
        applySelectionToAgent(agent, session, picked.candidate);
      }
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
      health.recordExecutionOutcome(failedKey, { reworked: true, now });
      state.escalateToPlanner(session.sessionId, `executor-failed:${code || 'error'}`);
      logger?.warn?.(`orchestrator: all executor fallbacks exhausted for ${session.sessionId}; escalating to Planner`);
      const outcome = applyPlannerOutcome(agent, session, session.baselineTarget, rules, {
        reason: `fallback-escalate:${code || 'error'}`,
        action: 'escalate-planner',
        overrideEffort: rules.plannerReasoningEffort || 'auto-high',
        now,
      });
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
    routeSubagentCreated,
    restoreBaselineOnAgent,
    decideRequest,
    decideErrorRecovery,
  };
}
