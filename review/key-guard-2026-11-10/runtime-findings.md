# dsh-plugin-key-guard v0.5.0 运行时集成审查（runtime-findings）

- 审查对象：commit `eaaec5f`（v0.4.0 → v0.5.0），重点 `dsh-plugin-key-guard/index.js` + `egress.js`（连带 `engine.js` 的 memoization），及其依赖的 DSH 运行时假设。
- 审查者：runtime-reviewer（task-2）；日期：2026-11-10。
- 约束：只读插件源码，未修改任何插件文件、未提交；scratch 在 `/tmp`。

---

## 0. 结论（TL;DR）

1. **先纠正一个关键前提**：本会话实际运行的是**桌面端 0.2.2-rc.1（app.asar 内置 `@deepseek-ai/*`，cordis 4.1.0、dsh-llm 0.2.2-rc.1）**，不是 `~/.dsh/profiles/node_modules/@deepseek-ai/` 下那套 CLI 0.1.1-rc.2（cordis 4.0.1、dsh-llm 0.1.1-rc.2）。两套代码在请求形态、冻结方式、监听器集合上都不同（见 §1）。下文所有"运行时事实"以 app.asar 内 0.2.2-rc.1 为准，并同时标注 CLI 版差异。
2. **冻结/memoization 假设基本成立**：真实运行时对每条会话消息 **deep-freeze 一次且按对象身份复用**（`dsh-agent-loop` 用 WeakSet 记录已冻结消息；`dsh-session.deriveMessages()` 缓存并返回共享的冻结消息）。v0.5.0 的 `WeakMap<message>` 缓存 + `rulesEpoch` 失效在语义上成立；但缓存值是**未冻结、跨请求共享**的 masked 消息对象（R5）。
3. **`prepend:true` 的收益方向成立，但 commit 的因果描述错误，且"最外层"是一个未经验证的加载竞态；竞态的一侧会造成静默功能回归**：
   - 收益（确定）：key-guard 与 `session-checkpoint-policy`（`push` 注册、非 global）的相对位置是确定的——key-guard 在前；因此重入不再让 checkpoint 的 `sessions.flush` 跑两遍。
   - 错误：commit 说"标题记账（title bookkeeping）"原本会跑两遍。实际 `dsh-session-title` 的 `llm/stream` 监听器有 `isAgentLoopRequest(options)` 守卫，重入的 clone 是 `{...options}`、不是 loop-built 对象，**从来不会**二次记账（F7）。
   - 竞态（R1）：`dsh-session-title` 的监听器**也是 `{global:true, prepend:true}`**。两个 unshift 的相对顺序由 profile 启动时**并发 loader 里两个 entry 各自 import/apply 完成的先后**决定（loader 用 `Promise.all` 并发创建 entry，F5），没有任何契约保证 key-guard 在后注册：
     - 顺序 **A**（session-title 先注册 → key-guard unshift 到 index 0 → key-guard 最外层）：外层 pass 停在 key-guard、不调用 `next()`，标题监听器只见得到内层 pass 的 clone → 因 `isAgentLoopRequest` 守卫跳过 → **掩码请求的会话标题记账归零**。会话中一旦出现过真实密钥（之后每条请求都会被掩码），自动标题刷新就静默停摆（首条 prompt 仍可出标题，因为初始 `request/header` 事件走另一条 `onRequestHeader` 路径，F8）。
     - 顺序 **B**（key-guard 先注册 → session-title unshift 到 index 0 → session-title 最外层）：标题在真实 loop request 上记账一次 ✓，key-guard 掩码后重入，内层 pass 标题跳过（正确）、checkpoint flush 一次 ✓ —— **无回归，且拿到 commit 声称的收益**。
   - 我无法在本机运行中观测真实的监听器顺序（§5-1），但两件事可以确定：**"最外层"不是静态事实，而是启动竞态**；**commit 描述的"标题跑两遍"在任何一侧都不成立**。因此这是"发布前必须确认/加固"的项，而不是可宣称的纯收益。
4. **无密钥路径的优化等价且安全**：`if (!Object.isFrozen(options)) return next()` 不会引入漏检，且顺带阻止了递归重入（clone 未冻结 → 内层直接透传）。路径 2 的语义与 v0.4.0 等价（v0.4.0 里 `maskRequestClone` 对干净请求返回 `null` 后同样 `next()`，只是多扫一遍）。
5. **重入路径把 `preparedCall` 绑定丢了**（R2）：`agent-loop` 用 `preparedCall.stream(request)` 固定 adapter 注册（HMR 不混用），key-guard 重入改走 `llm.stream(clone)` → 重新 `prepareCall`，每个掩码请求多跑一次 adapter `prepareCall`，也绕开了"prepared call 只派发一次"的契约。当前 adapter 的 `prepareCall` 都是进程内同步/廉价，实际风险中低，但属于契约偏离。
6. **egress 豁免 memoization 大体正确、失效点覆盖允许列表的变化**，但签名用 `join('\n')` 存在**换行碰撞**（R3，唯一一个 fail-open 方向：缓存豁免可能超出设置变更）；`shouldSkipHost` 的异常未兜底，可能把 guard 内部错误抛给调用方（R4）。
7. **实际运行期证据有限**：插件确实以 0.5.0 加载并生效（live session 的 system 消息里能看到它注入的 `<<DSHKEY#n>>` 提示段）；但今天所有会话上下文中都**没有真实密钥**，所以掩码/重入路径没有被真实流量触发过；桌面端不落盘可读宿主日志，key-guard 的 info/warn 行与 `stats().perf` 均无法在运行中观测（`perf` 只在 dispose 时打印，见 R11/§5）。

**总体判定：不宜按 commit 的说法把 `prepend:true` 当作纯收益合入。** R1 的"最外层"结论无法静态保证、且竞态一侧会静默停摆自动标题；R2 可记录为已知契约偏离；R3/R4 是小修；其余为 minor/nit。安全主线（密钥不出机器）在 v0.5.0 没有被削弱，R1 是**可用性/功能**风险而非安全问题。

---

## 1. 审查方法与运行时对齐（重要）

任务提供的运行时路径 `~/.dsh/profiles/node_modules/@deepseek-ai/` 是 **CLI 安装**，其内容与本会话实际加载的桌面端 asar 不同：

