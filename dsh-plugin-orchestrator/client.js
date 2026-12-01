/**
 * Browser half of dsh-plugin-orchestrator:
 *   1. `conversation.composer.dock` — compact live status pill with phase dot,
 *      active model, formatted savings, and one-click lock/unlock button.
 *   2. `settings.section` — KPI metrics header, capsule ToggleSwitches, profile
 *      selector cards, grouped model dropdowns (zero manual typing), visual
 *      fallback chain manager, and collapsible advanced cache/trace panels.
 */
window.__ModuleLoader__.load({
  id: '@zhuyeqi/dsh-plugin-orchestrator',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'orchestrator';
    const POLL_MS = 2500;
    const EFFORT_OPTIONS = ['', 'off', 'auto-low', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    const PLANNER_EFFORT_OPTIONS = ['', 'auto-max', 'auto-high', 'auto-balanced', 'auto-low', 'off'];

    const DICTS = {
      zh: {
        nav: '模型编排',
        title: '模型编排器',
        intro: '主会话采用 Plan（强模型）→ Execute（快/低价模型）双阶段智能路由，自动优化原生 Subagent 选模，结合 Prompt Cache 成本守卫最大限度节省 token。',
        statusRunning: '运行中',
        statusUnconfigured: '待选执行模型',
        statusDisabled: '已停用',
        dockPlan: 'Plan 强模',
        dockReview: 'Plan 复核',
        dockExecute: 'Execute 快模',
        dockLocked: '已锁强模',
        dockUnconfigured: '未设执行模型',
        dockDisabled: '编排已关',
        dockSaved: '分流 {n} 步 · 省 ~{pct}%',
        dockReady: '就绪',
        dockLock: '锁定强模型',
        dockUnlock: '恢复编排',
        kpiSavedTitle: '估算节省',
        kpiSavedSub: '{offloaded} / {calls} 次调用已分流',
        kpiOffloadTitle: '已分流 Token',
        kpiOffloadSub: 'Executor {eTok} · Explorer {xTok}',
        kpiPlannerTitle: '主模型消耗',
        kpiPlannerSub: 'Planner {pCalls} 次调用',
        resetStats: '清零统计',
        cardCoreTitle: '基础开关与路由预设',
        enabled: '启用智能编排',
        enabledDesc: '开启后按 Plan → Execute 阶段与规则自动路由；未设执行模型时自动旁路。',
        routeSubagents: '自动优化原生 Subagent 选模',
        routeSubagentsDesc: '自动识别探索类/读写类子代理，分别分流到 Explorer 与 Executor。',
        profileTitle: '路由预设档位',
        profileBalancedTitle: '均衡（推荐）',
        profileBalancedDesc: '严格只读白名单门禁 + 18% 净省门槛 + 10 步检查点 + 2 次连续报错秒升级。',
        profileEconomyTitle: '极致省钱',
        profileEconomyDesc: '严格只读白名单门禁 + 8% 低门槛切模 + 最多 16 步连续执行。',
        profileQualityTitle: '质量优先',
        profileQualityDesc: '每条新消息必回强模型规划 + 严格只读白名单门禁 + 25% 高门槛 + 6 步复盘。',
        profileCustomTitle: '自定义',
        profileCustomDesc: '完全启用下方高级策略与 Prompt Cache 精算参数。',
        cardModelsTitle: '模型角色分配',
        flowPlanner: 'Planner · 当前会话主模型',
        flowExecutor: 'Executor · 多步执行',
        flowExplorer: 'Explorer · 只读探索',
        executorLabel: 'Executor 执行模型',
        executorHint: '负责多步改文件、运行命令、验证测试与读写型 Subagent。',
        executorUnset: '未配置（自动旁路）',
        explorerLabel: 'Explorer 探索模型（可选）',
        explorerHint: '专供只读/调研型原生 Subagent；跟随默认时自动复用 Executor。',
        explorerFollow: '跟随 Executor（默认）',
        plannerEffortLabel: 'Planner 思考档位',
        plannerEffortHint: '留空默认沿用当前模型 / 对话栏自选；自适应档位会根据不同模型支持的能力上限自动映射。',
        effortLabel: '思考档位',
        effortDefault: '沿用默认',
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
        fallbacksLabel: '降级备选链（主执行模型限流或超时时依次切换）',
        fallbacksEmpty: '未添加备选（失败时将直接回退主强模型）',
        addFallback: '+ 添加备选模型…',
        moveUp: '上移',
        moveDown: '下移',
        remove: '移除',
        advTitle: '高级策略与 Prompt Cache 精算',
        advSub: '入口分流 · 安全网阈值 · 缓存冷启动税 · 估算单价权重',
        advTriageGroup: '入口分流、硬门禁与 Worker 池',
        advCacheGroup: 'Prompt Cache 成本守卫',
        advCostGroup: '估算单价权重',
        triageMode: '新消息入口分流',
        triageRules: '严格白名单（续跑热缓存）',
        triageLlm: '规则 + 灰区小模型判别',
        triageAlwaysPlan: '每条新消息必回强模型',
        planWritePolicy: 'Plan 阶段工具门禁',
        policyStrict: '严格白名单（推荐默认：仅放行只读白名单工具与命令，安全门禁）',
        policyGuarded: '精准拦截（仅防误操作，非安全边界：放行只读探测脚本）',
        policySoft: '软引导（不强拦工具）',
        planAllowedTools: '额外只读白名单工具（逗号分隔）',
        workerMaxConcurrency: 'Worker 默认最大并行度',
        workerIdleTtlMs: 'Worker 空闲回收 (ms)',
        maxDelegationDepth: '最大委派深度',
        overrideExplicitSubagentModel: '覆盖显式指定的 Subagent 模型',
        overrideExplicitDesc: '关闭时保留调用方单独指定的子代理模型。',
        allowSameModelEffortDowngrade: '护缓存时同模降思考档位',
        allowSameModelDesc: '跨模型切模不划算时，优先降低 Planner 思考档位保缓存。',
        maxExecuteSteps: '单轮最大执行步数',
        maxConsecutiveErrors: '连续失败升级阈值',
        maxSwitchesPerTurn: '单轮最多切模次数',
        cacheReadDiscount: '缓存读折扣',
        cacheWriteMultiplier: '缓存写入倍率',
        outputInputRatio: '输出/输入倍率',
        cacheTtlMs: '缓存 TTL (ms)',
        minSwitchSavingsRatio: '最小净省钱门槛',
        costRatioPlanner: 'Planner 权重',
        costRatioExecutor: 'Executor 权重',
        costRatioExplorer: 'Explorer 权重',
        tracesTitle: '最近路由决策',
        noTraces: '暂无路由记录（发送对话消息后自动记录）',
        overridden: '已自定义',
        reset: '恢复默认',
        save: '保存配置',
        saving: '保存中…',
        saveFailed: '宿主未接受这些值，已保留供修改。',
        unavailable: '该插件当前未加载，暂时无法配置。',
        readOnly: '本部署的设置为只读。',
        reasonUnconfigured: '未配置执行模型（已旁路）',
        reasonDisabled: '编排器已停用',
        reasonLocked: '当前会话已锁定强模型',
        reasonSameModel: '与主模型相同（已旁路）',
        reasonPlan: 'Plan 阶段 · 主强模型',
        reasonPlanReview: 'Plan 复核 · 主强模型',
        reasonExecuteStep: 'Execute 阶段执行',
        reasonTriageContinue: '热缓存延续指令直进 Execute',
        reasonCacheSwitch: '成本精算通过 · 切到 Execute',
        reasonCacheCold: 'Planner 缓存已冷 · 切到 Execute',
        reasonCacheNoSupport: '无服务端缓存 · 切到 Execute',
        reasonCacheShort: '短上下文 · 直切 Execute',
        reasonCacheKeepLow: '保 KV Cache · 同模降思考档位',
        reasonCacheKeep: '切模不划算 · 留守 Planner 缓存',
        reasonSubExplorer: '只读 Subagent → Explorer',
        reasonSubExecutor: '读写 Subagent → Executor',
        reasonSubPreserve: '保留调用方指定 Subagent 模型',
        reasonCheckpoint: '达最大执行步数 · 回强模型复盘',
        reasonCapImage: '含图片且执行模型不支持 · 留守强模型',
        reasonCapWindow: '上下文超执行模型窗口 · 留守强模型',
      },
      en: {
        nav: 'Orchestrator',
        title: 'Model Orchestrator',
        intro: 'Dual-phase Plan (strong) -> Execute (fast/cheap) routing and native subagent optimization with prompt-cache cost guarding.',
        statusRunning: 'Active',
        statusUnconfigured: 'Select Executor',
        statusDisabled: 'Disabled',
        dockPlan: 'Plan',
        dockReview: 'Plan Review',
        dockExecute: 'Execute',
        dockLocked: 'Locked',
        dockUnconfigured: 'Executor Unset',
        dockDisabled: 'Disabled',
        dockSaved: '{n} offloaded · ~{pct}% saved',
        dockReady: 'Ready',
        dockLock: 'Lock Strong',
        dockUnlock: 'Resume',
        kpiSavedTitle: 'Est. Savings',
        kpiSavedSub: '{offloaded} / {calls} calls offloaded',
        kpiOffloadTitle: 'Offloaded Tokens',
        kpiOffloadSub: 'Executor {eTok} · Explorer {xTok}',
        kpiPlannerTitle: 'Planner Usage',
        kpiPlannerSub: '{pCalls} Planner calls',
        resetStats: 'Reset Stats',
        cardCoreTitle: 'Master Controls & Profile',
        enabled: 'Enable Model Orchestrator',
        enabledDesc: 'Automatically route Plan -> Execute phases and subagents; bypasses safely when Executor is unset.',
        routeSubagents: 'Auto-route native subagents',
        routeSubagentsDesc: 'Route read-only/research subagents to Explorer and write subagents to Executor.',
        profileTitle: 'Routing Profile',
        profileBalancedTitle: 'Balanced (Recommended)',
        profileBalancedDesc: 'Strict Fail-Closed Plan gate, 18% savings gate, 10-step checkpoint, 2-error escalation.',
        profileEconomyTitle: 'Economy',
        profileEconomyDesc: 'Strict Plan gate, 8% savings gate, up to 16 Execute steps.',
        profileQualityTitle: 'Quality First',
        profileQualityDesc: 'Always start in Plan, strict Plan gate, 25% savings gate, 6-step review.',
        profileCustomTitle: 'Custom',
        profileCustomDesc: 'Use all advanced policy and prompt-cache parameters below.',
        cardModelsTitle: 'Model Role Assignment',
        flowPlanner: 'Planner · Session Primary Model',
        flowExecutor: 'Executor · Multi-step Worker',
        flowExplorer: 'Explorer · Read-only Subagents',
        executorLabel: 'Executor Model',
        executorHint: 'Handles multi-step edits, commands, test runs, and write subagents.',
        executorUnset: 'Unset (auto bypass)',
        explorerLabel: 'Explorer Model (Optional)',
        explorerHint: 'Used for read-only/research subagents; falls back to Executor when unset.',
        explorerFollow: 'Follow Executor (default)',
        plannerEffortLabel: 'Planner Reasoning Effort',
        plannerEffortHint: 'Empty inherits the active model / composer choice; adaptive presets automatically map to each model\'s supported reasoning levels.',
        effortLabel: 'Reasoning Effort',
        effortDefault: 'Default',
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
        fallbacksLabel: 'Fallback Chain (tried sequentially on rate-limit/timeout)',
        fallbacksEmpty: 'No fallbacks (escalates directly to Planner on failure)',
        addFallback: '+ Add fallback model…',
        moveUp: 'Move up',
        moveDown: 'Move down',
        remove: 'Remove',
        advTitle: 'Advanced Policy & Prompt Cache Guard',
        advSub: 'Entry triage · Safety thresholds · Cache cold-start math · Cost weights',
        advTriageGroup: 'Entry Triage, Read-Only Gate & Worker Pool',
        advCacheGroup: 'Prompt Cache Guard',
        advCostGroup: 'Relative Cost Weights',
        triageMode: 'New-turn Entry Triage',
        triageRules: 'Strict allowlist (warm continuation)',
        triageLlm: 'Rules + lightweight classifier',
        triageAlwaysPlan: 'Always start new turns in Plan',
        planWritePolicy: 'Plan-phase Side-Effect Gate',
        policyStrict: 'Strict Allowlist (Recommended Default: fail-closed security gate)',
        policyGuarded: 'Guarded (Anti-mistake guardrail only, NOT a security boundary)',
        policySoft: 'Soft (prompt guidance only)',
        planAllowedTools: 'Extra Read-Only Tools (comma-separated)',
        workerMaxConcurrency: 'Worker Max Concurrency',
        workerIdleTtlMs: 'Worker Idle TTL (ms)',
        maxDelegationDepth: 'Max Delegation Depth',
        overrideExplicitSubagentModel: 'Override explicit subagent model',
        overrideExplicitDesc: 'When off, keeps models explicitly chosen by callers.',
        allowSameModelEffortDowngrade: 'Downgrade Planner effort to keep cache',
        allowSameModelDesc: 'Lower Planner reasoning effort instead of breaking warm KV cache.',
        maxExecuteSteps: 'Max Execute Steps',
        maxConsecutiveErrors: 'Error Escalation Threshold',
        maxSwitchesPerTurn: 'Max Switches / Turn',
        cacheReadDiscount: 'Cache Read Discount',
        cacheWriteMultiplier: 'Cache Write Mult.',
        outputInputRatio: 'Output/Input Ratio',
        cacheTtlMs: 'Cache TTL (ms)',
        minSwitchSavingsRatio: 'Min Savings Gate',
        costRatioPlanner: 'Planner Weight',
        costRatioExecutor: 'Executor Weight',
        costRatioExplorer: 'Explorer Weight',
        tracesTitle: 'Recent Routing Decisions',
        noTraces: 'No routing decisions recorded yet',
        overridden: 'Customized',
        reset: 'Reset',
        save: 'Save Changes',
        saving: 'Saving…',
        saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
        unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
        readOnly: 'This deployment stores settings read-only.',
        reasonUnconfigured: 'Executor unset (bypassed)',
        reasonDisabled: 'Orchestrator disabled',
        reasonLocked: 'Session locked to Planner',
        reasonSameModel: 'Same as primary model (bypassed)',
        reasonPlan: 'Plan phase · Planner',
        reasonPlanReview: 'Plan review · Planner',
        reasonExecuteStep: 'Execute worker step',
        reasonTriageContinue: 'Warm continuation -> Execute',
        reasonCacheSwitch: 'Cache guard approved -> Execute',
        reasonCacheCold: 'Planner cold -> Execute',
        reasonCacheNoSupport: 'No provider cache -> Execute',
        reasonCacheShort: 'Short context -> Execute',
        reasonCacheKeepLow: 'Preserving KV cache (lower effort)',
        reasonCacheKeep: 'Preserving Planner KV cache',
        reasonSubExplorer: 'Read-only subagent -> Explorer',
        reasonSubExecutor: 'Write subagent -> Executor',
        reasonSubPreserve: 'Preserved explicit subagent model',
        reasonCheckpoint: 'Step checkpoint -> Planner review',
        reasonCapImage: 'Image unsupported by Executor -> Planner',
        reasonCapWindow: 'Exceeds Executor window -> Planner',
      },
    };

    const REASON_KEYS = {
      'bypass:executor-unconfigured': 'reasonUnconfigured',
      'bypass:disabled': 'reasonDisabled',
      'bypass:session-locked': 'reasonLocked',
      'bypass:same-as-main-model': 'reasonSameModel',
      'phase:plan': 'reasonPlan',
      'phase:plan-review': 'reasonPlanReview',
      'execute:step': 'reasonExecuteStep',
      'execute:triage-continue': 'reasonTriageContinue',
      'cache-guard:net-savings-switch': 'reasonCacheSwitch',
      'cache-guard:planner-cold-switch': 'reasonCacheCold',
      'cache-guard:no-provider-cache-switch': 'reasonCacheNoSupport',
      'cache-guard:short-context-switch': 'reasonCacheShort',
      'cache-guard:preserve-cache-low-effort': 'reasonCacheKeepLow',
      'cache-guard:preserve-planner-cache': 'reasonCacheKeep',
      'subagent:explorer': 'reasonSubExplorer',
      'subagent:executor': 'reasonSubExecutor',
      'subagent:preserve-explicit-model': 'reasonSubPreserve',
      'checkpoint:max-execute-steps': 'reasonCheckpoint',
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
      const key = REASON_KEYS[reason];
      return key ? t(key) : (reason || '');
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

    function effortLabel(val, t, isPlanner = false) {
      if (!val) return t(isPlanner ? 'effortPlannerInherit' : 'effortDefault');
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
.orch-head-row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:nowrap}
.orch-heading{margin:0;font-size:18px;line-height:26px;font-weight:500;color:var(--dsw-alias-label-primary,inherit)}
.orch-intro{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary,inherit)}

.orch-kpi-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
@media (max-width:600px){.orch-kpi-grid{grid-template-columns:1fr}}
.orch-kpi{padding:12px 14px;border-radius:var(--dsw-radius-lg,12px);border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.2));background:var(--dsw-alias-bg-module-platform,var(--dsh-alias-fill-secondary,rgba(128,128,128,.04)));display:flex;flex-direction:column;gap:4px}
.orch-kpi-title{font-size:12px;line-height:18px;font-weight:500;color:var(--dsw-alias-label-tertiary,inherit)}
.orch-kpi-value{font-size:20px;line-height:26px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary,inherit)}
.orch-kpi-accent{color:var(--dsw-alias-state-success-primary,var(--dsw-alias-brand-primary,#059669))}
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

.orch-profiles{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
@media (max-width:560px){.orch-profiles{grid-template-columns:1fr}}
.orch-profile-btn{box-sizing:border-box;appearance:none;text-align:left;padding:10px 12px;border-radius:var(--dsw-radius-md,8px);border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.28));background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;cursor:pointer;display:flex;flex-direction:column;gap:3px;transition:border-color 120ms ease,background 120ms ease}
.orch-profile-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.06));border-color:var(--dsw-alias-border-l4,rgba(128,128,128,.45))}
.orch-profile-btn[aria-pressed='true']{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#0284c7));box-shadow:inset 0 0 0 0.5px var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary,#0284c7));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#0284c7) 7%,var(--dsw-alias-bg-layer-1,transparent))}
.orch-profile-name{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary,inherit)}
.orch-profile-desc{font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary,inherit)}

