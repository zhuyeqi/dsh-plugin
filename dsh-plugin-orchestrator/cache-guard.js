/**
 * Zero-config, self-calibrating Prompt Cache & model-switching cost evaluator.
 *
 * Compares three concrete strategies when leaving native `/plan`:
 *   1. `stay-planner`: keep Planner at its current reasoning effort
 *   2. `stay-planner-low-effort`: keep Planner (preserving warm KV cache) at lower effort
 *   3. `switch-executor`: pay Executor's cold-start input + N steps + return/TTL tax
 *
 * Automatically infers provider cache economics and adjusts dynamically based on
 * observed telemetry in `health` (cache effectiveness & Executor rework rate).
 *
 * @module dsh-plugin-orchestrator/cache-guard
 */

const DEFAULT_CACHE_TTL_MS = 300_000;
const DEFAULT_MIN_SAVINGS_RATIO = 0.18;
const MAX_SWITCHES_PER_TURN = 2;

const DEFAULT_DELTA_TOKENS = 1500;
const DEFAULT_PLANNER_OUTPUT = 1200;
const DEFAULT_EXECUTOR_OUTPUT = 700;
const LOW_EFFORT_OUTPUT_FACTOR = 0.55;
const EST_STEP_DURATION_MS = 12_000;
const SHORT_CONTEXT_THRESHOLD = 4000;

const UNIT_PRICE_PLANNER = 6;
const UNIT_PRICE_EXECUTOR = 1;
const UNIT_PRICE_EXPLORER = 0.5;

function modelKey(target) {
  if (!target?.provider || !target?.model) return '';
  return `${target.provider}/${target.model}`;
}

function inferProviderEconomics(provider = '', model = '') {
  const id = `${provider}/${model}`;
  if (/anthropic|claude/i.test(id)) {
    return { family: 'anthropic', readDisc: 0.1, writeMult: 1.25, outRatio: 5.0 };
  }
  if (/openai|\bgpt\b|\bo[134]\b/i.test(id)) {
    return { family: 'openai', readDisc: 0.25, writeMult: 1.0, outRatio: 4.0 };
  }
  return { family: 'default', readDisc: 0.1, writeMult: 1.0, outRatio: 4.0 };
}

function isWarmEntry(entry, now) {
  if (!entry) return false;
  if (entry.observedCacheSupport === false) return false;
  return (now - entry.lastUsedAt) <= DEFAULT_CACHE_TTL_MS;
}

function computeModelSequenceCost({
  contextTokens,
  steps,
  delta,
  outputTokens,
  unitPrice,
  warmPrefixTokens,
  supportsCache,
  readDisc,
  writeMult,
  outRatio,
}) {
  let inputCost = 0;
  const effectiveReadDisc = supportsCache ? readDisc : 1.0;

  const cachedStep1 = Math.min(contextTokens, warmPrefixTokens);
  const uncachedStep1 = Math.max(0, contextTokens - cachedStep1);
  inputCost += cachedStep1 * unitPrice * effectiveReadDisc;
  inputCost += uncachedStep1 * unitPrice * writeMult;

  for (let k = 2; k <= steps; k += 1) {
    const prefixLen = contextTokens + (k - 2) * delta;
    inputCost += prefixLen * unitPrice * effectiveReadDisc;
    inputCost += delta * unitPrice * writeMult;
  }

  const outputCost = steps * outputTokens * unitPrice * outRatio;
  return {
    inputCost,
    outputCost,
    coldStartTax: uncachedStep1 * unitPrice * writeMult,
    totalCost: inputCost + outputCost,
  };
}

/**
 * Evaluate whether switching to Executor after `/plan` approval is net-profitable.
 */