| 项 | `~/.dsh/profiles/node_modules/@deepseek-ai/*`（CLI 安装） | `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar → /dsh/node_modules/@deepseek-ai/*`（本会话运行时） |
|---|---|---|
| dsh / desktop | `@deepseek-ai/dsh` 0.1.1-rc.2 | `@deepseek-ai/dsh-desktop-runtime` 0.2.2-rc.1 |
| cordis | 4.0.1 | **4.1.0** |
| dsh-llm | 0.1.1-rc.2 | **0.2.2-rc.1** |
| dsh-agent-loop 请求 | `deepFreeze({...messages...})`，含 `system` 字符串字段 | `Object.freeze({...header.config, messages, toolHistory, tools?, sessionId, signal})`，**无 `system` 字段**；系统提示是 `role:'system'` 的消息 |
| llm/stream 监听器 | 额外有 `dsh-llm/lib/invariant.js` 与 `dsh-agent-loop/lib/invariant.js` 两个 `{global:true, prepend:true}` 校验器 | **没有任何 invariant 监听器**（asar 里没有 `invariant.js`，也没有 `invariants` 包） |
| 会话事件 | 无 `assistant/attempt`、无 `plugin:translator/request` | 两者都有（与 live session 日志一致） |

**证据（可复现）**

```bash
# 1) 会话日志证明"当前会话"的运行形态是 asar 版
zstd -d -c "$HOME/.dsh/sessions/--Users-kk-Projects-deepseek-harness-plugin--/session-21863b65-52fb-442a-92e7-5ad8b24464a9/session.v4.jsonl.zstd" > /tmp/sess-main.jsonl
node -e 'const l=require("fs").readFileSync("/tmp/sess-main.jsonl","utf8").split("\n").filter(Boolean).map(JSON.parse);console.log(l.find(e=>e.type==="system/message").data.message.content[0].text.slice(0,180))'
# → 含 key-guard 注入的 "A local security layer masks API and model keys..."（证明插件已加载）
/usr/bin/grep -c 'assistant/attempt' /tmp/sess-main.jsonl            # → >0
/usr/bin/grep -c 'assistant/attempt' <CLI 安装的 dsh-session/lib/index.js>  # → 0

# 2) asar 内版本（/tmp/asar.mjs 是解析 asar 头部的小工具，见附录）
node /tmp/asar.mjs cat /dsh/node_modules/@deepseek-ai/dsh-llm/package.json | head -4   # → 0.2.2-rc.1
node /tmp/asar.mjs cat /dsh/node_modules/@deepseek-ai/cordis/package.json | /usr/bin/grep version  # → 4.1.0
node -e 'console.log(require("<CLI 安装>/dsh-llm/package.json").version)'                # → 0.1.1-rc.2
```

结论：**审查必须对齐 asar 版**。若只读 `~/.dsh/profiles/node_modules`，会漏掉"没有 invariant 监听器"、"请求没有 `system` 字段"、"新增 `toolHistory`"、"系统提示进入 messages"这四个关键差异，也会把 CLI 版独有的 prepend 校验器错误地算进顺序分析。

提取 asar 内源码的方法（只读，不落盘到仓库）：

```bash
node /tmp/extract2.mjs dsh-llm cordis dsh-agent-loop dsh-session dsh-session-title dsh-session-checkpoint-policy dsh-settings dsh-system-prompt dsh-util-values ...
# → /tmp/asar-dsh/<pkg>/lib/lib/...（行号与 asar 内原文件一致）
```

---

## 2. 已证实 facts

