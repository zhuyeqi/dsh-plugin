/**
 * Prompt-guided 3-tier native subagent selection & senior advisor escalation (Amp Oracle pattern).
 *
 * - Guides the main agent to choose the right subagent tier (`Explorer` / `Executor` / `Strong`)
 *   via native `subagent` explicit `provider`/`model`/`reasoning_effort` parameters, filtered by
 *   the Session's durable `subagent/model-selection-policy` (no policy means the parent route only).
 * - During Execute phase, guides the Executor to escalate blockers and repeated failures to a
 *   Strong native `subagent` in an isolated context window, with a consecutive-error nudge.
 *
 * @module dsh-plugin-orchestrator/advise
 */

import { randomUUID } from 'node:crypto';
import { resolveStrongTarget } from './router.js';
import { isSupportedMainPreset } from './state.js';

/** Delegation tool names DSH ships (`toolName` of `@deepseek-ai/dsh-tool-subagent`). */
const SUBAGENT_TOOL_NAMES = ['subagent', 'subagent_fork'];
const SUBAGENT_TOOL_SET = new Set(SUBAGENT_TOOL_NAMES);

const HUMAN_DECISION_RESULT_CODES = new Set([
  'APPROVAL_REJECTED',
  'APPROVAL_CANCELLED',
  'APPROVAL_UNAVAILABLE',
  'SANDBOX_ESCALATION_REJECTED',
  'SANDBOX_ESCALATION_CANCELLED',
  'SANDBOX_ESCALATION_UNAVAILABLE',
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
  'TOOL_ABORTED',
  'TOOL_ABORTED_BEFORE_DISPATCH',
  'FS_SANDBOX_DENIED',
  // A human who dismissed or ignored a question, declined an app/capability grant, or denied a mod.
  'ASK_CANCELLED',
  'ASK_TIMED_OUT',
  'MOD_DENIED',
  'APP_ACCESS_DENIED',
  'MOUSE_CONTROL_DENIED',
]);

export function isHumanDecisionResult(data) {
  const error = data?.error;
  if (!error || typeof error !== 'object') return false;
  if (error.name === 'ApprovalError' || error.name === 'AbortError') return true;
  if (typeof error.code === 'string' && HUMAN_DECISION_RESULT_CODES.has(error.code)) return true;
  const nested = error.info;
  if (nested && typeof nested === 'object') {
    if (nested.name === 'ApprovalError' || nested.name === 'AbortError') return true;
    if (typeof nested.code === 'string' && HUMAN_DECISION_RESULT_CODES.has(nested.code)) return true;
  }
  return false;
}

export function isToolResultError(data) {
  if (!data || typeof data !== 'object') return false;
  if (isHumanDecisionResult(data)) return false;
  if (data.error || data.isError || data.message?.isError) return true;
  const block = Array.isArray(data.message?.content) ? data.message.content[0] : null;
  return Boolean(block?.isError);
}

function formatRouteArgs(target) {
  const parts = [`\`provider: "${target.provider}"\``, `\`model: "${target.model}"\``];
  if (target.reasoningEffort) {
    parts.push(`\`reasoning_effort: "${target.reasoningEffort}"\``);
  }
  return parts.join(', ');
}

function formatSubagentTarget(subagent, strong) {
  const toolRef = subagent.viaPtc ? `\`${subagent.tool}\` (via \`run_code\`)` : `\`${subagent.tool}\``;
  if (subagent.supportsExplicitModel && strong?.provider && strong?.model) {
    return `${toolRef} with ${formatRouteArgs(strong)}`;
  }
  return toolRef;
}

function isSameModelRoute(a, b) {
  return Boolean(a && b && a.provider === b.provider && a.model === b.model);
}

function isSameSelection(a, b) {
  return isSameModelRoute(a, b) && (a.reasoningEffort || '') === (b.reasoningEffort || '');
}

/**
 * Whether DSH would accept this route for an explicit child selection.
 *
 * `@deepseek-ai/dsh-tool-subagent` authorizes an explicit route against the Session's durable
 * `subagent/model-selection-policy`. Without that event the policy is absent and explicit
 * selection is limited to the parent's own route (`assertAllowedModelSelection`), so there is no
 * "allow everything" answer: an unknown policy must stay restrictive.
 */