.orch-flow{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:8px 10px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.05));border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.16))}
.orch-flow-arrow{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit);font-weight:500}

.orch-model-row{display:grid;grid-template-columns:minmax(0,1fr) 144px;gap:8px;align-items:center}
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
.orch-fb-actions{display:flex;align-items:center;gap:2px;flex:none}
.orch-icon-btn{box-sizing:border-box;appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-tertiary,inherit);border-radius:var(--dsw-radius-sm,6px);width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;font-size:12px;cursor:pointer}
.orch-icon-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-primary,inherit)}
.orch-icon-btn:disabled{opacity:.35;cursor:default}

.orch-disclosure-btn{box-sizing:border-box;appearance:none;width:100%;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-module-platform,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;cursor:pointer;text-align:left;transition:background 120ms ease}
.orch-disclosure-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.05))}
.orch-disclosure-btn[aria-expanded='true']{border-bottom-left-radius:0;border-bottom-right-radius:0;border-bottom-color:transparent}
.orch-disclosure-panel{border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-top:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.16));border-bottom-left-radius:var(--dsw-radius-lg,12px);border-bottom-right-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-module-platform,transparent);padding:14px 16px;display:flex;flex-direction:column;gap:14px}
.orch-subhead{font-size:11px;line-height:16px;font-weight:600;letter-spacing:.03em;color:var(--dsw-alias-label-tertiary,inherit)}
.orch-grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.orch-grid-3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
@media (max-width:560px){.orch-grid-2,.orch-grid-3{grid-template-columns:1fr}}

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

    // ---- Field specs (string-formatted for SettingsFormModel) --------------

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

    function numSpec(field, fallback, isInt = false) {
      return {
        field,
        format: (v) => (Number.isFinite(Number(v)) ? String(v) : String(fallback)),
        parse: (text) => {
          const n = Number(text);
          if (!Number.isFinite(n)) return undefined;
          return { kind: 'set', value: isInt ? Math.trunc(n) : n };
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

    function csvSpec(field) {
      return {
        field,
        format: (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length > 0).join(', ') : ''),
        parse: (text) => ({
          kind: 'set',
          value: String(text ?? '').split(/[\n,]/).map((s) => s.trim()).filter(Boolean),
        }),
      };
    }

    const FIELD_SPECS = [
      boolSpec('enabled', true),
      strSpec('profile', 'balanced'),
      strSpec('executorProvider', ''),
      strSpec('executorModel', ''),
      strSpec('executorReasoningEffort', 'low'),
      linesSpec('executorFallbacks'),
      strSpec('explorerProvider', ''),
      strSpec('explorerModel', ''),
      strSpec('explorerReasoningEffort', 'off'),
      strSpec('plannerReasoningEffort', ''),
      boolSpec('routeSubagents', true),
      boolSpec('overrideExplicitSubagentModel', false),
      strSpec('triageMode', 'rules'),
      strSpec('planWritePolicy', 'strict'),
      csvSpec('planAllowedTools'),
      numSpec('workerMaxConcurrency', 3, true),
      numSpec('workerIdleTtlMs', 600000, true),
      numSpec('maxDelegationDepth', 2, true),
      numSpec('maxExecuteSteps', 10, true),
      numSpec('maxConsecutiveErrors', 2, true),
      numSpec('cacheReadDiscount', 0.1, false),
      numSpec('cacheWriteMultiplier', 1.0, false),
      numSpec('outputInputRatio', 4.0, false),
      numSpec('cacheTtlMs', 300000, true),
      numSpec('minSwitchSavingsRatio', 0.18, false),
      boolSpec('allowSameModelEffortDowngrade', true),
      numSpec('maxSwitchesPerTurn', 2, true),
      numSpec('costRatioPlanner', 10, false),
      numSpec('costRatioExecutor', 1, false),
      numSpec('costRatioExplorer', 0.5, false),
    ];

    // ---- Self-contained ConfigForm model (zero internal UI-package imports) -

    function createLocalSettingsFormModel(scope, specs) {
      const specMap = new Map(specs.map((s) => [s.field, s]));
      const drafts = new Map(); // field -> { kind: 'edit', text } | { kind: 'unset' }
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

      let badgeClass = 'orch-badge orch-badge-plan';
      let badgeText = t('dockPlan');
      if (!snap.configured) {
        badgeClass = 'orch-badge orch-badge-muted';
        badgeText = t('dockUnconfigured');
      } else if (locked) {
        badgeClass = 'orch-badge orch-badge-locked';
        badgeText = t('dockLocked');
      } else if (sess?.phase === 'execute') {
        badgeClass = 'orch-badge orch-badge-exec';
        badgeText = t('dockExecute');
      } else if (sess?.phase === 'plan-review') {
        badgeClass = 'orch-badge orch-badge-review';
        badgeText = t('dockReview');
      }

      const target = sess?.activeTarget;
      const modelLabel = target?.provider && target?.model
        ? `${target.model}${target.reasoningEffort ? ` · ${target.reasoningEffort}` : ''}`
        : (snap.rules?.executorTarget ? `-> ${snap.rules.executorTarget}` : '');

      const savings = snap.savings || { offloadedCalls: 0, savedPercent: 0 };
      const savingsText = savings.offloadedCalls > 0
        ? fill(t('dockSaved'), { n: savings.offloadedCalls, pct: savings.savedPercent })
        : t('dockReady');

      return h('div', { className: 'orch-dock' }, [
        h('span', { key: 'b', className: badgeClass }, [
          h('span', { key: 'd', className: 'orch-dot' }),
          badgeText,
        ]),
        modelLabel ? h('span', { key: 'm', className: 'orch-model', title: target ? `${target.provider}/${target.model}` : '' }, modelLabel) : null,
        h('span', { key: 's', className: 'orch-saved' }, savingsText),
        sessionId && snap.configured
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
      const activeProfile = formState.profile?.text || 'balanced';
      const advOpen = showAdvanced || activeProfile === 'custom';

      const sav = statusSnap?.savings || {
        calls: 0, offloadedCalls: 0, offloadedTokens: 0, savedPercent: 0,
        plannerCalls: 0, plannerTokens: 0, executorCalls: 0, executorTokens: 0, explorerCalls: 0, explorerTokens: 0,
      };
      const models = Array.isArray(statusSnap?.availableModels) ? statusSnap.availableModels : [];
      const modelGroups = groupModelsByProvider(models);
      const traces = Array.isArray(statusSnap?.traces) ? statusSnap.traces.slice(0, 8) : [];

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

      const selectInput = (field, labelKey, options) => h('div', { key: field, className: 'orch-field' }, [
        h('div', { key: 'lr', className: 'orch-labelrow' }, [
          h('div', { key: 'll', className: 'orch-labelleft' }, [
            h('span', { key: 'l', className: 'orch-label' }, t(labelKey)),
            fieldTag(field),
          ]),
          resetLink(field),
        ]),
        h('select', {
          key: 'sel',
          className: 'orch-select',
          value: formState[field]?.text ?? options[0][0],
          disabled,
          onChange: (e) => actions.edit(field, e.target.value),
        }, options.map(([val, lblKey]) => h('option', { key: val, value: val }, t(lblKey)))),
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

      const profiles = [
        ['balanced', 'profileBalancedTitle', 'profileBalancedDesc'],
        ['economy', 'profileEconomyTitle', 'profileEconomyDesc'],
        ['quality', 'profileQualityTitle', 'profileQualityDesc'],
        ['custom', 'profileCustomTitle', 'profileCustomDesc'],
      ];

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
            h('button', {
              key: 'rst',
              type: 'button',
              className: 'orch-btn',
              onClick: () => void statusStore.resetStats(),
            }, t('resetStats')),
          ]),
          h('p', { key: 'i', className: 'orch-intro' }, t('intro')),
        ]),

        // KPI Metric Tiles
        h('div', { key: 'kpis', className: 'orch-kpi-grid' }, [
          h('div', { key: 'k1', className: 'orch-kpi' }, [
            h('span', { key: 't', className: 'orch-kpi-title' }, t('kpiSavedTitle')),
            h('span', { key: 'v', className: 'orch-kpi-value orch-kpi-accent' }, sav.offloadedCalls > 0 ? `${sav.savedPercent}%` : '--'),
            h('span', { key: 's', className: 'orch-kpi-sub' }, fill(t('kpiSavedSub'), { offloaded: sav.offloadedCalls, calls: sav.calls })),
          ]),
          h('div', { key: 'k2', className: 'orch-kpi' }, [
            h('span', { key: 't', className: 'orch-kpi-title' }, t('kpiOffloadTitle')),
            h('span', { key: 'v', className: 'orch-kpi-value' }, formatTokens(sav.offloadedTokens)),
            h('span', { key: 's', className: 'orch-kpi-sub' }, fill(t('kpiOffloadSub'), { eTok: formatTokens(sav.executorTokens), xTok: formatTokens(sav.explorerTokens) })),
          ]),
          h('div', { key: 'k3', className: 'orch-kpi' }, [
            h('span', { key: 't', className: 'orch-kpi-title' }, t('kpiPlannerTitle')),
            h('span', { key: 'v', className: 'orch-kpi-value' }, formatTokens(sav.plannerTokens)),
            h('span', { key: 's', className: 'orch-kpi-sub' }, fill(t('kpiPlannerSub'), { pCalls: sav.plannerCalls })),
          ]),
        ]),

        // Settings Form wrapping Card 1, Card 2, and Advanced Disclosure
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
                // Card 1: Core Switches & Profile Cards
                h('div', { key: 'c1', className: 'orch-card' }, [
                  h('div', { key: 'ch', className: 'orch-card-head' }, t('cardCoreTitle')),
                  switchRow('enabled', 'enabled', 'enabledDesc'),
                  h('div', { key: 'd1', className: 'orch-divider' }),
                  switchRow('routeSubagents', 'routeSubagents', 'routeSubagentsDesc'),
                  h('div', { key: 'd2', className: 'orch-divider' }),
                  h('div', { key: 'prof', className: 'orch-field' }, [
                    h('div', { key: 'lr', className: 'orch-labelrow' }, [
                      h('div', { key: 'll', className: 'orch-labelleft' }, [
                        h('span', { key: 'l', className: 'orch-label' }, t('profileTitle')),
                        fieldTag('profile'),
                      ]),
                      resetLink('profile'),
                    ]),
                    h('div', { key: 'pg', className: 'orch-profiles' }, profiles.map(([id, tk, dk]) => h('button', {
                      key: id,
                      type: 'button',
                      className: 'orch-profile-btn',
                      'aria-pressed': activeProfile === id ? 'true' : 'false',
                      disabled,
                      onClick: () => actions.edit('profile', id),
                    }, [
                      h('span', { key: 't', className: 'orch-profile-name' }, t(tk)),
                      h('span', { key: 'd', className: 'orch-profile-desc' }, t(dk)),
                    ]))),
                  ]),
                ]),

                // Card 2: Model Role Assignment (Zero typing)
                h('div', { key: 'c2', className: 'orch-card' }, [
                  h('div', { key: 'ch', className: 'orch-card-head' }, t('cardModelsTitle')),
                  h('div', { key: 'flow', className: 'orch-flow' }, [
                    h('span', { key: 'p', className: 'orch-badge orch-badge-plan' }, t('flowPlanner')),
                    h('span', { key: 'a1', className: 'orch-flow-arrow' }, '->'),
                    h('span', { key: 'e', className: 'orch-badge orch-badge-exec' }, t('flowExecutor')),
                    h('span', { key: 'a2', className: 'orch-flow-arrow' }, '/'),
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
                          numInput('executorProvider', 'providerId', 'e.g. penguin-go'),
                          numInput('executorModel', 'modelId', 'e.g. deepseek-flash'),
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

                  // Fallback Chain Manager (Chips + Add dropdown)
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
                      : h('div', { key: 'list', className: 'orch-fb-list' }, fallbackLines.map((line, idx) => h('div', {
                          key: `${line}-${idx}`,
                          className: 'orch-fb-item',
                        }, [
                          h('span', { key: 'n', className: 'orch-fb-name' }, `${idx + 1}. ${line}`),
                          h('div', { key: 'ac', className: 'orch-fb-actions' }, [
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
                        ]))),
                    h(GroupedModelSelect, {
                      key: 'add-fb',
                      valuePair: '',
                      groups: modelGroups,
                      emptyLabel: t('addFallback'),
                      disabled,
                      t,
                      onSelectPair: (p, m) => {
                        if (!p || !m) return;
                        const eff = formState.executorReasoningEffort?.text || 'low';
                        const entry = eff ? `${p}/${m}@${eff}` : `${p}/${m}`;
                        if (!fallbackLines.includes(entry)) {
                          updateFallbacks([...fallbackLines, entry]);
                        }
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

                // Collapsible Disclosure 1: Advanced Policy & Prompt Cache Math
                h('div', { key: 'adv-wrap' }, [
                  h('button', {
                    key: 'btn',
                    type: 'button',
                    className: 'orch-disclosure-btn',
                    'aria-expanded': advOpen ? 'true' : 'false',
                    onClick: () => setShowAdvanced((v) => !v),
                  }, [
                    h('div', { key: 'txt', className: 'orch-row-text' }, [
                      h('span', { key: 't', className: 'orch-label' }, t('advTitle')),
                      h('span', { key: 's', className: 'orch-row-desc' }, t('advSub')),
                    ]),
                    h('span', { key: 'chev', style: { fontSize: '12px', opacity: '.7' } }, advOpen ? '▾' : '▸'),
                  ]),
                  advOpen
                    ? h('div', { key: 'panel', className: 'orch-disclosure-panel' }, [
                        h('div', { key: 'g1', className: 'orch-subhead' }, t('advTriageGroup')),
                        h('div', { key: 'pol-grid', className: 'orch-grid-2' }, [
                          selectInput('triageMode', 'triageMode', [
                            ['rules', 'triageRules'],
                            ['llm-assist', 'triageLlm'],
                            ['always-plan', 'triageAlwaysPlan'],
                          ]),
                          selectInput('planWritePolicy', 'planWritePolicy', [
                            ['strict', 'policyStrict'],
                            ['guarded', 'policyGuarded'],
                            ['soft', 'policySoft'],
                          ]),
                        ]),
                        switchRow('overrideExplicitSubagentModel', 'overrideExplicitSubagentModel', 'overrideExplicitDesc'),
                        h('div', { key: 'safe-grid', className: 'orch-grid-3' }, [
                          numInput('maxExecuteSteps', 'maxExecuteSteps', '10'),
                          numInput('maxConsecutiveErrors', 'maxConsecutiveErrors', '2'),
                          numInput('maxSwitchesPerTurn', 'maxSwitchesPerTurn', '2'),
                        ]),
                        h('div', { key: 'worker-grid', className: 'orch-grid-3' }, [
                          numInput('workerMaxConcurrency', 'workerMaxConcurrency', '3'),
                          numInput('workerIdleTtlMs', 'workerIdleTtlMs', '600000'),
                          numInput('maxDelegationDepth', 'maxDelegationDepth', '2'),
                        ]),
                        numInput('planAllowedTools', 'planAllowedTools', 'e.g. my_readonly_mcp_tool'),
                        h('div', { key: 'da1', className: 'orch-divider' }),
                        h('div', { key: 'g2', className: 'orch-subhead' }, t('advCacheGroup')),
                        switchRow('allowSameModelEffortDowngrade', 'allowSameModelEffortDowngrade', 'allowSameModelDesc'),
                        h('div', { key: 'cache-grid', className: 'orch-grid-3' }, [
                          numInput('cacheReadDiscount', 'cacheReadDiscount', '0.1'),
                          numInput('cacheWriteMultiplier', 'cacheWriteMultiplier', '1.0'),
                          numInput('outputInputRatio', 'outputInputRatio', '4.0'),
                          numInput('cacheTtlMs', 'cacheTtlMs', '300000'),
                          numInput('minSwitchSavingsRatio', 'minSwitchSavingsRatio', '0.18'),
                        ]),
                        h('div', { key: 'da2', className: 'orch-divider' }),
                        h('div', { key: 'g3', className: 'orch-subhead' }, t('advCostGroup')),
                        h('div', { key: 'cost-grid', className: 'orch-grid-3' }, [
                          numInput('costRatioPlanner', 'costRatioPlanner', '10'),
                          numInput('costRatioExecutor', 'costRatioExecutor', '1'),
                          numInput('costRatioExplorer', 'costRatioExplorer', '0.5'),
                        ]),
                      ])
                    : null,
                ]),
              ],
            }),

        // Collapsible Disclosure 2: Recent Routing Traces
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
