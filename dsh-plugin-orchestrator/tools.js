/**
 * Orchestrator collaboration & managed Worker tools registered via DSH 0.2.x
 * raw JSON Schema subset:
 *
 * - `orchestrator_handoff_to_executor`: Planner hands off a structured plan to Executor.
 * - `orchestrator_escalate_to_planner`: Executor escalates blockers back to Planner.
 * - `orchestrator_dispatch_workers`: Spawn/reuse explicit workers with per-task model,
 *   concurrency cap, read-only isolation, and keepAlive lifecycle.
 * - `orchestrator_manage_workers`: List, cancel, or dispose live keep-alive workers.
 *
 * @module dsh-plugin-orchestrator/tools
 */

const HANDOFF_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    accepted: { type: 'boolean', description: 'Whether execution handoff was activated' },
    phase: { type: 'string', description: 'Resulting session orchestration phase' },
    reason: { type: 'string', description: 'Status or bypass reason' },
  },
  required: ['accepted', 'phase', 'reason'],
};

const ESCALATE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    escalated: { type: 'boolean', description: 'Whether control returned to Planner' },
    phase: { type: 'string', description: 'Resulting session orchestration phase' },
    reason: { type: 'string', description: 'Escalation reason' },
  },
  required: ['escalated', 'phase', 'reason'],
};

const DISPATCH_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    concurrency: { type: 'integer' },
    completed: { type: 'integer' },
    failed: { type: 'integer' },
    liveWorkers: { type: 'integer' },
    error: { type: 'string' },
    results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          taskId: { type: 'string' },
          workerId: { type: 'string' },
          reused: { type: 'boolean' },
          keptAlive: { type: 'boolean' },
          role: { type: 'string' },
          model: { type: 'string' },
          ok: { type: 'boolean' },
          timedOut: { type: 'boolean' },
          durationMs: { type: 'integer' },
          output: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['ok'],
      },
    },
  },
  required: ['ok', 'results'],
};

const MANAGE_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    workerId: { type: 'string' },
    disposedCount: { type: 'integer' },
    error: { type: 'string' },
    workers: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          workerId: { type: 'string' },
          sessionId: { type: 'string' },
          role: { type: 'string' },
          target: { type: 'string' },
          readOnly: { type: 'boolean' },
          status: { type: 'string' },
          tasksCompleted: { type: 'integer' },
          idleMs: { type: 'integer' },
          parentSession: { type: 'string' },
        },
        required: ['workerId', 'role', 'target', 'status'],
      },
    },
  },
  required: ['ok', 'action'],
};

function resolveInitiatorAgent(ctx) {
  try {
    return ctx.get('agents')?.currentInitiator?.();
  } catch {
    return undefined;
  }
}

/**
 * Register orchestrator collaboration & worker pool tools on `ctx.tools`.
 */
