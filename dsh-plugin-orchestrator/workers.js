/**
 * Explicit managed Worker pool over DSH's native `ctx.agents.create()`.
 *
 * Supports:
 * - Per-task model / role / coerced reasoning-effort selection (set via `agentOptions`,
 *   never mutated inside `agent/request`)
 * - Bounded parallel fan-out (`maxConcurrency`) with per-task error isolation
 * - Persistent worker reuse (`workerId` + `keepAlive: true`) keeping warm context & KV cache
 * - Scoped monotonic read-only enforcement via `tools.guard()` (with `tools/pre-execute` fallback)
 *   + recursion depth protection
 * - Single-dispose lifecycle control (`list`, `cancel`, `dispose`, `dispose_all`) + idle TTL auto-reap
 *   + automatic eviction/disposal of timed-out workers that fail to settle cleanly
 *
 * @module dsh-plugin-orchestrator/workers
 */

import { randomUUID } from 'node:crypto';
import { buildCandidates, coerceReasoningEffort, parseModelRef } from './router.js';
import { evaluateReadOnlyToolGate } from './plan-gate.js';

const BLOCKED_WORKER_TOOLS = new Set([
  'orchestrator_dispatch_workers',
  'orchestrator_manage_workers',
  'orchestrator_handoff_to_executor',
  'orchestrator_escalate_to_planner',
]);

function makeUserMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    source: {
      kind: 'orchestrator-worker',
    },
    content: [{ type: 'text', text }],
  };
}

function extractLatestAssistantText(session, fromIndex = 0) {
  const messages = typeof session?.deriveMessages === 'function'
    ? session.deriveMessages()
    : (session?.messages ?? []);
  if (!Array.isArray(messages)) return '';

  const slice = messages.slice(fromIndex);
  for (let i = slice.length - 1; i >= 0; i -= 1) {
    const msg = slice[i];
    if (msg?.role !== 'assistant') continue;
    if (typeof msg.content === 'string') return msg.content.trim();
    if (!Array.isArray(msg.content)) continue;
    const parts = msg.content
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts.join('\n\n');
  }
  return '';
}

function getMessageCount(session) {
  const messages = typeof session?.deriveMessages === 'function'
    ? session.deriveMessages()
    : (session?.messages ?? []);
  return Array.isArray(messages) ? messages.length : 0;
}

