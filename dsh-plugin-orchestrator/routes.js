/**
 * Host HTTP routes for live status polling, bidirectional native `/plan` toggling,
 * one-click session locking, health breaker reset, and dynamic DSH model discovery.
 *
 * @module dsh-plugin-orchestrator/routes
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
    let raw = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('request body too large'));
        return;
      }
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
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
    req.on('error', reject);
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
  flushNow,
  onBeforeStatus,
  onSessionLock,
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

  const disposers = [
    webServer.register({
      kind: 'exact',
      path: '/orchestrator/health',
      handler: (_req, res) => {
        sendJson(res, 200, { ok: true, plugin: '@zhuyeqi/dsh-plugin-orchestrator' });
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
          sendJson(res, 200, state.getStatusSnapshot(sessionId, getRules(), models));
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
            ...state.getStatusSnapshot(sessionId, getRules(), await getCachedModels()),
          });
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
          // Never mint a session record from a stray id (unknown hint, stale tab,
          // subagent id passed as a session id): lock only what the host knows.
          const liveAgent = typeof getLiveAgent === 'function' ? getLiveAgent(sessionId) : undefined;
          if (!liveAgent && !state.getSession(sessionId)) {
            sendJson(res, 404, { error: `unknown session "${sessionId}"` });
            return;
          }
          const locked = Boolean(body.locked);
          state.setSessionLock(sessionId, locked);
          onSessionLock?.(sessionId, locked);
          flushNow?.();
          sendJson(res, 200, state.getStatusSnapshot(sessionId, getRules(), await getCachedModels()));
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    }),

    webServer.register({
      kind: 'exact',
      path: '/orchestrator/reset-health',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' });
          res.end();
          return;
        }
        state.health.resetHealth();
        flushNow?.();
        sendJson(res, 200, { ok: true, modelHealth: state.health.getHealthSummary() });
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
