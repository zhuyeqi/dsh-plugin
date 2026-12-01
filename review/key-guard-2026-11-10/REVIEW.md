# key-guard v0.5.0 优化评审（commit `eaaec5f`）

- **评审对象**：`dsh-plugin-key-guard` v0.4.0 → v0.5.0，commit `eaaec5f`（`perf(key-guard): make masking O(new content) per request, not O(context)`）
- **评审日期**：2026-11-10
- **评审方式**：Lead 独立复核 + 两名独立评审员（engine / runtime）并行对抗性审查；性能数据由 Lead 亲自测量（原定 perf 评审员运行中止，未采信其未产出的结论）
- **约束**：只读审查，未修改插件源码、未提交。工作区唯一新增为 `review/` 目录
- **子报告**：[engine-findings.md](engine-findings.md)（引擎正确性/安全）、[runtime-findings.md](runtime-findings.md)（运行时集成/出口守卫）

---

## 一句话结论

**优化方向对、性能收益真实（暖路径 ~56–120×），但其中一个"等价性"声明不成立，且失败方向是**少遮蔽**——新引入了一条 v0.4.0 不存在的密钥明文外发路径。建议：保留 memoization + 前缀预筛，回退融合正则，然后即可发布。**

---

## 一、性能：收益是真的（已独立复测）

冻结消息上下文，`maskRequestClone` 稳态暖请求耗时（p50，多次运行取中位）：

| 上下文 | v0.4.0 | v0.5.0 | 加速 |
|---|---|---|---|
| 300 消息 / 715KB | 1.536 ms | 0.0128 ms | **≈120×** |
| 300 消息 / 150KB | 0.645 ms | 0.0115 ms | **≈56×** |
| 1000 消息 / 501KB | 2.165 ms | 0.0341 ms | **≈63×** |

- **冷启动**（首次全量）：2.5 ms → 1.5–2.0 ms，也有改善。
- **规模无关性基本成立**：暖请求成本 ≈ **40 ns/消息** 的线性缓存遍历（100→5000 消息实测 52.5→41.2 ns/消息），加一个很小的常数项；真正的全量重新扫描（v0.4.0 的 O(context)）已消失。
- **增量尾部**：300 消息基线 + 每请求新增 1 条冻结消息，前 20 次 0.0159 ms vs 后 20 次 0.0148 ms，**无增长趋势**，"O(新增内容)"的定性成立。
- 命中率可观：暖请求 300 条消息 → `cacheHits` 300/请求，`screenSkips` 299/300（绝大多数消息无凭据前缀，完全不进检测器）。
- 入库/还原（inbound restore）不受本次改动影响，201 chunk 约 0.12 ms。

README 里"800KB / 300 消息 3.6ms → 0.06ms（60×）"的量级**方向正确**，数值因机器/上下文内容而异（本机复测同规模约 120×）；建议把绝对值改成量级表述，避免被当成基准承诺。

### 收益来源的归因（重要）

性能提升**几乎全部来自 memoization + 前缀预筛**，**不是**融合正则：

| 变体（300 冻结消息） | 冷 | 暖 p50 |
|---|---|---|
| v0.4.0 | 1.364 ms | 0.6625 ms |
| v0.5.0（预筛 + 融合 + 缓存） | 0.588 ms | 0.0115 ms |
| **v0.5.0 + 预筛 + 逐条预编译正则（去掉融合）** | **0.716 ms** | **0.0113 ms** |
| 对抗场景：每条消息都提到 `sk-` 但无真 key（预筛全命中） | | |
| v0.4.0 | 2.470 ms | 0.6590 ms |
| v0.5.0（融合） | 0.982 ms | 0.0137 ms |
| v0.5.0（预筛 + 逐条） | 1.278 ms | 0.0140 ms |

**融合带来的额外收益在噪声范围内（甚至更慢）**，而它正是本次唯一的安全性回归来源。因此修复代价为零。

---

## 二、Blocker：融合正则改变匹配语义，可让密钥后缀明文外发

### 机制

- **v0.4.0** 是"逐模式改写"（pattern-major）：先跑 `github` 分支把 `ghp_…` 整段替换，再跑 `slack` 分支时它看到的已是 `…-<<DSHKEY#N>>`，只吃到 `-` 就停。
- **v0.5.0** 把 10 条模式融合成一条 alternation（`engine.js:69`），变成"按位置单遍扫描"（position-major）：左分支优先、扫描指针越过整个匹配段、不再回退。于是**列表序号靠后的分支可以先吃掉序号靠前的 token 的前缀**，留下一个失去 `\b` 锚点的后缀，原分支**永远无法再匹配**。

