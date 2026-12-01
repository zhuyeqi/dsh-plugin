/**
 * 4-layer Fail-to-Planner entry triage for new user turns.
 *
 * Principle: misrouting a complex/new-scope prompt to a weak model degrades
 * quality, whereas returning to Planner only costs one fast planning turn.
 * Therefore, ambiguous or risky inputs ALWAYS route to `'plan'`, and ONLY
 * strictly allowlisted unambiguous continuations stay on `'execute'` when the
 * Executor's prompt cache is still warm.
 *
 * @module dsh-plugin-orchestrator/triage
 */

const STACK_TRACE_RE = /\b(Error|Exception|Traceback|TypeError|ReferenceError|SyntaxError|RangeError|FAIL|exit code|ENOENT|ECONNREFUSED|SIGKILL|panic)\b|\bat\s+\S+:\d+/i;

const VETO_RE = /(不对|不行|错了|有问题|没生效|还是报错|报错了|为什么|怎么回事|别这样|回滚|撤销|重新来|换个|不要这么|改成|换成|升级|降级|新增|加个|加一个|加上|实现|设计|架构|重构|重写|迁移|接入|支持|调研|对比|分析|选型|评审|优化方案|规划|微服务|模块|功能|\b(wrong|broken|still fail(?:s|ing)?|why|revert|undo|instead|doesn'?t work|not working|add|implement|design|refactor|rewrite|migrate|architect|compare|analyze|review|plan|feature)\b)/i;

const PROCEED_ALLOWLIST_RE = /^(继续|继续吧|开始|开始吧|执行|执行吧|好的[，,。!！]?改吧|改吧|可以[，,。!！]?继续|确认|行|好|好的|没问题|ok|okay|continue|proceed|go ahead|do it|lgtm|yes|ship it)[。.!！\s]*$/i;

const COMMAND_ALLOWLIST_RE = /^(?:(?:再|重新)?(?:跑|运行|执行)(?:一下|一遍|下)?(?:测试|单测|构建|编译|检查|lint|格式化)|(?:重新)?(?:构建|编译|格式化|打包)|(?:看|查)(?:一下|下)?\s*git\s*(?:status|diff|log)|(?:run\s+(?:the\s+)?tests?|re-?run\s+(?:the\s+)?tests?|npm\s+test|pnpm\s+(?:test|build|lint)|format|lint|check\s+git\s+(?:status|diff)))[。.!！\s]*$/i;

const ANAPHORA_RE = /(这|那|刚才|上面|它|该|\b(this|that|above|it)\b)/i;
const TINY_MECHANICAL_RE = /(改名|重命名|删掉|删除|去掉|注释|拼写|错别字|缩进|空行|\b(typo|rename|delete|remove|comment|indent|whitespace|import)\b)/i;

/**
 * Inspect incoming `UserMessage[]` for plain text and non-text media.
 * @param {Array<object>} messages
 * @returns {{ text: string, hasNonText: boolean }}
 */
export function inspectUserMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { text: '', hasNonText: false };
  }
  const chunks = [];
  let hasNonText = false;

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (typeof msg.content === 'string') {
      chunks.push(msg.content);
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (!part || typeof part !== 'object') continue;
      if (part.type === 'text' && typeof part.text === 'string') {
        chunks.push(part.text);
      } else if (part.type !== 'text') {
        hasNonText = true;
      }
    }
  }

  return { text: chunks.join('\n').trim(), hasNonText };
}

/** Extract concatenated plain text from incoming user messages. */
export function extractUserText(messages) {
  return inspectUserMessages(messages).text;
}

function isCacheWarm(session, executorKey, cacheTtlMs, now) {
  if (!executorKey || !session?.modelCache) return false;
  const entry = session.modelCache.get(executorKey);
  if (!entry) return false;
  return (now - entry.lastUsedAt) <= cacheTtlMs;
}

/**
 * Synchronous Layers 0–3 entry triage (zero async latency; safe for `agent/inbox/claimed`).
 * Returns `{ route: 'plan' | 'execute', reason: string, grayZone?: boolean, text?: string }`.
 */
