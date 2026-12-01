/**
 * Crash-safe JSON persistence for dsh-plugin-orchestrator state.
 *
 * Writes atomically (write temp file with 0600 permissions + rename) under
 * `$DSH_HOME/storages/dsh-plugin-orchestrator/state.json` (default `~/.dsh/...`)
 * with debounced background flushes and synchronous teardown flushes.
 *
 * @module dsh-plugin-orchestrator/persistence
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const STATE_SCHEMA_VERSION = 3;

/** Resolve default persistent state path matching DSH's ~/.dsh/storages convention. */
export function resolveDefaultStatePath() {
  if (typeof process.env.DSH_ORCHESTRATOR_STATE_FILE === 'string' && process.env.DSH_ORCHESTRATOR_STATE_FILE.trim()) {
    return process.env.DSH_ORCHESTRATOR_STATE_FILE.trim();
  }
  const dshHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh');
  return join(dshHome, 'storages', 'dsh-plugin-orchestrator', 'state.json');
}

/**
 * Create a debounced, atomic JSON persistence controller.
 */
export function createStatePersistence({ filePath = resolveDefaultStatePath(), debounceMs = 400, logger } = {}) {
  let timer = null;
  let writing = false;
  let dirtyDuringWrite = false;
  let disposed = false;

  function loadSync() {
    try {
      const raw = readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const version = parsed?.schemaVersion;
      if (!parsed || typeof parsed !== 'object' || (version !== 1 && version !== 2 && version !== STATE_SCHEMA_VERSION)) {
        logger?.warn?.(`orchestrator: ignoring incompatible persisted state at ${filePath}`);
        return null;
      }
      return parsed;
    } catch (error) {
      if (error && error.code === 'ENOENT') return null;
      logger?.warn?.(`orchestrator: failed to load persisted state (${error instanceof Error ? error.message : String(error)}); starting fresh`);
      return null;
    }
  }

  async function writeAsync(getSnapshot) {
    if (disposed) return;
    if (writing) {
      dirtyDuringWrite = true;
      return;
    }
    writing = true;
    try {
      const data = getSnapshot();
      const json = JSON.stringify(data);
      const dir = dirname(filePath);
      const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(tmp, json, { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, filePath);
    } catch (error) {
      logger?.warn?.(`orchestrator: failed to persist state: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      writing = false;
      if (dirtyDuringWrite && !disposed) {
        dirtyDuringWrite = false;
        void writeAsync(getSnapshot);
      }
    }
  }

  function scheduleSave(getSnapshot) {
    if (disposed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void writeAsync(getSnapshot);
    }, debounceMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function flushSync(getSnapshot) {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      const data = getSnapshot();
      const json = JSON.stringify(data);
      const dir = dirname(filePath);
      const tmp = `${filePath}.tmp.${process.pid}.sync`;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, filePath);
    } catch (error) {
      logger?.warn?.(`orchestrator: sync flush failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function dispose(getSnapshot) {
    if (disposed) return;
    disposed = true;
    if (typeof getSnapshot === 'function') flushSync(getSnapshot);
  }

  return {
    filePath,
    loadSync,
    scheduleSave,
    flushSync,
    dispose,
  };
}