| # | 事实 | 证据（file:line / 命令） |
|---|---|---|
| F1 | cordis `prepend:true` = `hooks.unshift`，`false`/缺省 = `push`；waterfall 按数组顺序从外到内，监听器不调用 `next()` 即短路 | asar `cordis/lib/index.js:920`（`const method = options.prepend ? "unshift" : "push"`）、`834`（global/context filter）、`903-912`（waterfall 组装） |
| F2 | 每次模型调用都经 `ctx.waterfall(this, "llm/stream", options, () => adapterStream(...))`；key-guard 的 re-entry 会真正重跑整条瀑布（列表是同一 `_hooks` 数组） | asar `dsh-llm/lib/index.js:2402`；`streamWithRegistration` 同上 |
| F3 | 本运行时 `llm/stream` 监听器**恰好 3 个**：key-guard（`{global, prepend}`）、`dsh-session-title`（`{global, prepend}`）、`dsh-session-checkpoint-policy`（无 options → push，且非 global） | asar `dsh-session-title/lib/index.js:252-258`、`dsh-session-checkpoint-policy/lib/index.js:61-66`；全 asar JS 扫描 `llm/stream` 仅这些监听器（另有文档/catalog 提及）；`~/.dsh/profiles/desktop/node_modules` 内所有已装插件（`dsh-context`、`@zhuyeqi/dsh-plugin-*`、`@sueleven/*`）**均无** `llm/stream` 监听器 |
| F4 | 三个监听器的位置关系：key-guard 与 session-title 都 unshift（相对顺序 = 注册先后）；checkpoint-policy 是 push，**永远在 key-guard 之后** → "key-guard 在 checkpoint 之前"这一侧是确定的 | F1 + F3 |
| F5 | loader 并发创建 entry：`await Promise.all(ids.map(... create ...))`，不是串行 → 两个 prepend 监听器的相对顺序由 ESM 加载/apply 完成顺序决定 | asar `cordis-plugin-loader/lib/index.js`（`async update(config)` 内 `await Promise.all(ids.map(...))`） |
| F6 | `session-title` 服务的 entry 来自 `dsh-base` bundle（`cordis.patch.yml:60`，在 bundle 顺序上远早于作为 profile 最后一个 bundle 的 key-guard）；但它是 `Service`（`static inject=['sessions','sessionProjections','agents']`，`[Service.init]` 里才注册监听器），而 key-guard 是无 `inject` 普通插件（`apply` 内同步 `ctx.on`）→ **两个 prepend 监听器谁先注册 = 启动竞态**，静态无法判定（§5-1）。另：桌面 profile 启用 `dsh-experimental-session-titles-bundle`，其 patch 关掉 `session-title-llm` 并插入 `optional-session-title-all-prompts`（provider `dsh-session-title-all-prompts-llm`，`automatic: "all-prompts"`）→ **每条 user prompt 都会排入一次标题更新**，R1 的影响面因此是"每次新 prompt"而不是"仅首条" | asar `dsh-base/cordis.patch.yml:60-71,172`（`session-projection` 在 title 之后）；`dsh-session-title/lib/index.js:200-258`（Service + inject + init 内注册）；`dsh-experimental-session-titles-bundle/cordis.patch.yml`；`dsh-session-title-all-prompts-llm/lib/index.js:103-109`（`automatic: "all-prompts"`）；live 日志中 `session/title-llm-request` 的 `titleProvider` 正是 `session-title-all-prompts-llm`（`/tmp/sess-main.jsonl`）；`~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles` |
| F7 | `dsh-session-title` 的 `llm/stream` 记账依赖 `isAgentLoopRequest(options)`（进程内 WeakSet 身份），且只在 `suppress` 条件满足时 `startPending`；key-guard 的 clone `{...options}` 不是 WeakSet 成员 → 重入 pass 一定跳过 | asar `dsh-session-title/lib/index.js:429-441`（`onMainRequest`）、`417-427`（`onRequestHeader`）；`dsh-llm/lib/index.js:87-95`（`isAgentLoopRequest` 实现，WeakSet） |
| F8 | 会话标题还有第二条启动路径 `onRequestHeader`（`session/event` 的 `request/header`），因此**首条 prompt（initial header）仍可生成标题**；其后的无变更 prompt 只能靠 `onMainRequest` | asar `dsh-session-title/lib/index.js:417-427`；`dsh-agent-loop/lib/index.js:1028-1041`（header 仅在 initial/change/series 时 append）；`startsRequestSeries` 仅由 `dsh-goal-round-driver` 置 true（普通 prompt 不走该路径） |
| F9 | 真实运行时请求对象：顶层 `Object.freeze`，`messages` 数组 `Object.freeze`，每条 message `deepFreeze` 一次（`frozenMessages` WeakSet 记录）→ "每条消息只冻结一次、按身份复用"成立；`toolHistory`/`tools` 也是冻结/共享快照 | asar `dsh-agent-loop/lib/index.js:1077-1093`；`dsh-session/lib/index.js:1652-1656`（toolHistory）、`1681-1705`（deriveMessages 缓存共享）；`dsh-util-values/lib/index.js:809-845`（deepFreeze 迭代实现，跳过 AbortSignal） |
| F10 | `frozenMessages` 是 per-agent-loop 实例的 WeakSet；resume/新 loop 实例后首请求会再次遍历 deepFreeze（已是冻结对象，`Object.freeze` 无副作用，但仍 O(context) 遍历一次）。`deriveMessages` 在 surface replace/projection 时会重建缓存 → 消息身份可能改变（对 memoization 是自然失效，安全方向） | 同上 F9；`dsh-session/lib/index.js:1681-1705` 注释与 `derivedGeneration` 逻辑 |
| F11 | 真实请求**没有 `system` 字段**：系统提示是 `role:'system'`、`content:[{type:'text'}]` 的消息（`createSystemMessage`），因此 key-guard 的 `options.system` 扫描在本运行时不生效（无害），系统提示仍被 `messages` 扫描覆盖 | asar `dsh-llm/lib/index.js:86-95`（createSystemMessage）、`dsh-agent-loop/lib/index.js:1085-1092`；key-guard `engine.js:311-317,342-344` |
| F12 | 真实请求新增 `toolHistory`（工具定义 + 变更记录，不含工具结果正文）和 `tools`；key-guard 不扫描这两个字段。就"会话文本中的密钥"而言不构成泄漏面（内容来自工具注册表 schema，不是会话正文），但属于未覆盖字段 | asar `dsh-session/lib/index.js:1652-1656` + `dsh-session/lib/types/tool-history.js`（snapshot 仅 `{tools, updates}`）；key-guard `engine.js:294-356` 只处理 `messages`/`system` |
| F13 | 工具结果消息在本运行时的形态是**扁平的** `{role:'tool', toolCallId, content:[blocks], isError}`（不是旧版的嵌套 `type:'tool-result'`）→ key-guard 的 `maskBlocks` 对 text 块的扫描**能覆盖工具结果**（实测见 §3 证据） | asar `dsh-llm/lib/index.js:101-115`（createToolResultMessage）；实测 `/tmp/kgtest/repro2.mjs` |
| F14 | `masked` 消息对象是**未冻结**的新对象，且被 WeakMap 缓存后**跨请求复用同一身份**；`Object.isFrozen(options)` 在 re-entry 的 clone 上为 false | 实测 `/tmp/kgtest/repro2.mjs`（`same masked msg identity across requests? true`、`masked message frozen? false`）；key-guard `engine.js:250-279,334-356` |
| F15 | egress 豁免缓存：签名 = `list.join('\n')`；变化才重解析并 `hostDecisions.clear()`；`hosts.length===0` 直接 false；`isLocalHost`（含 `.localhost`）与 `''` 在签名检查之前短路 | key-guard `egress.js:77-111` |
| F16 | `node:http` 的 `req.host` 是**不带端口**的 hostname（Node 24 实测），所以 http 出口的环回豁免不会被 `:port` 破坏；`req.hostname` 在 Node 24 为 undefined，代码的 `req.host || req.hostname` 兼容写法无害 | `node /tmp/kgtest/http-host.mjs`、`http-host2.mjs` 输出（`host:"127.0.0.1"`，host header 才带端口） |
| F17 | 安装/版本对齐：profile 里 `@zhuyeqi/dsh-plugin-key-guard` 是 `link:/Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-key-guard`（0.5.0），workspace HEAD=`eaaec5f` 且 `git status` 干净；`plugin-operations/operations.jsonl` 显示 2026-11-10T02:08:04Z `enable ... version 0.5.0 ... applied` | `~/.dsh/profiles/desktop/package.json`；`git -C <repo> rev-parse HEAD`；`.../plugin-operations/operations.jsonl` 尾部两条 |
| F18 | 独立复跑测试通过：`node smoke.mjs` 18/18、`node smoke-egress.mjs` 14/14（README 的用例数声明属实） | `/tmp/kgtest/smoke-rerun.log`、`/tmp/kgtest/smoke-egress-rerun.log`（本次审查重新执行，rc=0，workspace 无改动） |
| F19 | `systemPrompt.section({name, order, text})` 在真实运行时仍是合法 API，`order:150` 不与任何内置 section 冲突（内置为 -1000/0/500/600/800/900/1000…），live session 的 system 消息里能看到该段 | asar `dsh-system-prompt/lib/index.js:10-45,255-258`；F1 的 live session 证据 |
| F20 | 设置命名空间 = loader entry id（`ns: entry.options.id`），默认 bundle patch 里 key-guard 的 entry id 正好是 `key-guard` → 当前热更新监听器匹配；但 id 可被用户 patch 改变 | asar `dsh-settings/lib/index.js:430-435,443`；key-guard `index.js:82-86`（硬编码 `ns !== 'key-guard'`）；`dsh-plugin-key-guard/cordis.patch.yml` |
| F21 | `ctx.effect` 的 egress install/uninstall 竞态已被双重检查兜住：`install()` 在 `await import` 后检查 `!installed` 提前返回；`uninstall()` 幂等；`.then()` 里的卸载是 no-op | key-guard `index.js:115-124`、`egress.js:255-301` |