### 最小复现（已由 Lead 独立复现，合成数据，非真实 key）

```js
// input = 'env ' + 'xoxb-' + 'e'*12 + '-ghp_' + 'c'*31 + ' end'
v0.4.0          -> env sk-abc123def456ghi789jkl012mnosk-ant-api03-9ZxY8vUtSrQpOnMlKjIhGfEdCbA987654321 end          // 零明文
v0.5.0 fused    -> env sk-abc123def456ghi789jkl012mno_cccc…(31 个 c) end        // 32 字节密钥本体明文
v0.5.0 + 顺序修复 -> env sk-abc123def456ghi789jkl012mnosk-ant-api03-9ZxY8vUtSrQpOnMlKjIhGfEdCbA987654321 end          // 零明文
```

`ghp_` 之后的 body 就是 GitHub PAT 的**全部熵来源**，泄露它就是实质泄漏。

### 影响面（穷举 10 族 × 9 族 × 32 分隔符 × 双向）

| 吃者 → 被吃者 | 泄露长度 / token 长度 | 触发条件 |
|---|---|---|
| slack → `github_pat_` | 40 / 46 | 两 token 以 `-` 紧邻 |
| slack → google `AIza…` | 37 / 44 | 同上 |
| slack → github `ghp_` | 32 / 35 | 同上 |
| slack → `sk-proj-` | 25 / 57 | body 含 `_` 时 |
| slack → anthropic `sk-ant-` | 17 / 34 | 同上 |
| slack → openai `sk-` | 13 / 28 | 同上 |

只有 `slack` 能当吃者：它的字符类含 `-`、且遇到 `_` 停下——恰好把受害者前缀吃掉又停在锚点处。**redact 模式同样受影响（更危险）**，因为它承诺"永不还原"的硬隐私。

### 统计与定级

73,160 条内置族语料：完全相同 41,259；占位符切分不同但覆盖相同 20,462（良性）；融合**多**遮蔽 2,232（良性，可精确还原）；融合**少**遮蔽 **46**（本 blocker）；**完整 token 漏网 0**（只有后缀泄露）。

- 触发需要两个 token 以 `-` 紧邻（拼接的 `.env`、日志行、被裁剪的 `Authorization` 头、模板字符串）——**不常见但真实**。
- 按"违反等价性契约 + 新增明文外发路径"定级为 **blocker**。若按触发频率可降为 major，但**不能**当 nit：这是**新增**的泄漏面。

### 为什么预筛是干净的

前缀预筛（`engine.js:76`）已解析证明为 10 条内置模式的超集，并对 3,014 条构造用例实测 **0 次漏命中**；强制"预筛恒真"后所有 46 条少遮蔽用例**原样复现**，证明缺陷 100% 来自融合、0% 来自预筛。

---

## 三、Major：测试没能拦住它（测试 15 的"等价性已锁定"是过度声明）

`smoke.mjs` 第 15 组的验证方法本身是好的（哨兵标注 + 顺序 vs 融合逐字对比），**但语料构造有洞**：14 条样本用 `\n---\n` 连接，**任意两个 token 从不同处一个字符串**，而唯一会失败的形态（跨族 token 相邻）恰恰从未被构造。

独立复现：把融合改成"只保留第一条模式"这类严重破坏后第 15 组仍然通过，直到其他组才失败——说明它只覆盖了单 token 场景。

**建议**：语料改为"全对偶"——每条 token × 每种分隔符（尤其 `-`）× 每条 token，并断言 **`canonical`（回填后的字符串）相等** 且 **`strip(placeholders)` 长度不比顺序版更长**（即不允许少遮蔽），而不只是比较原始输出字符串。

---

## 四、Major：缓存值未冻结且跨请求共享（污染面）

`maskMessage` 把 `{...message, content}` 的**未冻结**结果存进 `WeakMap`（`engine.js:250-279`），并在后续请求中**按身份复用同一对象**（已实测：两个请求拿到的 masked message `===` 成立；对返回对象做原地写入会成功并污染后续所有请求）。

