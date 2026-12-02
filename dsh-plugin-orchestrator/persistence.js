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
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const STATE_SCHEMA_VERSION = 5;

/**
 * Snapshot identity that ignores the wall-clock stamp. `savedAt` changes on every serialize, so
 * comparing full JSON would never recognize a redundant flush; every other field only moves when
 * the orchestrator state actually changed.
 */
function comparableState(data) {
  try {
    return JSON.stringify({ ...data, savedAt: 0 });
  } catch {
    return null;
  }
}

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
  /** Serialized state that already reached the file, so a redundant flush becomes a no-op. */
  let lastWrittenState = null;
  let writes = 0;
  /** Bumped by every synchronous flush, so an async write that started earlier knows it went stale. */
  let syncGeneration = 0;

  function loadSync() {
    try {
      const raw = readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      const version = parsed?.schemaVersion;
      if (!parsed || typeof parsed !== 'object' || !Number.isInteger(version) || version < 1 || version > STATE_SCHEMA_VERSION) {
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
    let tmp = '';
    try {
      const generation = syncGeneration;
      const data = getSnapshot();
      const stateKey = comparableState(data);
      // `session/flush` fires often; skip a write whose state is already on disk.
      if (stateKey !== null && stateKey === lastWrittenState) return;
      const json = JSON.stringify(data);
      const dir = dirname(filePath);
      tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(tmp, json, { encoding: 'utf8', mode: 0o600 });
      // A flushSync that landed while this write was in flight carries newer state; let it win.
      if (generation !== syncGeneration) {
        await unlink(tmp).catch(() => {});
        return;
      }
      await rename(tmp, filePath);
      tmp = '';
      lastWrittenState = stateKey;
      writes += 1;
    } catch (error) {
      if (tmp) await unlink(tmp).catch(() => {});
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
      const stateKey = comparableState(data);
      // An in-flight async write must still see a newer generation; otherwise an unchanged state
      // is already durable and the synchronous rewrite buys nothing.
      if (!writing && stateKey !== null && stateKey === lastWrittenState) return;
      const json = JSON.stringify(data);
      syncGeneration += 1;
      const dir = dirname(filePath);
      const tmp = `${filePath}.tmp.${process.pid}.sync`;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, filePath);
      lastWrittenState = stateKey;
      writes += 1;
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
    /** Number of state files actually written (a redundant flush does not count). */
    get writeCount() {
      return writes;
    },
  };
}
