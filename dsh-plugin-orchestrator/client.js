/**
 * Browser half of dsh-plugin-orchestrator (zero internal @deepseek-ai/* UI imports):
 *   1. `conversation.composer.dock` — live phase badge (`/plan`, Execute, Adaptive Burst,
 *      Escalated, Idle, Locked), active model/effort, tripped-breaker indicator, real cache hit %,
 *      savings, and one-click lock/unlock.
 *   2. `settings.section` — KPI metrics strip, 4 core ToggleSwitches, grouped model &
 *      per-fallback effort pickers, safety-net thresholds, live Circuit Breaker health table,
 *      and recent routing traces.
 */
window.__ModuleLoader__.load({
  id: '@zhuyeqi/dsh-plugin-orchestrator',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'orchestrator';
    const POLL_MS = 2500;
    const EFFORT_OPTIONS = ['', 'off', 'auto-low', 'auto-balanced', 'auto-high', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    const PLANNER_EFFORT_OPTIONS = ['', 'auto-max', 'auto-high', 'auto-balanced', 'auto-low', 'off'];
    const FALLBACK_EFFORT_OPTIONS = ['', 'off', 'auto-low', 'auto-balanced', 'auto-high', 'auto-max', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

    const DICTS = {
      zh: {
        nav: '模型编排',
        title: '模型编排器',
        intro: '与 DSH 原生 /plan 深度融合，优先通过步级自适应思考保护 KV Cache，结合历史遥测熔断与原生 Subagent 自动选模。',
        statusRunning: '运行中',
        statusUnconfigured: '待选执行模型',
        statusDisabled: '已停用',
        dockPlan: 'Plan /plan',
        dockExecute: 'Execute 快模',
        dockAdaptiveBurst: '保缓存降思考',
        dockEscalated: '报错升级',
        dockIdle: '待命',
        dockLocked: '已锁强模',
        dockUnconfigured: '未设执行模型',
        dockDisabled: '编排已关',
        dockSaved: '分流 {n} · 缓存 {hit}% · 省 ~{pct}%',
        dockCacheOnly: '缓存命中 {hit}%',
        dockReady: '就绪',
        dockBreakerWarn: '{n} 节点熔断',
        dockLock: '锁定强模型',
        dockUnlock: '恢复编排',
        kpiSavedTitle: '估算节省与缓存命中',
        kpiSavedSub: '{offloaded}/{calls} 步分流 · 缓存命中 {hit}%',
        kpiOffloadTitle: '已分流 Token',
        kpiOffloadSub: 'Executor {eTok} · Explorer {xTok}',
        kpiHealthTitle: '节点健康度',
        kpiHealthOk: '全部正常',
        kpiHealthOpen: '{n} 个熔断中',
        kpiHealthSub: '已监测 {total} 个模型（Planner {pCalls} 次调用）',
        resetStats: '清零统计',
        resetHealth: '重置熔断',
        cardCoreTitle: '核心控制开关',
        enabled: '启用智能编排',
        enabledDesc: '接管原生 /plan 切换、步级自适应思考、原生 Subagent 选模与熔断降级。',
        adaptiveEffort: '步级自适应思考（优先保缓存）',
        adaptiveEffortDesc: '保缓存同模降档、单次报错原地升一档自愈、连续干净工具自动微降思考省耗。',
        circuitBreaker: '基于历史遥测的健康熔断器',
        circuitBreakerDesc: '节点连续限流/超时自动冷却跳过，优先路由健康备选，冷却后单探针自动恢复。',
        routeSubagents: '自动优化原生 Subagent 选模',
        routeSubagentsDesc: '自动识别探索类/读写类原生子代理，分别分流到 Explorer 与 Executor。',
        cardModelsTitle: '模型角色与降级链',
        flowPlanner: 'Planner · 原生 /plan 强模',
        flowAdaptive: '自适应降思考 (保缓存)',
        flowExecutor: 'Executor · 执行阶段',
        flowExplorer: 'Explorer · 原生只读 Subagent',
        executorLabel: 'Executor 执行模型',
        executorHint: '在 /plan 批准执行且净收益划算时启用，并负责读写型原生 Subagent。',
        executorUnset: '未配置（仅执行自适应思考与熔断）',
        explorerLabel: 'Explorer 探索模型（可选）',
        explorerHint: '专供只读/调研型原生 Subagent；跟随默认时自动复用 Executor。',
        explorerFollow: '跟随 Executor（默认）',
        plannerEffortLabel: 'Planner 思考档位',
        plannerEffortHint: '留空默认沿用对话栏自选并在 /plan 时采用 auto-high；自适应档位会自动匹配各模型能力。',
        effortLabel: '思考档位',
        effortDefault: '沿用默认',
        effortFollowExec: '跟随 Executor 默认',
        effortPlannerInherit: '沿用当前模型 / 对话栏自选（推荐）',
        effortAutoMax: '自适应最高 (auto-max)',
        effortAutoHigh: '自适应高档 (auto-high)',
        effortAutoBalanced: '自适应适中 (auto-balanced)',
        effortAutoLow: '自适应轻度 (auto-low)',
        effortOff: '关闭 (off)',
        effortMinimal: '极简 (minimal)',
        effortLow: '低 (low)',
        effortMedium: '中 (medium)',
        effortHigh: '高 (high)',
        effortXhigh: '极高 (xhigh)',
        effortMax: '最大 (max)',
        manualToggle: '手动填写',
        manualHide: '收起手填',
        providerId: 'Provider ID',
        modelId: '模型 ID',
        multimodalTag: '图',
        fallbacksLabel: '降级备选链（主执行模型限流或超时时跳过熔断节点依次切换）',
        fallbacksEmpty: '未添加备选（失败且同模重试耗尽时将直接回退主强模型）',
        fallbackEffortLabel: '备选模型思考档位',
        addFallback: '+ 添加备选模型…',
        moveUp: '上移',
        moveDown: '下移',
        remove: '移除',
        advTitle: '安全网阈值与模型健康账本',
        advSub: '最大执行步数 · 连续报错升级 · 各模型实时熔断与返工遥测',
        advThresholds: '安全网与 Subagent 覆盖',
        advHealth: '实时模型健康账本（持久化保存）',
        noHealthData: '暂无模型调用遥测数据',
        overrideExplicitSubagentModel: '覆盖显式指定的 Subagent 模型',
        overrideExplicitDesc: '关闭时保留调用方单独指定的子代理模型。',
        maxExecuteSteps: '单轮最大执行步数',
        maxConsecutiveErrors: '连续工具报错升级阈值',
        healthClosed: '健康',
        healthOpen: '熔断冷却',
        healthHalfOpen: '半开探测',
        healthStats: '延迟 {lat} · 缓存 {hit} · 返工 {rework}',
        tracesTitle: '最近路由决策',
        noTraces: '暂无路由记录（发送对话消息后自动记录）',
        overridden: '已自定义',
        reset: '恢复默认',
        save: '保存配置',
        saving: '保存中…',
        saveFailed: '宿主未接受这些值，已保留供修改。',
        unavailable: '该插件当前未加载，暂时无法配置。',
        readOnly: '本部署的设置为只读。',
        reasonUnconfigured: '未设 Executor · 仅自适应模式',
        reasonDisabled: '编排器已停用',
        reasonLocked: '当前会话已锁定强模型',
        reasonSameModel: '与主模型相同 · 同模降思考',
        reasonPlanEnter: '进入原生 /plan · 强模型规划',
        reasonPlanTurn: '原生 /plan 会话 · 强模型',
        reasonAdaptiveLow: '步级自适应 · 轻度思考保缓存',
        reasonAdaptiveUp: '首次报错 · 同模升一档思考自愈',
        reasonAdaptiveStreak: '连续干净调用 · 微降思考档位',
        reasonCacheSwitch: '/plan 批准 · 成本精算切到 Execute',
        reasonCacheCold: '/plan 批准 · 主模缓存已冷切 Execute',
        reasonCacheNoSupport: '/plan 批准 · 无服务端缓存切 Execute',
        reasonCacheShort: '/plan 批准 · 短上下文直切 Execute',
        reasonCacheKeepLow: '/plan 批准 · 保 KV Cache 同模降思考',
        reasonCacheKeep: '/plan 批准 · 切模不划算留守主模',
        reasonSelfTuneRework: '自校准 · 执行模型返工率过高，留守主模',
        reasonSubExplorer: '只读原生 Subagent → Explorer',
        reasonSubExecutor: '读写原生 Subagent → Executor',
        reasonSubPreserve: '保留显式指定的 Subagent 模型',
        reasonCheckpoint: '达最大执行步数 · 回强模型复盘',
        reasonCapImage: '含图片且备选不支持 → 留守主模',
        reasonCapWindow: '上下文超备选窗口 → 留守主模',
      },
      en: {
        nav: 'Orchestrator',
        title: 'Model Orchestrator',
        intro: 'Deeply integrated with DSH native /plan. Prioritizes KV-cache-preserving adaptive effort, backed by telemetry circuit breaking and native subagent auto-routing.',
        statusRunning: 'Active',
        statusUnconfigured: 'Select Executor',
        statusDisabled: 'Disabled',
        dockPlan: 'Plan /plan',
        dockExecute: 'Execute',
        dockAdaptiveBurst: 'Adaptive Cache',
        dockEscalated: 'Escalated',
        dockIdle: 'Idle',
        dockLocked: 'Locked',
        dockUnconfigured: 'Executor Unset',
        dockDisabled: 'Disabled',
        dockSaved: '{n} offloaded · {hit}% cache · ~{pct}% saved',
        dockCacheOnly: '{hit}% cache hit',
        dockReady: 'Ready',
        dockBreakerWarn: '{n} open',
        dockLock: 'Lock Strong',
        dockUnlock: 'Resume',
        kpiSavedTitle: 'Savings & Cache Hit',
        kpiSavedSub: '{offloaded}/{calls} offloaded · {hit}% cache',
        kpiOffloadTitle: 'Offloaded Tokens',
        kpiOffloadSub: 'Executor {eTok} · Explorer {xTok}',
        kpiHealthTitle: 'Node Health',
        kpiHealthOk: 'All Healthy',
        kpiHealthOpen: '{n} Circuit Open',
        kpiHealthSub: '{total} models tracked ({pCalls} Planner calls)',
        resetStats: 'Reset Stats',
        resetHealth: 'Reset Breakers',
        cardCoreTitle: 'Core Controls',
        enabled: 'Enable Model Orchestrator',
        enabledDesc: 'Syncs with native /plan, step-level adaptive effort, native subagent routing, and circuit breaking.',
        adaptiveEffort: 'Step-level Adaptive Effort (Cache First)',
        adaptiveEffortDesc: 'Prefer same-model effort adjustments, bump +1 tier on first tool error, and ease effort on clean streaks.',
        circuitBreaker: 'Telemetry Circuit Breaker',
        circuitBreakerDesc: 'Automatically cools down repeatedly failing models, routes around them, and recovers via single-probe checks.',
        routeSubagents: 'Auto-route native subagents',
        routeSubagentsDesc: 'Route read-only/research subagents to Explorer and write subagents to Executor.',
        cardModelsTitle: 'Model Roles & Fallback Chain',
        flowPlanner: 'Planner · Native /plan',
        flowAdaptive: 'Adaptive Effort (Keep Cache)',
        flowExecutor: 'Executor · Approved Plan',
        flowExplorer: 'Explorer · Read-only Subagents',
        executorLabel: 'Executor Model',
        executorHint: 'Used after /plan approval when net-profitable, and for write subagents.',
        executorUnset: 'Unset (adaptive effort & circuit breaker only)',
        explorerLabel: 'Explorer Model (Optional)',
        explorerHint: 'Used for read-only/research subagents; falls back to Executor when unset.',
        explorerFollow: 'Follow Executor (default)',
        plannerEffortLabel: 'Planner Reasoning Effort',
        plannerEffortHint: 'Empty inherits composer selection (uses auto-high inside /plan); adaptive presets auto-map per model.',
        effortLabel: 'Reasoning Effort',
        effortDefault: 'Default',
        effortFollowExec: 'Follow Executor',
        effortPlannerInherit: 'Inherit model default / composer (Recommended)',
        effortAutoMax: 'Adaptive Max (auto-max)',
        effortAutoHigh: 'Adaptive High (auto-high)',
        effortAutoBalanced: 'Adaptive Balanced (auto-balanced)',
        effortAutoLow: 'Adaptive Low (auto-low)',
        effortOff: 'Off (off)',
        effortMinimal: 'Minimal',
        effortLow: 'Low',
        effortMedium: 'Medium',
        effortHigh: 'High',
        effortXhigh: 'XHigh',
        effortMax: 'Max',
        manualToggle: 'Manual input',
        manualHide: 'Hide manual',
        providerId: 'Provider ID',
        modelId: 'Model ID',
        multimodalTag: 'Img',
        fallbacksLabel: 'Fallback Chain (skips open circuit breakers sequentially)',
        fallbacksEmpty: 'No fallbacks (escalates directly to Planner after retries)',
        fallbackEffortLabel: 'Fallback reasoning effort',
        addFallback: '+ Add fallback model…',
        moveUp: 'Move up',
        moveDown: 'Move down',
        remove: 'Remove',
        advTitle: 'Safety Net & Live Health Ledger',
        advSub: 'Step checkpoints · Error escalation · Per-model circuit breaker & rework telemetry',
        advThresholds: 'Safety Net & Subagent Override',
        advHealth: 'Live Model Health Ledger (Persisted)',
        noHealthData: 'No model telemetry recorded yet',
        overrideExplicitSubagentModel: 'Override explicit subagent model',
        overrideExplicitDesc: 'When off, preserves models explicitly chosen by subagent callers.',
        maxExecuteSteps: 'Max Execute Steps',
        maxConsecutiveErrors: 'Error Escalation Threshold',
        healthClosed: 'Healthy',
        healthOpen: 'Open',
        healthHalfOpen: 'Half-Open',
        healthStats: 'Lat {lat} · Cache {hit} · Rework {rework}',
        tracesTitle: 'Recent Routing Decisions',
        noTraces: 'No routing decisions recorded yet',
        overridden: 'Customized',
        reset: 'Reset',
        save: 'Save Changes',
        saving: 'Saving…',
        saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
        unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
        readOnly: 'This deployment stores settings read-only.',
        reasonUnconfigured: 'Executor unset · Adaptive only',
        reasonDisabled: 'Orchestrator disabled',
        reasonLocked: 'Session locked to Planner',
        reasonSameModel: 'Same as primary model · Effort lowered',
        reasonPlanEnter: 'Native /plan · Strong Planner',
        reasonPlanTurn: 'Native /plan active · Planner',
        reasonAdaptiveLow: 'Adaptive · Short turn low effort',
        reasonAdaptiveUp: 'Adaptive · +1 tier on tool error',
        reasonAdaptiveStreak: 'Adaptive · Effort eased on clean streak',
        reasonCacheSwitch: '/plan approved · Switched to Execute',
        reasonCacheCold: '/plan approved · Planner cold -> Execute',
        reasonCacheNoSupport: '/plan approved · No provider cache -> Execute',
        reasonCacheShort: '/plan approved · Short context -> Execute',
        reasonCacheKeepLow: '/plan approved · Kept KV cache (lower effort)',
        reasonCacheKeep: '/plan approved · Preserved Planner KV cache',
        reasonSelfTuneRework: 'Self-tuning · Executor rework too high, kept Planner',
        reasonSubExplorer: 'Read-only subagent -> Explorer',
        reasonSubExecutor: 'Write subagent -> Executor',
        reasonSubPreserve: 'Preserved explicit subagent model',
        reasonCheckpoint: 'Step checkpoint -> Planner',
        reasonCapImage: 'Image unsupported -> Planner',
        reasonCapWindow: 'Exceeds window -> Planner',
      },
    };

    const REASON_KEYS = {
      'bypass:executor-unconfigured': 'reasonUnconfigured',
      'bypass:disabled': 'reasonDisabled',
      'bypass:session-locked': 'reasonLocked',
      'bypass:same-as-main-model': 'reasonSameModel',
      'native-plan:enter': 'reasonPlanEnter',
      'native-plan:turn': 'reasonPlanTurn',
      'adaptive:short-turn-low-effort': 'reasonAdaptiveLow',
      'adaptive:same-model-low-effort': 'reasonSameModel',
      'cache-guard:net-savings-switch': 'reasonCacheSwitch',
      'cache-guard:planner-cold-switch': 'reasonCacheCold',
      'cache-guard:no-provider-cache-switch': 'reasonCacheNoSupport',
      'cache-guard:short-context-switch': 'reasonCacheShort',
      'cache-guard:preserve-cache-low-effort': 'reasonCacheKeepLow',
      'cache-guard:preserve-planner-cache': 'reasonCacheKeep',
      'self-tuning:executor-high-rework': 'reasonSelfTuneRework',
      'subagent:explorer': 'reasonSubExplorer',
      'subagent:executor': 'reasonSubExecutor',
      'subagent:preserve-explicit-model': 'reasonSubPreserve',
      'capability:image-unsupported': 'reasonCapImage',
      'capability:context-window': 'reasonCapWindow',
    };

    function fill(template, vars) {
      return String(template).replace(/\{(\w+)\}/g, (whole, key) => (key in vars ? String(vars[key]) : whole));
    }

    function formatTokens(n) {
      const val = Number(n) || 0;
      if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
      if (val >= 1_000) return `${(val / 1_000).toFixed(1)}K`;
      return String(val);
    }

    function formatReason(reason, t) {
      if (!reason) return '';
      if (REASON_KEYS[reason]) return t(REASON_KEYS[reason]);
      if (reason.startsWith('adaptive:effort-up-on-error')) return t('reasonAdaptiveUp');
      if (reason.startsWith('adaptive:effort-down-streak')) return t('reasonAdaptiveStreak');
      if (reason.startsWith('checkpoint:max-execute-steps')) return t('reasonCheckpoint');
      return reason;
    }

    function detectLocaleDict(localeSvc) {
      let id = '';
      try {
        const snap = localeSvc?.getLocale?.();
        if (snap && typeof snap === 'object') id = String(snap.id || snap.locale || '');
      } catch { /* fallback */ }
      return id && !/^zh/i.test(id) ? DICTS.en : DICTS.zh;
    }

    function makeTranslator(localeSvc) {
      if (localeSvc && typeof localeSvc.bind === 'function') {
        try {
          const bound = localeSvc.bind(NS);
          if (typeof bound === 'function') return bound;
        } catch { /* fallback */ }
      }
      const dict = detectLocaleDict(localeSvc);
      return (key) => (dict[key] !== undefined ? dict[key] : key);
    }

    function groupModelsByProvider(models) {
      const map = new Map();
      for (const m of models) {
        if (!m?.provider || !m?.model) continue;
        let group = map.get(m.provider);
        if (!group) {
          group = { provider: m.provider, providerName: m.providerName || m.provider, models: [] };
          map.set(m.provider, group);
        }
        group.models.push(m);
      }
      return [...map.values()];
    }

    function encodeModelPair(provider, model) {
      if (!provider || !model) return '';
      return JSON.stringify([provider, model]);
    }

    function decodeModelPair(val) {
      if (!val) return ['', ''];
      try {
        const arr = JSON.parse(val);
        if (Array.isArray(arr) && arr.length === 2) {
          return [String(arr[0] || ''), String(arr[1] || '')];
        }
      } catch { /* noop */ }
      return ['', ''];
    }

    function splitFallbackEntry(line) {
      const clean = String(line || '').trim();
      const atIdx = clean.lastIndexOf('@');
      if (atIdx > 0) {
        return { ref: clean.slice(0, atIdx).trim(), effort: clean.slice(atIdx + 1).trim() };
      }
      return { ref: clean, effort: '' };
    }

    function formatFallbackEntry(ref, effort) {
      const cleanRef = String(ref || '').trim();
      const cleanEff = String(effort || '').trim();
      return cleanEff ? `${cleanRef}@${cleanEff}` : cleanRef;
    }

    function effortLabel(val, t, mode = false) {
      if (!val) {
        if (mode === true || mode === 'planner') return t('effortPlannerInherit');
        if (mode === 'fallback') return t('effortFollowExec');
        return t('effortDefault');
      }
      const map = {
        off: 'effortOff',
        none: 'effortOff',
        'auto-max': 'effortAutoMax',
        'auto-high': 'effortAutoHigh',
        'auto-balanced': 'effortAutoBalanced',
        'auto-low': 'effortAutoLow',
        minimal: 'effortMinimal',
        low: 'effortLow',
        medium: 'effortMedium',
        high: 'effortHigh',
        xhigh: 'effortXhigh',
        max: 'effortMax',
      };
      return map[val] ? t(map[val]) : val;
    }

    // ---- Shared polling store ----------------------------------------------

    const statusStore = {
      snapshot: null,
      listeners: new Set(),
      timer: null,
      inflight: false,
      lastSessionId: '',

      subscribe(fn) {
        this.listeners.add(fn);
        if (this.listeners.size === 1) this.start();
        if (this.snapshot !== null) fn(this.snapshot);
        return () => {
          this.listeners.delete(fn);
          if (this.listeners.size === 0) this.stop();
        };
      },

      emit() {
        for (const fn of this.listeners) fn(this.snapshot);
      },

      setSessionHint(sessionId) {
        if (sessionId && sessionId !== this.lastSessionId) {
          this.lastSessionId = sessionId;
          void this.refresh();
        }
      },

      async refresh() {
        if (this.inflight || typeof fetch !== 'function') return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        this.inflight = true;
        try {
          const qs = this.lastSessionId ? `?sessionId=${encodeURIComponent(this.lastSessionId)}` : '';
          const res = await fetch(`/orchestrator/status${qs}`);
          if (!res.ok) return;
          this.snapshot = await res.json();
          this.emit();
        } catch {
          /* keep last snapshot */
        } finally {
          this.inflight = false;
        }
      },

      async toggleLock(sessionId, locked) {
        if (!sessionId || typeof fetch !== 'function') return;
        try {
          const res = await fetch('/orchestrator/session-lock', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, locked }),
          });
          if (!res.ok) return;
          this.snapshot = await res.json();
          this.emit();
        } catch { /* noop */ }
      },

      async resetStats() {
        if (typeof fetch !== 'function') return;
        try {
          await fetch('/orchestrator/reset-stats', { method: 'POST' });
          await this.refresh();
        } catch { /* noop */ }
      },

      async resetHealth() {
        if (typeof fetch !== 'function') return;
        try {
          await fetch('/orchestrator/reset-health', { method: 'POST' });
          await this.refresh();
        } catch { /* noop */ }
      },

      start() {
        void this.refresh();
        if (typeof window !== 'undefined' && this.timer === null) {
          this.timer = window.setInterval(() => { void this.refresh(); }, POLL_MS);
        }
      },

      stop() {
        if (this.timer !== null && typeof window !== 'undefined') {
          window.clearInterval(this.timer);
          this.timer = null;
        }
      },
    };

    // ---- Native DSH-token CSS ----------------------------------------------

    const CSS = `
.orch-dock{display:flex;align-items:center;gap:8px;padding:4px 10px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.26));border-radius:999px;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:12px;line-height:18px;max-width:100%;flex-wrap:wrap}
.orch-badge{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-weight:500;font-size:11px;line-height:16px;white-space:nowrap}
.orch-dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.orch-badge-plan{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#0284c7) 14%,transparent);color:var(--dsw-alias-state-business-primary,#0284c7)}
.orch-badge-exec{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#059669) 14%,transparent);color:var(--dsw-alias-state-success-primary,#059669)}
.orch-badge-review{background:color-mix(in srgb,var(--dsw-alias-state-warn-label,#d97706) 16%,transparent);color:var(--dsw-alias-state-warn-label,#d97706)}
.orch-badge-locked{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 14%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626)}
.orch-badge-muted{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,inherit)}
.orch-model{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary,inherit);white-space:nowrap}
.orch-saved{white-space:nowrap;font-variant-numeric:tabular-nums;font-size:12px;color:var(--dsw-alias-label-tertiary,inherit)}
.orch-btn{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;height:28px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.32));border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background 120ms ease}
.orch-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1))}
.orch-btn-primary{background:var(--dsw-alias-brand-primary,#4d6bfe);border-color:var(--dsw-alias-brand-primary,#4d6bfe);color:#fff}
.orch-btn-primary:hover:not(:disabled){filter:brightness(1.06);background:var(--dsw-alias-brand-primary,#4d6bfe)}
.orch-btn:disabled{opacity:.5;cursor:not-allowed}
.orch-form{display:flex;flex-direction:column;gap:14px}
.orch-banner{padding:10px 12px;border-radius:var(--dsw-radius-md,8px);border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.26));background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.06));font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,inherit)}
.orch-banner-err{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 45%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 8%,transparent)}
.orch-savebar{position:sticky;bottom:8px;z-index:2;display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:10px 14px;border-radius:var(--dsw-radius-lg,12px);border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.28));background:var(--dsw-alias-bg-module-platform,var(--dsh-alias-fill-primary,#fff));box-shadow:0 4px 16px rgba(0,0,0,.08)}

.orch-section{max-width:740px;color:var(--dsw-alias-label-primary,var(--dsh-alias-label-primary,inherit));font:inherit;display:flex;flex-direction:column;gap:14px;padding-bottom:28px}
.orch-head{display:flex;flex-direction:column;gap:6px}
.orch-head-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.orch-head-actions{display:flex;align-items:center;gap:8px}
.orch-heading{margin:0;font-size:18px;line-height:26px;font-weight:500;color:var(--dsw-alias-label-primary,inherit)}
.orch-intro{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary,inherit)}

.orch-kpi-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
@media (max-width:600px){.orch-kpi-grid{grid-template-columns:1fr}}
.orch-kpi{padding:12px 14px;border-radius:var(--dsw-radius-lg,12px);border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2));background:var(--dsw-alias-bg-module-platform,var(--dsh-alias-fill-secondary,rgba(128,128,128,.04)));display:flex;flex-direction:column;gap:4px}
.orch-kpi-title{font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-label-tertiary,inherit)}
.orch-kpi-value{font-size:20px;line-height:26px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,inherit)}
.orch-kpi-accent{color:var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary,#059669))}
.orch-kpi-warn{color:var(--dsw-alias-state-error-primary,#dc2626)}
.orch-kpi-sub{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit);font-variant-numeric:tabular-nums}

.orch-card{border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:var(--dsw-radius-lg,12px);padding:14px 16px;display:flex;flex-direction:column;gap:14px;background:var(--dsw-alias-bg-module-platform,var(--dsh-alias-fill-secondary,transparent))}
.orch-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:14px;line-height:22px;font-weight:500;color:var(--dsw-alias-label-primary,inherit)}
.orch-divider{height:0.5px;background:var(--dsw-alias-border-l2,rgba(128,128,128,.18))}

.orch-row{display:flex;align-items:center;justify-content:space-between;gap:16px}
.orch-row-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.orch-row-title{display:flex;align-items:center;gap:6px;font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary,inherit)}
.orch-row-desc{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,inherit)}

.orch-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3,rgba(128,128,128,.35));cursor:pointer;transition:background 120ms ease}
.orch-switch[aria-checked='true']{background:var(--dsw-alias-brand-primary,var(--dsw-alias-state-business-primary,#0284c7))}
.orch-switch:disabled{cursor:default;opacity:.5}
.orch-switch:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#0284c7));outline-offset:2px}
.orch-switch-thumb{display:block;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-label-primary-foreground,#fff);transition:transform 120ms ease;box-shadow:0 1px 2px rgba(0,0,0,.18)}
.orch-switch[aria-checked='false'] .orch-switch-thumb{background:var(--dsw-alias-switch-thumb,#fff)}
.orch-switch[aria-checked='true'] .orch-switch-thumb{transform:translateX(16px)}

.orch-flow{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:8px 10px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.16))}
.orch-flow-arrow{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);font-weight:500}

.orch-model-row{display:grid;grid-template-columns:minmax(0,1fr) 168px;gap:8px;align-items:center}
@media (max-width:560px){.orch-model-row{grid-template-columns:1fr}}
.orch-field{display:flex;flex-direction:column;gap:6px}
.orch-labelrow{display:flex;align-items:center;justify-content:space-between;gap:8px}
.orch-labelleft{display:flex;align-items:center;gap:6px;font-size:12px;line-height:18px}
.orch-label{font-weight:500;color:var(--dsw-alias-label-secondary,inherit)}
.orch-small-badge{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,inherit);border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.3));border-radius:var(--dsw-radius-sm,4px);padding:0 5px}
.orch-link-btn{font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#0284c7));background:none;border:0;cursor:pointer;padding:0}
.orch-link-btn:hover{text-decoration:underline}

.orch-input,.orch-select{box-sizing:border-box;width:100%;height:32px;padding:0 10px;border:0.5px solid var(--dsw-alias-border-l4,rgba(128,128,128,.34));border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:13px;line-height:20px}
.orch-input:focus,.orch-select:focus{outline:none;border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#0284c7));box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#0284c7) 18%,transparent)}
.orch-input::placeholder{color:var(--dsw-alias-label-dimmed,var(--dsw-alias-label-tertiary,inherit))}

.orch-fb-list{display:flex;flex-direction:column;gap:6px}
.orch-fb-item{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 8px 5px 10px;border-radius:var(--dsw-radius-md,8px);border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.24));background:var(--dsw-alias-bg-layer-1,transparent);font-size:12px;line-height:18px}
.orch-fb-name{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;color:var(--dsw-alias-label-primary,inherit);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.orch-fb-actions{display:flex;align-items:center;gap:6px;flex:none}
.orch-fb-effort{width:138px;height:26px;padding:0 8px;font-size:12px;line-height:18px;flex:none}
.orch-icon-btn{box-sizing:border-box;appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-tertiary,inherit);border-radius:var(--dsw-radius-sm,6px);width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;font-size:12px;cursor:pointer}
.orch-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,inherit)}
.orch-icon-btn:disabled{opacity:.35;cursor:default}

.orch-disclosure-btn{box-sizing:border-box;appearance:none;width:100%;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-module-platform,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;cursor:pointer;text-align:left;transition:background 120ms ease}
.orch-disclosure-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.05))}
.orch-disclosure-btn[aria-expanded='true']{border-bottom-left-radius:0;border-bottom-right-radius:0;border-bottom-color:transparent}
.orch-disclosure-panel{border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-top:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.16));border-bottom-left-radius:var(--dsw-radius-lg,12px);border-bottom-right-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-module-platform,transparent);padding:14px 16px;display:flex;flex-direction:column;gap:14px}
.orch-subhead{font-size:11px;line-height:16px;font-weight:600;letter-spacing:.03em;color:var(--dsw-alias-label-tertiary,inherit)}
.orch-grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
@media (max-width:560px){.orch-grid-2{grid-template-columns:1fr}}

.orch-trace-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 10px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04));border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.14));font-size:12px;line-height:18px;flex-wrap:wrap}
.orch-trace-left{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.orch-trace-reason{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit)}
`;

    const cssTagId = '@zhuyeqi/dsh-plugin-orchestrator/client.css';
    function ensureStyles() {
      try {
        if (typeof document === 'undefined') return;
        let tag = document.querySelector(`style[data-plugin-css=${JSON.stringify(cssTagId)}]`);
        if (!tag) {
          tag = document.createElement('style');
          tag.dataset.pluginCss = cssTagId;
          document.head.appendChild(tag);
        }
        if (tag.textContent !== CSS) {
          tag.textContent = CSS;
        }
      } catch { /* cosmetic */ }
    }

    // ---- Field specs (15 lean fields) --------------------------------------

    function boolSpec(field, fallback) {
      return {
        field,
        format: (v) => ((v === undefined ? fallback : Boolean(v)) ? 'true' : 'false'),
        parse: (text) => ({ kind: 'set', value: text === 'true' || text === true }),
      };
    }

    function strSpec(field, fallback = '') {
      return {
        field,
        format: (v) => (typeof v === 'string' ? v : fallback),
        parse: (text) => ({ kind: 'set', value: String(text ?? '').trim() }),
      };
    }

    function numSpec(field, fallback) {
      return {
        field,
        format: (v) => (Number.isFinite(Number(v)) ? String(v) : String(fallback)),
        parse: (text) => {
          const n = Number(text);
          if (!Number.isFinite(n)) return undefined;
          return { kind: 'set', value: Math.trunc(n) };
        },
      };
    }

    function linesSpec(field) {
      return {
        field,
        format: (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length > 0).join('\n') : ''),
        parse: (text) => ({
          kind: 'set',
          value: String(text ?? '').split('\n').map((s) => s.trim()).filter(Boolean),
        }),
      };
    }

    const FIELD_SPECS = [
      boolSpec('enabled', true),
      strSpec('executorProvider', ''),
      strSpec('executorModel', ''),
      strSpec('executorReasoningEffort', 'auto-low'),
      linesSpec('executorFallbacks'),
      strSpec('explorerProvider', ''),
      strSpec('explorerModel', ''),
      strSpec('explorerReasoningEffort', 'off'),
      strSpec('plannerReasoningEffort', ''),
      boolSpec('adaptiveEffort', true),
      boolSpec('circuitBreaker', true),
      boolSpec('routeSubagents', true),
      boolSpec('overrideExplicitSubagentModel', false),
      numSpec('maxExecuteSteps', 10),
      numSpec('maxConsecutiveErrors', 2),
    ];

    // ---- Self-contained ConfigForm model -----------------------------------

    function createLocalSettingsFormModel(scope, specs) {
      const specMap = new Map(specs.map((s) => [s.field, s]));
      const drafts = new Map();
      const listeners = new Set();
      let saving = false;
      let saveFailed = false;
      let version = 0;

      const emit = () => {
        version += 1;
        for (const fn of listeners) fn();
      };

      const unsubScope = typeof scope?.subscribe === 'function'
        ? scope.subscribe(() => emit())
        : () => {};

      function readScopeSnap() {
        const raw = typeof scope?.getSnapshot === 'function' ? scope.getSnapshot() : null;
        if (!raw || typeof raw !== 'object') {
          return { status: 'ready', value: {}, base: {}, user: {}, writable: true, revision: undefined };
        }
        return {
          status: raw.status || 'ready',
          value: raw.value && typeof raw.value === 'object' ? raw.value : {},
          base: raw.base && typeof raw.base === 'object' ? raw.base : {},
          user: raw.user && typeof raw.user === 'object' ? raw.user : {},
          writable: raw.writable !== false,
          revision: raw.revision,
        };
      }

      function fieldState(name) {
        const spec = specMap.get(name);
        const snap = readScopeSnap();
        const serverVal = snap.value[name];
        const baseVal = snap.base[name];
        const serverText = spec ? spec.format(serverVal) : String(serverVal ?? '');
        const serverOverridden = Object.prototype.hasOwnProperty.call(snap.user, name) && snap.user[name] !== undefined;
        const draft = drafts.get(name);

        if (!draft) {
          return { text: serverText, overridden: serverOverridden, dirty: false, invalid: false };
        }
        if (draft.kind === 'unset') {
          const baseText = spec ? spec.format(baseVal) : String(baseVal ?? '');
          return { text: baseText, overridden: false, dirty: serverOverridden, invalid: false };
        }
        const parsed = spec ? spec.parse(draft.text) : { kind: 'set', value: draft.text };
        return {
          text: draft.text,
          overridden: serverOverridden || draft.text !== serverText,
          dirty: draft.text !== serverText,
          invalid: parsed === undefined,
        };
      }

      function shellState() {
        const snap = readScopeSnap();
        let dirty = false;
        let valid = true;
        for (const spec of specs) {
          const st = fieldState(spec.field);
          if (st.dirty) dirty = true;
          if (st.invalid) valid = false;
        }
        return {
          status: snap.status,
          writable: snap.writable && snap.status !== 'unavailable',
          dirty,
          valid,
          saving,
          saveFailed,
        };
      }

      function bind(selector) {
        let cachedVersion = -1;
        let cachedValue = null;
        return {
          subscribe: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          getSnapshot: () => {
            if (cachedVersion !== version) {
              cachedVersion = version;
              cachedValue = selector();
            }
            return cachedValue;
          },
        };
      }

      function actions() {
        return {
          edit(field, text) {
            saveFailed = false;
            drafts.set(field, { kind: 'edit', text: String(text ?? '') });
            emit();
          },
          resetField(field) {
            saveFailed = false;
            drafts.set(field, { kind: 'unset' });
            emit();
          },
          discard() {
            saveFailed = false;
            drafts.clear();
            emit();
          },
          async save() {
            const snap = readScopeSnap();
            if (!snap.writable || saving) return;
            const ops = [];
            for (const [field, draft] of drafts.entries()) {
              const spec = specMap.get(field);
              if (!spec) continue;
              if (draft.kind === 'unset') {
                ops.push({ op: 'unset', path: [field] });
                continue;
              }
              const parsed = spec.parse(draft.text);
              if (parsed === undefined) {
                saveFailed = true;
                emit();
                return;
              }
              if (parsed.kind === 'unset') ops.push({ op: 'unset', path: [field] });
              else ops.push({ op: 'set', path: [field], value: parsed.value });
            }
            if (ops.length === 0) {
              drafts.clear();
              emit();
              return;
            }
            saving = true;
            saveFailed = false;
            emit();
            try {
              const ok = typeof scope?.mutate === 'function'
                ? await scope.mutate(ops, snap.revision)
                : true;
              if (ok !== false) {
                drafts.clear();
              } else {
                saveFailed = true;
              }
            } catch {
              saveFailed = true;
            } finally {
              saving = false;
              emit();
            }
          },
        };
      }

      return {
        field: fieldState,
        shell: shellState,
        bind,
        actions,
        dispose() {
          unsubScope();
          listeners.clear();
          drafts.clear();
        },
      };
    }

    function LocalSettingsForm({ labels, state, onSave, onDiscard, children }) {
      const notices = [];
      if (state.status === 'unavailable') {
        notices.push(h('div', { key: 'unavail', className: 'orch-banner' }, labels.unavailable));
      } else if (!state.writable) {
        notices.push(h('div', { key: 'ro', className: 'orch-banner' }, labels.readOnly));
      }
      if (state.saveFailed) {
        notices.push(h('div', { key: 'err', className: 'orch-banner orch-banner-err' }, labels.saveFailed));
      }
      return h('form', {
        className: 'orch-form',
        onSubmit: (e) => {
          e.preventDefault();
          void onSave?.();
        },
      }, [
        ...notices,
        ...(Array.isArray(children) ? children : [children]),
        state.dirty && state.writable
          ? h('div', { key: 'savebar', className: 'orch-savebar' }, [
              h('button', {
                key: 'discard',
                type: 'button',
                className: 'orch-btn',
                disabled: state.saving,
                onClick: () => onDiscard?.(),
              }, labels.reset || 'Reset'),
              h('button', {
                key: 'save',
                type: 'submit',
                className: 'orch-btn orch-btn-primary',
                disabled: state.saving || state.valid === false,
              }, state.saving ? labels.saving : labels.save),
            ])
          : null,
      ]);
    }

    // ---- Shared UI atoms ---------------------------------------------------

    function ToggleSwitch({ checked, disabled, onChange, ariaLabel }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': ariaLabel,
        className: 'orch-switch',
        disabled,
        onClick: () => { if (!disabled) onChange(!checked); },
      }, h('span', { className: 'orch-switch-thumb' }));
    }

    function GroupedModelSelect({
      valuePair,
      groups,
      emptyLabel,
      disabled,
      onSelectPair,
      t,
    }) {
      const [curProvider, curModel] = decodeModelPair(valuePair);
      const hasKnown = !curProvider || !curModel || groups.some(
        (g) => g.provider === curProvider && g.models.some((m) => m.model === curModel),
      );

      return h('select', {
        className: 'orch-select',
        value: valuePair,
        disabled,
        onChange: (e) => {
          const [p, m] = decodeModelPair(e.target.value);
          onSelectPair(p, m);
        },
      }, [
        h('option', { key: '__empty__', value: '' }, emptyLabel),
        !hasKnown
          ? h('option', { key: '__custom__', value: valuePair }, `${curProvider}/${curModel}`)
          : null,
        ...groups.map((g) => h('optgroup', { key: g.provider, label: g.providerName },
          g.models.map((m) => {
            const hasImg = Array.isArray(m.inputModalities) && m.inputModalities.includes('image');
            const label = m.name && m.name !== m.model
              ? `${m.name} (${m.model})${hasImg ? ` [${t('multimodalTag')}]` : ''}`
              : `${m.model}${hasImg ? ` [${t('multimodalTag')}]` : ''}`;
            return h('option', {
              key: `${g.provider}/${m.model}`,
              value: encodeModelPair(g.provider, m.model),
            }, label);
          }),
        )),
      ]);
    }

    // ---- Dock component ----------------------------------------------------

    function extractSessionHint(props) {
      if (props?.sessionId) return String(props.sessionId);
      if (props?.agentId) return String(props.agentId);
      try {
        if (typeof window !== 'undefined') {
          const url = new URL(window.location.href);
          const qp = url.searchParams.get('session') || url.searchParams.get('sessionId');
          if (qp) return qp;
        }
      } catch { /* noop */ }
      return '';
    }

    function OrchestratorDock(props) {
      ensureStyles();
      const { t } = props;
      const [snap, setSnap] = React.useState(statusStore.snapshot);
      const hint = extractSessionHint(props);

      React.useEffect(() => {
        if (hint) statusStore.setSessionHint(hint);
      }, [hint]);

      React.useEffect(() => statusStore.subscribe(setSnap), []);

      if (!snap) return null;
      if (!snap.enabled) {
        return h('div', { className: 'orch-dock' }, [
          h('span', { key: 'b', className: 'orch-badge orch-badge-muted' }, [
            h('span', { key: 'd', className: 'orch-dot' }),
            t('dockDisabled'),
          ]),
        ]);
      }

      const sess = snap.session;
      const sessionId = sess?.sessionId || hint || snap.activeSessionId || '';
      const locked = Boolean(sess?.locked);
      const phase = sess?.phase || 'idle';

      let badgeClass = 'orch-badge orch-badge-muted';
      let badgeText = t('dockIdle');
      if (locked) {
        badgeClass = 'orch-badge orch-badge-locked';
        badgeText = t('dockLocked');
      } else if (phase === 'plan') {
        badgeClass = 'orch-badge orch-badge-plan';
        badgeText = t('dockPlan');
      } else if (phase === 'execute') {
        badgeClass = 'orch-badge orch-badge-exec';
        badgeText = t('dockExecute');
      } else if (phase === 'adaptive-burst') {
        badgeClass = 'orch-badge orch-badge-plan';
        badgeText = t('dockAdaptiveBurst');
      } else if (phase === 'escalated') {
        badgeClass = 'orch-badge orch-badge-review';
        badgeText = t('dockEscalated');
      } else if (!snap.configured) {
        badgeClass = 'orch-badge orch-badge-muted';
        badgeText = t('dockUnconfigured');
      }

      const target = sess?.activeTarget;
      const modelLabel = target?.provider && target?.model
        ? `${target.model}${target.reasoningEffort ? ` · ${target.reasoningEffort}` : ''}`
        : (snap.rules?.executorTarget ? `-> ${snap.rules.executorTarget}` : '');

      const healthList = Array.isArray(snap.modelHealth) ? snap.modelHealth : [];
      const openCount = healthList.filter((m) => m.state === 'open').length;

      const savings = snap.savings || { offloadedCalls: 0, savedPercent: 0, cacheHitRatePct: 0 };
      const savingsText = savings.offloadedCalls > 0
        ? fill(t('dockSaved'), {
            n: savings.offloadedCalls,
            hit: savings.cacheHitRatePct || 0,
            pct: savings.savedPercent || 0,
          })
        : (savings.cacheHitRatePct > 0
            ? fill(t('dockCacheOnly'), { hit: savings.cacheHitRatePct })
            : t('dockReady'));

      return h('div', { className: 'orch-dock' }, [
        h('span', { key: 'b', className: badgeClass }, [
          h('span', { key: 'd', className: 'orch-dot' }),
          badgeText,
        ]),
        modelLabel ? h('span', { key: 'm', className: 'orch-model', title: target ? `${target.provider}/${target.model}` : '' }, modelLabel) : null,
        openCount > 0
          ? h('span', { key: 'cb', className: 'orch-badge orch-badge-locked' }, [
              h('span', { key: 'd', className: 'orch-dot' }),
              fill(t('dockBreakerWarn'), { n: openCount }),
            ])
          : null,
        h('span', { key: 's', className: 'orch-saved' }, savingsText),
        sessionId
          ? h('button', {
              key: 'lock',
              type: 'button',
              className: 'orch-btn',
              onClick: () => void statusStore.toggleLock(sessionId, !locked),
            }, locked ? t('dockUnlock') : t('dockLock'))
          : null,
      ]);
    }

    // ---- Settings section --------------------------------------------------

    function OrchestratorSettings({ t, store, actions }) {
      ensureStyles();
      const formState = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
      const [statusSnap, setStatusSnap] = React.useState(statusStore.snapshot);
      const [manualExec, setManualExec] = React.useState(false);
      const [manualExp, setManualExp] = React.useState(false);
      const [showAdvanced, setShowAdvanced] = React.useState(false);
      const [showTraces, setShowTraces] = React.useState(false);
      React.useEffect(() => statusStore.subscribe(setStatusSnap), []);

      const shell = formState.shell;
      const disabled = !shell.writable || shell.saving;
      const isEnabled = formState.enabled?.text !== 'false';

      const sav = statusSnap?.savings || {
        calls: 0, offloadedCalls: 0, offloadedTokens: 0, savedPercent: 0, cacheHitRatePct: 0,
        plannerCalls: 0, plannerTokens: 0, executorCalls: 0, executorTokens: 0, explorerCalls: 0, explorerTokens: 0,
      };
      const models = Array.isArray(statusSnap?.availableModels) ? statusSnap.availableModels : [];
      const modelGroups = groupModelsByProvider(models);
      const healthList = Array.isArray(statusSnap?.modelHealth) ? statusSnap.modelHealth : [];
      const openBreakers = healthList.filter((m) => m.state === 'open').length;
      const traces = Array.isArray(statusSnap?.traces) ? statusSnap.traces.slice(0, 10) : [];

      const execProv = formState.executorProvider?.text ?? '';
      const execModel = formState.executorModel?.text ?? '';
      const expProv = formState.explorerProvider?.text ?? '';
      const expModel = formState.explorerModel?.text ?? '';
      const isConfigured = Boolean(execProv && execModel);

      const fallbackLines = String(formState.executorFallbacks?.text ?? '')
        .split('\n').map((s) => s.trim()).filter(Boolean);

      const updateFallbacks = (nextList) => actions.edit('executorFallbacks', nextList.join('\n'));
      const moveFallback = (idx, dir) => {
        const next = [...fallbackLines];
        const target = idx + dir;
        if (target < 0 || target >= next.length) return;
        [next[idx], next[target]] = [next[target], next[idx]];
        updateFallbacks(next);
      };

      const fieldTag = (field) => (formState[field]?.overridden
        ? h('span', { key: `o-${field}`, className: 'orch-small-badge' }, t('overridden'))
        : null);

      const resetLink = (field) => (formState[field]?.overridden
        ? h('button', {
            key: `r-${field}`,
            type: 'button',
            className: 'orch-link-btn',
            disabled,
            onClick: () => actions.resetField(field),
          }, t('reset'))
        : null);

      const switchRow = (field, labelKey, descKey) => {
        const checked = formState[field]?.text === 'true';
        return h('div', { key: field, className: 'orch-row' }, [
          h('div', { key: 'txt', className: 'orch-row-text' }, [
            h('div', { key: 't', className: 'orch-row-title' }, [
              h('span', { key: 'l' }, t(labelKey)),
              fieldTag(field),
              resetLink(field),
            ]),
            h('div', { key: 'd', className: 'orch-row-desc' }, t(descKey)),
          ]),
          h(ToggleSwitch, {
            key: 'sw',
            checked,
            disabled,
            ariaLabel: t(labelKey),
            onChange: (nextVal) => actions.edit(field, nextVal ? 'true' : 'false'),
          }),
        ]);
      };

      const numInput = (field, labelKey, placeholder = '') => h('div', { key: field, className: 'orch-field' }, [
        h('div', { key: 'lr', className: 'orch-labelrow' }, [
          h('div', { key: 'll', className: 'orch-labelleft' }, [
            h('span', { key: 'l', className: 'orch-label' }, t(labelKey)),
            fieldTag(field),
          ]),
          resetLink(field),
        ]),
        h('input', {
          key: 'in',
          type: 'text',
          className: 'orch-input',
          value: formState[field]?.text ?? '',
          placeholder,
          disabled,
          onChange: (e) => actions.edit(field, e.target.value),
        }),
      ]);

      const effortSelect = (field) => {
        const curVal = formState[field]?.text ?? '';
        const opts = curVal && !EFFORT_OPTIONS.includes(curVal) ? [...EFFORT_OPTIONS, curVal] : EFFORT_OPTIONS;
        return h('select', {
          key: `eff-${field}`,
          className: 'orch-select',
          value: curVal,
          disabled,
          'aria-label': t('effortLabel'),
          onChange: (e) => actions.edit(field, e.target.value),
        }, opts.map((opt) => h('option', { key: opt || 'default', value: opt }, effortLabel(opt, t, false))));
      };

      const plannerEffortSelect = (field) => {
        const curVal = formState[field]?.text ?? '';
        const opts = curVal && !PLANNER_EFFORT_OPTIONS.includes(curVal)
          ? [...PLANNER_EFFORT_OPTIONS, curVal]
          : PLANNER_EFFORT_OPTIONS;
        return h('select', {
          key: `peff-${field}`,
          className: 'orch-select',
          value: curVal,
          disabled,
          'aria-label': t('plannerEffortLabel'),
          onChange: (e) => actions.edit(field, e.target.value),
        }, opts.map((opt) => h('option', { key: opt || 'default', value: opt }, effortLabel(opt, t, true))));
      };

      let statusBadgeClass = 'orch-badge orch-badge-muted';
      let statusBadgeText = t('statusDisabled');
      if (isEnabled && isConfigured) {
        statusBadgeClass = 'orch-badge orch-badge-exec';
        statusBadgeText = t('statusRunning');
      } else if (isEnabled) {
        statusBadgeClass = 'orch-badge orch-badge-review';
        statusBadgeText = t('statusUnconfigured');
      }

      return h('div', { className: 'orch-section' }, [
        // Header
        h('div', { key: 'head', className: 'orch-head' }, [
          h('div', { key: 'hr', className: 'orch-head-row' }, [
            h('div', { key: 'tl', style: { display: 'flex', alignItems: 'center', gap: '10px' } }, [
              h('h2', { key: 'h', className: 'orch-heading' }, t('title')),
              h('span', { key: 'sb', className: statusBadgeClass }, [
                h('span', { key: 'd', className: 'orch-dot' }),
                statusBadgeText,
              ]),
            ]),
            h('div', { key: 'acts', className: 'orch-head-actions' }, [
              h('button', {
                key: 'rh',
                type: 'button',
                className: 'orch-btn',
                onClick: () => void statusStore.resetHealth(),
              }, t('resetHealth')),
              h('button', {
                key: 'rs',
                type: 'button',
                className: 'orch-btn',
                onClick: () => void statusStore.resetStats(),
              }, t('resetStats')),
            ]),
          ]),
          h('p', { key: 'i', className: 'orch-intro' }, t('intro')),
        ]),

        // KPI Metric Tiles
        h('div', { key: 'kpis', className: 'orch-kpi-grid' }, [
          h('div', { key: 'k1', className: 'orch-kpi' }, [
            h('span', { key: 't', className: 'orch-kpi-title' }, t('kpiSavedTitle')),
            h('span', { key: 'v', className: 'orch-kpi-value orch-kpi-accent' },
              sav.offloadedCalls > 0 ? `${sav.savedPercent}%` : `${sav.cacheHitRatePct || 0}%`),
            h('span', { key: 's', className: 'orch-kpi-sub' }, fill(t('kpiSavedSub'), {
              offloaded: sav.offloadedCalls,
              calls: sav.calls,
              hit: sav.cacheHitRatePct || 0,
            })),
          ]),
          h('div', { key: 'k2', className: 'orch-kpi' }, [
            h('span', { key: 't', className: 'orch-kpi-title' }, t('kpiOffloadTitle')),
            h('span', { key: 'v', className: 'orch-kpi-value' }, formatTokens(sav.offloadedTokens)),
            h('span', { key: 's', className: 'orch-kpi-sub' }, fill(t('kpiOffloadSub'), {
              eTok: formatTokens(sav.executorTokens),
              xTok: formatTokens(sav.explorerTokens),
            })),
          ]),
          h('div', { key: 'k3', className: 'orch-kpi' }, [
            h('span', { key: 't', className: 'orch-kpi-title' }, t('kpiHealthTitle')),
            h('span', {
              key: 'v',
              className: `orch-kpi-value ${openBreakers > 0 ? 'orch-kpi-warn' : 'orch-kpi-accent'}`,
            }, openBreakers > 0 ? fill(t('kpiHealthOpen'), { n: openBreakers }) : t('kpiHealthOk')),
            h('span', { key: 's', className: 'orch-kpi-sub' }, fill(t('kpiHealthSub'), {
              total: healthList.length,
              pCalls: sav.plannerCalls,
            })),
          ]),
        ]),

        // Settings Form
        h(LocalSettingsForm, {
          key: 'form',
          labels: {
            unavailable: t('unavailable'),
            readOnly: t('readOnly'),
            saveFailed: t('saveFailed'),
            save: t('save'),
            saving: t('saving'),
            reset: t('reset'),
          },
          state: shell,
          onSave: actions.save,
          onDiscard: actions.discard,
          children: [
            // Card 1: Core Switches
            h('div', { key: 'c1', className: 'orch-card' }, [
              h('div', { key: 'ch', className: 'orch-card-head' }, t('cardCoreTitle')),
              switchRow('enabled', 'enabled', 'enabledDesc'),
              h('div', { key: 'd1', className: 'orch-divider' }),
              switchRow('adaptiveEffort', 'adaptiveEffort', 'adaptiveEffortDesc'),
              h('div', { key: 'd2', className: 'orch-divider' }),
              switchRow('circuitBreaker', 'circuitBreaker', 'circuitBreakerDesc'),
              h('div', { key: 'd3', className: 'orch-divider' }),
              switchRow('routeSubagents', 'routeSubagents', 'routeSubagentsDesc'),
            ]),

            // Card 2: Model Role Assignment & Fallbacks
            h('div', { key: 'c2', className: 'orch-card' }, [
              h('div', { key: 'ch', className: 'orch-card-head' }, t('cardModelsTitle')),
              h('div', { key: 'flow', className: 'orch-flow' }, [
                h('span', { key: 'p', className: 'orch-badge orch-badge-plan' }, t('flowPlanner')),
                h('span', { key: 'a1', className: 'orch-flow-arrow' }, '->'),
                h('span', { key: 'ad', className: 'orch-badge orch-badge-muted' }, t('flowAdaptive')),
                h('span', { key: 'a2', className: 'orch-flow-arrow' }, '/'),
                h('span', { key: 'e', className: 'orch-badge orch-badge-exec' }, t('flowExecutor')),
                h('span', { key: 'a3', className: 'orch-flow-arrow' }, '·'),
                h('span', { key: 'x', className: 'orch-badge orch-badge-review' }, t('flowExplorer')),
              ]),

              // Executor Picker + Effort
              h('div', { key: 'exec', className: 'orch-field' }, [
                h('div', { key: 'lr', className: 'orch-labelrow' }, [
                  h('div', { key: 'll', className: 'orch-labelleft' }, [
                    h('span', { key: 'l', className: 'orch-label' }, t('executorLabel')),
                    fieldTag('executorModel'),
                  ]),
                  h('div', { key: 'act', style: { display: 'flex', gap: '10px' } }, [
                    resetLink('executorModel'),
                    h('button', {
                      key: 'man',
                      type: 'button',
                      className: 'orch-link-btn',
                      onClick: () => setManualExec((v) => !v),
                    }, manualExec ? t('manualHide') : t('manualToggle')),
                  ]),
                ]),
                h('div', { key: 'desc', className: 'orch-row-desc' }, t('executorHint')),
                h('div', { key: 'mr', className: 'orch-model-row' }, [
                  h(GroupedModelSelect, {
                    key: 'sel',
                    valuePair: encodeModelPair(execProv, execModel),
                    groups: modelGroups,
                    emptyLabel: t('executorUnset'),
                    disabled,
                    t,
                    onSelectPair: (p, m) => {
                      actions.edit('executorProvider', p);
                      actions.edit('executorModel', m);
                    },
                  }),
                  effortSelect('executorReasoningEffort'),
                ]),
                manualExec
                  ? h('div', { key: 'man-row', className: 'orch-grid-2', style: { marginTop: '4px' } }, [
                      numInput('executorProvider', 'providerId', 'e.g. zai-coding-cn'),
                      numInput('executorModel', 'modelId', 'e.g. glm-5.4'),
                    ])
                  : null,
              ]),

              h('div', { key: 'd3', className: 'orch-divider' }),

              // Explorer Picker + Effort
              h('div', { key: 'exp', className: 'orch-field' }, [
                h('div', { key: 'lr', className: 'orch-labelrow' }, [
                  h('div', { key: 'll', className: 'orch-labelleft' }, [
                    h('span', { key: 'l', className: 'orch-label' }, t('explorerLabel')),
                    fieldTag('explorerModel'),
                  ]),
                  h('div', { key: 'act', style: { display: 'flex', gap: '10px' } }, [
                    resetLink('explorerModel'),
                    h('button', {
                      key: 'man',
                      type: 'button',
                      className: 'orch-link-btn',
                      onClick: () => setManualExp((v) => !v),
                    }, manualExp ? t('manualHide') : t('manualToggle')),
                  ]),
                ]),
                h('div', { key: 'desc', className: 'orch-row-desc' }, t('explorerHint')),
                h('div', { key: 'mr', className: 'orch-model-row' }, [
                  h(GroupedModelSelect, {
                    key: 'sel',
                    valuePair: encodeModelPair(expProv, expModel),
                    groups: modelGroups,
                    emptyLabel: t('explorerFollow'),
                    disabled,
                    t,
                    onSelectPair: (p, m) => {
                      actions.edit('explorerProvider', p);
                      actions.edit('explorerModel', m);
                    },
                  }),
                  effortSelect('explorerReasoningEffort'),
                ]),
                manualExp
                  ? h('div', { key: 'man-row', className: 'orch-grid-2', style: { marginTop: '4px' } }, [
                      numInput('explorerProvider', 'providerId', 'optional'),
                      numInput('explorerModel', 'modelId', 'optional'),
                    ])
                  : null,
              ]),

              h('div', { key: 'd4', className: 'orch-divider' }),

              // Fallback Chain Manager with per-entry effort picker
              h('div', { key: 'fb', className: 'orch-field' }, [
                h('div', { key: 'lr', className: 'orch-labelrow' }, [
                  h('div', { key: 'll', className: 'orch-labelleft' }, [
                    h('span', { key: 'l', className: 'orch-label' }, t('fallbacksLabel')),
                    fieldTag('executorFallbacks'),
                  ]),
                  resetLink('executorFallbacks'),
                ]),
                fallbackLines.length === 0
                  ? h('div', { key: 'empty', className: 'orch-row-desc' }, t('fallbacksEmpty'))
                  : h('div', { key: 'list', className: 'orch-fb-list' }, fallbackLines.map((line, idx) => {
                      const { ref, effort } = splitFallbackEntry(line);
                      const fbEffortOpts = effort && !FALLBACK_EFFORT_OPTIONS.includes(effort)
                        ? [...FALLBACK_EFFORT_OPTIONS, effort]
                        : FALLBACK_EFFORT_OPTIONS;
                      return h('div', {
                        key: `${ref}-${idx}`,
                        className: 'orch-fb-item',
                      }, [
                        h('span', { key: 'n', className: 'orch-fb-name', title: line }, `${idx + 1}. ${ref}`),
                        h('div', { key: 'ac', className: 'orch-fb-actions' }, [
                          h('select', {
                            key: 'eff',
                            className: 'orch-select orch-fb-effort',
                            value: effort,
                            disabled,
                            'aria-label': t('fallbackEffortLabel'),
                            onChange: (e) => {
                              const nextEntry = formatFallbackEntry(ref, e.target.value);
                              updateFallbacks(fallbackLines.map((l, i) => (i === idx ? nextEntry : l)));
                            },
                          }, fbEffortOpts.map((opt) => h('option', { key: opt || 'follow', value: opt }, effortLabel(opt, t, 'fallback')))),
                          h('button', {
                            key: 'up',
                            type: 'button',
                            className: 'orch-icon-btn',
                            title: t('moveUp'),
                            disabled: disabled || idx === 0,
                            onClick: () => moveFallback(idx, -1),
                          }, '↑'),
                          h('button', {
                            key: 'dn',
                            type: 'button',
                            className: 'orch-icon-btn',
                            title: t('moveDown'),
                            disabled: disabled || idx === fallbackLines.length - 1,
                            onClick: () => moveFallback(idx, 1),
                          }, '↓'),
                          h('button', {
                            key: 'rm',
                            type: 'button',
                            className: 'orch-icon-btn',
                            title: t('remove'),
                            disabled,
                            onClick: () => updateFallbacks(fallbackLines.filter((_, i) => i !== idx)),
                          }, '×'),
                        ]),
                      ]);
                    })),
                h(GroupedModelSelect, {
                  key: 'add-fb',
                  valuePair: '',
                  groups: modelGroups,
                  emptyLabel: t('addFallback'),
                  disabled,
                  t,
                  onSelectPair: (p, m) => {
                    if (!p || !m) return;
                    const ref = `${p}/${m}`;
                    if (fallbackLines.some((l) => splitFallbackEntry(l).ref === ref)) return;
                    const eff = formState.executorReasoningEffort?.text || '';
                    updateFallbacks([...fallbackLines, formatFallbackEntry(ref, eff)]);
                  },
                }),
              ]),

              h('div', { key: 'd5', className: 'orch-divider' }),

              // Planner Effort Override
              h('div', { key: 'pe', className: 'orch-row' }, [
                h('div', { key: 'txt', className: 'orch-row-text' }, [
                  h('div', { key: 't', className: 'orch-row-title' }, [
                    h('span', { key: 'l' }, t('plannerEffortLabel')),
                    fieldTag('plannerReasoningEffort'),
                    resetLink('plannerReasoningEffort'),
                  ]),
                  h('div', { key: 'd', className: 'orch-row-desc' }, t('plannerEffortHint')),
                ]),
                h('div', { key: 'ctrl', style: { width: '230px', flex: 'none' } }, plannerEffortSelect('plannerReasoningEffort')),
              ]),
            ]),

            // Disclosure 1: Safety Net & Live Health Ledger
            h('div', { key: 'adv-wrap' }, [
              h('button', {
                key: 'btn',
                type: 'button',
                className: 'orch-disclosure-btn',
                'aria-expanded': showAdvanced ? 'true' : 'false',
                onClick: () => setShowAdvanced((v) => !v),
              }, [
                h('div', { key: 'txt', className: 'orch-row-text' }, [
                  h('span', { key: 't', className: 'orch-label' }, t('advTitle')),
                  h('span', { key: 's', className: 'orch-row-desc' }, t('advSub')),
                ]),
                h('span', { key: 'chev', style: { fontSize: '12px', opacity: '.7' } }, showAdvanced ? '▾' : '▸'),
              ]),
              showAdvanced
                ? h('div', { key: 'panel', className: 'orch-disclosure-panel' }, [
                    h('div', { key: 'g1', className: 'orch-subhead' }, t('advThresholds')),
                    switchRow('overrideExplicitSubagentModel', 'overrideExplicitSubagentModel', 'overrideExplicitDesc'),
                    h('div', { key: 'safe-grid', className: 'orch-grid-2' }, [
                      numInput('maxExecuteSteps', 'maxExecuteSteps', '10'),
                      numInput('maxConsecutiveErrors', 'maxConsecutiveErrors', '2'),
                    ]),
                    h('div', { key: 'da', className: 'orch-divider' }),
                    h('div', { key: 'g2', className: 'orch-subhead' }, t('advHealth')),
                    healthList.length === 0
                      ? h('span', { key: 'nh', className: 'orch-row-desc' }, t('noHealthData'))
                      : healthList.map((m) => {
                          const hb = m.state === 'open'
                            ? 'orch-badge orch-badge-locked'
                            : m.state === 'half-open'
                              ? 'orch-badge orch-badge-review'
                              : 'orch-badge orch-badge-exec';
                          const hLabel = m.state === 'open'
                            ? `${t('healthOpen')} (${Math.ceil((m.cooldownRemainingMs || 0) / 1000)}s)`
                            : m.state === 'half-open'
                              ? t('healthHalfOpen')
                              : t('healthClosed');
                          const statsText = fill(t('healthStats'), {
                            lat: m.emaLatencyMs ? `${m.emaLatencyMs}ms` : '--',
                            hit: m.observedCacheHitRate !== null ? `${Math.round(m.observedCacheHitRate * 100)}%` : '--',
                            rework: m.executionRuns > 0 ? `${Math.round((m.reworkRate || 0) * 100)}%` : '--',
                          });
                          return h('div', { key: m.modelKey, className: 'orch-trace-row' }, [
                            h('div', { key: 'l', className: 'orch-trace-left' }, [
                              h('span', { key: 'b', className: hb }, [
                                h('span', { key: 'd', className: 'orch-dot' }),
                                hLabel,
                              ]),
                              h('span', { key: 'm', className: 'orch-model' }, m.modelKey),
                            ]),
                            h('span', { key: 's', className: 'orch-trace-reason' }, m.lastErrorCode ? `${statsText} · ${m.lastErrorCode}` : statsText),
                          ]);
                        }),
                  ])
                : null,
            ]),
          ],
        }),

        // Disclosure 2: Recent Routing Traces
        h('div', { key: 'tr-wrap' }, [
          h('button', {
            key: 'btn',
            type: 'button',
            className: 'orch-disclosure-btn',
            'aria-expanded': showTraces ? 'true' : 'false',
            onClick: () => setShowTraces((v) => !v),
          }, [
            h('div', { key: 'txt', className: 'orch-row-text' }, [
              h('span', { key: 't', className: 'orch-label' }, `${t('tracesTitle')} (${traces.length})`),
            ]),
            h('span', { key: 'chev', style: { fontSize: '12px', opacity: '.7' } }, showTraces ? '▾' : '▸'),
          ]),
          showTraces
            ? h('div', { key: 'panel', className: 'orch-disclosure-panel' }, [
                traces.length === 0
                  ? h('span', { key: 'nt', className: 'orch-row-desc' }, t('noTraces'))
                  : traces.map((tr, idx) => {
                      const roleBadge = tr.role === 'executor'
                        ? 'orch-badge orch-badge-exec'
                        : tr.role === 'explorer'
                          ? 'orch-badge orch-badge-review'
                          : 'orch-badge orch-badge-plan';
                      return h('div', { key: `${tr.ts}-${idx}`, className: 'orch-trace-row' }, [
                        h('div', { key: 'l', className: 'orch-trace-left' }, [
                          h('span', { key: 'b', className: roleBadge }, `${tr.role}${tr.isSubagent ? ':sub' : ''}`),
                          h('span', { key: 'm', className: 'orch-model' }, tr.target),
                          h('span', { key: 'r', className: 'orch-trace-reason', title: tr.reason }, formatReason(tr.reason, t)),
                        ]),
                        tr.cacheBreakdown
                          ? h('span', { key: 'pct', className: 'orch-small-badge' }, `est ${tr.cacheBreakdown.projectedSavingsPct}%`)
                          : null,
                      ]);
                    }),
              ])
            : null,
        ]),
      ]);
    }

    function mountLocale(ctx, locale) {
      if (!locale || typeof locale.register !== 'function') return;
      ctx.effect(() => {
        const offZh = locale.register(NS, 'zh', DICTS.zh);
        const offEn = locale.register(NS, 'en', DICTS.en);
        return () => { offZh(); offEn(); };
      }, 'orchestrator: client dictionaries');
    }

    function mountSettings(ctx, configForms, t) {
      if (!configForms) return;
      const scope = configForms.get(NS);
      const form = createLocalSettingsFormModel(scope, FIELD_SPECS);
      ctx.effect(() => () => form.dispose(), 'orchestrator: settings form');

      const store = form.bind(() => {
        const out = { shell: form.shell() };
        for (const spec of FIELD_SPECS) out[spec.field] = form.field(spec.field);
        return out;
      });
      const actions = form.actions();

      ctx.effect(() => configForms.whileServed([NS], () => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'orchestrator',
        order: 56,
        label: () => t('nav'),
        locale: NS,
      }, () => h(OrchestratorSettings, { t, store, actions })))), 'orchestrator: settings section');
    }

    function apply(ctx) {
      ensureStyles();
      let currentLocale = typeof ctx.get === 'function' ? ctx.get('locale') : null;
      if (currentLocale) {
        mountLocale(ctx, currentLocale);
      } else if (typeof ctx.inject === 'function') {
        ctx.inject(['locale'], (locCtx) => {
          currentLocale = locCtx.locale;
          mountLocale(locCtx, locCtx.locale);
        });
      }
      const t = (key) => makeTranslator(currentLocale)(key);

      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'orchestrator-dock',
        order: 6,
        label: () => t('nav'),
      }, (slotProps) => h(OrchestratorDock, { ...(slotProps || {}), t })));

      const configForms = typeof ctx.get === 'function' ? ctx.get('configForms') : null;
      if (configForms) {
        mountSettings(ctx, configForms, t);
      } else if (typeof ctx.inject === 'function') {
        ctx.inject(['configForms'], (cfgCtx) => mountSettings(cfgCtx, cfgCtx.configForms, t));
      }
    }

    return {
      apply,
      inject: ['slots'],
    };
  },
});