- **现实可达性未证实**：已逐一核对真实运行时（桌面 asar 0.2.2-rc.1）的 `llm/stream` 监听者——`session-checkpoint-policy` 只做 flush，`session-title.onMainRequest` 只读；现有 adapter 的 `projectImagesForTextModel`/`forAdapter` 都是 copy-on-write。因此定级 major-structural 而非 blocker。
- **修复安全且廉价**：缓存写入前递归 `Object.freeze` masked 值（content 数组 + 各 block）。已验证修复后命中/未命中计数、id 复用、restore、retry 全部不变，下游误写从"静默污染"变为 `TypeError`——与 DSH 本身"消息一律冻结"的约定一致。

---

## 五、Major：`prepend: true` 的"最外层"是加载竞态，并带来一个静默功能回归

真实运行时（桌面 asar）只有 3 个 `llm/stream` 监听者：

| 监听者 | 注册 | 位置 |
|---|---|---|
| `key-guard` | `{global, prepend:true}` | `index.js:176` |
| `dsh-session-title` | `{global, prepend:true}` | `dsh-session-title/lib/index.js:253` |
| `dsh-session-checkpoint-policy` | 无（push） | `dsh-session-checkpoint-policy/lib/index.js:62` |

（已全 asar 扫描确认；`~/.dsh/profiles/desktop/node_modules` 下所有已装插件均无 `llm/stream` 监听器。）

- **成立的部分**：key-guard 相对 checkpoint-policy 必定在前（一个是 unshift、一个是 push），所以"重入不再让 checkpoint 双 flush"是真的。
- **不成立的部分**：commit 说标题记账"原本会跑两遍"——`session-title.onMainRequest` 有 `isAgentLoopRequest(options)` 守卫，而重入的 clone 是 `{...options}`、不在 `AGENT_LOOP_REQUESTS` WeakSet 里，**从来不可能是第二次记账**。因果归错。
- **回归的部分**：key-guard 与 session-title 同为 `prepend:true`，谁在最外层取决于并发 loader 的模块加载/apply 完成顺序（loader 用 `Promise.all` 并发建 entry），**静态不可保证**。若 key-guard 在最外层（按其 bundle 顺序这是更可能的一种），则外层 pass 停在 key-guard 不 `next()`，内层 pass 的 clone 过不了 title 的守卫 → **掩码请求的自动标题记账归零**：会话一旦出现过真实密钥，之后标题刷新静默停摆（首条 prompt 仍靠 `request/header` 事件工作）。
- 该顺序**未能实机确认**（桌面端无可读宿主日志、GUI 需 auth），报告中已标注为高置信推断；但两种顺序都否定了 commit 的收益描述。

**建议**：回退 `prepend:true`（回到 v0.4.0 顺序，checkpoint 二次 flush 是幂等落盘检查点，代价可接受）；或在 `apply()` 里加一行启动自检，记录 key-guard 在 `llm/stream` 数组中的实际索引，非 0 时 warn。

---

## 六、Minor / Nit 清单（按修复优先级）