function isRouteAllowed(target, allowedRoutes, currentRoute) {
  if (!target?.provider || !target?.model) return false;
  if (Array.isArray(allowedRoutes)) {
    return allowedRoutes.some((r) => r?.provider === target.provider && r?.model === target.model);
  }
  return isSameModelRoute(target, currentRoute);
}

/**
 * Build prompt guidance telling the main agent which configured subagent tier to pick per subtask.
 *
 * @param {object} options
 * @param {{ tool: string, supportsExplicitModel: boolean, viaPtc?: boolean }} options.subagent
 * @param {{ explorer?: object | null, executor?: object | null, strong?: object | null }} options.tiers
 * @param {{ provider: string, model: string, reasoningEffort?: string } | null} options.currentRoute
 */
export function buildSubagentRoutingGuidanceText({ subagent, tiers, currentRoute }) {
  const toolRef = subagent.viaPtc ? `\`${subagent.tool}\` (via \`run_code\`)` : `\`${subagent.tool}\``;
  const lines = [
    '[Orchestrator · Subagent Model Selection]',
    `When delegating via ${toolRef}, pick the model tier that best fits the subtask:`,
  ];

  const describeTier = (label, target) => {
    if (!target) return null;
    if (isSameSelection(target, currentRoute)) {
      return `- **${label}**: omit \`provider\`/\`model\` to inherit your current model (${target.provider}/${target.model}).`;
    }
    return `- **${label}**: pass ${formatRouteArgs(target)}.`;
  };

  const explorerLine = describeTier('Explorer (fast read-only search / file lookup / summarization)', tiers.explorer);
  const executorLine = describeTier('Executor (general implementation / scoped edits / running tests)', tiers.executor);
  const strongLine = describeTier('Strong (architecture trade-offs / deep code review / security audit / hard debugging)', tiers.strong);

  for (const line of [explorerLine, executorLine, strongLine]) {
    if (line) lines.push(line);
  }
  lines.push('Omit `provider`/`model` by default when the current model is already appropriate.');
  return lines.join('\n');
}

/**
 * @param {object} options
 * @param {string} options.strongLabel
 * @param {{ provider: string, model: string, reasoningEffort?: string } | null} options.strong
 * @param {{ tool: string, supportsExplicitModel: boolean, viaPtc?: boolean }} options.subagent
 */
export function buildAdviseGuidanceText({ strongLabel, strong, subagent }) {
  const target = formatSubagentTarget(subagent, strong);
  return [
    '[Orchestrator · Senior Advisor Escalation]',
    `You are running as a fast Executor paired with a senior advisor model (${strongLabel || 'strong baseline'}) available via ${target}.`,
    '',
    'When to escalate (use selectively):',
    '1. **Proceed Directly by Default**: For straightforward edits or when following an approved `/plan` without surprises, execute directly without escalating.',
    `2. **Escalate via ${subagent.tool} When Truly Blocked**: When you hit an unsolvable blocker, contradictory symptoms, high-risk architectural trade-off, or repeated failures, dispatch ${target} instead of guessing blindly.`,
    '3. **Send a Concise Brief, Not Raw History**: Pass only the specific question/blocker, what you already tried, observed error messages, and relevant file paths. Let the subagent inspect files independently in its own context window.',
    '4. **Act on the Guidance**: Once the subagent returns its diagnosis and plan, execute the concrete changes and verify the result.',
  ].join('\n');
}

/**
 * Create the subagent routing guidance & advisor escalation controller:
 * prompt section renderer + `tools/post-execute` consecutive-error reminder.
 *
 * @param {object} options
 * @param {(agent: object) => Array<{ provider: string, model: string }> | undefined} [options.getSubagentAllowedRoutes]
 *   Exact routes the Session's durable `subagent/model-selection-policy` authorizes. `undefined`
 *   means no policy is recorded, so only the parent route may be selected explicitly.
 */
