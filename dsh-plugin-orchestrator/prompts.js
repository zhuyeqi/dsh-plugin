/**
 * Compact, state-aware system prompt section for Plan <-> Execute orchestration
 * and explicit parallel Worker dispatch.
 *
 * Keeps token overhead minimal (~170 tokens) and suppresses itself completely
 * when disabled, unconfigured, locked, or running inside a subagent.
 *
 * @module dsh-plugin-orchestrator/prompts
 */

/**
 * Render the orchestrator prompt section for a given assembly context.
 * Exported directly for unit testing.
 */
export function buildOrchestratorPrompt(assembleCtx, { state, getRules }) {
  const rules = getRules();
  if (!rules.enabled || !rules.executorProvider || !rules.executorModel) return '';

  const agent = assembleCtx?.agent;
  if (agent?.session?.header?.origin === 'subagent') return '';

  const session = agent?.id ? state.getSession(agent.id) : undefined;
  if (session?.locked) return '';

  const phase = session?.phase ?? 'plan';
  const lines = [
    '[Model Orchestrator]',
    'This session uses dual-phase routing: Planner (strong) -> Executor (fast/low-cost), plus explicit parallel Workers.',
    rules.planWritePolicy === 'strict'
      ? '- Planner (STRICT READ-ONLY): Answer pure Q&A directly. Mutating tools and non-allowlisted shell commands are hard-blocked in Plan phase. Inspect read-only, form a concise plan, then call `orchestrator_handoff_to_executor`.'
      : rules.planWritePolicy === 'guarded'
        ? '- Planner (GUARDED READ-ONLY): Answer pure Q&A and run read-only inspection/review freely. File writes and mutating shell/HTTP commands are blocked in Plan phase—when ready to edit or run mutating commands, call `orchestrator_handoff_to_executor`.'
        : '- Planner: Answer pure Q&A directly. For multi-step edits, builds, or tests, inspect read-only, form a concise plan, and call `orchestrator_handoff_to_executor`.',
    '- Parallel Workers: For independent research/batch subtasks, use `orchestrator_dispatch_workers` (supports per-task `model`/`role`, `maxConcurrency`, `readOnly`, and `workerId`+`keepAlive` reuse) and `orchestrator_manage_workers` for lifecycle cleanup.',
    '- Executor: Follow the plan and verify. If you hit architectural ambiguity, scope expansion, or repeated failures, call `orchestrator_escalate_to_planner`.',
  ];

  if (phase === 'plan-review' && session?.pendingEscalationNote) {
    lines.push(`- Current state: PLAN REVIEW (${session.pendingEscalationNote}). Review progress/blockers, then either issue a revised handoff or respond to the user directly.`);
  } else if (phase === 'plan' && session?.planApprovedForBurst) {
    lines.push(`- Current state: PLANNER BURST EXECUTION (Cache Guard kept this short burst on Planner to preserve KV cache; write tools are temporarily unlocked up to maxExecuteSteps=${rules.maxExecuteSteps}).`);
    if (session.planSummary) lines.push(`- Active plan: ${session.planSummary.slice(0, 400)}`);
    if (session.verifyNote) lines.push(`- Required verify: ${session.verifyNote.slice(0, 200)}`);
  } else if (phase === 'execute' && session?.triageContinued) {
    lines.push('- Current state: EXECUTE (fast continuation). If this follow-up expands scope or needs architectural judgment, call `orchestrator_escalate_to_planner` immediately.');
  } else if (phase === 'execute' && session?.planSummary) {
    lines.push(`- Current state: EXECUTE. Active plan: ${session.planSummary.slice(0, 400)}`);
    if (session.verifyNote) lines.push(`- Required verify: ${session.verifyNote.slice(0, 200)}`);
  }

  return lines.join('\n');
}

/**
 * Register the dynamic `orchestrator-protocol` section on `ctx.systemPrompt`.
 */
export function registerOrchestratorPrompt(ctx, { state, getRules }) {
  return ctx.systemPrompt.section({
    name: 'orchestrator-protocol',
    order: 160,
    text: (assembleCtx) => buildOrchestratorPrompt(assembleCtx, { state, getRules }),
  });
}