| # | 级别 | 问题 | 位置 |
|---|---|---|---|
| M1 | major/契约 | 重入走 `llm.stream(clone)` 丢弃 `preparedCall` 绑定 → adapter `prepareCall` 每掩码请求跑两次，绕开"HMR 不混用注册 / prepared call 只派发一次" | `index.js:174`；asar `dsh-llm/lib/index.js:2256` |
| m1 | minor（唯一 fail-open） | 出口豁免签名 `list.join('\n')` 有换行碰撞（`['a','b']` vs `['a\nb']`）→ 缓存豁免可超出设置 | `egress.js:80` |
| m2 | minor | `shouldSkipHost`/`isLocalOrExempt` 未兜异常，可能把 guard 错误抛进 fetch/工具瀑布 | `egress.js:91` |
| m3 | minor | 缓存判据只查 message 顶层 `Object.isFrozen`（浅冻结场景下缓存陈旧）；真实深冻结运行时不可达 | `engine.js:253` |
| m4 | minor | settings ns 硬编码 `'key-guard'`，真实 ns 是 loader entry id（可被 patch 改）→ 半热更新（开关/豁免生效、规则不生效且无提示） | `index.js:82` |
| m5 | minor | `bypass()` 在 `enabled()` 抛错时返回 `true`（fail-open，与安全层语义相反） | `egress.js:114` |
| m6 | minor | http 出口只扫 string chunk、>1MiB body 静默跳过，README 未声明（OTLP protobuf 导出器不在覆盖范围） | `egress.js:208,29` |
| m7 | minor | `stats().fingerprints` 暴露 key 前 3 + 后 4 字符与长度；dispose 只为打 perf 却构造它 | `engine.js:511`；`index.js:180` |
| m8 | minor | 工具 URL 守卫字段清单窄（`address`/`baseUrl`/`webhook` 等不检查）、深度 4 层（README 已声明为取舍） | `boundaries.js:116` |
| n1 | nit | perf 计数器语义与注释不符：`restoreMs` 跨 `yield*` 计时含消费者背压时间（实测 306ms vs 纯 CPU 0.3ms）；`chunks` 提前 break 时少计；`requestsMasked` 重试时重复计数；`maskMs` 与 `stringsScanned` 口径相反；`screenSkips` 注释的"wholesale"在配置自定义 pattern 时不成立 | `engine.js:481-489,132-145` |
| n2 | nit | `rulesEpoch` 无条件自增：任何与规则无关的设置保存都会让全部消息缓存失效并全量重扫 | `engine.js:164-170` |
| n3 | nit | 与 v0.4.0 相比占位符编号分配顺序改变（暴露 token 在文中的先后而非模式顺序）——仅影响日志可读性，restore 仍精确 | `engine.js:192-202` |
| n4 | nit | `installTranslatorGuard` 返回的 disposer 从未使用；`egress.install().then()` 缺 `.catch` | `boundaries.js:28`；`index.js:117` |
| n5 | nit | `hostDecisions` 是无界 Map（web_fetch 可访问任意 host，长进程缓慢增长） | `egress.js:75` |

---

## 七、被证实的部分（做得好的地方）

1. **memoization 前提在真实运行时成立**（不是想当然）：`dsh-agent-loop` 对每条会话消息 `deepFreeze` 一次并记入 `frozenMessages` WeakSet，`session.deriveMessages()` 返回**共享的深冻结**消息对象、按 surface generation 缓存。WeakMap + epoch 失效的语义正确；surface 重写/压缩时消息身份重建 → 缓存自然失效（安全方向）。
2. **前缀预筛是超集**（解析证明 + 3,014 用例 0 漏命中），且预筛/融合解耦干净。
3. **无密钥路径的优化等价安全**：未冻结且扫描干净的请求直接 `next()`；顺带让重入 clone（未冻结）在内层直接透传，**结构上不可能递归**。
4. **epoch 失效、id 复用、防探测（只还原本次出站出现过的编号）、retry 幂等、redact 模式、拆分 delta 还原、工具参数还原**——全部复测正确，无回归。
5. **出口守卫的 install/uninstall 竞态**已被双重检查兜住（`.then()` 里检查 `active`、`uninstall` 幂等）。
6. **测试套件本身质量在提升**：18/18 + 14/14 通过，且 mutation test 证明第 16/17/18 组是有效的（破坏缓存读取/epoch 失效/还原路径都会被抓到）；只有第 15 组语料有洞。
7. **系统提示注入 / 设置页热更新 / 脱敏提示段**在真实会话日志中可见，插件确实以 0.5.0 加载生效（`plugin-operations` 记录 2026-11-10T02:08:04Z `enable ... applied`；profile 是 `link:` 指向工作区，版本与 HEAD 一致）。

---

## 八、建议的修复（最小改动，已验证）

**只回退融合，保留预筛 + 缓存 + 预编译正则**：

```js
// engine.js:69 —— 删除 FUSED_BUILTIN，改为模块级预编译的逐条正则
const COMPILED_BUILTIN = BUILTIN_PATTERNS.map(([, re]) => re);   // 已是 /g，String.replace 会重置 lastIndex

// engine.js:192-202 —— 保留预筛，命中后逐条顺序替换（恢复 pattern-major 语义）
if (BUILTIN_SCREEN.test(out)) {
  perf.detectorPasses += 1;
  for (const [, re] of BUILTIN_PATTERNS) {
    out = out.replace(re, (match) => { const id = idFor(match); usedIds.add(id); return placeholderFor(id, mode); });
  }
} else {
  perf.screenSkips += 1;
}
```

**验证结果**（`bench/fix-verify.mjs`、`bench/seq-bench.mjs`）：

