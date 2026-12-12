/**
 * Browser half of dsh-orchestrator (zero internal @deepseek-ai/* UI imports):
 *   1. `conversation.input.left` — compact single-row toolbar pill with clickable
 *      native `/plan` toggle, session advisor toggle (`● Advise` / `○ Advise`),
 *      and lock button (active model/effort surfaced via tooltip).
 *   2. `settings.section` — 3-role model pickers (optional Strong Planner/Advisor,
 *      Executor, optional Explorer), core/advisor/subagent switches, and recent routing traces.
 */
window.__ModuleLoader__.load({
  id: '@zhuyeqi/dsh-orchestrator',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'orchestrator';
    const POLL_MS = 2500;
    const EFFORT_OPTIONS = ['', 'off', 'auto-low', 'auto-balanced', 'auto-high', 'auto-max', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    const PLANNER_EFFORT_OPTIONS = ['', 'auto-max', 'auto-high', 'auto-balanced', 'auto-low', 'max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'off'];

    const DICTS = {
      zh: {
        nav: '模型编排',
        title: '模型编排器',
        intro: '统一多模型编排：/plan 规划期用强模型、执行期确定性切 Executor，配合可选的强模型子代理顾问协作与三级原生 Subagent 自动选模。',
        statusRunning: '运行中',
        statusUnconfigured: '待选执行模型',
        statusDisabled: '已停用',
        dockAdviseOn: '● 顾问',
        dockAdviseOff: '○ 顾问',
        dockAdviseUnavailable: '○ 顾问(无subagent)',
        dockAdviseInactive: '○ 顾问(待就绪)',
        dockAdviseBudgetCap: '○ 顾问(已达上限)',
        dockAdviseTitle: '点击切换当前会话的强模型子代理顾问协作',
        dockAdvisePlanStandbyTitle: '计划模式已使用强模型，顾问待命中；进入执行期后生效（点击可切换）',
        dockAdviseLockedTitle: '会话已锁模，顾问暂不生效',
        dockAdviseUnavailableTitle: '顾问开关已开，但当前预设未启用支持显式选模的 subagent 工具、会话白名单未放行强模型，或强模型与执行模型相同，顾问提示词未注入（点击仍可切换开关）',
        dockAdviseReasonExecutorUnset: '未配置执行模型，顾问协作未激活（请先在设置中选择 Executor 模型）',
        dockAdviseReasonNoTool: '当前预设未启用 subagent / subagent_fork 工具，顾问协作未激活',
        dockAdviseReasonNoExplicit: '当前 subagent 工具不支持显式选模，顾问协作未激活',
        dockAdviseReasonAllowlist: '强模型未在当前会话子代理白名单中放行，请在 DSH「子代理模型选择」放行后新开会话',
        dockAdviseReasonSameModel: '强模型与执行模型（含思考档位）完全相同，无需重复派发顾问',
        dockAdviseReasonBudget: '当前会话已达到顾问调用次数或 Token 软上限，自动提醒已暂停',
        dockAdviseReasonSessionUnavailable: '会话尚未就绪，顾问协作暂未激活',
        dockAdviseReasonNoStrong: '未能解析到可用的强模型路由，顾问协作未激活',
        dockPlanActive: '● 计划',
        dockPlanIdle: '○ 计划',
        dockExecute: '● 执行',
        dockLocked: '● 已锁',
        dockDisabled: '编排已关',
        dockUnsupportedPreset: '当前模式不支持编排',
        dockPlanTitle: '点击一键切换 DSH 原生计划模式',
        dockLockShort: '锁',
        dockUnlockShort: '解',
        dockLockTitle: '锁定强模型（暂停自动切模）',
        dockUnlockTitle: '恢复模型编排',
        dockSessionUnknown: '会话未就绪，无法操作',
        cardCoreTitle: '核心开关与 Subagent 路由',
        enabled: '启用智能编排',
        enabledDesc: '联动原生 /plan、执行期自动切 Executor、强模型子代理顾问协作与 3 级 Subagent 自动选模。',
        adviseEnabled: '启用顾问协作（同步咨询 + Subagent）',
        adviseEnabledDesc: '执行期遇到卡点、高风险权衡或连续报错时，明确问题走 ask_advisor 同步咨询，需要调研/长输出走强模型原生 Subagent；/plan 阶段自动隐藏。',
        advisorConsultTool: '注册同步咨询工具（ask_advisor）',
        advisorConsultToolDesc: '为明确问题提供同步、带上下文、无工具的强模型短答，避免派发完整 Subagent 的异步往返开销。',
        advisorConsultMaxTokensLabel: '同步咨询输出上限（Tokens）',
        advisorConsultMaxTokensHint: '单次 ask_advisor 回答的最大输出 Token（含思考链预算，200–16000，默认 4096）。',
        advisorConsultContextTokensLabel: '同步咨询上下文阈值（Tokens）',
        advisorConsultContextTokensHint: '转录超过该估算 Token 时自动截断早期工具输出（4000–200000，默认 60000）。',
        routeSubagents: '引导模型自主选择 Subagent 档位（三级路由）',
        routeSubagentsDesc: '通过系统提示词向主模型提供 Explorer / Executor / Strong 三档路由表，由模型按子任务自主选模（需在 DSH 开启子代理选模白名单）。',
        routeSubagentsAllowlistHint: '提示：当前会话未记录子代理选模授权，主模型暂时无法在 subagent 工具中跨模型切换；在 DSH「子代理模型选择」放行后新开会话即可生效。',
        byokCrossProviderHint: '跨供应商提醒：当前 Strong 与 Executor 指向不同 Provider，启用顾问/规划协作时代码上下文与报错会发送至另一家模型供应商，处理敏感仓库请注意数据合规边界。',
        periodicReviewStepsLabel: '定期审查步数间隔（可选）',
        periodicReviewStepsHint: '执行期每推进 N 步（且存在写操作/命令执行）发一次轻量核查提醒；0 为关闭。',
        advisorMaxCallsLabel: '单会话顾问次数上限（可选）',
        advisorMaxCallsHint: 'Strong 顾问子代理软上限，达到后暂停自动提醒；0 为不限。',
        advisorBudgetTokensLabel: '单会话顾问 Token 上限（可选）',
        advisorBudgetTokensHint: '按会话累计顾问 Token 软上限，达到后暂停自动提醒；0 为不限。',
        usageTitle: '当前会话角色分账',
        usageStepsSuffix: '步',
        usageCachePrefix: '缓存命中',
        usageAdvisorCalls: '顾问调用',
        cardModelsTitle: '三角色模型配置',
        flowPlanner: 'Strong · /plan 规划 & 顾问/审查子代理',
        flowExecutor: 'Executor · 默认执行 & 读写子代理',
        flowExplorer: 'Explorer · 只读检索子代理',
        plannerLabel: 'Strong 强模型（可选 · Planner / Advisor）',
        plannerHint: '用于 /plan 规划与审查/排障/顾问子代理；留空则自动继承会话初始选定的主模型。',
        plannerInheritEmpty: '自动沿用会话初始主模型（推荐）',
        executorLabel: 'Executor 执行模型',
        executorHint: '在非 /plan 阶段确定性接管主循环执行，并作为常规编码子代理的默认档位。',
        executorUnset: '未配置（仅使用主模型，不自动切换 Executor）',
        explorerLabel: 'Explorer 探索模型（可选）',
        explorerHint: '专供只读检索/调研类子代理（由主模型按提示词自主选用）；跟随默认时复用 Executor。',
        explorerFollow: '跟随 Executor（默认）',
        plannerEffortLabel: 'Strong 思考档位',
        effortLabel: '思考档位',
        effortDefault: '沿用默认',
        effortPlannerInherit: '默认 (auto-high / 继承)',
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
        tracesTitle: '最近编排轨迹',
        noTraces: '暂无路由记录（发送对话消息后自动记录）',
        overridden: '已自定义',
        reset: '恢复默认',
        save: '保存配置',
        saving: '保存中…',
        saveFailed: '宿主未接受这些值，已保留供修改。',
        unavailable: '该插件当前未加载，暂时无法配置。',
        readOnly: '本部署的设置为只读。',
        reasonUnconfigured: '未设 Executor · 保持主模型',
        reasonDisabled: '编排器已停用',
        reasonLocked: '当前会话已锁定主模型',
        reasonUnsupportedPreset: '当前模式不支持编排 · 保持原模型',
        reasonPlanEnter: '进入原生 /plan · 切换 Strong 强模型',
        reasonPlanCreated: '会话启动于 /plan · Strong 强模型',
        reasonPlanTurn: '原生 /plan 会话 · Strong 强模型',
        reasonPlanApproved: '/plan 已退出 · 切换至 Executor',
        reasonTurnExec: '执行阶段 · 保持 Executor',
        reasonCreatedExec: '会话启动 · 切换至 Executor',
        reasonDockToggle: 'Dock 一键切换原生 /plan',
        reasonSettingsUpdated: '配置已更新 · 重新对齐模型',
        reasonPresetSelected: '切换预设 · 重新对齐模型',
        reasonUnlockReconcile: '已解除锁模 · 恢复编排',
        reasonRestoreBaseline: '已恢复会话原模型',
        reasonAdviseOn: '会话顾问协作已开启',
        reasonAdviseOff: '会话顾问协作已关闭',
        reasonConsultAdvisor: '同步咨询 Strong 顾问 (ask_advisor)',
        reasonSubExplorer: 'Subagent 选用 Explorer',
        reasonSubExecutor: 'Subagent 选用 Executor',
        reasonSubAdvisor: 'Subagent 选用 Strong 强模型',
        reasonSubPreserve: 'Subagent 显式指定模型',
        reasonSubInherit: 'Subagent 继承父代理模型',
        reasonSubRoutingDisabled: 'Subagent 路由已关 · 保持原模型',
        reasonCapImage: '含图片且执行模不支持 → 留守 Strong',
        reasonCapWindow: '上下文超执行模窗口 → 留守 Strong',
      },
      en: {
        nav: 'Orchestrator',
        title: 'Model Orchestrator',
        intro: 'Unified multi-model orchestration: Strong model inside /plan, deterministic Executor outside /plan, optional Strong subagent advisor escalation, and 3-tier native subagent routing.',
        statusRunning: 'Active',
        statusUnconfigured: 'Select Executor',
        statusDisabled: 'Disabled',
        dockAdviseOn: '● Advise',
        dockAdviseOff: '○ Advise',
        dockAdviseUnavailable: '○ Advise (no subagent)',
        dockAdviseInactive: '○ Advise (standby)',
        dockAdviseBudgetCap: '○ Advise (cap)',
        dockAdviseTitle: 'Click to toggle Strong subagent advisor escalation for this session',
        dockAdvisePlanStandbyTitle: 'Advisor is on standby during /plan (already using Strong model); activates in execution phase (click to toggle)',
        dockAdviseLockedTitle: 'Advisor is inactive while the session model is locked',
        dockAdviseUnavailableTitle: 'Advisor is enabled, but this session lacks explicit-model subagent support, does not allow the Strong route, or Strong matches Executor (guidance inactive; click to toggle)',
        dockAdviseReasonExecutorUnset: 'Executor model is unset; configure an Executor model to activate advisor escalation',
        dockAdviseReasonNoTool: 'Current preset has no subagent/subagent_fork tool enabled; advisor escalation is inactive',
        dockAdviseReasonNoExplicit: 'Current subagent tool does not support explicit model selection; advisor escalation is inactive',
        dockAdviseReasonAllowlist: 'Strong model is not in this session\'s subagent allowlist; allow it in DSH settings and start a new session',
        dockAdviseReasonSameModel: 'Strong and Executor resolve to the exact same model and reasoning effort; advisor escalation skipped',
        dockAdviseReasonBudget: 'Session advisor call or token soft cap reached; automatic advisor nudges paused',
        dockAdviseReasonSessionUnavailable: 'Session is not ready yet; advisor escalation is inactive',
        dockAdviseReasonNoStrong: 'No Strong model route could be resolved; advisor escalation is inactive',
        dockPlanActive: '● Plan',
        dockPlanIdle: '○ Plan',
        dockExecute: '● Exec',
        dockLocked: '● Locked',
        dockDisabled: 'Off',
        dockUnsupportedPreset: 'Preset unsupported',
        dockPlanTitle: 'Click to toggle DSH native /plan mode',
        dockLockShort: 'Lock',
        dockUnlockShort: 'Unlock',
        dockLockTitle: 'Lock session baseline model',
        dockUnlockTitle: 'Resume orchestration',
        dockSessionUnknown: 'Session not ready',
        cardCoreTitle: 'Core Controls & Subagent Routing',
        enabled: 'Enable Model Orchestrator',
        enabledDesc: 'Coordinates native /plan, Executor switching, Strong subagent advisor escalation, and 3-tier subagent routing.',
        adviseEnabled: 'Enable Advisor Escalation (Consult + Subagent)',
        adviseEnabledDesc: 'Guides Executor to use synchronous ask_advisor for well-defined questions and Strong native subagent for research/long output; automatically hidden inside /plan.',
        advisorConsultTool: 'Register synchronous consult tool (ask_advisor)',
        advisorConsultToolDesc: 'Provides a synchronous, context-aware, tool-less Strong advisor pass for precise questions without subagent round-trip overhead.',
        advisorConsultMaxTokensLabel: 'Consult max output tokens',
        advisorConsultMaxTokensHint: 'Max output tokens for a single ask_advisor reply including reasoning budget (200–16000, default 4096).',
        advisorConsultContextTokensLabel: 'Consult context budget (tokens)',
        advisorConsultContextTokensHint: 'Estimated transcript token budget before truncating older tool outputs (4000–200000, default 60000).',
        routeSubagents: 'Guide model to select subagent tier (3-tier)',
        routeSubagentsDesc: 'Injects Explorer / Executor / Strong routing guidance into the system prompt so the model picks the right tier per subtask (requires DSH subagent model selection allowlist).',
        routeSubagentsAllowlistHint: 'Note: this session recorded no subagent model-selection policy, so cross-model subagent picks are blocked by the Host. Allow routes in DSH and start a new session.',
        byokCrossProviderHint: 'Cross-provider notice: Strong and Executor use different providers. Code snippets and error traces will be sent to both providers during planning/advisor calls—review data compliance for sensitive repos.',
        periodicReviewStepsLabel: 'Periodic review interval (steps)',
        periodicReviewStepsHint: 'Nudge for an optional read-only advisor check every N execute steps with mutations; 0 disables.',
        advisorMaxCallsLabel: 'Max advisor calls / session',
        advisorMaxCallsHint: 'Soft cap on Strong advisor subagent dispatches per session; 0 disables.',
        advisorBudgetTokensLabel: 'Advisor token budget / session',
        advisorBudgetTokensHint: 'Soft token budget for advisor subagents per session; 0 disables.',
        usageTitle: 'Session usage by role',
        usageStepsSuffix: 'steps',
        usageCachePrefix: 'cache',
        usageAdvisorCalls: 'advisor calls',
        cardModelsTitle: 'Model Roles',
        flowPlanner: 'Strong · /plan & Advisor/Review Subagents',
        flowExecutor: 'Executor · Execution & Coding Subagents',
        flowExplorer: 'Explorer · Read-only Search Subagents',
        plannerLabel: 'Strong Model (Optional · Planner / Advisor)',
        plannerHint: 'Used for /plan and review/audit/advisor subagents; empty inherits the session initial model.',
        plannerInheritEmpty: 'Inherit session initial model (Recommended)',
        executorLabel: 'Executor Model',
        executorHint: 'Deterministically runs outside /plan and serves as the default coding subagent tier.',
        executorUnset: 'Unset (keeps primary model, no Executor switch)',
        explorerLabel: 'Explorer Model (Optional)',
        explorerHint: 'Recommended to the model for read-only search/research subagents; falls back to Executor when unset.',
        explorerFollow: 'Follow Executor (default)',
        plannerEffortLabel: 'Strong Reasoning Effort',
        effortLabel: 'Reasoning Effort',
        effortDefault: 'Default',
        effortPlannerInherit: 'Default (auto-high / inherit)',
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
        tracesTitle: 'Recent Routing Traces',
        noTraces: 'No routing decisions recorded yet',
        overridden: 'Customized',
        reset: 'Reset',
        save: 'Save Changes',
        saving: 'Saving…',
        saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
        unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
        readOnly: 'This deployment stores settings read-only.',
        reasonUnconfigured: 'Executor unset · Kept primary',
        reasonDisabled: 'Orchestrator disabled',
        reasonLocked: 'Session locked to baseline',
        reasonUnsupportedPreset: 'Preset unsupported · Kept baseline',
        reasonPlanEnter: 'Native /plan · Strong model',
        reasonPlanCreated: 'Created in /plan · Strong model',
        reasonPlanTurn: 'Native /plan active · Strong',
        reasonPlanApproved: '/plan exited -> Executor',
        reasonTurnExec: 'Execute phase -> Executor',
        reasonCreatedExec: 'Session start -> Executor',
        reasonDockToggle: 'Dock toggled native /plan',
        reasonSettingsUpdated: 'Settings updated · Reconciled',
        reasonPresetSelected: 'Preset changed · Reconciled',
        reasonUnlockReconcile: 'Unlocked · Resumed orchestration',
        reasonRestoreBaseline: 'Restored session baseline model',
        reasonAdviseOn: 'Session advisor enabled',
        reasonAdviseOff: 'Session advisor disabled',
        reasonConsultAdvisor: 'Consulted Strong advisor (ask_advisor)',
        reasonSubExplorer: 'Subagent chose Explorer',
        reasonSubExecutor: 'Subagent chose Executor',
        reasonSubAdvisor: 'Subagent chose Strong',
        reasonSubPreserve: 'Explicit subagent model',
        reasonSubInherit: 'Inherited parent model',
        reasonSubRoutingDisabled: 'Subagent routing off · Kept model',
        reasonCapImage: 'Image unsupported -> Strong',
        reasonCapWindow: 'Exceeds window -> Strong',
      },
    };

    const REASON_KEYS = {
      'bypass:executor-unconfigured': 'reasonUnconfigured',
      'bypass:disabled': 'reasonDisabled',
      'bypass:session-locked': 'reasonLocked',
      'bypass:unsupported-preset': 'reasonUnsupportedPreset',
      'native-plan:enter': 'reasonPlanEnter',
      'native-plan:created': 'reasonPlanCreated',
      'native-plan:event': 'reasonPlanEnter',
      'native-plan:event-off': 'reasonPlanApproved',
      'native-plan:turn': 'reasonPlanTurn',
      'native-plan:approved': 'reasonPlanApproved',
      'native-plan:dock-toggle': 'reasonDockToggle',
      'settings:updated': 'reasonSettingsUpdated',
      'preset:selected': 'reasonPresetSelected',
      'unlock:reconcile': 'reasonUnlockReconcile',
      'restore-baseline': 'reasonRestoreBaseline',
      'advise:on': 'reasonAdviseOn',
      'advise:off': 'reasonAdviseOff',
      'consult:ask_advisor': 'reasonConsultAdvisor',
      'turn:execute': 'reasonTurnExec',
      'created:execute': 'reasonCreatedExec',
      'subagent:explorer': 'reasonSubExplorer',
      'subagent:executor': 'reasonSubExecutor',
      'subagent:advisor': 'reasonSubAdvisor',
      'subagent:preserve-explicit-model': 'reasonSubPreserve',
      'subagent:inherit-parent': 'reasonSubInherit',
      'subagent:routing-disabled': 'reasonSubRoutingDisabled',
      'capability:image-unsupported': 'reasonCapImage',
      'capability:context-window': 'reasonCapWindow',
    };

    function formatReason(reason, t) {
      if (!reason) return '';
      if (REASON_KEYS[reason]) return t(REASON_KEYS[reason]);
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

    function effortLabel(val, t, isPlanner = false) {
      if (!val) {
        return isPlanner ? t('effortPlannerInherit') : t('effortDefault');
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
      pendingRefresh: false,
      seq: 0,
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
        if (typeof fetch !== 'function') return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        if (this.inflight) {
          this.pendingRefresh = true;
          return;
        }
        this.inflight = true;
        const reqSeq = ++this.seq;
        try {
          const qs = this.lastSessionId ? `?sessionId=${encodeURIComponent(this.lastSessionId)}` : '';
          const res = await fetch(`/orchestrator/status${qs}`);
          if (!res.ok) return;
          const nextSnap = await res.json();
          if (reqSeq !== this.seq) return;
          this.snapshot = nextSnap;
          this.emit();
        } catch {
          /* keep last snapshot */
        } finally {
          this.inflight = false;
          if (this.pendingRefresh && this.listeners.size > 0) {
            this.pendingRefresh = false;
            void this.refresh();
          }
        }
      },

      async togglePlanMode(sessionId, active) {
        if (!sessionId || typeof fetch !== 'function') return;
        const reqSeq = ++this.seq;
        try {
          const res = await fetch('/orchestrator/plan-mode', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, active: Boolean(active) }),
          });
          if (!res.ok) return;
          const nextSnap = await res.json();
          if (reqSeq !== this.seq) return;
          this.snapshot = nextSnap;
          this.emit();
        } catch { /* noop */ }
      },

      async setSessionAdvise(sessionId, enabled) {
        if (!sessionId || typeof fetch !== 'function') return;
        const reqSeq = ++this.seq;
        try {
          const res = await fetch('/orchestrator/session-advise', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, enabled }),
          });
          if (!res.ok) return;
          const nextSnap = await res.json();
          if (reqSeq !== this.seq) return;
          this.snapshot = nextSnap;
          this.emit();
        } catch { /* noop */ }
      },

      async toggleLock(sessionId, locked) {
        if (!sessionId || typeof fetch !== 'function') return;
        const reqSeq = ++this.seq;
        try {
          const res = await fetch('/orchestrator/session-lock', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, locked }),
          });
          if (!res.ok) return;
          const nextSnap = await res.json();
          if (reqSeq !== this.seq) return;
          this.snapshot = nextSnap;
          this.emit();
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
.orch-dock{box-sizing:border-box;display:inline-flex;align-items:center;flex:none;gap:3px;height:26px;padding:2px 4px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.24));border-radius:999px;background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04));color:var(--dsw-alias-label-secondary,inherit);font:inherit;font-size:11px;line-height:16px;max-width:100%;flex-wrap:nowrap;white-space:nowrap}
.orch-badge{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;font-weight:500;font-size:11px;line-height:16px;white-space:nowrap}
.orch-dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}
.orch-badge-plan{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#0284c7) 14%,transparent);color:var(--dsw-alias-state-business-primary,#0284c7)}
.orch-badge-exec{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#059669) 14%,transparent);color:var(--dsw-alias-state-success-primary,#059669)}
.orch-badge-advisor{background:color-mix(in srgb,var(--dsw-alias-state-warn-label,#d97706) 16%,transparent);color:var(--dsw-alias-state-warn-label,#d97706)}
.orch-badge-locked{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 14%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626)}
.orch-badge-muted{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12));color:var(--dsw-alias-label-secondary,inherit)}
.orch-plan-btn,.orch-mode-btn{box-sizing:border-box;appearance:none;border:0;display:inline-flex;align-items:center;gap:3px;height:20px;padding:0 6px;border-radius:999px;font:inherit;font-size:11px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;transition:filter 120ms ease}
.orch-plan-btn:hover:not(:disabled),.orch-mode-btn:hover:not(:disabled){filter:brightness(0.95)}
.orch-plan-btn:disabled,.orch-mode-btn:disabled{cursor:default;opacity:.75}
.orch-model{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:11.5px;line-height:16px;color:var(--dsw-alias-label-primary,inherit);white-space:nowrap;max-width:150px;overflow:hidden;text-overflow:ellipsis}
.orch-dock-lock{box-sizing:border-box;appearance:none;display:inline-flex;align-items:center;justify-content:center;height:20px;padding:0 6px;border:0.5px solid var(--dsw-alias-border-l3,rgba(128,128,128,.3));border-radius:999px;background:transparent;color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:11px;line-height:16px;font-weight:500;cursor:pointer;white-space:nowrap;flex:none}
.orch-dock-lock:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.1))}
.orch-dock-lock:disabled{opacity:.5;cursor:default}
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
.orch-heading{margin:0;font-size:18px;line-height:26px;font-weight:500;color:var(--dsw-alias-label-primary,inherit)}
.orch-intro{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary,inherit)}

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