export function registerOrchestratorTools(ctx, { state, router, getRules, workerPool, logger }) {
  const disposers = [];

  disposers.push(ctx.tools.register({
    name: 'orchestrator_handoff_to_executor',
    description:
      'Hand off multi-step implementation, file edits, command execution, or verification to the fast Executor model. '
      + 'Call this after analyzing the request and forming a concrete plan. Do NOT call for pure Q&A or if you already finished.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        plan: {
          type: 'string',
          description: 'Concise, actionable steps, target file paths, and constraints for Executor.',
        },
        verify: {
          type: 'string',
          description: 'Optional verification command or check Executor should run before finishing.',
        },
        expectedSteps: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          description: 'Estimated number of Executor tool steps (used by prompt-cache cost guard; default 4).',
        },
        requireReview: {
          type: 'boolean',
          description: 'Set true for high-risk changes so Planner performs a final review before ending the turn.',
        },
        tier: {
          type: 'string',
          enum: ['executor', 'explorer'],
          description: 'Target worker tier: executor (default) or explorer (for read-only research bursts).',
        },
      },
      required: ['plan'],
    },
    output: {
      schema: HANDOFF_OUTPUT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: value.accepted
          ? (value.phase === 'plan'
              ? `Handoff approved on Planner (phase=${value.phase}, ${value.reason}). Cache Guard kept execution on Planner to preserve warm KV cache; write tools are temporarily unlocked for this burst up to maxExecuteSteps.`
              : `Handoff active (phase=${value.phase}). Next step runs on ${value.reason}. Proceed strictly with the plan and call orchestrator_escalate_to_planner if blocked.`)
          : `Handoff skipped (${value.reason}); continuing on Planner (${value.phase}).`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const rules = getRules();
      const agent = resolveInitiatorAgent(ctx);
      const sessionId = agent?.id;
      const isSubagent = agent?.session?.header?.origin === 'subagent';

      if (!rules.enabled) {
        return { accepted: false, phase: 'plan', reason: 'orchestrator disabled' };
      }
      if (isSubagent || !sessionId) {
        return { accepted: false, phase: 'plan', reason: isSubagent ? 'not available inside subagents' : 'no active session' };
      }
      if (!rules.executorProvider || !rules.executorModel) {
        return { accepted: false, phase: 'plan', reason: 'executor model not configured' };
      }

      const res = state.handoffToExecutor(sessionId, args || {});
      if (!res.ok) {
        return { accepted: false, phase: 'plan', reason: res.reason || 'session locked' };
      }

      const routed = typeof router?.prepareNextStepSelection === 'function'
        ? await router.prepareNextStepSelection({ agent, trigger: 'handoff' })
        : null;
      const updatedSession = state.getSession(sessionId);
      const effectivePhase = updatedSession?.phase || res.phase;

      if (routed && routed.role === 'planner') {
        const effortNote = routed.target?.reasoningEffort ? `@${routed.target.reasoningEffort}` : '';
        const detail = `${routed.reason} (${routed.target?.provider}/${routed.target?.model}${effortNote})`;
        const approvedOnPlanner = Boolean(updatedSession?.planApprovedForBurst);
        logger?.info?.(`orchestrator: session ${sessionId} handoff kept on Planner: ${detail}`);
        return { accepted: approvedOnPlanner, phase: effectivePhase, reason: detail };
      }

      const targetName = routed?.target
        ? `${routed.target.provider}/${routed.target.model}${routed.target.reasoningEffort ? `@${routed.target.reasoningEffort}` : ''}`
        : (args?.tier === 'explorer' && rules.explorerProvider && rules.explorerModel
            ? `${rules.explorerProvider}/${rules.explorerModel}`
            : `${rules.executorProvider}/${rules.executorModel}`);
      logger?.info?.(`orchestrator: session ${sessionId} handed off to ${targetName} (expectedSteps=${args?.expectedSteps ?? 4})`);
      return { accepted: true, phase: effectivePhase, reason: targetName };
    },
  }));

  disposers.push(ctx.tools.register({
    name: 'orchestrator_escalate_to_planner',
    description:
      'Return control immediately to the strong Planner model when hitting unexpected errors, architectural ambiguity, '
      + 'scope expansion, or repeated test failures during Execute phase.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reason: {
          type: 'string',
          description: 'Why Planner judgment is needed.',
        },
        progress: {
          type: 'string',
          description: 'Summary of completed steps and findings so far.',
        },
        blocker: {
          type: 'string',
          description: 'Exact error, conflict, or decision required.',
        },
      },
      required: ['reason'],
    },
    output: {
      schema: ESCALATE_OUTPUT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: `Escalated to Planner (phase=${value.phase}, reason=${value.reason}). Stop editing and let Planner review on the next step.`,
      }],
    },
    isConcurrencySafe: () => false,
    async execute(args) {
      const agent = resolveInitiatorAgent(ctx);
      const sessionId = agent?.id;
      if (!sessionId) {
        return { escalated: false, phase: 'plan', reason: 'no active session' };
      }
      const reason = typeof args?.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'executor-requested';
      const res = state.escalateToPlanner(sessionId, reason, {
        progress: typeof args?.progress === 'string' ? args.progress : '',
        blocker: typeof args?.blocker === 'string' ? args.blocker : '',
      });
      if (typeof router?.prepareNextStepSelection === 'function') {
        await router.prepareNextStepSelection({ agent, trigger: 'escalate' });
      }
      logger?.info?.(`orchestrator: session ${sessionId} escalated to Planner (${reason})`);
      return { escalated: true, phase: res.phase, reason };
    },
  }));

  if (workerPool) {
    disposers.push(ctx.tools.register({
      name: 'orchestrator_dispatch_workers',
      description:
        'Dispatch one or more isolated worker tasks in parallel with per-task model/role selection, bounded concurrency, '
        + 'optional read-only enforcement, and optional workerId+keepAlive reuse to keep warm context across follow-up subtasks.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          maxConcurrency: {
            type: 'integer',
            minimum: 1,
            maximum: 8,
            description: 'Maximum parallel workers to run concurrently (default from settings, typically 3).',
          },
          tasks: {
            type: 'array',
            description: 'List of worker tasks to run.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', description: 'Optional caller task label.' },
                prompt: { type: 'string', description: 'Self-contained subtask instructions.' },
                role: {
                  type: 'string',
                  enum: ['explorer', 'executor', 'planner'],
                  description: 'Target tier (explorer defaults to read-only).',
                },
                model: {
                  type: 'string',
                  description: 'Optional explicit model override as "provider/model" or "provider/model@effort".',
                },
                workerId: {
                  type: 'string',
                  description: 'Optional worker id to create (with keepAlive) or reuse an existing live worker.',
                },
                readOnly: {
                  type: 'boolean',
                  description: 'Enforce strict read-only tool gate (defaults true for explorer, false for executor).',
                },
                keepAlive: {
                  type: 'boolean',
                  description: 'Keep worker alive after completion so subsequent tasks can reuse its context via workerId.',
                },
                timeoutMs: {
                  type: 'integer',
                  minimum: 5000,
                  maximum: 900000,
                  description: 'Per-task timeout in milliseconds (default 180000).',
                },
              },
              required: ['prompt'],
            },
          },
        },
        required: ['tasks'],
      },
      output: {
        schema: DISPATCH_OUTPUT_SCHEMA,
        render: (_args, value) => [{
          type: 'text',
          text: value.results.map((r, i) => {
            const label = r.taskId || `#${i + 1}`;
            const meta = [r.model || r.role, r.workerId ? `workerId=${r.workerId}` : '', r.reused ? 'reused' : '']
              .filter(Boolean).join(', ');
            return r.ok
              ? `[Task ${label} | ${meta}]\n${r.output}`
              : `[Task ${label} FAILED | ${meta}] ${r.error || r.output || 'unknown error'}`;
          }).join('\n\n'),
        }],
      },
      isConcurrencySafe: () => true,
      async execute(args) {
        const parentAgent = resolveInitiatorAgent(ctx);
        if (parentAgent?.session?.header?.origin === 'subagent') {
          return { ok: false, results: [], error: 'nested worker dispatch from inside a subagent is blocked' };
        }
        return workerPool.dispatch({
          tasks: args?.tasks,
          maxConcurrency: args?.maxConcurrency,
          parentAgent,
        });
      },
    }));

    disposers.push(ctx.tools.register({
      name: 'orchestrator_manage_workers',
      description: 'Inspect, cancel, or dispose live keep-alive workers created by orchestrator_dispatch_workers.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'cancel', 'dispose', 'dispose_all'],
            description: 'Lifecycle action to perform.',
          },
          workerId: {
            type: 'string',
            description: 'Target workerId (required for cancel and dispose).',
          },
        },
        required: ['action'],
      },
      output: {
        schema: MANAGE_OUTPUT_SCHEMA,
        render: (_args, value) => [{
          type: 'text',
          text: value.action === 'list'
            ? (value.workers?.length
                ? value.workers.map((w) => `${w.workerId} [${w.role} ${w.target}] status=${w.status} readOnly=${w.readOnly} tasks=${w.tasksCompleted}`).join('\n')
                : 'No live keep-alive workers.')
            : (value.ok
                ? `Worker action "${value.action}" succeeded${value.workerId ? ` (${value.workerId})` : ''}${value.disposedCount !== undefined ? ` (disposed ${value.disposedCount})` : ''}.`
                : `Worker action "${value.action}" failed: ${value.error || 'unknown error'}`),
        }],
      },
      isConcurrencySafe: () => true,
      async execute(args) {
        return workerPool.manage({
          action: args?.action,
          workerId: args?.workerId,
        });
      },
    }));
  }

  return () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // Teardown must not throw.
      }
    }
  };
}