---

## 3. Findings

### 3.1 Major

#### R1（major）`prepend:true` 的"最外层"是加载竞态，不是静态事实；竞态一侧会让会话标题记账归零，且 commit 的因果描述不成立

- 位置：`dsh-plugin-key-guard/index.js:135-177`（注册选项 `{global:true, prepend:true}`）、`engine.js:349`（clone `{...options, messages}` 丢失 loop-request 身份）。
- 运行时证据：F3/F4/F5/F6/F7/F8。
- commit 说法（`git show eaaec5f`）："every listener positioned above key-guard would otherwise run twice per masked request — session checkpointing (a disk flush) and title bookkeeping included. Outermost, the outer pass stops here and the re-entered pass runs everything exactly once."
- 静态可确定的部分：
  1. `session-checkpoint-policy` 是 `push`（且非 global）→ 相对 key-guard 恒在其后；**"重入使 checkpoint flush 只跑一次"成立**。
  2. `session-title` 同用 `{global:true, prepend:true}`，两个 unshift 的相对顺序由并发 loader 中两个 entry 的 import/apply 完成先后决定（F5），**无契约保证 key-guard 是 index 0**。
  3. `session-title` 的记账依赖 `isAgentLoopRequest`，clone 永远不满足 → **标题记账在任何顺序下都不可能跑两遍**（F7）。commit 把它列为 prepend 的收益，属错误归因。
- 两种顺序的推演：

| 顺序 | 外层 pass | 重入 pass | checkpoint flush | 标题记账 |
|---|---|---|---|---|
| A：key-guard 在 index 0（session-title 先注册 → key-guard 后 unshift） | key-guard 掩码后 **不调用 next()** → title/checkpoint 外层均不执行 | key-guard 透传 → title 看到 clone，`isAgentLoopRequest` 为 false → **跳过**；checkpoint flush | **1 次** ✅ | **0 次** ❌（掩码请求永远拿不到记账） |
| B：session-title 在 index 0（key-guard 先注册 → session-title 后 unshift） | title 看到真实 loop request → 记账 ✅；key-guard 掩码不 next | title 看到 clone → 跳过（正确）；checkpoint flush | **1 次** ✅ | **1 次** ✅ |

- 哪一侧更可能？静态上无法判定，两侧都有支撑：
  - 偏向 A：`session-title` 的 entry 在 bundle 列表里早得多（`dsh-base/cordis.patch.yml:60`，key-guard 是 profile 最后一个 bundle），其 `import()` 请求先发出；`session-title` 是 `Service`，`[Service.init]` 在其 injects（`sessions`/`sessionProjections`/`agents`）就绪后立即同步注册监听器（`dsh-session-title/lib/index.js:200-258`）。
  - 偏向 B：`session-title` 的 init 必须等 3 个 inject 服务 active（其中 `sessionProjections` 由同一 bundle 里更靠后的 `session-projection` entry 提供，`dsh-base/cordis.patch.yml:172`），而 key-guard 是无 `inject` 的普通插件，模块一加载就同步 `ctx.on(...)` 注册。
  - 结论：**这是竞态**，不能把"最外层"写进 commit/README 的事实陈述。
- 影响（顺序 A）：`pending` 在每条 user message 时被排入（`all-prompts` provider），但缺少 `onMainRequest` 的启动点——该方法的注释正是 **"Start unchanged-route work from the marked loop request after its header fold is current"**（asar `dsh-session-title/lib/index.js:428`），即专门用于"header 未变化"的后续请求；`request/header` 只在 initial/change/series 时追加（F8），普通后续 prompt 的 header 不变 → **标题只停留在首条 prompt 的结果，不再刷新**。会话中只要出现过一次真实密钥（key-guard 会持续掩码整个历史），就进入该状态；且完全静默（无 warn/error）。
- 复现/确认方案（不需要真实密钥，用合成串即可，例如 `sk-` + 40 位字母数字，写进 `/tmp` 文件后读取进入上下文，然后连发两条 user prompt）：
  1. 观察 `session/title` 事件：顺序 A 下第二条 prompt 后不再新增；顺序 B 下继续新增；
  2. 或在 `apply()` 里临时打印 `ctx.events._hooks['llm/stream'].findIndex(h => h.callback === ...)` 的实际索引（私有字段，仅诊断用，见 §6-P0）。
- 说明：本审查**未能实机确认**当前宿主进程是 A 还是 B（§5-1），但 A 是真实可用性回归，且 A/B 都不支持 commit 的收益描述；这种"加载顺序依赖"本身不该作为优化前提。
- 建议：
  1. **首选**：回退 `prepend:true`（回到 v0.4.0 的顺序），把 checkpoint 双刷当作已知代价（`ctx.sessions.flush` 是幂等 durability 检查点，无新事件时二次 flush 通常极廉价）。这样标题记账恢复、顺序不再依赖加载竞态。
  2. 若必须保留"下游看到掩码后请求"，需要 DSH 上游支持：给 `llm/stream` 增加"派发前一次性替换 options"的 transform 钩子，或让 `markAgentLoopRequest` 的标记可继承（Symbol 属性而非 WeakSet 身份）。**不要**在当前插件里直接 `import('@deepseek-ai/dsh-llm')` 去 `markAgentLoopRequest(clone)`：①模块分辨率会落到 profile 的 CLI 安装（0.1.1-rc.2）而不是 asar 实例，WeakSet 不同实例；②CLI 运行时若挂了 agent-loop invariant，会因"messages 与持久化推导不一致"而 fail。
  3. 若坚持现状：加启动期自检（记录实际 index，非 0 时 `logger.warn`），并在 README 明确"掩码会话的自动标题刷新可能失效（取决于加载顺序）"。