- 28,800 条全对偶语料（10 族 × 10 族 × 12 分隔符 × 双向）：与 v0.4.0 **round-trip 0 差异、0 少遮蔽**；
- 独立评审员另跑 8,073 条：与 HEAD~1 **0 差异**；
- 性能：300 冻结消息 warm p50 **0.0113 ms（与融合版 0.0115 ms 持平）**，冷启动 0.716 vs 0.588 ms——仍比 v0.4.0 快 ~56×；
- 预筛全命中的对抗场景：0.0140 vs 0.0137 ms，无实质差异。

**附带修复建议**：
1. 缓存写入前递归冻结 masked 值（见 §四）。
2. 回退 `prepend:true`（见 §五）。
3. `smoke.mjs` 第 15 组改全对偶语料 + 断言"不允许少遮蔽"（见 §三）。
4. egress 签名改 `JSON.stringify`；`shouldSkipHost` 全路径 try/catch + fail-closed（见 §六 m1/m2）。
5. `stats({ withFingerprints = false })`（见 §六 m7）。

---

## 九、评审限制（诚实标注）

1. **prepend 的实际注册顺序未能实机确认**：桌面端无可读宿主日志、GUI 需 auth token、`/bin/ps` 被沙箱禁止。R1 的标题回归以"key-guard 在最外层"为前提，该前提按 bundle 顺序推断为更可能，但两种顺序都否定了 commit 的因果描述。
2. **今天所有会话上下文中都没有真实密钥**（扫描 290 个 session 日志：5 个含数字占位符、5 个含合成 `sk-` 形态串，均为测试数据），因此掩码/重入路径未被真实生产流量触发，证据为代码核实 + 受控实验。
3. **缓存污染的运行时可达性未证实**：已核对当前运行时所有 `llm/stream` 监听者与 adapter 均为只读/copy-on-write，故定级 major 而非 blocker。
4. **融合缺陷的触发需要 `-` 紧邻的跨族 token**：真实 Slack token 自身是 `xoxb-<数字>-<数字>-<字母数字>` 形态，拼接 `.env`/日志行可能触发但不常见。
5. 桌面 asar（0.2.2-rc.1 / cordis 4.1.0）与 CLI 安装（0.1.1-rc.2 / cordis 4.0.1）形态不同，本评审以**实际运行的 asar 版**为准。

---

## 附录：复现命令

```bash
cd review/key-guard-2026-11-10/bench

node blocker3.mjs      # B-1 最小复现：v0.4.0 零明文 vs v0.5.0 泄露 32 字节
node enumerate.mjs     # 穷举 eater→victim 组合
node fix-verify.mjs    # 修复变体 vs v0.4.0：28,800 用例 0 差异 0 少遮蔽
node seq-bench.mjs     # 融合 vs 预筛+顺序（性能持平）
node bench.mjs         # 715KB/300 消息 冷/暖 对比
node screenhit.mjs     # 预筛全命中对抗场景
node line.mjs          # 每消息 ~40ns 的线性缓存开销
node identity.mjs      # 缓存值跨请求共享 + 污染实证
node restorems.mjs     # restoreMs 含消费者背压时间
node order.mjs         # 占位符编号顺序变化
node shallow.mjs       # 浅冻结陈旧缓存（真实运行时不可达）

# 原始测试套件
cd ../../../dsh-plugin-key-guard && node smoke.mjs && node smoke-egress.mjs
```

---

# 附录 A：修复记录（v0.5.1，本评审后已实施）

评审结论落地为 v0.5.1，**未提交**（等你确认后再 commit）。改动 7 个文件、+398/−108。

## A.1 已修复

