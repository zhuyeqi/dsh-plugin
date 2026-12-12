/**
 * Host HTTP routes for live status polling, bidirectional native `/plan` toggling,
 * session advisor toggle, one-click session locking, and dynamic DSH model discovery.
 *
 * @module dsh-orchestrator/routes
 */

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(payload));
}

function parseUrl(req) {
  return new URL(req.url ?? '/', 'http://127.0.0.1');
}

function readJsonBody(req, maxBytes = 65_536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > maxBytes) {
        fail(new Error('request body too large'));
        if (typeof req.destroy === 'function') req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : '';
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', fail);
  });
}

/** Discover registered providers and their models without failing on missing credentials. */
export async function discoverAvailableModels(llm) {
  if (!llm || typeof llm.listProviders !== 'function') return [];
  const providers = llm.listProviders();
  const out = [];
  for (const p of providers) {
    if (!p?.id) continue;
    try {
      const models = typeof llm.listModels === 'function' ? await llm.listModels(p.id) : [];
      for (const m of models) {
        if (!m?.id) continue;
        out.push({
          provider: p.id,
          providerName: p.name || p.id,
          model: m.id,
          name: m.name || m.id,
          inputModalities: Array.isArray(m.inputModalities) ? m.inputModalities : ['text'],
        });
      }
    } catch {
      // Ignore unconfigured/missing-credential providers during status listing.
    }
  }
  return out;
}

/**
 * Mount `/orchestrator/*` routes on `webServer` and return a single disposer.
 */
export function mountOrchestratorRoutes(webServer, {
  state,
  getRules,
  getLlm,
  getLiveAgent,
  getSubagentAvailable,
  getAdvisorAvailability,
  getSubagentModelSelectionEnabled,
  flushNow,
  onBeforeStatus,
  onSessionLock,
  onSessionAdvise,
  onTogglePlanMode,
}) {
  let cachedModels = [];
  let cachedModelsAt = 0;

  async function getCachedModels() {
    const now = Date.now();
    if (now - cachedModelsAt <= 15_000) return cachedModels;
    cachedModels = await discoverAvailableModels(getLlm?.());
    cachedModelsAt = now;
    return cachedModels;
  }

  function buildStatusSnapshot(sessionId, models) {
    const snap = state.getStatusSnapshot(sessionId, getRules(), models);
    if (snap.session) {
      let advisorStatus = null;
      if (typeof getAdvisorAvailability === 'function') {
        const res = getAdvisorAvailability(snap.session.sessionId);
        if (res && typeof res === 'object' && typeof res.available === 'boolean') {
          advisorStatus = { available: res.available, reason: String(res.reason || '') };
        }
      }
      if (advisorStatus) {
        snap.session = {
          ...snap.session,
          subagentAvailable: advisorStatus.available,
          advisorStatus,
        };
      } else if (typeof getSubagentAvailable === 'function') {
        const avail = getSubagentAvailable(snap.session.sessionId);
        if (typeof avail === 'boolean') {
          snap.session = { ...snap.session, subagentAvailable: avail };
        }
      }
    }
    if (typeof getSubagentModelSelectionEnabled === 'function') {
      const enabled = getSubagentModelSelectionEnabled(snap.session?.sessionId ?? sessionId);
      if (typeof enabled === 'boolean') {
        snap.subagentModelSelectionEnabled = enabled;
      }
    }
    return snap;
  }

  const disposers = [
    webServer.register({
      kind: 'exact',
      path: '/orchestrator/health',
      handler: (_req, res) => {
        sendJson(res, 200, { ok: true, plugin: '@zhuyeqi/dsh-orchestrator' });
      },
    }),

    webServer.register({
      kind: 'exact',
      path: '/orchestrator/status',
      handler: async (req, res) => {
        if (req.method !== 'GET') {
          res.writeHead(405, { allow: 'GET' });
          res.end();
          return;
        }
        try {
          const sessionId = parseUrl(req).searchParams.get('sessionId') ?? '';
          onBeforeStatus?.(sessionId);
          const models = await getCachedModels();
          sendJson(res, 200, buildStatusSnapshot(sessionId, models));
        } catch (error) {
          sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    }),

    webServer.register({
      kind: 'exact',
      path: '/orchestrator/plan-mode',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        try {
          const body = await readJsonBody(req);
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
          if (!sessionId || typeof body?.active !== 'boolean') {
            sendJson(res, 400, { error: 'sessionId and boolean active are required' });
            return;
          }
          const result = await onTogglePlanMode?.(sessionId, body.active);
          if (!result?.ok) {
            sendJson(res, 503, { ok: false, error: result?.error || 'planMode unavailable' });
            return;
          }
          flushNow?.();
          sendJson(res, 200, {
            ok: true,
            outcome: result.outcome,
            ...buildStatusSnapshot(sessionId, await getCachedModels()),
          });
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    }),

    webServer.register({
      kind: 'exact',
      path: '/orchestrator/session-advise',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        try {
          const body = await readJsonBody(req);
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
          if (!sessionId) {
            sendJson(res, 400, { error: 'sessionId is required' });
            return;
          }
          const liveAgent = typeof getLiveAgent === 'function' ? getLiveAgent(sessionId) : undefined;
          if (!liveAgent && !state.getSession(sessionId)) {
            sendJson(res, 404, { error: `unknown session "${sessionId}"` });
            return;
          }
          const rawEnabled = body?.enabled;
          if (rawEnabled !== null && typeof rawEnabled !== 'boolean') {
            sendJson(res, 400, { error: 'enabled must be a boolean or null' });
            return;
          }
          state.setSessionAdvise(sessionId, rawEnabled);
          onSessionAdvise?.(sessionId, rawEnabled);
          flushNow?.();
          sendJson(res, 200, buildStatusSnapshot(sessionId, await getCachedModels()));
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    }),

    webServer.register({
      kind: 'exact',
      path: '/orchestrator/session-lock',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        try {
          const body = await readJsonBody(req);
          const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
          if (!sessionId) {
            sendJson(res, 400, { error: 'sessionId is required' });
            return;
          }
          const liveAgent = typeof getLiveAgent === 'function' ? getLiveAgent(sessionId) : undefined;
          if (!liveAgent && !state.getSession(sessionId)) {
            sendJson(res, 404, { error: `unknown session "${sessionId}"` });
            return;
          }
          const locked = Boolean(body.locked);
          state.setSessionLock(sessionId, locked);
          onSessionLock?.(sessionId, locked);
          flushNow?.();
          sendJson(res, 200, buildStatusSnapshot(sessionId, await getCachedModels()));
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    }),
  ];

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