#### R2（major/契约）重入丢弃 `preparedCall` 绑定：adapter `prepareCall` 每掩码请求跑两次，并绕开"HMR 固定注册 / prepared call 只派发一次"的契约

- 位置：`index.js:163-174`（`llm.stream(clone.options)`）；运行时 asar `dsh-agent-loop/lib/index.js:877`（`preparedCall?.stream(request) ?? this.loopCtx.llm.stream(request)`）、`dsh-llm/lib/index.js:2225-2270`（`prepareCall` 返回 `Object.freeze({... stream: (options) => { if (dispatched) throw ...; dispatched = true (2257); return this.streamWithRegistration(options, {registration, ...}) }})`）、`2314-2330`（`adapterStream(options, prepared)`：`prepared===undefined`（2322）时重新 `adapter.prepareCall(...)`）。
- 机制：外层 `preparedCall.stream(request)` 先置 `dispatched=true`，携带 prepared 进 waterfall；key-guard 掩码后改走 `llm.stream(clone)`（无 prepared）→ 新 waterfall → `adapterStream(clone, undefined)` → **再次** `adapter.prepareCall` + 重新 `registration(provider)`。外层那次 `adapterCall` 被丢弃。
- 影响：①每个掩码请求多一次 adapter `prepareCall`（当前三个 adapter 的 `prepareCall` 都是进程内、廉价：MMSP 走 `resolveModel`，pi-ai/deepseek 走 snapshot；但"廉价"是当前实现的性质，不是契约）；②HMR 期间 prepareCall 与 dispatch 之间若注册被替换，clone 会走**新**注册，而 DSH 注释明确要求 "The returned one-shot handle keeps that registration across header logging and dispatch, so HMR cannot combine one adapter's capability result with another adapter's request"（asar `dsh-llm/lib/index.js:2213-2224`；`~/.dsh/profiles` 的 CLI 0.1.1-rc.2 版本同义）；③`preparedCall.retryPolicy`/`context`/`modelInfo` 不再参与内层派发（retryPolicy 由 agent-loop 在 `agent/request-error` 决策时用外层对象，实际未受影响）。
- 复现：在 adapter 的 `prepareCall` 打点（或 monkeypatch `ctx.llm`）→ 掩码请求上每个 step 看到 2 次调用。
- 建议：把该偏离记录进 README/commit message；若上游提供 transform 钩子（同 R1 建议），可一并消除。或至少让 key-guard 在 `llm.stream` 之外复用外层 `preparedCall`——但 `preparedCall` 不对外暴露、且一次性 `dispatched` 已置位，插件侧无法做到；因此这属于"设计约束"，应上报而非本地修补。

### 3.2 Minor

#### R3（minor，安全方向唯一 fail-open）egress 豁免签名 `join('\n')` 存在碰撞

- 位置：`egress.js:74-89`（`const signature = list.join('\n')`）。
- 碰撞：`['a','b'].join('\n') === 'a\nb' === ['a\nb'].join('\n')`。若设置从 `['a','b']` 变为 `['a\nb']`，签名不变 → `hostDecisions` 不清空、`exemptCache.hosts` 仍是 `['a','b']` → 主机 `a`、`b` 继续被豁免，**缓存豁免超出当前设置**（fail-open 方向：跳过脱敏）。反向变更则是 fail-closed（多脱敏，不危险）。
- 现实性：需要被豁免主机列表里出现含换行的单条配置（或用户手编 patch yaml 产生），概率极低，故 minor；但签名实现不该依赖分隔符不可碰撞。
- 建议：`JSON.stringify(list)`（或 `list.map(h=>String(h)).join('\u0000')` + 长度前缀）。同时 `list` 元素应 `String()` 后参与签名（当前先 `join` 再 `String`，数字/`null` 等也会被 join 成相同文本）。
- 其余失效场景核对：空列表→非空 ✅ 失效；非空→空 ✅ 失效且 `hosts.length===0` 直接不豁免；子集/超集 ✅；大小写变化 → 签名变化 → 多余失效（无害）；leading dot `.a.com` → 签名变化 → 多余失效（无害）；`allowHosts()` 抛错 → `readRules()` 内部已 catch（`index.js:52-62`），安全。

#### R4（minor）`shouldSkipHost` 的异常未兜底，可能把 guard 内部错误抛给调用方

- 位置：`egress.js:91-121`（`bypass()` 只 try/catch 了 `enabled()`；`shouldSkipHost` → `exemptHosts()` → `allowHosts()` / `list.map(String)` 都可能抛，例如配置项是非字符串对象/Symbol 包装、或未来 `allowHosts` 实现变化）。`guardedFetch`（`egress.js:156`）与 `isLocalOrExempt`（供 `boundaries.js:167` 的 `tools/pre-execute` 使用）都直接调用，没有外层 try。
- 影响：极少数配置异常会把 TypeError 抛进 fetch 调用链或工具 pre-execute 瀑布，违背"Never break the caller's request over guard plumbing"的承诺（`egress.js:220-222` 只保护了 http 路径）。
- 建议：`shouldSkipHost` 整体 try/catch，异常时 `warnOnce` + 返回 `true`（fail-closed：宁可多脱敏/不豁免）或返回 false 并 warn（按可用性取舍），至少不能外抛。

#### R5（minor）memoization 缓存的 masked 消息对象未冻结且跨请求共享

- 位置：`engine.js:250-279`（`messageCache.set(message, {epoch, masked, ids})`；`masked` 通常是 `{...message, content}` 新对象，未冻结）；`maskRequestClone`（`engine.js:334-356`）把它放进 `clone.options.messages` 后交给下游与 adapter。
- 实测（F14）：两个不同请求共享同一条冻结消息时，第二次请求拿到的 masked 消息是**同一个对象**（`===` 成立），且未冻结。
- 风险：任何下游监听器或 adapter 若**原地修改**这条消息（当前 asar 的 `forAdapter`/`projectImagesForTextModel` 都是 copy-on-write，未发现原地修改），缓存会被污染，后续请求拿到错误内容（安全方向是"错误内容/漏脱敏前已被冻结的旧文本"，不是密钥泄露）。属防御性问题。
- 建议：缓存写入时 `Object.freeze(masked)`（以及 `content` 数组/块），或在下发前浅拷贝；同时保留"缓存只复用不可变值"的注释与单测。