.orch-model-row{display:grid;grid-template-columns:minmax(0,1fr) 178px;gap:8px;align-items:center}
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
.orch-input-invalid,.orch-input-invalid:focus{border-color:var(--dsw-alias-state-error-primary,#dc2626);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 18%,transparent)}

.orch-disclosure-btn{box-sizing:border-box;appearance:none;width:100%;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-module-platform,transparent);color:var(--dsw-alias-label-primary,inherit);font:inherit;cursor:pointer;text-align:left;transition:background 120ms ease}
.orch-disclosure-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.05))}
.orch-disclosure-btn[aria-expanded='true']{border-bottom-left-radius:0;border-bottom-right-radius:0;border-bottom-color:transparent}
.orch-disclosure-panel{border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.22));border-top:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.16));border-bottom-left-radius:var(--dsw-radius-lg,12px);border-bottom-right-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-bg-module-platform,transparent);padding:14px 16px;display:flex;flex-direction:column;gap:10px}
.orch-grid-2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
@media (max-width:560px){.orch-grid-2{grid-template-columns:1fr}}

.orch-trace-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 10px;border-radius:var(--dsw-radius-md,8px);background:var(--dsw-alias-bg-layer-1,rgba(128,128,128,.04));border:0.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.14));font-size:12px;line-height:18px;flex-wrap:wrap}
.orch-trace-left{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.orch-trace-reason{font-size:12px;color:var(--dsw-alias-label-tertiary,inherit)}
`;

    const cssTagId = '@zhuyeqi/dsh-orchestrator/client.css';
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

    function formatTokensShort(n) {
      const num = Number(n) || 0;
      if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
      if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
      return String(Math.trunc(num));
    }

    function formatAdvisorReasonTitle(reason, t) {
      switch (reason) {
        case 'executor_unset': return t('dockAdviseReasonExecutorUnset');
        case 'no_subagent_tool': return t('dockAdviseReasonNoTool');
        case 'no_explicit_model': return t('dockAdviseReasonNoExplicit');
        case 'not_in_allowlist': return t('dockAdviseReasonAllowlist');
        case 'same_as_executor': return t('dockAdviseReasonSameModel');
        case 'budget_exhausted': return t('dockAdviseReasonBudget');
        case 'session_unavailable': return t('dockAdviseReasonSessionUnavailable');
        case 'no_strong_target': return t('dockAdviseReasonNoStrong');
        default: return t('dockAdviseUnavailableTitle');
      }
    }

    function formatUsageSummaryInline(sess, t) {
      const usage = sess?.roleUsage;
      if (!usage || typeof usage !== 'object') return '';
      const parts = [];
      for (const role of ['planner', 'executor', 'advisor', 'explorer']) {
        const b = usage[role];
        if (!b || !b.totalTokens) continue;
        parts.push(`${role} ${formatTokensShort(b.totalTokens)}`);
      }
      if (sess?.advisorCalls > 0) {
        parts.push(`${t('usageAdvisorCalls')} ${sess.advisorCalls}`);
      }
      return parts.join(' · ');
    }

    // ---- Field specs (18 fields) -------------------------------------------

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

    function intSpec(field, fallback = 0, min = 0, max = 10_000_000) {
      return {
        field,
        format: (v) => {
          const n = Number(v);
          return Number.isFinite(n) ? String(Math.trunc(n)) : String(fallback);
        },
        parse: (text) => {
          const clean = String(text ?? '').trim();
          if (clean === '') return { kind: 'set', value: fallback };
          if (!/^\d+$/.test(clean)) return undefined;
          const n = Number(clean);
          if (!Number.isFinite(n) || n < min || n > max) return undefined;
          return { kind: 'set', value: Math.trunc(n) };
        },
      };
    }

    const FIELD_SPECS = [
      boolSpec('enabled', true),
      boolSpec('adviseEnabled', true),
      strSpec('plannerProvider', ''),
      strSpec('plannerModel', ''),
      strSpec('plannerReasoningEffort', ''),
      strSpec('executorProvider', ''),
      strSpec('executorModel', ''),
      strSpec('executorReasoningEffort', 'auto-low'),
      strSpec('explorerProvider', ''),
      strSpec('explorerModel', ''),
      strSpec('explorerReasoningEffort', 'off'),
      boolSpec('routeSubagents', true),
      intSpec('periodicReviewSteps', 0, 0, 100),
      intSpec('advisorMaxCallsPerSession', 0, 0, 100),
      intSpec('advisorBudgetTokens', 0, 0, 10_000_000),
      boolSpec('advisorConsultTool', true),
      intSpec('advisorConsultMaxTokens', 4096, 200, 16_000),
      intSpec('advisorConsultContextTokens', 60_000, 4_000, 200_000),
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

    // ---- Single-row Dock component -----------------------------------------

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
      const rawPlanProjection = typeof props.useProjection === 'function'
        ? props.useProjection('plan')
        : undefined;
      const hasLivePlan = rawPlanProjection !== undefined
        && rawPlanProjection !== null
        && typeof rawPlanProjection.active === 'boolean';
      const livePlanActive = hasLivePlan
        ? Boolean(rawPlanProjection.pending ? !rawPlanProjection.active : rawPlanProjection.active)
        : null;

      const [snap, setSnap] = React.useState(statusStore.snapshot);
      const [togglingPlan, setTogglingPlan] = React.useState(false);
      const [togglingAdvise, setTogglingAdvise] = React.useState(false);
      const hint = extractSessionHint(props);

      React.useEffect(() => {
        if (hint) statusStore.setSessionHint(hint);
      }, [hint]);

      React.useEffect(() => statusStore.subscribe(setSnap), []);

      if (!snap) return null;
      if (!snap.enabled) {
        return h('div', { className: 'orch-dock' }, [
          h('span', { key: 'b', className: 'orch-badge orch-badge-muted' }, t('dockDisabled')),
        ]);
      }

      const rawSess = snap.session;
      const sess = (hint && rawSess?.sessionId && rawSess.sessionId !== hint) ? null : rawSess;
      if (sess !== null && sess.presetSupported === false) {
        return h('div', { className: 'orch-dock' }, [
          h('span', {
            key: 'unsupported',
            className: 'orch-badge orch-badge-muted',
            title: t('reasonUnsupportedPreset'),
          }, t('dockUnsupportedPreset')),
        ]);
      }
      const sessionId = hint || sess?.sessionId || snap.activeSessionId || '';
      const locked = Boolean(sess?.locked);
      const adviseOn = typeof sess?.adviseEnabled === 'boolean'
        ? sess.adviseEnabled
        : snap.rules?.adviseEnabled !== false;
      const advisorReason = sess?.advisorStatus?.reason || '';
      const adviseUnavailable = adviseOn && sess !== null && (
        sess.advisorStatus ? !sess.advisorStatus.available : sess.subagentAvailable === false
      );
      const adviseBudgetCap = adviseUnavailable && advisorReason === 'budget_exhausted';

      const rawPhase = sess?.phase || 'idle';
      const isPlanActive = livePlanActive !== null ? livePlanActive : Boolean(sess?.nativePlanActive);
      const phase = isPlanActive ? 'plan' : (rawPhase === 'plan' ? 'idle' : rawPhase);

      let planBtnClass = 'orch-plan-btn orch-badge-muted';
      let planBtnText = t('dockPlanIdle');
      if (locked) {
        planBtnClass = 'orch-plan-btn orch-badge-locked';
        planBtnText = t('dockLocked');
      } else if (isPlanActive) {
        planBtnClass = 'orch-plan-btn orch-badge-plan';
        planBtnText = t('dockPlanActive');
      } else if (phase === 'execute') {
        planBtnClass = 'orch-plan-btn orch-badge-exec';
        planBtnText = t('dockExecute');
      }

      const target = sess?.activeTarget;
      const baseTargetTooltip = target?.provider && target?.model
        ? `${target.provider}/${target.model}${target.reasoningEffort ? `@${target.reasoningEffort}` : ''}`
        : (snap.rules?.executorTarget ? `-> ${snap.rules.executorTarget}` : '');
      const usageInline = formatUsageSummaryInline(sess, t);
      const targetTooltip = usageInline
        ? (baseTargetTooltip ? `${baseTargetTooltip} | ${usageInline}` : usageInline)
        : baseTargetTooltip;

      const handlePlanToggle = async () => {
        if (!sessionId || locked || togglingPlan) return;
        setTogglingPlan(true);
        try {
          if (typeof props.toggleNativePlan === 'function') {
            await props.toggleNativePlan(!isPlanActive);
          } else {
            await statusStore.togglePlanMode(sessionId, !isPlanActive);
          }
        } finally {
          setTogglingPlan(false);
        }
      };

      const handleAdviseToggle = async () => {
        if (sess === null || !sessionId || locked || togglingAdvise) return;
        setTogglingAdvise(true);
        try {
          await statusStore.setSessionAdvise(sessionId, !adviseOn);
        } finally {
          setTogglingAdvise(false);
        }
      };

      const adviseActive = adviseOn && !adviseUnavailable && !isPlanActive && !locked;
      const adviseTitle = sess === null
        ? t('dockSessionUnknown')
        : adviseUnavailable
          ? formatAdvisorReasonTitle(advisorReason, t)
          : locked
            ? t('dockAdviseLockedTitle')
            : adviseOn && isPlanActive
              ? t('dockAdvisePlanStandbyTitle')
              : t('dockAdviseTitle');
      const isNonSubagentStandbyReason = advisorReason === 'executor_unset'
        || advisorReason === 'same_as_executor'
        || advisorReason === 'no_strong_target'
        || advisorReason === 'session_unavailable';
      const adviseLabel = !adviseOn
        ? t('dockAdviseOff')
        : adviseBudgetCap
          ? t('dockAdviseBudgetCap')
          : adviseUnavailable
            ? t(isNonSubagentStandbyReason ? 'dockAdviseInactive' : 'dockAdviseUnavailable')
            : t('dockAdviseOn');

      const planTitle = baseTargetTooltip ? `${t('dockPlanTitle')} (${baseTargetTooltip})` : t('dockPlanTitle');

      return h('div', { className: 'orch-dock', title: targetTooltip || undefined }, [
        h('button', {
          key: 'plan',
          type: 'button',
          className: planBtnClass,
          title: planTitle,
          disabled: togglingPlan || !sessionId || locked,
          onClick: () => void handlePlanToggle(),
        }, planBtnText),
        h('button', {
          key: 'advise',
          type: 'button',
          className: `orch-mode-btn ${adviseActive ? 'orch-badge-advisor' : 'orch-badge-muted'}`,
          title: adviseTitle,
          disabled: sess === null || locked || togglingAdvise,
          onClick: () => void handleAdviseToggle(),
        }, adviseLabel),
        sessionId
          ? h('button', {
              key: 'lock',
              type: 'button',
              className: 'orch-dock-lock',
              disabled: sess === null,
              title: sess === null
                ? t('dockSessionUnknown')
                : locked ? t('dockUnlockTitle') : t('dockLockTitle'),
              'aria-label': sess === null
                ? t('dockSessionUnknown')
                : locked ? t('dockUnlockTitle') : t('dockLockTitle'),
              onClick: () => {
                if (sess === null) return;
                void statusStore.toggleLock(sessionId, !locked);
              },
            }, locked ? t('dockUnlockShort') : t('dockLockShort'))
          : null,
      ]);
    }

    // ---- Settings section --------------------------------------------------

    function OrchestratorSettings({ t, store, actions }) {
      ensureStyles();
      const formState = React.useSyncExternalStore(store.subscribe, store.getSnapshot);
      const [statusSnap, setStatusSnap] = React.useState(statusStore.snapshot);
      const [manualPlan, setManualPlan] = React.useState(false);
      const [manualExec, setManualExec] = React.useState(false);
      const [manualExp, setManualExp] = React.useState(false);
      const [showTraces, setShowTraces] = React.useState(false);
      React.useEffect(() => statusStore.subscribe(setStatusSnap), []);

      const shell = formState.shell;
      const disabled = !shell.writable || shell.saving;
      const isEnabled = formState.enabled?.text !== 'false';

      const models = Array.isArray(statusSnap?.availableModels) ? statusSnap.availableModels : [];
      const modelGroups = groupModelsByProvider(models);
      const traces = Array.isArray(statusSnap?.traces) ? statusSnap.traces.slice(0, 12) : [];

      const planProv = formState.plannerProvider?.text ?? '';
      const planModel = formState.plannerModel?.text ?? '';
      const execProv = formState.executorProvider?.text ?? '';
      const execModel = formState.executorModel?.text ?? '';
      const expProv = formState.explorerProvider?.text ?? '';
      const expModel = formState.explorerModel?.text ?? '';
      const isConfigured = Boolean(execProv && execModel);

      const fieldTag = (field) => (formState[field]?.overridden
        ? h('span', { key: `o-${field}`, className: 'orch-small-badge' }, t('overridden'))
        : null);

      const pairTag = (provField, modelField) => ((formState[provField]?.overridden || formState[modelField]?.overridden)
        ? h('span', { key: `o-${modelField}`, className: 'orch-small-badge' }, t('overridden'))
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

      const pairResetLink = (provField, modelField) => ((formState[provField]?.overridden || formState[modelField]?.overridden)
        ? h('button', {
            key: `r-${modelField}`,
            type: 'button',
            className: 'orch-link-btn',
            disabled,
            onClick: () => {
              actions.resetField(provField);
              actions.resetField(modelField);
            },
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

      const textInput = (field, labelKey, placeholder = '', hintKey = '') => h('div', { key: field, className: 'orch-field' }, [
        h('div', { key: 'lr', className: 'orch-labelrow' }, [
          h('div', { key: 'll', className: 'orch-labelleft' }, [
            h('span', { key: 'l', className: 'orch-label' }, t(labelKey)),
            fieldTag(field),
          ]),
          resetLink(field),
        ]),
        hintKey ? h('div', { key: 'h', className: 'orch-row-desc' }, t(hintKey)) : null,
        h('input', {
          key: 'in',
          type: 'text',
          className: formState[field]?.invalid ? 'orch-input orch-input-invalid' : 'orch-input',
          'aria-invalid': formState[field]?.invalid ? 'true' : undefined,
          value: formState[field]?.text ?? '',
          placeholder,
          disabled,
          onChange: (e) => actions.edit(field, e.target.value),
        }),
      ]);

      const effortSelect = (field, isPlanner = false) => {
        const curVal = formState[field]?.text ?? '';
        const baseOpts = isPlanner ? PLANNER_EFFORT_OPTIONS : EFFORT_OPTIONS;
        const opts = curVal && !baseOpts.includes(curVal) ? [...baseOpts, curVal] : baseOpts;
        return h('select', {
          key: `eff-${field}`,
          className: 'orch-select',
          value: curVal,
          disabled,
          'aria-label': t(isPlanner ? 'plannerEffortLabel' : 'effortLabel'),
          onChange: (e) => actions.edit(field, e.target.value),
        }, opts.map((opt) => h('option', { key: opt || 'default', value: opt }, effortLabel(opt, t, isPlanner))));
      };

      let statusBadgeClass = 'orch-badge orch-badge-muted';
      let statusBadgeText = t('statusDisabled');
      if (isEnabled && isConfigured) {
        statusBadgeClass = 'orch-badge orch-badge-exec';
        statusBadgeText = t('statusRunning');
      } else if (isEnabled) {
        statusBadgeClass = 'orch-badge orch-badge-advisor';
        statusBadgeText = t('statusUnconfigured');
      }

      return h('div', { className: 'orch-section' }, [
        // Header
        h('div', { key: 'head', className: 'orch-head' }, [
          h('div', { key: 'hr', className: 'orch-head-row' }, [
            h('div', { key: 'tl', style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } }, [
              h('h2', { key: 'h', className: 'orch-heading' }, t('title')),
              h('span', { key: 'sb', className: statusBadgeClass }, [
                h('span', { key: 'd', className: 'orch-dot' }),
                statusBadgeText,
              ]),
            ]),
          ]),
          h('p', { key: 'i', className: 'orch-intro' }, t('intro')),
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
            // Card 1: 3-Role Model Assignment
            h('div', { key: 'c-models', className: 'orch-card' }, [
              h('div', { key: 'ch', className: 'orch-card-head' }, t('cardModelsTitle')),
              h('div', { key: 'flow', className: 'orch-flow' }, [
                h('span', { key: 'p', className: 'orch-badge orch-badge-plan' }, t('flowPlanner')),
                h('span', { key: 'a1', className: 'orch-flow-arrow' }, '⇄'),
                h('span', { key: 'e', className: 'orch-badge orch-badge-exec' }, t('flowExecutor')),
                h('span', { key: 'a2', className: 'orch-flow-arrow' }, '·'),
                h('span', { key: 'x', className: 'orch-badge orch-badge-advisor' }, t('flowExplorer')),
              ]),

              // Strong (Planner / Advisor) Picker + Effort
              h('div', { key: 'plan', className: 'orch-field' }, [
                h('div', { key: 'lr', className: 'orch-labelrow' }, [
                  h('div', { key: 'll', className: 'orch-labelleft' }, [
                    h('span', { key: 'l', className: 'orch-label' }, t('plannerLabel')),
                    pairTag('plannerProvider', 'plannerModel'),
                  ]),
                  h('div', { key: 'act', style: { display: 'flex', gap: '10px' } }, [
                    pairResetLink('plannerProvider', 'plannerModel'),
                    h('button', {
                      key: 'man',
                      type: 'button',
                      className: 'orch-link-btn',
                      onClick: () => setManualPlan((v) => !v),
                    }, manualPlan ? t('manualHide') : t('manualToggle')),
                  ]),
                ]),
                h('div', { key: 'desc', className: 'orch-row-desc' }, t('plannerHint')),
                h('div', { key: 'mr', className: 'orch-model-row' }, [
                  h(GroupedModelSelect, {
                    key: 'sel',
                    valuePair: encodeModelPair(planProv, planModel),
                    groups: modelGroups,
                    emptyLabel: t('plannerInheritEmpty'),
                    disabled,
                    t,
                    onSelectPair: (p, m) => {
                      actions.edit('plannerProvider', p);
                      actions.edit('plannerModel', m);
                    },
                  }),
                  effortSelect('plannerReasoningEffort', true),
                ]),
                manualPlan
                  ? h('div', { key: 'man-row', className: 'orch-grid-2', style: { marginTop: '4px' } }, [
                      textInput('plannerProvider', 'providerId', 'optional'),
                      textInput('plannerModel', 'modelId', 'optional'),
                    ])
                  : null,
              ]),

              h('div', { key: 'd1', className: 'orch-divider' }),

              // Executor Picker + Effort
              h('div', { key: 'exec', className: 'orch-field' }, [
                h('div', { key: 'lr', className: 'orch-labelrow' }, [
                  h('div', { key: 'll', className: 'orch-labelleft' }, [
                    h('span', { key: 'l', className: 'orch-label' }, t('executorLabel')),
                    pairTag('executorProvider', 'executorModel'),
                  ]),
                  h('div', { key: 'act', style: { display: 'flex', gap: '10px' } }, [
                    pairResetLink('executorProvider', 'executorModel'),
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
                  effortSelect('executorReasoningEffort', false),
                ]),
                manualExec
                  ? h('div', { key: 'man-row', className: 'orch-grid-2', style: { marginTop: '4px' } }, [
                      textInput('executorProvider', 'providerId', 'e.g. zai-coding-cn'),
                      textInput('executorModel', 'modelId', 'e.g. glm-5.4'),
                    ])
                  : null,
              ]),

              h('div', { key: 'd2', className: 'orch-divider' }),

              // Explorer Picker + Effort
              h('div', { key: 'exp', className: 'orch-field' }, [
                h('div', { key: 'lr', className: 'orch-labelrow' }, [
                  h('div', { key: 'll', className: 'orch-labelleft' }, [
                    h('span', { key: 'l', className: 'orch-label' }, t('explorerLabel')),
                    pairTag('explorerProvider', 'explorerModel'),
                  ]),
                  h('div', { key: 'act', style: { display: 'flex', gap: '10px' } }, [
                    pairResetLink('explorerProvider', 'explorerModel'),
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
                  effortSelect('explorerReasoningEffort', false),
                ]),
                manualExp
                  ? h('div', { key: 'man-row', className: 'orch-grid-2', style: { marginTop: '4px' } }, [
                      textInput('explorerProvider', 'providerId', 'optional'),
                      textInput('explorerModel', 'modelId', 'optional'),
                    ])
                  : null,
              ]),
              (() => {
                const effectivePlanProv = planProv || statusSnap?.session?.baselineTarget?.provider || '';
                return effectivePlanProv && execProv && effectivePlanProv !== execProv
                  ? h('div', {
                      key: 'byok-notice',
                      className: 'orch-banner',
                    }, t('byokCrossProviderHint'))
                  : null;
              })(),
            ]),

            // Card 2: Core Switches
            h('div', { key: 'c-core', className: 'orch-card' }, [
              h('div', { key: 'ch', className: 'orch-card-head' }, t('cardCoreTitle')),
              switchRow('enabled', 'enabled', 'enabledDesc'),
              h('div', { key: 'd0', className: 'orch-divider' }),
              switchRow('adviseEnabled', 'adviseEnabled', 'adviseEnabledDesc'),
              h('div', { key: 'd0b', className: 'orch-divider' }),
              switchRow('advisorConsultTool', 'advisorConsultTool', 'advisorConsultToolDesc'),
              h('div', { key: 'd1', className: 'orch-divider' }),
              switchRow('routeSubagents', 'routeSubagents', 'routeSubagentsDesc'),
              statusSnap?.subagentModelSelectionEnabled === false && formState.routeSubagents?.text === 'true'
                ? h('div', {
                    key: 'allowlist-hint',
                    className: 'orch-row-desc',
                    style: { color: 'var(--dsw-warning, #b45309)', paddingTop: '2px' },
                  }, t('routeSubagentsAllowlistHint'))
                : null,
              h('div', { key: 'd2', className: 'orch-divider' }),
              h('div', { key: 'gov-grid', className: 'orch-grid-2' }, [
                textInput('periodicReviewSteps', 'periodicReviewStepsLabel', '0', 'periodicReviewStepsHint'),
                textInput('advisorMaxCallsPerSession', 'advisorMaxCallsLabel', '0', 'advisorMaxCallsHint'),
                textInput('advisorBudgetTokens', 'advisorBudgetTokensLabel', '0', 'advisorBudgetTokensHint'),
                textInput('advisorConsultMaxTokens', 'advisorConsultMaxTokensLabel', '4096', 'advisorConsultMaxTokensHint'),
                textInput('advisorConsultContextTokens', 'advisorConsultContextTokensLabel', '60000', 'advisorConsultContextTokensHint'),
              ]),
            ]),
          ],
        }),

        // Disclosure: Recent Routing & Advise Traces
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
                (() => {
                  const roleUsage = statusSnap?.session?.roleUsage;
                  const entries = roleUsage && typeof roleUsage === 'object'
                    ? Object.entries(roleUsage).filter(([, b]) => b && b.totalTokens > 0)
                    : [];
                  if (entries.length === 0) return null;
                  return h('div', { key: 'usage-wrap', className: 'orch-flow' }, [
                    h('span', { key: 'ut', className: 'orch-label' }, `${t('usageTitle')}:`),
                    ...entries.map(([role, b]) => {
                      const promptTokens = (b.inputTokens || 0) + (b.cacheReadTokens || 0) + (b.cacheWriteTokens || 0);
                      const cachePct = promptTokens > 0 && b.cacheReadTokens > 0
                        ? ` · ${t('usageCachePrefix')} ${Math.min(100, Math.round((b.cacheReadTokens / promptTokens) * 100))}%`
                        : '';
                      const badgeCls = role === 'executor'
                        ? 'orch-badge orch-badge-exec'
                        : role === 'advisor' || role === 'explorer'
                          ? 'orch-badge orch-badge-advisor'
                          : role === 'baseline'
                            ? 'orch-badge orch-badge-muted'
                            : 'orch-badge orch-badge-plan';
                      return h('span', { key: `u-${role}`, className: badgeCls },
                        `${role}: ${formatTokensShort(b.totalTokens)} tok (${b.steps}${t('usageStepsSuffix')}${cachePct})`);
                    }),
                  ]);
                })(),
                traces.length === 0
                  ? h('span', { key: 'nt', className: 'orch-row-desc' }, t('noTraces'))
                  : traces.map((tr, idx) => {
                      const roleBadge = tr.role === 'executor'
                        ? 'orch-badge orch-badge-exec'
                        : tr.role === 'advisor' || tr.role === 'explorer'
                          ? 'orch-badge orch-badge-advisor'
                          : tr.role === 'baseline'
                            ? 'orch-badge orch-badge-muted'
                            : 'orch-badge orch-badge-plan';
                      return h('div', { key: `${tr.ts}-${idx}`, className: 'orch-trace-row' }, [
                        h('div', { key: 'l', className: 'orch-trace-left' }, [
                          h('span', { key: 'b', className: roleBadge }, `${tr.role}${tr.isSubagent ? ':sub' : ''}`),
                          h('span', { key: 'm', className: 'orch-model' }, tr.target),
                          h('span', { key: 'r', className: 'orch-trace-reason', title: tr.reason }, formatReason(tr.reason, t)),
                        ]),
                        tr.usage?.totalTokens > 0
                          ? h('span', { key: 'u', className: 'orch-small-badge' }, `${formatTokensShort(tr.usage.totalTokens)} tok`)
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

      let remoteCommands = (typeof ctx.get === 'function' ? (ctx.get('remote.commands') || ctx.get('remote')?.commands) : null) || ctx.remote?.commands || null;
      if (!remoteCommands && typeof ctx.inject === 'function') {
        ctx.inject(['remote.commands'], (rCtx) => {
          remoteCommands = rCtx.remote?.commands || rCtx.get?.('remote.commands') || rCtx.get?.('remote')?.commands || null;
        });
      }

      ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
        name: 'conversation.input.left',
        id: 'orchestrator-dock',
        order: 5,
        label: () => t('nav'),
        inject: (sessionId) => ({
          sessionId,
          toggleNativePlan: async (active) => {
            const sid = sessionId || statusStore.snapshot?.session?.sessionId || statusStore.snapshot?.activeSessionId || '';
            if (!sid) return false;
            const cmds = remoteCommands || ctx.get?.('remote.commands') || ctx.get?.('remote')?.commands || ctx.remote?.commands;
            if (cmds && typeof cmds.execute === 'function') {
              try {
                const res = await cmds.execute(sid, active ? '/plan' : '/plan off', []);
                if (res?.ok !== false) {
                  await statusStore.refresh();
                  return true;
                }
              } catch { /* fallback to HTTP */ }
            }
            return statusStore.togglePlanMode(sid, active);
          },
        }),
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