async function runWithConcurrency(items, maxConcurrency, fn) {
  const limit = Math.max(1, Math.min(8, Math.trunc(maxConcurrency || 3)));
  const results = new Array(items.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(runners);
  return results;
}

function resolveTaskTarget(task, parentAgent, rules) {
  if (typeof task.model === 'string' && task.model.trim()) {
    const parsed = parseModelRef(task.model);
    if (parsed) {
      return {
        role: task.role === 'explorer' ? 'explorer' : task.role === 'planner' ? 'planner' : 'executor',
        provider: parsed.provider,
        model: parsed.model,
        reasoningEffort: parsed.reasoningEffort ?? (task.role === 'explorer' ? rules.explorerReasoningEffort : rules.executorReasoningEffort),
      };
    }
  }

  const role = task.role === 'explorer' || task.role === 'planner' ? task.role : 'executor';
  if (role === 'planner' && parentAgent?.options?.provider && parentAgent?.options?.model) {
    return {
      role: 'planner',
      provider: parentAgent.options.provider,
      model: parentAgent.options.model,
      reasoningEffort: rules.plannerReasoningEffort || undefined,
    };
  }

  const candidate = buildCandidates(role, rules)[0];
  if (candidate) return candidate;

  if (parentAgent?.options?.provider && parentAgent?.options?.model) {
    return {
      role: 'planner',
      provider: parentAgent.options.provider,
      model: parentAgent.options.model,
      reasoningEffort: undefined,
    };
  }
  return null;
}

/**
 * Create a managed worker pool tied to DSH's `ctx.agents` factory.
 */
export function createWorkerPool({ ctx, state, getRules, resolveModelInfo, logger }) {
  const workers = new Map();

  function clearIdleTimer(entry) {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  async function safeDisposeHandle(handle, label, reason) {
    if (!handle || handle.__orchDisposed) return false;
    handle.__orchDisposed = true;
    try {
      await handle.dispose();
      return true;
    } catch (error) {
      logger?.warn?.(`orchestrator: worker ${label} dispose failed (${reason}): ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  function armIdleTimer(entry) {
    clearIdleTimer(entry);
    const ttlMs = getRules().workerIdleTtlMs ?? 600_000;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.status === 'idle') {
        void disposeWorker(entry.workerId, 'idle-ttl');
      }
    }, ttlMs);
    if (typeof entry.idleTimer.unref === 'function') entry.idleTimer.unref();
  }

  async function disposeWorker(workerId, reason = 'manual') {
    const entry = workers.get(workerId);
    if (!entry) return false;
    clearIdleTimer(entry);
    workers.delete(workerId);
    entry.status = 'disposed';
    await safeDisposeHandle(entry.handle, workerId, reason);
    return true;
  }

  async function disposeAll(reason = 'shutdown') {
    const ids = [...workers.keys()];
    await Promise.all(ids.map((id) => disposeWorker(id, reason)));
    return ids.length;
  }

  function listWorkers() {
    const now = Date.now();
    return [...workers.values()].map((w) => ({
      workerId: w.workerId,
      sessionId: w.sessionId,
      role: w.role,
      target: `${w.provider}/${w.model}${w.reasoningEffort ? `@${w.reasoningEffort}` : ''}`,
      readOnly: w.readOnly,
      status: w.status,
      tasksCompleted: w.tasksCompleted,
      idleMs: w.status === 'idle' ? Math.max(0, now - w.lastUsedAt) : 0,
      parentSession: w.parentSession,
    }));
  }

  /**
   * Wait for an agent to settle idle with a bounded timeout.
   * Returns `{ timedOut, settled }`: if `settled === false`, the underlying agent
   * did not finish stopping within the grace window and MUST NOT be reused.
   */
  async function waitIdleWithTimeout(agent, timeoutMs, graceMs = 1500) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      await agent.whenIdle();
      return { timedOut: false, settled: true };
    }
    let timer = null;
    let graceTimer = null;
    let timedOut = false;
    try {
      const idlePromise = Promise.resolve(agent.whenIdle());
      await Promise.race([
        idlePromise,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            try { agent.cancel?.({ kind: 'hook', reason: 'worker-timeout' }); } catch { /* noop */ }
            resolve();
          }, timeoutMs);
        }),
      ]);
      if (!timedOut) {
        return { timedOut: false, settled: true };
      }
      let settled = false;
      await Promise.race([
        idlePromise.then(() => { settled = true; }, () => { settled = true; }),
        new Promise((resolve) => {
          graceTimer = setTimeout(resolve, graceMs);
        }),
      ]);
      return { timedOut: true, settled };
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (graceTimer !== null) clearTimeout(graceTimer);
    }
  }

  async function executeSingleTask(task, parentAgent) {
    const taskId = task?.id || '';
    const startedAt = Date.now();
    const rules = getRules();
    const agentsSvc = ctx.get('agents');
    if (!agentsSvc || typeof agentsSvc.create !== 'function') {
      return {
        taskId,
        ok: false,
        error: 'DSH agents factory (ctx.agents.create) is unavailable in this runtime.',
      };
    }

    const parentDepth = Number(parentAgent?.session?.header?.delegationDepth) || 0;
    const maxDepth = rules.maxDelegationDepth ?? 2;
    if (parentDepth + 1 > maxDepth) {
      return {
        taskId,
        ok: false,
        error: `delegation depth limit reached (${parentDepth + 1} > ${maxDepth})`,
      };
    }

    const requestedId = typeof task.workerId === 'string' && task.workerId.trim() ? task.workerId.trim() : '';
    const keepAlive = task.keepAlive === true || Boolean(requestedId && workers.has(requestedId));
    const timeoutMs = Number.isFinite(Number(task.timeoutMs)) ? Math.max(50, Number(task.timeoutMs)) : 180_000;

    let entry = requestedId ? workers.get(requestedId) : undefined;
    let createdNew = false;
    let mustDisposeEntry = false;

    try {
      if (entry) {
        if (entry.status !== 'idle') {
          return {
            taskId,
            workerId: entry.workerId,
            ok: false,
            error: `worker "${entry.workerId}" is currently ${entry.status}; use a different workerId or run sequentially`,
          };
        }
        clearIdleTimer(entry);
        entry.status = 'busy';
      } else {
        const target = resolveTaskTarget(task, parentAgent, rules);
        if (!target) {
          return {
            taskId,
            ok: false,
            error: 'no target model available (configure Executor/Explorer or pass explicit task.model)',
          };
        }

        let modelInfo = null;
        if (typeof resolveModelInfo === 'function') {
          try {
            modelInfo = await resolveModelInfo(target.provider, target.model);
          } catch {
            modelInfo = null;
          }
        }
        const safeEffort = coerceReasoningEffort(target.reasoningEffort, modelInfo);

        const readOnly = task.readOnly !== undefined
          ? Boolean(task.readOnly)
          : (target.role === 'explorer');
        const workerId = requestedId || `w-${randomUUID().slice(0, 8)}`;
        const sessionId = `orch-worker-${workerId}-${randomUUID().slice(0, 6)}`;

        const checkWorkerTool = (exec) => {
          const toolName = String(exec?.name || '').trim();
          if (BLOCKED_WORKER_TOOLS.has(toolName.toLowerCase())) {
            return {
              reason: `orchestrator worker cannot invoke "${toolName}" (nested worker orchestration is blocked).`,
            };
          }
          if (readOnly) {
            const curRules = getRules();
            const gate = evaluateReadOnlyToolGate({
              name: toolName,
              arguments: exec?.arguments,
              extraAllowedTools: curRules.planAllowedTools,
              readOnlyHint: exec?.readOnlyHint === true,
              mode: 'strict',
              contextKind: 'worker-readonly',
            });
            if (!gate.allowed) {
              return { reason: gate.reason };
            }
          }
          return undefined;
        };

        const handle = await agentsSvc.create({
          sessionId,
          meta: {
            cwd: parentAgent?.session?.header?.cwd,
            parentSession: parentAgent?.id,
            origin: 'subagent',
            delegationDepth: parentDepth + 1,
            agentPreset: readOnly ? 'orchestrator-explorer' : 'orchestrator-executor',
          },
          agentOptions: {
            provider: target.provider,
            model: target.model,
            ...(safeEffort ? { reasoningEffort: safeEffort } : {}),
          },
          setup(agentCtx) {
            // Prefer monotonic `tools.guard()` so downstream pre-execute listeners cannot undo denials.
            const toolsSvc = agentCtx.get?.('tools') ?? agentCtx.tools;
            if (toolsSvc && typeof toolsSvc.guard === 'function') {
              toolsSvc.guard(checkWorkerTool);
            } else {
              agentCtx.on('tools/pre-execute', (exec, next) => {
                const denial = checkWorkerTool(exec);
                if (denial) return Promise.resolve({ kind: 'deny', reason: denial.reason });
                return next();
              });
            }

            const sysPrompt = agentCtx.get?.('systemPrompt') ?? agentCtx.systemPrompt;
            if (sysPrompt && typeof sysPrompt.section === 'function') {
              sysPrompt.section({
                name: 'orchestrator-worker-role',
                order: 165,
                text: readOnly
                  ? '[Orchestrator Worker: Read-Only] Inspect files/code and return concise, evidence-backed findings. File writes and mutating commands are blocked.'
                  : '[Orchestrator Worker: Executor] Execute the assigned subtask cleanly, verify your work, and return a concise summary of changes and test outputs.',
              });
            }
          },
        });

        entry = {
          workerId,
          sessionId,
          handle,
          role: target.role,
          provider: target.provider,
          model: target.model,
          reasoningEffort: safeEffort,
          readOnly,
          parentSession: parentAgent?.id ?? '',
          delegationDepth: parentDepth + 1,
          createdAt: Date.now(),
          lastUsedAt: Date.now(),
          tasksCompleted: 0,
          status: 'busy',
          idleTimer: null,
        };
        createdNew = true;
        if (keepAlive) workers.set(workerId, entry);
        else mustDisposeEntry = true;
      }

      const beforeCount = getMessageCount(entry.handle.agent.session);
      entry.handle.agent.followup(makeUserMessage(String(task.prompt || '')));
      const { timedOut, settled } = await waitIdleWithTimeout(
        entry.handle.agent,
        timeoutMs,
        Number.isFinite(Number(task.graceMs)) ? Math.max(10, Number(task.graceMs)) : 1500,
      );
      const output = extractLatestAssistantText(entry.handle.agent.session, beforeCount);
      entry.tasksCompleted += 1;
      entry.lastUsedAt = Date.now();

      // If a timed-out worker failed to settle within the grace window, evict & dispose it
      // rather than marking it `idle` while the underlying agent is still running.
      const reusableAfterRun = keepAlive && (!timedOut || settled);
      if (!reusableAfterRun) {
        mustDisposeEntry = true;
      }

      state.pushTrace({
        ts: Date.now(),
        sessionId: entry.sessionId,
        isSubagent: true,
        role: entry.role,
        target: `${entry.provider}/${entry.model}`,
        reason: createdNew ? `worker:spawn:${entry.workerId}` : `worker:reuse:${entry.workerId}`,
        action: timedOut ? 'worker-timeout' : 'worker-done',
      });

      return {
        taskId,
        workerId: reusableAfterRun ? entry.workerId : undefined,
        reused: !createdNew,
        keptAlive: reusableAfterRun,
        role: entry.role,
        model: `${entry.provider}/${entry.model}`,
        ok: !timedOut,
        timedOut,
        durationMs: Date.now() - startedAt,
        output: output || (timedOut
          ? (settled ? '[worker timed out before producing a final message]' : '[worker timed out and was evicted because it did not settle]')
          : '[empty worker response]'),
      };
    } catch (error) {
      if (entry && !keepAlive) mustDisposeEntry = true;
      return {
        taskId,
        workerId: entry && keepAlive && !mustDisposeEntry ? entry.workerId : undefined,
        reused: !createdNew,
        keptAlive: Boolean(entry && keepAlive && !mustDisposeEntry),
        role: entry?.role,
        model: entry ? `${entry.provider}/${entry.model}` : undefined,
        ok: false,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      if (entry) {
        if (mustDisposeEntry) {
          clearIdleTimer(entry);
          workers.delete(entry.workerId);
          entry.status = 'disposed';
          await safeDisposeHandle(entry.handle, entry.workerId, keepAlive ? 'unsettled-timeout' : 'ephemeral-complete');
        } else if (entry.status === 'busy') {
          entry.status = 'idle';
          if (keepAlive) armIdleTimer(entry);
        }
      }
    }
  }

  async function dispatch({ tasks, maxConcurrency, parentAgent }) {
    if (!Array.isArray(tasks) || tasks.length === 0) {
      return { ok: false, results: [], error: 'tasks must be a non-empty array' };
    }
    const rules = getRules();
    const concurrency = Math.max(1, Math.min(8, Number(maxConcurrency) || rules.workerMaxConcurrency || 3));
    const results = await runWithConcurrency(tasks, concurrency, (task) => executeSingleTask(task, parentAgent));
    return {
      ok: results.every((r) => r.ok),
      concurrency,
      completed: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      liveWorkers: workers.size,
      results,
    };
  }

  async function manage({ action, workerId }) {
    if (action === 'list') {
      return { ok: true, action, workers: listWorkers() };
    }
    if (action === 'cancel') {
      const entry = workerId ? workers.get(workerId) : undefined;
      if (!entry) return { ok: false, action, error: `worker "${workerId || ''}" not found` };
      try { entry.handle.agent.cancel?.({ kind: 'user' }); } catch { /* noop */ }
      return { ok: true, action, workerId };
    }
    if (action === 'dispose') {
      const removed = await disposeWorker(workerId, 'tool-dispose');
      return { ok: removed, action, workerId, error: removed ? undefined : `worker "${workerId || ''}" not found` };
    }
    if (action === 'dispose_all') {
      const count = await disposeAll('tool-dispose-all');
      return { ok: true, action, disposedCount: count };
    }
    return { ok: false, action: String(action || ''), error: `unsupported action "${action}"` };
  }

  return {
    dispatch,
    manage,
    listWorkers,
    disposeAll,
  };
}