export function createAdviseController({
  state,
  getRules,
  getTools = undefined,
  getSubagents = undefined,
  getSubagentAllowedRoutes = undefined,
  resolveConcreteEffort = undefined,
}) {
  /**
   * Routes this Session may name explicitly for a child.
   * An array is the exact allowlist DSH enforces; `undefined` means no policy is recorded, which
   * restricts explicit selection to the parent route.
   */
  function readAllowedRoutes(agent) {
    if (typeof getSubagentAllowedRoutes !== 'function') return undefined;
    try {
      const routes = getSubagentAllowedRoutes(agent);
      return Array.isArray(routes) ? routes : undefined;
    } catch {
      return undefined;
    }
  }

  function resolveEffort(provider, model, configuredEffort) {
    if (typeof resolveConcreteEffort === 'function') {
      return resolveConcreteEffort(provider, model, configuredEffort);
    }
    const clean = typeof configuredEffort === 'string' ? configuredEffort.trim() : '';
    if (!clean || clean.startsWith('auto-')) return undefined;
    return clean;
  }

  function readCurrentRoute(agent, session) {
    try {
      const cur = agent?.model?.current?.();
      if (cur?.provider && cur?.model) {
        return {
          provider: cur.provider,
          model: cur.model,
          ...(cur.reasoningEffort ? { reasoningEffort: cur.reasoningEffort } : {}),
        };
      }
    } catch {
      // fall back to tracked session targets
    }
    return session?.activeTarget || session?.baselineTarget || null;
  }

  function resolveStrongWithEffort(session, rules) {
    const strong = resolveStrongTarget(session, rules, session?.baselineTarget);
    if (!strong?.provider || !strong?.model) return null;
    const effort = resolveEffort(strong.provider, strong.model, rules.plannerReasoningEffort || 'auto-high');
    return {
      provider: strong.provider,
      model: strong.model,
      ...(effort ? { reasoningEffort: effort } : {}),
    };
  }

  function isStrongDistinctFromExecutor(session, rules) {
    const strong = resolveStrongTarget(session, rules, session?.baselineTarget);
    if (!strong) return true;
    if (strong.provider === rules.executorProvider && strong.model === rules.executorModel) {
      const strongEffort = rules.plannerReasoningEffort || strong.reasoningEffort || 'auto-high';
      if (strongEffort === rules.executorReasoningEffort) return false;
    }
    return true;
  }

  function shouldEnableAdvise(agent) {
    if (!agent?.id) return false;
    const rules = getRules();
    if (!rules.enabled) return false;
    if (!rules.executorProvider || !rules.executorModel) return false;
    if (agent?.session?.header?.origin === 'subagent') return false;
    const session = state.getSession(agent.id);
    if (!session || session.isSubagent || session.locked) return false;
    if (!isSupportedMainPreset(session.agentPreset)) return false;
    if (session.nativePlanActive || session.phase === 'plan') return false;
    if (!state.isAdviseEnabled(session.sessionId, rules)) return false;

    return isStrongDistinctFromExecutor(session, rules);
  }

  /**
   * Detect the native subagent tool exposed to this agent and whether explicit `provider`/`model`
   * arguments are accepted.
   */
  function readSubagentCapability(agent, { scope = undefined, toolSet = undefined } = {}) {
    // Runs inside prompt assembly, so nothing here may throw.
    try {
      const tools = (typeof getTools === 'function' ? getTools() : null) ?? agent?.ctx?.tools;
      if (typeof tools?.get !== 'function') return null;
      const effectiveScope = scope ?? agent;
      let best = null;
      for (const name of SUBAGENT_TOOL_NAMES) {
        const definition = toolSet !== undefined
          ? tools.get(name, effectiveScope, toolSet)
          : tools.get(name, effectiveScope);
        if (!definition) continue;
        const props = definition.parameters?.properties;
        const supportsExplicitModel = Boolean(props?.provider && props?.model);
        const candidate = { tool: name, supportsExplicitModel, viaPtc: false };
        if (!best || (!best.supportsExplicitModel && candidate.supportsExplicitModel)) {
          best = candidate;
        }
      }
      if (best) {
        return best;
      }

      // DSH 0.2.3+ PtcToolRegistry exposes only `run_code` through `ctx.tools.get()` while binding
      // preset tools (including `subagent`) inside the PTC SDK. When `run_code` is visible on a
      // supported preset and the host `spawn` subagent backend is registered, treat `subagent` as
      // reachable via `run_code`. The bound schema is unobservable here; every shipped preset
      // (`standard`, `ptc`) enables `modelSelection` on this tool, and the Session allowlist still
      // gates each advertised route, so an unauthorized route never reaches the prompt.
      const session = agent?.id ? state.getSession(agent.id) : undefined;
      const presetId = session?.agentPreset ?? agent?.session?.header?.agentPreset ?? agent?.options?.agentPreset;
      if (!isSupportedMainPreset(presetId)) return null;
      const runCodeDef = toolSet !== undefined
        ? tools.get('run_code', effectiveScope, toolSet)
        : tools.get('run_code', effectiveScope);
      if (!runCodeDef) return null;
      const subagents = (typeof getSubagents === 'function' ? getSubagents() : null) ?? agent?.ctx?.subagents;
      if (typeof subagents?.getProvider === 'function' && subagents.getProvider('spawn')) {
        return { tool: 'subagent', supportsExplicitModel: true, viaPtc: true };
      }
      return null;
    } catch {
      return null;
    }
  }

  function renderSubagentRoutingSection(agent, asmCtx = undefined, precheckedSubagent = undefined) {
    if (!agent?.id) return '';
    const rules = getRules();
    if (!rules.enabled || !rules.routeSubagents) return '';
    if (agent?.session?.header?.origin === 'subagent') return '';
    const session = state.getSession(agent.id);
    if (!session || session.isSubagent || session.locked) return '';
    if (!isSupportedMainPreset(session.agentPreset)) return '';

    const subagent = precheckedSubagent !== undefined
      ? precheckedSubagent
      : readSubagentCapability(agent, { scope: asmCtx?.scope, toolSet: asmCtx?.toolSet });
    if (!subagent || !subagent.supportsExplicitModel) return '';

    const currentRoute = readCurrentRoute(agent, session);
    const allowedRoutes = readAllowedRoutes(agent);

    const makeTier = (provider, model, configuredEffort) => {
      if (!provider || !model) return null;
      const effort = resolveEffort(provider, model, configuredEffort);
      const target = { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
      return isRouteAllowed(target, allowedRoutes, currentRoute) ? target : null;
    };

    const explorer = makeTier(rules.explorerProvider, rules.explorerModel, rules.explorerReasoningEffort);
    const executor = makeTier(rules.executorProvider, rules.executorModel, rules.executorReasoningEffort);
    const rawStrong = resolveStrongWithEffort(session, rules);
    const strong = rawStrong && isRouteAllowed(rawStrong, allowedRoutes, currentRoute) ? rawStrong : null;

    const available = [explorer, executor, strong].filter(Boolean);
    const hasAlternative = available.some((t) => !isSameSelection(t, currentRoute));
    if (!hasAlternative) return '';

    return buildSubagentRoutingGuidanceText({
      subagent,
      tiers: { explorer, executor, strong },
      currentRoute,
    });
  }

  function renderAdviseSection(agent, asmCtx = undefined, precheckedSubagent = undefined) {
    if (!shouldEnableAdvise(agent)) return '';
    const subagent = precheckedSubagent !== undefined
      ? precheckedSubagent
      : readSubagentCapability(agent, { scope: asmCtx?.scope, toolSet: asmCtx?.toolSet });
    // Without explicit route support a dispatched child inherits the Executor route, so framing it
    // as a senior advisor would spend a delegation on the same model.
    if (!subagent?.supportsExplicitModel) return '';
    const rules = getRules();
    const session = state.getSession(agent.id);
    const strong = resolveStrongWithEffort(session, rules);
    if (!strong) return '';
    if (!isRouteAllowed(strong, readAllowedRoutes(agent), readCurrentRoute(agent, session))) {
      return '';
    }
    return buildAdviseGuidanceText({
      strongLabel: `${strong.provider}/${strong.model}`,
      strong,
      subagent,
    });
  }

  function renderSection(agent, asmCtx = undefined) {
    if (!agent?.id) return '';
    const subagent = readSubagentCapability(agent, {
      scope: asmCtx?.scope,
      toolSet: asmCtx?.toolSet,
    });
    if (!subagent) return '';
    const sections = [
      renderSubagentRoutingSection(agent, asmCtx, subagent),
      renderAdviseSection(agent, asmCtx, subagent),
    ].filter(Boolean);
    return sections.join('\n\n');
  }

  async function onPostExecute(exec, result, next) {
    const downstream = await next();
    const agent = exec?.agent;
    if (!agent?.id) return downstream;

    const session = state.getSession(agent.id);
    if (!session || session.isSubagent) return downstream;

    const rules = getRules();
    if (!rules.enabled) return downstream;

    const isErr = Boolean(result?.isError && !isHumanDecisionResult({ error: result?.error }));
    if (SUBAGENT_TOOL_SET.has(exec?.name)) {
      if (!isErr) state.recordToolOutcome(agent.id, false);
      return downstream;
    }

    const { consecutiveToolErrors } = state.recordToolOutcome(agent.id, isErr);

    if (
      isErr
      && shouldEnableAdvise(agent)
      && !session.nativePlanActive
      && session.phase === 'execute'
      && consecutiveToolErrors >= 2
      && !session.adviseNudgedThisStreak
    ) {
      const subagent = readSubagentCapability(agent);
      if (!subagent?.supportsExplicitModel) return downstream;
      const strong = resolveStrongWithEffort(session, rules);
      if (!strong) return downstream;
      if (!isRouteAllowed(strong, readAllowedRoutes(agent), readCurrentRoute(agent, session))) {
        return downstream;
      }
      state.markAdviseNudged(agent.id);
      const target = formatSubagentTarget(subagent, strong);
      const notice = {
        id: randomUUID(),
        role: 'user',
        // An own-namespace kind, like first-party producers (`repeat-tool-reminder`, `plan-mode`);
        // DSH declares no catch-all `plugin` kind.
        source: {
          kind: 'orchestrator',
          form: 'notice',
          summary: 'Consecutive tool errors — consider escalating via subagent',
        },
        content: [{
          type: 'text',
          text: `<system-reminder>You have hit ${consecutiveToolErrors} consecutive tool errors without converging. Pause before guessing again: dispatch ${target} with a concise brief (observed error, what you already tried, and relevant file paths) so the senior model can inspect and diagnose in an isolated context.</system-reminder>`,
        }],
      };
      return {
        ...(downstream && typeof downstream === 'object' ? downstream : { kind: 'accept' }),
        kind: downstream?.kind || 'accept',
        additionalContexts: [...(downstream?.additionalContexts ?? []), notice],
      };
    }

    return downstream;
  }

  /**
   * Whether advisor escalation can actually reach the Strong route for this agent:
   * requires a `subagent` tool with explicit model selection AND a Session policy that allows
   * the Strong route (or Strong sharing the Executor's model route).
   */
  function isAdvisorAvailable(agent) {
    if (!agent?.id) return false;
    const subagent = readSubagentCapability(agent);
    if (!subagent?.supportsExplicitModel) return false;
    const rules = getRules();
    const session = state.getSession(agent.id);
    if (!isStrongDistinctFromExecutor(session, rules)) return false;
    const strong = resolveStrongWithEffort(session, rules);
    if (!strong) return false;
    const executeRoute = rules.executorProvider && rules.executorModel
      ? { provider: rules.executorProvider, model: rules.executorModel }
      : readCurrentRoute(agent, session);
    return isRouteAllowed(strong, readAllowedRoutes(agent), executeRoute);
  }

  return {
    shouldEnableAdvise,
    readSubagentCapability,
    isAdvisorAvailable,
    renderSection,
    onPostExecute,
  };
}