#### R6（minor）只判 `Object.isFrozen(message)` 就缓存，判据是浅层

- 位置：`engine.js:253`。当前 asar 运行时在 buildRequest 里对每条消息 deepFreeze（F9），所以无法触发；但若未来运行时只冻结消息顶层（或插件拿到的消息来自别的手工路径），top-level frozen + content 可变 → 缓存陈旧 = 潜在漏检。
- 建议：`const cacheable = Object.isFrozen(message) && (message.content === null || typeof message.content !== 'object' || Object.isFrozen(message.content));` 并在注释里写明判据。

#### R7（minor）设置热更新的 ns 硬编码 `'key-guard'` 与真实命名空间（loader entry id）耦合

- 位置：`index.js:82-86`；运行时 asar `dsh-settings/lib/index.js:430-435`（`ns: entry.options.id`，事件参数即 entry id）。
- 当前 bundle patch 的 entry id 正好是 `key-guard`（`dsh-plugin-key-guard/cordis.patch.yml`），所以现状可用；但用户/其他层可改 entry id（如 `key-guard-2`、或嵌在 group 下变成 `group:key-guard`）→ `guard.syncRules()` 永不执行，而 `enabled`/`egressAllowHosts` 仍逐请求读取 → **半热更新**：开关和豁免立即生效，检测规则/模式不生效且无提示。
- 建议：用 `ctx.fiber?.entry?.options?.id`（或 `ctx.entry`）取自身 entry id 再比较；取不到时退化为"任意 ns 都 syncRules"（开销是一次 epoch bump，可接受），或监听配置对象的可变引用并懒惰比较 `JSON.stringify` 规则指纹。

#### R8（minor）`maskRequest` 以 options 对象身份做状态键：可变派发后再冻结重派发会丢失 restore 集合

- 位置：`engine.js:294-326`（`state.get(options)`；`Object.isFrozen(options)` 直接返回 undefined）、`index.js:147-158`。
- 场景：调用方用同一个（可变的）options 对象先派发一次（被原地掩码并记录 state），随后把它 `Object.freeze` 再派发 → path 1 直接返回 undefined（冻结），path 2 的 clone 里已是占位符 → `maskRequestClone` 返回 null → `next()`，但 **allowedIds 丢失** → 模型回显的占位符不会被还原（工具拿到占位符）。当前 agent-loop 每次重试都新建冻结请求对象，所以正常流量不触发；属边缘。
- 建议：把 state 的键改为"请求内容特征"（如 messages 数组身份 + sessionId），或在冻结分支也尝试 `state.get(options)` 复用 id 集。

#### R9（minor）`bypass()` 在 `enabled()` 抛错时返回 `true`（fail-open：跳过脱敏）

- 位置：`egress.js:113-121`。`readRules()` 本身已 catch（`index.js:52-62`），所以只在极端情况下触发；但语义与"安全层"预期相反。
- 建议：改为 fail-closed（返回 false → 继续走 `shouldSkipHost`/脱敏），并 `warnOnce`。

#### R10（minor）http 出口只扫 string chunk；>1MiB body 静默跳过（README 未声明）

- 位置：`egress.js:203-219`（`if (typeof chunk === 'string')`）、`egress.js:27-29,129-136`（`MAX_SCAN_BYTES = 1 MiB`，超限 `warnOnce` 后原样放行）。
- 影响：OTLP 若用 protobuf/Buffer body（`@opentelemetry` 的 proto exporter、部分 SDK）不会被扫描；README §"llm/stream 之外的出口（v0.4.0）"把 OTLP 列为已覆盖，只对 JSON/string 导出器成立。>1MiB 的 MCP/HTTP body 也会静默漏扫（仅一次 warn）。
- 建议：README 明确这两个限制；或对 Buffer/Uint8Array 做"尝试按 UTF-8 扫描 + 命中再重编码"（成本可控时），至少给出可配置上限与 warn 计数暴露到 `stats()`。

#### R11（minor/nit）`stats()` 的 fingerprints 暴露密钥前 3 + 后 4 字符与长度；dispose 路径无谓构造

- 位置：`engine.js:508-515`（`fingerprints[id] = \`${key.slice(0,3)}…${key.slice(-4)} (${key.length})\``）；`index.js:179-187` 的 dispose 只打 `perf`，却调用 `guard.stats()` 触发 fingerprints 构造。
- 影响：fingerprints 是调试用；若被设置页/远端 UI 消费（client.js 有引用需确认），等于部分泄露密钥（短 key 时前 3 + 后 4 可能覆盖大半）。至少 dispose 不应构造它。
- 建议：`stats({ withFingerprints = false })`；设置页确实需要诊断时只给 `keys` 计数与哈希前 8 位（不可逆）。

#### R12（minor/已知取舍）工具 URL 守卫的字段清单与深度限制

- 位置：`boundaries.js:116,118-132`（`URL_FIELDS` 只有 `url/uri/endpoint/weburl/targeturl/href`；深度 4；只对 `typeof === 'string'`）。
- 影响：`address`、`baseUrl`、`webhook`、`callback` 等字段名或深度 > 4 的 URL 不检查；README 已声明"范围刻意收窄"，属已知取舍，列出以免误以为全覆盖。

### 3.3 Nits