| # | 原发现 | 修复 | 验证 |
|---|---|---|---|
| B-1 | 融合正则让密钥后缀明文外发（blocker） | 删除 `FUSED_BUILTIN`，改为**预筛 + 模块级预编译的逐条顺序替换**，恢复 pattern-major 语义 | 泄露用例 32→**0 字节**；30,000 条随机语料、1,200 组全对偶、194 个真实文件对 v0.4.0 **0 差异 / 0 少遮蔽** |
| M-2 | 缓存值未冻结、跨请求共享可被下游污染 | 缓存值发布前**递归冻结**；并把缓存判据从"顶层冻结"收紧为"**消息 + content 数组 + 每个 block 都冻结**"（测试暴露：原判据漏了 block 层） | 新测试 19；mutation（去掉冻结 / 放宽判据）均失败 |
| R1 | `prepend:true` 是加载竞态、标题记账静默归零 | **回退 `prepend`**，恢复默认 push 顺序；README/注释更正 commit 的因果描述 | smoke 全绿；注释记录两种顺序的后果 |
| m1 | egress 豁免签名 `join('\n')` 可碰撞 | 改 `JSON.stringify(list.map(String))` | 新测试 4b；mutation（改回 join）失败 |
| m2 | `shouldSkipHost` 异常外抛 | 全路径 try/catch，**fail-closed**（继续脱敏）+ warnOnce | 4b 的 broken-allowlist 子用例 |
| m5 | `bypass()` 在 `enabled()` 抛错时 fail-open | 改为**假定开启**（继续脱敏）+ warnOnce | 代码审查 |
| m7 | `stats()` 默认返回密钥前 3+后 4 字符 | 指纹改为**显式 opt-in**（`stats({withFingerprints:true})`） | 新测试 20 |
| n1 | `restoreMs` 跨 `yield*` 计时含消费者背压 | 先取时间戳、再 `yield*`；`chunks` 改为按输入 chunk 计数 | 实测背压场景不再污染计数器 |
| n2 | `rulesEpoch` 无条件自增 → 无关设置也全量重扫 | 仅规则指纹变化时递增（用**完整规则文本**而非哈希，避免碰撞导致漏检） | smoke 17 仍通过（规则真正变更时仍失效） |
| n4 | `egress.install().then()` 缺 catch | 补 `.catch` 并记录日志 | 代码审查 |
| M-1 | 测试 15 语料有洞，拦不住融合回归 | 改**全对偶语料**（10 族 × 10 族 × 10 分隔符 = 1000 组）+ 屏幕超集（含大小写变体）+ "整个 token 不得原样存活" + 精确的 `slack-ghp_` 形态断言 | mutation（重新注入融合）→ 测试 15 **失败** |
| — | 测试 16/17 fixture 只冻结数组未冻结 block，与真实运行时（深冻结）不符 | fixture 改为深冻结（浅冻结单独作为测试 19 的反例） | smoke 20/20 |

测试规模：`smoke.mjs` **18 → 20 组**，`smoke-egress.mjs` **14 → 15 组**，连跑 3 次无抖动。

## A.2 修复后的性能（实测，未退化）

| 指标 | v0.4.0 | v0.5.0（融合） | **v0.5.1（修复）** |
|---|---|---|---|
| 暖 p50，300 消息 / 150KB | 0.6513 ms | 0.0114 ms | **0.0086 ms** |
| 暖 p50，1000 消息 / 501KB | 2.1872 ms | 0.0338 ms | **0.0268 ms** |
| 冷 p50，300 消息 | — | 0.310 ms | 0.366 ms |
| 每消息暖开销 | — | ~40 ns | **~29 ns** |

修复后暖路径**比融合版还快**（缓存判据移出热路径：命中只需一次 WeakMap get，不再重走冻结判定），冷路径多 ~0.05ms（可忽略）。相对 v0.4.0 仍是 **75–80×**。

## A.3 未修复（需要你决策或上游配合）

| # | 项 | 原因 |
|---|---|---|
| M1/R2 | 重入丢失 `preparedCall` 绑定（`prepareCall` 双跑、绕开一次性派发契约） | 插件侧拿不到 `preparedCall` 句柄，需上游提供"派发前一次性改写 options"的钩子；已写入 README「已知残余风险」 |
| m3/m4/m6/m8 | 浅冻结判据（已加强）、settings ns 硬编码、http 只扫 string/1MiB 上限、URL 字段清单窄 | 已记录/部分修复；`settings ns` 是设计耦合，改 entry id 才触发 |
| B-1 的根因 | "融合 class of bug" 的通用防线 | 已用全对偶测试锁定本族回归；若未来再加融合/多模式合并优化，必须先过同一组测试 |

## A.4 安装与生效

`~/.dsh/profiles/desktop` 里是 `link:/Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-key-guard`，**重启宿主进程**后加载 v0.5.1（当前进程仍持有 0.5.0 的模块实例）。

## A.5 复现命令

```bash
cd review/key-guard-2026-11-10/bench
node verify-fixed.mjs   # blocker 关闭 + 194 真实文件 0 差异 + 1200 组 0 少遮蔽
node perf-fixed.mjs     # 修复后性能（暖 0.0086ms / 29ns per message）
node fuzz-parity.mjs    # 30,000 随机语料 + exactKeys/custom pattern/redact 全 0 差异
```