export function triageNewTurnSync({
  messages,
  session,
  rules,
  executorKey = '',
  now = Date.now(),
}) {
  const mode = rules.triageMode || 'rules';

  // Layer 0: strict Google Plan-Execute mode
  if (mode === 'always-plan') {
    return { route: 'plan', reason: 'triage:always-plan' };
  }

  // Layer 1: Hard preconditions
  if (!session || session.locked) {
    return { route: 'plan', reason: 'triage:session-locked-or-new' };
  }
  if (session.lastTurnEndedIn !== 'execute') {
    return { route: 'plan', reason: `triage:prev-ended-in-${session.lastTurnEndedIn ?? 'none'}` };
  }
  if (!isCacheWarm(session, executorKey, rules.cacheTtlMs, now)) {
    return { route: 'plan', reason: 'triage:executor-cache-cold' };
  }

  const { text, hasNonText } = inspectUserMessages(messages);
  if (!text) return { route: 'plan', reason: 'triage:empty-message' };
  if (hasNonText) return { route: 'plan', reason: 'triage:has-non-text' };
  if (text.includes('```')) return { route: 'plan', reason: 'triage:has-code-fence' };
  if (STACK_TRACE_RE.test(text)) return { route: 'plan', reason: 'triage:has-error-trace' };
  if ((text.match(/\n/g) || []).length > 1) return { route: 'plan', reason: 'triage:multiline' };

  const maxLen = mode === 'llm-assist' ? 120 : 80;
  if (text.length > maxLen) {
    return { route: 'plan', reason: 'triage:too-long' };
  }

  // Layer 2: Strict veto denylist
  if (text.includes('?') || text.includes('？')) {
    return { route: 'plan', reason: 'triage:question' };
  }
  if (VETO_RE.test(text)) {
    return { route: 'plan', reason: 'triage:veto-keyword' };
  }

  // Layer 3: Strict positive allowlist
  if (PROCEED_ALLOWLIST_RE.test(text)) {
    return { route: 'execute', reason: 'triage:allow-proceed' };
  }
  if (COMMAND_ALLOWLIST_RE.test(text)) {
    return { route: 'execute', reason: 'triage:allow-command' };
  }
  if (text.length <= 60 && ANAPHORA_RE.test(text) && TINY_MECHANICAL_RE.test(text)) {
    return { route: 'execute', reason: 'triage:allow-tiny-tweak' };
  }

  return {
    route: 'plan',
    reason: 'triage:default-plan',
    grayZone: mode === 'llm-assist' && text.length >= 10,
    text,
  };
}

/**
 * Decide whether a new user turn enters `'plan'` or stays on `'execute'`.
 *
 * @param {object} input
 * @param {Array<object>} input.messages
 * @param {object} input.session
 * @param {object} input.rules
 * @param {string} [input.executorKey] - `${provider}/${model}` of active Executor
 * @param {number} [input.now]
 * @param {(text: string, planSummary: string, signal: AbortSignal) => Promise<boolean>} [input.llmAssist]
 * @returns {Promise<{ route: 'plan' | 'execute', reason: string }>}
 */
export async function triageNewTurn({
  messages,
  session,
  rules,
  executorKey = '',
  now = Date.now(),
  llmAssist = undefined,
}) {
  const sync = triageNewTurnSync({ messages, session, rules, executorKey, now });
  if (sync.route === 'execute' || !sync.grayZone || typeof llmAssist !== 'function') {
    return { route: sync.route, reason: sync.reason };
  }

  // Layer 4: Optional lightweight classifier for short gray-zone messages
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const shouldContinue = await llmAssist(sync.text || '', session.planSummary || '', controller.signal);
    if (shouldContinue === true) {
      return { route: 'execute', reason: 'triage:llm-assist-continue' };
    }
  } catch {
    // Fail-to-Planner on timeout or classifier error.
  } finally {
    clearTimeout(timer);
  }

  return { route: 'plan', reason: 'triage:default-plan' };
}