export function evaluateSwitchCost({
  contextTokens = 0,
  expectedSteps = 4,
  requireReview = false,
  tier = 'executor',
  plannerTarget,
  executorTarget,
  session,
  rules = {},
  health = null,
  plannerCapabilities = null,
  now = Date.now(),
}) {
  const baseBreakdown = {
    contextTokens,
    expectedSteps,
    stayCost: 0,
    stayLowEffortCost: null,
    switchCost: 0,
    coldStartTax: 0,
    returnTax: 0,
    ttlExpiryRisk: false,
    projectedSavingsPct: 0,
    pSupportsCache: true,
    eSupportsCache: true,
  };

  if (session?.isSubagent) {
    return {
      decision: 'switch-executor',
      reason: 'subagent:no-shared-cache',
      downgradedEffort: undefined,
      breakdown: baseBreakdown,
    };
  }

  if ((session?.switchesThisTurn ?? 0) >= MAX_SWITCHES_PER_TURN) {
    return {
      decision: 'stay-planner',
      reason: 'hysteresis:max-switches-per-turn',
      downgradedEffort: undefined,
      breakdown: baseBreakdown,
    };
  }

  const pKey = modelKey(plannerTarget);
  const eKey = modelKey(executorTarget);
  const sameModel = Boolean(pKey && eKey && pKey === eKey);

  const pEcon = inferProviderEconomics(plannerTarget?.provider, plannerTarget?.model);
  const eEcon = inferProviderEconomics(executorTarget?.provider, executorTarget?.model);

  const pIn = UNIT_PRICE_PLANNER;
  const eIn = sameModel
    ? UNIT_PRICE_PLANNER
    : (tier === 'explorer' ? UNIT_PRICE_EXPLORER : UNIT_PRICE_EXECUTOR);

  const pEntry = session?.modelCache?.get(pKey);
  const eEntry = session?.modelCache?.get(eKey);

  const pObservedCache = health?.getEffectiveCacheReadDiscount?.(pKey);
  const eObservedCache = health?.getEffectiveCacheReadDiscount?.(eKey);

  const pSupportsCache = pEntry?.observedCacheSupport !== false && pObservedCache !== 1.0;
  const eSupportsCache = eEntry?.observedCacheSupport !== false && eObservedCache !== 1.0;
  const pWarm = isWarmEntry(pEntry, now);
  const eWarm = isWarmEntry(eEntry, now);

  const pCachedPrefix = pWarm ? Math.min(contextTokens, pEntry.cachedPrefixTokens || 0) : 0;
  const eCachedPrefix = eWarm ? Math.min(contextTokens, eEntry.cachedPrefixTokens || 0) : 0;

  const maxStepsCap = Number.isFinite(Number(rules.maxExecuteSteps)) ? Number(rules.maxExecuteSteps) : 10;
  const steps = Math.max(1, Math.min(maxStepsCap, Math.round(expectedSteps || 4)));
  const delta = pEntry?.emaDeltaTokens ?? eEntry?.emaDeltaTokens ?? DEFAULT_DELTA_TOKENS;
  const oP = pEntry?.emaOutputTokens ?? DEFAULT_PLANNER_OUTPUT;
  const oPLow = Math.round(oP * LOW_EFFORT_OUTPUT_FACTOR);
  const oE = eEntry?.emaOutputTokens ?? DEFAULT_EXECUTOR_OUTPUT;

  const stay = computeModelSequenceCost({
    contextTokens,
    steps,
    delta,
    outputTokens: oP,
    unitPrice: pIn,
    warmPrefixTokens: pCachedPrefix,
    supportsCache: pSupportsCache,
    readDisc: pEcon.readDisc,
    writeMult: pEcon.writeMult,
    outRatio: pEcon.outRatio,
  });

  // Same-model reasoning effort downgrade keeps warm KV cache while cutting CoT output.
  // Skip for Anthropic family where thinking-budget changes can break prefix cache reuse.
  const adaptiveEnabled = rules.adaptiveEffort !== false;
  const canDowngradeEffort = Boolean(
    adaptiveEnabled
    && plannerCapabilities?.lowerEffort
    && pEcon.family !== 'anthropic',
  );
  const stayLow = canDowngradeEffort
    ? computeModelSequenceCost({
        contextTokens,
        steps,
        delta,
        outputTokens: oPLow,
        unitPrice: pIn,
        warmPrefixTokens: pCachedPrefix,
        supportsCache: pSupportsCache,
        readDisc: pEcon.readDisc,
        writeMult: pEcon.writeMult,
        outRatio: pEcon.outRatio,
      })
    : null;

  // Same model configured for Planner & Executor: never waste a cross-model transition;
  // stay on Planner and apply effort downgrade when available.
  if (sameModel) {
    const decision = stayLow ? 'stay-planner-low-effort' : 'stay-planner';
    return {
      decision,
      reason: stayLow ? 'adaptive:same-model-low-effort' : 'bypass:same-as-main-model',
      downgradedEffort: stayLow ? plannerCapabilities.lowerEffort : undefined,
      breakdown: {
        ...baseBreakdown,
        stayCost: Math.round(stay.totalCost),
        stayLowEffortCost: stayLow ? Math.round(stayLow.totalCost) : null,
        pSupportsCache,
        eSupportsCache,
      },
    };
  }

  // Self-Tuning: avoid offloading to an Executor with high observed rework rate
  if (health && typeof health.isExecutorReliable === 'function' && eKey && !health.isExecutorReliable(eKey)) {
    const decision = stayLow ? 'stay-planner-low-effort' : 'stay-planner';
    return {
      decision,
      reason: 'self-tuning:executor-high-rework',
      downgradedEffort: stayLow ? plannerCapabilities.lowerEffort : undefined,
      breakdown: {
        ...baseBreakdown,
        stayCost: Math.round(stay.totalCost),
        stayLowEffortCost: stayLow ? Math.round(stayLow.totalCost) : null,
        pSupportsCache,
        eSupportsCache,
      },
    };
  }

  const exec = computeModelSequenceCost({
    contextTokens,
    steps,
    delta,
    outputTokens: oE,
    unitPrice: eIn,
    warmPrefixTokens: eCachedPrefix,
    supportsCache: eSupportsCache,
    readDisc: eEcon.readDisc,
    writeMult: eEcon.writeMult,
    outRatio: eEcon.outRatio,
  });

  const returnProb = requireReview ? 1.0 : 0.7;
  const returnReadTax = returnProb * (steps * delta) * pIn * pEcon.writeMult;
  const estExecMs = steps * EST_STEP_DURATION_MS;
  const pElapsedAfterExec = (pEntry ? Math.max(0, now - pEntry.lastUsedAt) : 0) + estExecMs;
  const ttlExpiryRisk = pWarm && pElapsedAfterExec > DEFAULT_CACHE_TTL_MS;
  const ttlExpiryTax = ttlExpiryRisk
    ? returnProb * pCachedPrefix * pIn * Math.max(0, pEcon.writeMult - pEcon.readDisc)
    : 0;

  let reviewStepTax = 0;
  if (requireReview) {
    const pReviewPrefixCost = (!ttlExpiryRisk && pWarm)
      ? pCachedPrefix * pIn * pEcon.readDisc
      : pCachedPrefix * pIn * pEcon.writeMult;
    reviewStepTax = pReviewPrefixCost + oP * pIn * pEcon.outRatio;
  }

  const returnTax = returnReadTax + ttlExpiryTax + reviewStepTax;
  const switchCost = exec.totalCost + returnTax;

  const bestStay = (stayLow && stayLow.totalCost < stay.totalCost)
    ? { decision: 'stay-planner-low-effort', cost: stayLow.totalCost, effort: plannerCapabilities.lowerEffort }
    : { decision: 'stay-planner', cost: stay.totalCost, effort: undefined };

  const projectedSavingsPct = bestStay.cost > 0
    ? Math.round(((bestStay.cost - switchCost) / bestStay.cost) * 1000) / 10
    : 0;

  const breakdown = {
    contextTokens,
    expectedSteps: steps,
    stayCost: Math.round(stay.totalCost),
    stayLowEffortCost: stayLow ? Math.round(stayLow.totalCost) : null,
    switchCost: Math.round(switchCost),
    coldStartTax: Math.round(exec.coldStartTax),
    returnTax: Math.round(returnTax),
    ttlExpiryRisk,
    projectedSavingsPct,
    pSupportsCache,
    eSupportsCache,
  };

  if (contextTokens < SHORT_CONTEXT_THRESHOLD && eIn < pIn && !requireReview) {
    return {
      decision: 'switch-executor',
      reason: 'cache-guard:short-context-switch',
      downgradedEffort: undefined,
      breakdown,
    };
  }

  const thresholdCost = bestStay.cost * (1 - DEFAULT_MIN_SAVINGS_RATIO);
  if (switchCost <= thresholdCost) {
    const reason = !pWarm
      ? 'cache-guard:planner-cold-switch'
      : !pSupportsCache
        ? 'cache-guard:no-provider-cache-switch'
        : 'cache-guard:net-savings-switch';
    return {
      decision: 'switch-executor',
      reason,
      downgradedEffort: undefined,
      breakdown,
    };
  }

  return {
    decision: bestStay.decision,
    reason: bestStay.decision === 'stay-planner-low-effort'
      ? 'cache-guard:preserve-cache-low-effort'
      : 'cache-guard:preserve-planner-cache',
    downgradedEffort: bestStay.effort,
    breakdown,
  };
}