- **N1**：`index.js:135-141` 的注释与 README §"性能（v0.5.0）"把"最外层"写成既成事实；应改为"相对非 prepend 监听器在前；与同为 prepend 的监听器顺序取决于加载顺序"（并引用 R1）。
- **N2**：`engine.js:164-170` `rulesEpoch += 1` 无条件自增：设置页保存任何与规则无关的修订（或 `settings/document-updated` 抖动）都会让全部消息缓存失效 → 每一轮全量重扫一次。可按规则指纹（mode + patterns + exactKeys 的序列化）比较后再 bump。
- **N3**：`boundaries.js:28-92` 的 `installTranslatorGuard` 返回的 disposer 从未被使用（依赖 `ctx.inject`/`child.effect` 随 fiber 回收），`disposed` 变量也未使用；无害但易误解。
- **N4**：`egress.js:75` `hostDecisions` 是无界 Map（每个出现过的 host 一条）；`web_fetch` 可访问任意 host → 长期进程里缓慢增长。可在条目数超阈值时整体清空（签名不变时重建成本低）。
- **N5**：`index.js:117-119` `void egress.install().then(...)` 没有 `.catch`；`install()` 内部大多 try/catch，但 `patchHttpModule`/`syncBuiltins` 之外的同步异常会变成 unhandled rejection（无日志）。加 `.catch(err => ctx.logger.warn(...))`。
- **N6**：`index.js:192-206` 的 section `order: 150` 是魔法数字（内置 order 表见 F19），当前不冲突；建议注释来源或改用 `systemPrompt.getSectionOrder` 能表达的位置（第三方没有槽位，可接受，但注释一下）。
- **N7**：`engine.js:303-309` `maskRequest` 对 `options.messages` 每次 `.map()` 产生新数组再逐项比较；与 v0.4.0 相同（不是本次回归），无需改。
- **N8**：`egress.js:171-178` body 只从 `init.body` 取；`fetch(request)` 形态（body 在 Request 对象里）不扫描 body（只扫 URL）。`web_fetch`/MCP 通常用 `fetch(url, {body})`，影响低；记录为已知限制。

---

## 4. README v0.5.0 断言 vs 代码/运行时

| README 断言 | 判定 | 依据 |
|---|---|---|
| 插件包裹本进程所有模型调用（agent 步骤/子代理/压缩/标题/重试/重放） | ✅ | asar `dsh-llm/lib/index.js:2402` 是唯一派发入口；title/compaction 都走 `ctx.llm.stream` |
| "DSH 会 deep-freeze 每个模型请求" | ✅（顶层 `Object.freeze` + messages deepFreeze） | F9 |
| 冻结请求构建解冻副本经 `llm.stream()` 重入，副本二次进入直接透传、无递归风险 | ✅ | `engine.js:334-356`、`index.js:148-158`；实测 clone 未冻结 → 内层 `maskRequest` 返回 undefined → `return next()`，不可能递归 |
| 其余中间件（重试/校验/路由）照常参与新流 | ⚠️ 部分 | 重试在 agent-loop 层（`agent/request-error`）不受影响 ✅；校验：CLI 版 invariant 只校验 chunk 语法（还原不改变块结构）✅；**路由**：重入重新 `prepareCall`，丢失 prepared 绑定（R2） |
| "出站脱敏：对话正文、历史消息、**系统提示**、**工具结果**中的密钥统一替换" | ✅（但系统提示路径与 README 想的不同） | 系统提示在本运行时是 `role:'system'` 消息 → 走 messages 扫描；工具结果是扁平 content 块 → 实测被掩码（F11/F13） |
| "会话原始日志对象不会被改动" | ✅ | 原地路径只改请求对象（冻结的会话消息不可改）；`deriveMessages` 返回新数组（`dsh-session/lib/index.js:1681-1705`） |
| "每个真实 key 拥有进程内稳定编号" | ✅ | `engine.js:105-114` |
| "入站还原……UI、会话日志、工具执行看到的都是真实 key" | ✅（含含义：会话日志会记录真实密钥；这是既有设计） | `engine.js:481-489` 在 agent-loop append 之前完成还原 |
| "防探测：只还原本次请求出站时实际出现过的编号" | ✅ | `engine.js:362-369` 的 `allowedIds` |
| "**prepend: true 注册：本插件位于瀑布最外层**，冻结请求的重入不再让排在前面的中间件（会话 checkpoint 落盘、标题记账）每请求跑两遍。代价是其余中间件看到的是占位符" | ❌/⚠️ | ①"最外层"是与 `session-title`（同为 prepend）之间的加载竞态，不是静态事实（R1）；②"标题记账跑两遍"是错误归因——它有 `isAgentLoopRequest` 守卫，任何顺序下都只可能 0 次或 1 次（F7）；③顺序 A 下标题记账归零；④"其余中间件看到占位符"也依赖顺序：顺序 A 下对所有下游成立，顺序 B 下 `session-title` 位于 key-guard **之上**、看到的是未脱敏的真实 options（但它只读 `sessionId`/`provider`/`model`，不转发文本，无泄漏面） |
| "无密钥请求零重复扫描" | ✅ | `index.js:154-158`；`maskRequest` 对冻结消息命中 WeakMap 缓存 |
| "冻结消息 memoization：只扫新增消息" | ✅/⚠️ | 前提成立（F9）；但缓存值是未冻结共享对象（R5）、判据是浅冻结（R6）、epoch 无条件自增（N2） |
| "egress 豁免主机/环回豁免/headers 不脱敏/syncBuiltinESMExports 必需" | ✅ | `egress.js:32-35,91-111,269-301`；（本报告未把它作为本次改动重点） |
| "18 组 / 14 组用例" | ✅ | 独立复跑 18/18、14/14（F18） |
| 性能数字（800KB/300 消息 3.6ms→0.06ms） | 不在本报告范围 | 由 perf 审查负责 |

---

## 5. 未验证假设 / 审查限制（明确列出）

