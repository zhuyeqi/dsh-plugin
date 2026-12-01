/**
 * Prompt Cache & model-switching cost evaluator.
 *
 * Compares three concrete strategies before moving a main-session execution loop
 * from Planner (P) to Executor (E):
 *   1. `stay-planner`: keep P at its current reasoning effort
 *   2. `stay-planner-low-effort`: keep P (preserving warm KV cache) at lower effort
 *   3. `switch-executor`: pay E's cold-start input + N steps + return/TTL tax
 *
 * @module dsh-plugin-orchestrator/cache-guard
 */

const DEFAULT_DELTA_TOKENS = 1500;
const DEFAULT_PLANNER_OUTPUT = 1200;
const DEFAULT_EXECUTOR_OUTPUT = 700;
const LOW_EFFORT_OUTPUT_FACTOR = 0.55;
const EST_STEP_DURATION_MS = 12_000;
const SHORT_CONTEXT_THRESHOLD = 4000;

function modelKey(target) {
  if (!target?.provider || !target?.model) return '';
  return `${target.provider}/${target.model}`;
}

function isAnthropicFamily(provider = '', model = '') {
  return /anthropic|claude/i.test(`${provider}/${model}`);
}

function isWarmEntry(entry, cacheTtlMs, now) {
  if (!entry) return false;
  if (entry.observedCacheSupport === false) return false;
  return (now - entry.lastUsedAt) <= cacheTtlMs;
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

  // Step 1
  const cachedStep1 = Math.min(contextTokens, warmPrefixTokens);
  const uncachedStep1 = Math.max(0, contextTokens - cachedStep1);
  inputCost += cachedStep1 * unitPrice * effectiveReadDisc;
  inputCost += uncachedStep1 * unitPrice * writeMult;

  // Steps 2..N build on step 1's newly written prefix inside this burst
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
 * Evaluate whether switching to Executor is net-profitable after accounting for
 * cold-start cache misses, return read-back tax, and Planner TTL expiry risk.
 */
export function evaluateSwitchCost({
  contextTokens = 0,
  expectedSteps = 4,
  requireReview = false,
  tier = 'executor',
  plannerTarget,
  executorTarget,
  session,
  rules,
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

  if ((session?.switchesThisTurn ?? 0) >= rules.maxSwitchesPerTurn) {
    return {
      decision: 'stay-planner',
      reason: 'hysteresis:max-switches-per-turn',
      downgradedEffort: undefined,
      breakdown: baseBreakdown,
    };
  }

  const pIn = rules.costRatioPlanner;
  const eIn = tier === 'explorer' ? rules.costRatioExplorer : rules.costRatioExecutor;
  const readDisc = rules.cacheReadDiscount;
  // Auto-adapt Anthropic explicit cache-write surcharge (1.25x) and 5:1 output ratio when user kept generic defaults.
  const pIsAnthropic = isAnthropicFamily(plannerTarget?.provider, plannerTarget?.model);
  const eIsAnthropic = isAnthropicFamily(executorTarget?.provider, executorTarget?.model);
  const pWriteMult = (rules.cacheWriteMultiplier === 1.0 && pIsAnthropic) ? 1.25 : rules.cacheWriteMultiplier;
  const eWriteMult = (rules.cacheWriteMultiplier === 1.0 && eIsAnthropic) ? 1.25 : rules.cacheWriteMultiplier;
  const pOutRatio = (rules.outputInputRatio === 4.0 && pIsAnthropic) ? 5.0 : rules.outputInputRatio;
  const eOutRatio = (rules.outputInputRatio === 4.0 && eIsAnthropic) ? 5.0 : rules.outputInputRatio;

  const pEntry = session?.modelCache?.get(modelKey(plannerTarget));
  const eEntry = session?.modelCache?.get(modelKey(executorTarget));

  const pSupportsCache = pEntry?.observedCacheSupport !== false;
  const eSupportsCache = eEntry?.observedCacheSupport !== false;
  const pWarm = isWarmEntry(pEntry, rules.cacheTtlMs, now);
  const eWarm = isWarmEntry(eEntry, rules.cacheTtlMs, now);

  const pCachedPrefix = pWarm ? Math.min(contextTokens, pEntry.cachedPrefixTokens || 0) : 0;
  const eCachedPrefix = eWarm ? Math.min(contextTokens, eEntry.cachedPrefixTokens || 0) : 0;

  const steps = Math.max(1, Math.min(rules.maxExecuteSteps, Math.round(expectedSteps || 4)));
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
    readDisc,
    writeMult: pWriteMult,
    outRatio: pOutRatio,
  });

  // Same-model reasoning effort downgrade (keep warm KV cache, trim CoT output).
  // Skip for Anthropic family where thinking-budget shifts can invalidate prefix cache.
  const canDowngradeEffort = Boolean(
    rules.allowSameModelEffortDowngrade
    && plannerCapabilities?.lowerEffort
    && !pIsAnthropic,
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
        readDisc,
        writeMult: pWriteMult,
        outRatio: pOutRatio,
      })
    : null;

  const exec = computeModelSequenceCost({
    contextTokens,
    steps,
    delta,
    outputTokens: oE,
    unitPrice: eIn,
    warmPrefixTokens: eCachedPrefix,
    supportsCache: eSupportsCache,
    readDisc,
    writeMult: eWriteMult,
    outRatio: eOutRatio,
  });

  // Return tax: incremental tokens written by E must be read cold by P on return,
  // plus P's TTL expiry penalty if E takes long enough to expire P's warm prefix.
  const returnProb = requireReview ? 1.0 : 0.7;
  const returnReadTax = returnProb * (steps * delta) * pIn * pWriteMult;
  const estExecMs = steps * EST_STEP_DURATION_MS;
  const pElapsedAfterExec = (pEntry ? Math.max(0, now - pEntry.lastUsedAt) : 0) + estExecMs;
  const ttlExpiryRisk = pWarm && pElapsedAfterExec > rules.cacheTtlMs;
  const ttlExpiryTax = ttlExpiryRisk
    ? returnProb * pCachedPrefix * pIn * Math.max(0, pWriteMult - readDisc)
    : 0;

  let reviewStepTax = 0;
  if (requireReview) {
    const pReviewPrefixCost = (!ttlExpiryRisk && pWarm)
      ? pCachedPrefix * pIn * readDisc
      : pCachedPrefix * pIn * pWriteMult;
    reviewStepTax = pReviewPrefixCost + oP * pIn * pOutRatio;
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

  // Very short context has negligible cold-start cost: switch whenever Executor is cheaper.
  if (contextTokens < SHORT_CONTEXT_THRESHOLD && eIn < pIn && !requireReview) {
    return {
      decision: 'switch-executor',
      reason: 'cache-guard:short-context-switch',
      downgradedEffort: undefined,
      breakdown,
    };
  }

  const thresholdCost = bestStay.cost * (1 - rules.minSwitchSavingsRatio);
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