1. **两个 prepend 监听器的真实注册顺序未实机确认**。静态上两侧都有支撑（F6：`session-title` 的 entry/bundle 顺序更早、import 先发起，但它是 `Service`、要等 3 个 inject 服务 active 后才在 `[Service.init]` 里注册；key-guard 是无 inject 普通插件、一加载就同步注册，但它的 entry 排在最后），因此只能判定为**竞态**，不能判定 A/B。桌面宿主不提供可读日志或调试端口（GUI 需 auth token，`/bin/ps` 被沙箱禁止），无法读取运行中 `_hooks` 数组。**R1 的影响以"顺序 A 成立时"为前提**；而 A/B 两种情况都否定 commit 的"标题记账跑两遍"说法。
2. **运行期 key-guard 的 info/warn 行不可得**：桌面端没有落盘可读宿主日志（`~/Library/Logs/DeepSeek Harness/` 为空、`~/Library/Application Support/@deepseek-ai/dsh-desktop/` 只有 plugin-operations/operations.jsonl），`stats().perf` 只在 dispose 时打印 → 无法从真实流量确认缓存命中率、掩码次数、任何 warn（oversize/egress 跳过等）。
3. **掩码/重入路径未被真实流量触发**：今天相关会话（`session-21863b65` 及 3 个 subagent 会话）上下文中没有真实密钥（我没有、也不应该构造真实密钥），所以"冻结请求 → clone → 重入 → 还原"的生产证据只有单元/smoke 级别（`/tmp/kgtest/repro2.mjs`、`node smoke.mjs`）。
4. **settings → volatile 引用更新与 `settings/document-updated` 的先后**：代码路径是 `write()` → `await configEditor.edit(...)` → `this.describe()`（emit），推断 volatile 引用已更新；未运行期实测。
5. **schemastery 双副本**：插件自带 3.18.5，宿主 asar 是 3.19.0；`volatileForm`/`isVolatilePath` 只读 `schema.meta.volatile`/`schema.dict`（asar `dsh-settings/lib/index.js:122-158`），推断兼容，但设置页表单未实机验证（需要 GUI auth）。若表单不渲染，`settings/document-updated` 也不会因用户编辑而触发。
6. **CLI 运行时差异**：若用户改从 `dsh` CLI（0.1.1-rc.2，profile node_modules）启动，会多出 `dsh-llm`/`dsh-agent-loop` 两个 prepend invariant 监听器，"最外层"问题更复杂（但 title 回归同样存在，因为 title 监听器在两个版本都有 `isAgentLoopRequest` 守卫）。本报告未对 CLI 运行时做同等深度验证。
7. **prepend 对其它事件/插件无影响**：`prepend` 只作用于 `ctx.on('llm/stream', ...)` 这一次注册，不会波及其它事件；这一点是确定的（F1）。潜在冲突仅限与同为 prepend 的监听器（当前是 session-title）及未来新增的 prepend 监听器。

---

## 6. 建议（按优先级）

1. **P0（R1）**：回退 `prepend:true`（回到 v0.4.0 的顺序），或先把提交说明里的收益描述改正确（"标题记账跑两遍"不成立），并在 README 标注"掩码会话的自动标题刷新可能失效（取决于加载顺序）"。回退后建议实测 checkpoint 双刷成本（`ctx.sessions.flush` 的耗时统计；无新事件时通常极廉价），大概率可接受。
2. **P0（可观测性，让 R1 落地）**：在 `apply()` 里加一行启动自检，把 key-guard 在 `llm/stream` 数组中的实际位置记录下来（例如 `ctx.events._hooks['llm/stream'].findIndex(...)`；虽是私有字段，仅用于一次性自检日志），`index !== 0` 时 `logger.warn`。这样"是否最外层"从推断变为可观测，也便于回归。
3. **P1（R2）**：把"重入丢失 preparedCall 绑定（prepareCall 双跑 / HMR 混用风险）"写入 README 已知限制，并向上游提 issue：`llm/stream` 需要一个"在派发前一次性替换 options、不重跑整条瀑布"的 transform 钩子。
4. **P1（R3/R4）**：egress 签名改 `JSON.stringify`；`shouldSkipHost`/`isLocalOrExempt` 全路径 try/catch（fail-closed + warnOnce）。
5. **P2（R5/R6）**：缓存 masked 值冻结（或下发前拷贝）；缓存判据补 content 冻结检查；补一个"缓存值不可被下游改写"的单测。
6. **P2（R7）**：settings ns 改为取自身 entry id，或在取不到时对任意 ns 都做规则指纹比较（避免半热更新）。
7. **P3**：R8–R12、N1–N8 按需处理；R11（fingerprints）建议优先于其它 nit，因为它涉及"诊断接口是否泄露密钥片段"。

---

## 附录 A：本次审查的可复现命令/产物

```bash
# asar 解析与提取（只读）
node /tmp/asar.mjs cat /dsh/node_modules/@deepseek-ai/<pkg>/package.json
node /tmp/extract2.mjs dsh-llm cordis dsh-agent-loop dsh-session dsh-session-title \
     dsh-session-checkpoint-policy dsh-settings dsh-system-prompt dsh-util-values

# 关键监听器/语义定位
/usr/bin/grep -n "prepend ? \"unshift\"" /tmp/asar-dsh/cordis/lib/lib/index.js          # 920
/usr/bin/grep -n "llm/stream" /tmp/asar-dsh/dsh-{llm,session-title,session-checkpoint-policy}/lib/lib/*.js
/usr/bin/grep -n "isAgentLoopRequest(options)" /tmp/asar-dsh/dsh-session-title/lib/lib/index.js   # 430
/usr/bin/grep -n "deepFreeze(message)\|Object.freeze(boundaryMessages)" /tmp/asar-dsh/dsh-agent-loop/lib/lib/index.js  # 1081/1084
/usr/bin/grep -n "ns: entry.options.id" /tmp/asar-dsh/dsh-settings/lib/lib/index.js     # 432/443/435

# 运行时身份对齐
zstd -d -c "$HOME/.dsh/sessions/--Users-kk-Projects-deepseek-harness-plugin--/session-21863b65-.../session.v4.jsonl.zstd" > /tmp/sess-main.jsonl
node -e '...'  # 见 §1
cat ~/.dsh/profiles/desktop/package.json
tail -4 "$HOME/Library/Application Support/@deepseek-ai/dsh-desktop/plugin-operations/operations.jsonl"

# engine 行为实测
node /tmp/kgtest/repro.mjs     # 工具调用参数/系统消息掩码
node /tmp/kgtest/repro2.mjs    # 工具结果（真实扁平形态）掩码 + 跨请求 masked 身份复用 + epoch 失效

# 出口路径 Node 语义
node /tmp/kgtest/http-host.mjs / node /tmp/kgtest/http-host2.mjs   # req.host 不带端口

# 独立复跑 smoke
cd dsh-plugin-key-guard && node smoke.mjs && node smoke-egress.mjs  # 18/18, 14/14
```

主要证据文件：`/tmp/sess-main.jsonl`、`/tmp/asar-dsh/**`、`/tmp/kgtest/*.mjs`、`/tmp/kgtest/smoke-rerun.log`、`/tmp/kgtest/smoke-egress-rerun.log`。

## 附录 B：审查范围声明

只读审查。未修改 `dsh-plugin-key-guard` 任何源码，未 commit，未触碰其它报告文件；`git status` 在审查结束时保持干净。所有 scratch 产物在 `/tmp` 与本报告文件内。
