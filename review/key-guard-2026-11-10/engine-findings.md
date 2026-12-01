# key-guard engine.js 独立评审（v0.4.0 → v0.5.0，commit `eaaec5f`）

评审人：engine-reviewer（独立对抗性评审，未参与该优化实现）
基线：`eaaec5f`（v0.5.0）vs `f79a8c0`（HEAD~1，v0.4.0）
范围：`dsh-plugin-key-guard/engine.js` 的 diff，及其与 `index.js` / `egress.js` / 真实 DSH 运行时的交互
运行环境：node `v24.14.0`；未修改任何插件源码，未提交；临时脚本仅在 `/tmp/kgtest/`（会话结束即失效，报告内含自包含复现片段）

> 记号：真实占位符语法为 `<<` + `DSHKEY#` + 十进制编号 + `>>`。本报告正文以 `<<DSHKEY#N>>`（N 代指编号）表示，代码片段中一律用 `'<<'+'DSHKEY#'+id+'>>'` 形式拼接，避免与本会话的凭据脱敏层互相干扰。

---

## 一、结论（verdict）

**方向对、收益真实，但"等价性"这一核心正确性声明不成立，且失败方向是少遮蔽（明文外发）——建议在修复前不要以 v0.5.0 发布。**

逐条对 commit 的四个声明：

| 声明 | 结论 | 依据 |
| --- | --- | --- |
| (a) 预编译融合 alternation ≡ 旧的逐模式顺序替换 | **不成立（blocker）** | 融合把"逐模式改写"改成"按位置单遍扫描"，跨族 token 相邻时可让 v0.4.0 会遮蔽的密钥**后缀以明文外发**；已给出可复现用例（§3.1） |
| (b) 廉价前缀预筛是所有内置模式的超集 | **成立** | 解析证明 + 3014 组构造用例，0 次漏命中（§3.2） |
| (c) 冻结消息 WeakMap memoization 是安全的（DSH 深冻结、按身份复用） | **前提成立**（已在当前 asar 运行时代码中核实）；**但实现细节新增了一个跨请求共享可变对象的污染面**（major，现实可达性未证实），另有浅冻结假设（真实运行时不可达，minor） | §3.3、§3.5 |
| (d) perf 计数器准确 | **不准确（多处语义与注释不符，restoreMs 不是 CPU 时间）** | §3.6 |

同时核实了收益是真的：567KB / 300 条冻结消息的上下文，暖请求 **1.713ms → 0.016ms（≈107×）**；`smoke.mjs` 18/18、`smoke-egress.mjs` 14/14 均如声明通过（§3.4）。

**关键判断**：perf 收益几乎全部来自 **memoization + 前缀预筛**，不来自融合。把检测器改回"预编译的 10 条正则逐条顺序替换"（保留预筛和缓存），在 8073 条语料上与 HEAD~1 **0 处差异**，且实测暖请求 0.014ms / 冷请求 0.08ms，比当前融合版**还略快**（§3.7）。即：**融合是不必要的优化，却是当前唯一的安全性回归来源**——建议直接回退融合。

---

## 二、验证方法（可复现）

1. 取基线实现：`git show HEAD~1:dsh-plugin-key-guard/engine.js`。
2. 构造 4 个变体，唯一变量可控：
   - `ref`：HEAD~1 原样（逐模式 `new RegExp(...)` 顺序替换）；
   - `new`：HEAD 原样（预筛 + 融合 + 缓存）；
   - `noscreen`：HEAD，但把 `if (BUILTIN_SCREEN.test(out))` 强制为真（隔离融合，去掉预筛）；
   - `seq`：HEAD，但把融合那一段换成"逐条顺序替换"（隔离融合，去掉融合）。
   （另做 `seqscreen` = 预编译顺序替换 + 预筛 + 缓存，作为修复候选，见 §3.7。）
3. 语料：随机语料（混排 10 个内置族的合法/边界/近失 token、全部前缀、大小写变体、Unicode、`\b` 边界、噪声）；**全对偶语料**（每条 token × 每条分隔符 × 每条 token，36980 条）；嵌套/重叠语料；exactKeys/自定义 patterns 专项语料。
4. 判定口径：不比较字符串本身（占位符编号会随 id 分配顺序变化），而是比较
   - `canonical`：把占位符按"对应真实 key"回填后的字符串；
   - `maskedChars`：原文中被吃掉（遮蔽）的字符数；
   - `leakedTail`：token 的**最长后缀**在输出中原样出现的长度（衡量"泄露了多少字节的密钥本体"）；
   - `residual`：输出中仍然完整命中的内置模式集合。
5. 计数口径注意：`leakedTail` 对 1 字符后缀（如 `"9"`、`"3"`）会因占位符编号里出现同字数字而误报，**本报告只采信 ≥13 字符的泄露**，1 字符的行已剔除并在 §3.1 注明。

---

## 三、已证实 / 已复现的事实

### 3.1 【blocker 证据】融合正则语义变化，可让密钥后缀明文外发

**机制**：v0.4.0 是"**逐模式改写**"（pattern-major）：`github` 分支先跑，把 `ghp_…` 整段换成占位符；随后 `slack` 分支再跑时，它看到的已经是 `…-<<DSHKEY#N>>`，因此只吃到 `-` 就停。v0.5.0 是"**按位置单遍扫描**"（position-major）：在 `xoxb-` 处 `slack` 分支一次贪心匹配，能跨过 `-` 继续吃到 `ghp`，扫描指针跳过整段，`github` 分支再也不会在该位置被尝试，剩下的 `_cccc…` 因为失去 `\bghp_` 前缀而**永远无法匹配**。

**最小复现（自包含）**：

```bash
mkdir -p /tmp/kg && cd /tmp/kg
R=/Users/kk/Projects/deepseek-harness-plugin
git -C $R show HEAD~1:dsh-plugin-key-guard/engine.js > ref.mjs
cp $R/dsh-plugin-key-guard/engine.js new.mjs
cat > repro.mjs <<'EOF'
import { createKeyGuard as oldG } from './ref.mjs';
import { createKeyGuard as newG } from './new.mjs';
const input = 'env xoxb-' + 'e'.repeat(12) + '-ghp_' + 'c'.repeat(31) + ' end';
for (const [tag, f] of [['v0.4.0', oldG], ['v0.5.0', newG]]) {
  const g = f({});
  const used = new Set();
  const out = g.maskText(input, used);
  console.log(tag, '->', out);
  console.log('   leaked github body chars =', out.split('c').length - 1);
}
EOF
node repro.mjs
```

实测输出（凭据为合成占位内容，非真实 key）：

```
v0.4.0 -> env <<DSHKEY#N>><<DSHKEY#M>> end           # 两个占位符，零明文
   leaked github body chars = 0
v0.5.0 -> env <<DSHKEY#N>>_ccccccccccccccccccccccccccccccc end
   leaked github body chars = 31
```

即：**v0.4.0 零明文，v0.5.0 有 32 字节（`_` + 31 个 body 字符）密钥本体以明文出境**。`ghp_` 后的 31 字符 body 就是 GitHub PAT 的全部熵来源，去掉 4 字符前缀后等于密钥实质泄露。

**所有已复现的"吃掉别家前缀"组合**（穷举 10 族 × 9 族 × 32 种分隔符 × 两种前后顺序 = 5,760 组输入）：

A. 32 种分隔符全穷举、token body 不含 `_`（简化 body）——去重后 3 个真实组合 + 4 个 1 字符误报：

| 吃者（eater） | 被吃者（victim） | 泄露长度 / token 长度 | 触发分隔符 |
| --- | --- | --- | --- |
| slack `xox[baprs]-` | `github_pat_` | **40 / 46** | `-` |
| slack | google `AIza` | **37 / 44** | `-` |
| slack | github `ghp_` | **32 / 35** | `-` |
| openai / google / github_pat / gitlab | r8_ / hf_ / gitlab | 1 / 36 | 多种 |

> 上表最后一行是 `leakedTail` 口径的**误报**（占位符编号里出现同字数字），已从结论中剔除（§2 口径说明）。

B. token body 含 `_` 时（更接近真实 key，如 openai 的 `sk-` 后含 `_`、anthropic 的 `sk-ant-` 后含 `_`），在同一机制下追加复现：

| 吃者 | 被吃者 | 泄露长度 / token 长度 | 触发分隔符 |
| --- | --- | --- | --- |
| slack（`xoxb-` / `xoxp-` 均复现） | `sk-proj-` | **25 / 57** | `-` |
| slack | `sk-ant-`（anthropic） | **17 / 34** | `-` |
| slack | `sk-`（openai） | **13 / 28** | `-` |

（A 组未出现这三行，是因为简化 body 无 `_`，slack 能把整个 token 一次吃完 → 只 over-mask、不泄露；真实 key 几乎都含 `_`，所以 B 组才是更贴近现实的形态。）

**为什么只有 slack 一个吃者**：v0.4.0 的列表顺序是 openai(0) → anthropic(1) → aws(2) → google(3) → github(4) → github_pat(5) → slack(6) → gitlab(7) → hf(8) → r8(9)（`engine.js:52-63`）。只有 **序号更大** 的分支才能在顺序语义里"晚改写"，也才可能在融合语义里"先吃掉"；其中字符类含 `-`/`_` 且能在 `_` 处停下的只有 slack（`[A-Za-z0-9-]`）。这也解释了为什么 gitlab/hf/r8 作为被吃者**不是**回归：顺序语义里 slack 本来就先跑，两个版本都泄露（实测顺序版同样泄露）。

**两个方向的差异统计**（内置族语料池 73,160 条，其中 8,824 条含字面占位符被安全跳过；下列指标**互有重叠**，不可相加）：

- 输出字符串完全相同：41,259
- canonical 相同但占位符切分不同（over-mask / 合并成 1 个占位符）：20,462
- 融合**多**遮蔽（覆盖字符数更多）：2,232（良性，restore 仍能精确还原，见 §3.8）
- 融合**少**遮蔽（覆盖字符数更少）：**46**（= 本 blocker 的统计面）
- 融合输出中残留"**完整**内置 token"：**0**（没有整 token 漏网，只有后缀泄露；这限定了缺陷边界，但不改变其严重性）

`exactKeys + 自定义 patterns` 配置下同样成立（18,671 条中少遮蔽 30 条）；`redact` 模式下同样成立（73,160 条中少遮蔽 45 条）——**redact 模式更危险**，因为它承诺"永不还原、硬隐私"，而泄露的明文是直接发给上游的。

**可达性（诚实评估）**：需要两个 token **以 `-` 紧邻**（`xoxb-…-ghp_…`）。真实的 Slack token 本身是 `xoxb-<数字>-<数字>-<字母数字>` 形态，把多个 token 用 `-` 拼在一行（拼接的 `.env`、日志行、被裁剪的 `Authorization` 头、模板字符串）是可能出现但**不常见**的形态。因此：
- 若以"是否违反 commit 的等价性契约 + 是否可能出现明文外发"为准 → **blocker**（本报告采纳）；
- 若主管按"触发频率"定级，可降为 **major**，但**不能**降为 nit：这是**新增的**、v0.4.0 不存在的明文外发路径。

### 3.2 【成立】前缀预筛是内置模式的超集

解析证明：10 条内置正则的强制字面前缀为 `sk-`(openai)、`sk-ant-`(anthropic，被 `sk-` 覆盖)、`AKIA`、`AIza`、`gh[pousr]_`、`github_pat_`、`xox[baprs]-`(被 `xox` 覆盖)、`glpat-`、`hf_`、`r8_`；预筛 `/sk-|akia|aiza|gh[pousr]_|github_pat_|xox|glpat-|hf_|r8_/i`（`engine.js:76`）覆盖全部 10 条，且 `/i` 使其成为大小写不敏感的超集（原模式大小写敏感 → 预筛只会多命中，不会少命中）。

实测：对 10 个族各构造 300 条"前后随机字符 + 合法 token"用例（3014 条），断言"只要内置模式命中，预筛必命中" → **0 次漏命中**。另有 13 条"预筛命中但内置模式不命中"（如 `skate`、`akia`、`xox`、`ghp_` 单独出现），属**性能假阳性**，不影响正确性（nit）。

旁证：把预筛强制为真（`noscreen` 变体）后与 HEAD 逐字对比，**除性能外输出完全一致**（§3.1 的 46 条少遮蔽用例在 `noscreen` 上同样复现，`headTail === fusedTail`），说明缺陷 100% 来自融合而非预筛。

### 3.3 【前提成立】memoization 的运行时前提已在真实运行时代码核实

在桌面 asar 运行时（`/dsh/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js`，约 1078-1086 行）核实到：

```js
deepFreeze(header);
const boundaryMessages = session.deriveMessages();
for (const message of boundaryMessages) {
  if (this.frozenMessages.has(message)) continue;
  deepFreeze(message);
  this.frozenMessages.add(message);
}
Object.freeze(boundaryMessages);
return markAgentLoopRequest(Object.freeze({ ...header.config, messages: boundaryMessages, ... }));
```

`@deepseek-ai/dsh-llm` 侧 `createMessage` / `freezeMessage` 均为 `deepFreeze(structuredClone(...))`（`dsh-llm/lib/index.js` 约 1360/1646 行），因此：
- 消息确实 **deep-freeze 一次、按对象身份复用**（`frozenMessages` WeakSet 去重）；
- 请求对象本身被 `Object.freeze`（`index.js:158` 的 `if (!Object.isFrozen(options))` 分支设计成立）。

→ 声明 (c) 的**前提成立**，`messageCache` 以 message 为键、以 `rulesEpoch` 整体失效的设计方向正确；实测命中路径不产生明文、id 可重放（§3.5）。

### 3.4 声明的 smoke 结果属实

```
$ node smoke.mjs        → 1..18 全部 ok，"all 18 groups passed"
$ node smoke-egress.mjs → 1..14 全部 ok，"all 14 groups passed"
```

但 **测试 15 的"等价性已被锁定"是过度声明**（major，见 M-1）：它的语料是 14 个样本各自被 `use … now` / `(…)` / `…` 包装后用 `\n---\n` 连接，**任意两个 token 从不出现在同一个字符串里**（实测语料 1356 字符，token 之间只有哨兵分隔），因此"跨族相邻/重叠"这一唯一会失败的形态从未被触发。哨兵标注法本身是有效的（对 §3.1 的输入它会正确报错），问题在语料。

### 3.5 缓存命中/失效/重放语义（实证）

| 场景 | 结果 |
| --- | --- |
| 冻结消息跨请求按身份复用 | 命中；同一 key 复用同一 id；`cacheHits` 增长、`cacheMisses` 不增长（64 请求/8 消息：hits=504, misses=8, stringsScanned=8） |
| `syncRules` 改 patterns | epoch 失效生效，旧缓存不再放行（`TEAM_07_…` 从"不遮蔽"变为"遮蔽"） |
| `syncRules` 改 mode → redact | 失效生效，重新产出 `<<REDACTED>>`，无残留占位符可被 restore |
| 命中时重放 restore id | 只重放"该消息自身被遮蔽的 id"；猜测的 `<<DSHKEY#N>>` 不会被还原（防探测保持） |
| 同一 key 在"命中"与"新扫描"两条路径 | 得到同一个 id；`restoreAll` 精确回环 |
| 重试（同一 options 复用） | 两次 `maskRequest` 返回同一 Set，不重复遮蔽；v0.4.0/v0.5.0 行为一致 |
| 冻结请求两次 clone | ids、内容完全一致，无明文 |
| 嵌套 block（text / reasoning / tool-call arguments / image） | 一致且确定性；image 等未知 block 原样透传 |
| redact 模式 | 无 id 可还原，`restoreAll` 为恒等 |

### 3.6 perf 计数：语义与注释多处不符（详见 m-3～m-6）

### 3.7 【修复候选已验证】"预编译顺序替换 + 预筛 + 缓存"同样快且与 HEAD~1 完全等价

把 §3.1 的 `seq` 变体（保留全部其它优化，仅把融合 alternation 换回 10 条**预编译**正则的顺序替换）：

```
seq+screen vs HEAD~1 在 8073 条语料上的 maskText 差异：0
基准（567KB / 300 条冻结消息，同一进程）：
  v0.4.0 顺序、无预筛          冷 1.80ms / 暖 1.713ms
  v0.5.0 融合 + 预筛 + 缓存    冷 0.09ms / 暖 0.016ms
  顺序(预编译) + 预筛 + 缓存   冷 0.08ms / 暖 0.014ms   ← 修复候选
```

结论：**融合带来的边际收益 ≈ 0（暖路径由缓存主导；冷路径差 0.01ms 量级），却引入了 blocker。** 拒绝"融合"不需要牺牲本 commit 的性能目标。

### 3.8 over-mask / 合并 id 的副作用（良性）

融合会把相邻 token 合并为一个 id（如 `sk-ant-…-sk-…` 生成 1 个占位符而非 2 个）。实测 `restoreAll` 仍精确还原原文（`restoredEqual: true`），且 local 侧拿到的是完整原文，无损失。副作用仅是**占位符编号与 v0.4.0 不同**（id 分配顺序变化）——进程内自洽，不影响 restore，仅影响诊断输出（nit）。

### 3.9 index.js 的"无密钥请求不再克隆"改动：未发现回归

`index.js:158` 从"总是走 clone 路径"改为"非冻结且已扫干净直接 `next()`"。两者在可遮蔽字段上等价：`maskRequest` 已对 `messages`（数组）与 `system`（字符串）做过与 `maskRequestClone` 相同的扫描；返回 `undefined` 当且仅当无可遮蔽内容。实测 R1/R2/R3 中 v0.4.0 与 v0.5.0 的 ids、内容、回环完全一致。

### 3.10 `prepend: true` 的"最外层"是**有条件**的（未实测，标注为未验证）

cordis 的 `EventsService.register` 用 `options.prepend ? 'unshift' : 'push'`（`/dsh/node_modules/@deepseek-ai/cordis/src/events.ts` 约 143 / 264-268 行），因此**后注册的 `prepend:true` 监听器更靠外**。`dsh-session-title` 也注册了 `{ global: true, prepend: true }` 且其 handler 有副作用（`this.onMainRequest(options)`，`dsh-session-title/lib/index.js:253`）。若它晚于 key-guard 挂载，则 key-guard 不再是瀑布最外层，"排在前面的中间件（checkpoint 落盘、标题记账）不再跑两遍"的收益会部分回退。**我没有实测真实挂载顺序**（需在运行中的 GUI 进程内插桩），因此仅作为"声明过度具体"的风险点记录，不计入缺陷等级。

---

## 四、Findings（按严重度）

### B-1 【blocker】融合 alternation 改变匹配语义，可导致密钥后缀明文外发

- 位置：`dsh-plugin-key-guard/engine.js:69`（FUSED_BUILTIN 定义）、`engine.js:190-201`（单遍替换）
- 性质：安全回归（v0.4.0 不泄露 → v0.5.0 泄露），且直接违反 commit 声明 (a)
- 证据：§3.1（最小复现、7 个组合、泄露 13～40 字节、redact 模式同样受影响）
- 复现命令：§3.1 的 `repro.mjs`
- 触发条件：`slack` token 与 `github` / `github_pat` / `google` / `sk-` 族 token **以 `-` 紧邻**（无其它分隔符）
- 影响面：一旦触发，`ghp_` 后的 31 字符 body（GitHub PAT 全部熵源）、`github_pat_` 后 40 字符、`AIza` 后 37 字符直接进入上游 provider 的请求体

### M-1 【major】smoke 测试 15 的"融合等价性已锁定"不成立（语料盲区 + 断言方向不足）

- 位置：`dsh-plugin-key-guard/smoke.mjs:285-340`（尤其 `291` 的 samples、`325-338` 的 tagWith/assert）
- 事实：语料把 14 个样本分别包装后用 `\n---\n` 连接，**任意两个 token 不同串**，跨族相邻/重叠形态从未出现；§3.1 的输入可让它失败。断言只比较"标注后输出相等"，没有"输出中不得残留密钥本体"这类方向性断言（虽然对当前失败样例它会报错，但对"少遮蔽但恰好切分相同"的形态不敏感）。
- 建议：把 §3.1 的 7 个组合（含 token×分隔符×顺序全对偶）加入语料，并新增断言 `assert.ok(!/[A-Za-z0-9]{16,}/.test(masked))`-类"高熵残留"检查；同时用真实语料（`git log -p` 的 diff、`.env` 形态）做回归。

### M-2 【major】缓存返回**未冻结**的共享 masked 消息对象，新增跨请求污染面

- 位置：`engine.js:273-275`（`messageCache.set(message, { masked, ids })`，`masked` 是 `{...message, content}` 新对象且未冻结）、`engine.js:256-260`（命中后直接 `return hit.masked`）
- 事实：v0.4.0 每次 pass 都新建 masked 对象，不跨请求共享；v0.5.0 让**多个请求对象持有同一个 masked 消息引用**（`maskRequest` 的 `options.messages = masked` 与 `maskRequestClone` 的 clone 都是）。实测：两个冻结请求 `maskRequestClone` 返回的 `messages[0]` 是**同一对象**且 `Object.isFrozen === false`；模拟下游监听器就地改写后，**后续所有请求**发出的都是被改写的内容（包括注入的明文），且原占位符丢失。
- 现实可达性：**未证实**。我审阅了 asar 运行时里全部 `llm/stream` 监听器（`dsh-session-checkpoint-policy` 只做 flush；`dsh-session-title` 的 `onMainRequest` 只读；其余项目相关监听器注册在 `agent/request`，不在 `llm/stream`），未发现就地改写出站消息的代码；但 adapter / 第三方插件不受此约束，且 key-guard 的定位是"纵深防御"，不宜依赖"下游不会改"。
- 修复（已验证安全，1 行）：缓存前冻结 masked 值（递归冻结 `content` 数组与 block）。实测修复后：命中/未命中计数不变、id 重放不变、restore 不变、重试路径不变；下游就地改写会抛 `TypeError` 而不是静默污染（与 DSH"消息本就冻结"的约定一致）。若不想引入 `TypeError` 风险，退而求其次可每次命中返回浅拷贝。
- 若采纳"回退融合"（B-1 建议），本项仍是独立问题，需单独修。

### m-3 【minor】`restoreMs` 测的不是 CPU 时间：包含消费方处理与背压等待

- 位置：`engine.js:481-489`（`yield* restorer.processChunk(chunk)` 之后再计时）
- 事实：`yield*` 会把控制权交给消费方，计时区间覆盖"消费方两次 `next()` 之间"的全部时间。实测：消费方在每次拉取之间 `sleep(120ms)` × 3 → `restoreMs ≈ 365ms`，而实际 restore CPU ≈ 0（同样 3 个 chunk 无延迟消费时 `restoreMs = 0`）。
- 影响：`dispose` 汇总行与本计数器会严重高估还原成本（把网络/下游处理算进去），误导后续性能决策。
- 建议：把 `processChunk` 的结果先算出来（`const out = restorer.processChunk(chunk)`），计时后 `yield*`。

### m-4 【minor】`chunks` 计数会漏计

- 位置：`engine.js:485-486`
- 事实：计数发生在 `yield*` 完成之后，因此a) 消费方提前 `break` 时，已处理的那个 chunk 不计数（实测 5 个 chunk、消费 1 个即 break → `chunks = 0`）；b) 流中途抛错时最后一个 chunk 不计。
- 建议：与 m-3 同批修复（先算、计数、再 yield）。

### m-5 【minor】`requestsMasked` 语义与注释不符（重试重复计数；不含 egress/boundaries）

- 位置：`engine.js:138`（注释 "outbound passes that actually masked something"）、`engine.js:321`、`engine.js:351`
- 事实：`changed = prior !== undefined`（`engine.js:301`）使"重试复用同一 options 且本轮没有新遮蔽"也 `+= 1`（实测同一 options 两次 → 1 → 2）；`maskRequestClone` 也计数，而 egress / translator / tool-URL 守卫走 `maskText` 不计数。
- 建议：改注释为 "maskRequest/maskRequestClone 调用中产生 restore set 的次数"，或仅在"本轮新增了 id"时累加。

### m-6 【minor】`maskMs` 与 `stringsScanned`/`detectorPasses` 口径不一致

- 位置：`engine.js:132-142`（字段注释）、`engine.js:180/193/204`（计数点）、`engine.js:297-325`、`engine.js:336-355`（计时点）
- 事实：
  - `maskMs` 只包 `maskRequest`/`maskRequestClone`，**不含** egress（`egress.js:135`）、translator（`boundaries.js:56`）、tool-URL（`boundaries.js:170`）直接调用 `maskText` 的成本；实测对 `maskText(2MB 级输入)` 后 `maskMs` 仍为 0。
  - `stringsScanned` 统计**所有**非空 `maskText` 调用（含上述守卫），与 `maskMs` 口径相反。
  - `detectorPasses` 实际是"字符串 × 探测器"次数（融合 1 次 + 每个 extra pattern 1 次），注释 "strings that reached a detector regex" 会让人误以为是字符串数：1 个字符串 + 2 条自定义 pattern → `detectorPasses += 3`。
  - `screenSkips` 注释 "strings skipped wholesale"，但配置了自定义 patterns 时同一字符串仍要过 extras（实测 `screenSkips=1` 且 `detectorPasses=1` 同时成立），并非"整串跳过"。
  - `stringsScanned` 不计空字符串（注释写 "maskText invocations"）。
- 影响：仅诊断可读性，不影响行为；但既然 commit 把"计数器可观测性"作为卖点，语义应对得上。

### m-7 【minor】浅冻结消息 + 可变嵌套 → 缓存陈旧导致凭据未遮蔽（真实运行时不可达）

- 位置：`engine.js:253`（只检查顶层 `Object.isFrozen(message)`）
- 复现：顶层 `Object.freeze`、`content` 数组与 block 可变；第一次 `maskRequestClone` 判定"干净"并缓存；改写 `message.content[0].text` 加入 `sk-…`；第二次 `maskRequestClone` 命中缓存返回 `null`，**带 key 的原文继续出站**。也复现了反向：先遮蔽 A，再改写嵌套为 B，输出仍是旧的占位符（B 既未遮蔽也未泄露）。
- 现实可达性：**不可达**（agent-loop 对每条消息 `deepFreeze`，见 §3.3）。但 `maskMessage` 是公开 API，且引擎自身没有任何"必须深冻结"的防御/文档化断言；若未来有调用方用浅冻结消息（例如测试、第三方插件），会变成真洞。
- 建议：在 `maskMessage` 的缓存分支加一条"仅当 `message.content` 及其 block 也冻结时才缓存"的校验（成本 O(blocks)，仍远低于全量扫描），或至少在注释/README 中显式声明该前提。

### n-8 【nit】id 分配顺序相对 v0.4.0 改变

融合后匹配顺序变化 → 同一 key 的编号可能与 v0.4.0 不同（进程内稳定，§3.5）。仅影响 `stats().fingerprints` 对照与日志，不影响 restore。

### n-9 【nit】预筛假阳性

`skate` / `akia` / `xox` / `ghp_` 等文本会触发检测器（实测 3014 例中 13 例），只损失少量 CPU，不影响正确性。若在意，可把 `xox`、`hf_`、`r8_` 加 `\b` 或更长前缀，但收益很小。

### 既存问题（不在本 commit 范围内，仅记录）

- `stats().fingerprints` 输出真实 key 的前 3 / 后 4 字符（`engine.js:509-513`），而注释写 "never the keys"——这是**部分密钥材料**，属 v0.4.0 既存行为，非本次回归。
- `idFor` 的 99999 上限会让 `keyById` 被覆盖（`engine.js:109-112`），碰撞时 restore 返回最后一个 key。既存、极端量级才会触发。

---

## 五、建议（按优先级）

1. **回退融合（B-1）**：删除 `FUSED_BUILTIN`，把 `engine.js:190-201` 改成对**预编译**的 10 条正则顺序 `out.replace(re, ...)`（正则数组在模块级/`syncRules` 内一次性编译，仍满足"不再每串重编译"的原始性能目标）。§3.7 已实测：与 HEAD~1 **0 差异**，暖路径 0.014ms（比现状 0.016ms 更快），冷路径 0.08ms。**这是唯一能同时保住"等价"与"性能"的选择。**
2. 若坚持保留融合：必须逐条证明"分支间不存在前缀吞并"，即把 alternation 改成"对每个起始位置按 pattern 顺序回溯"或用 lookahead 强制各分支只看自己的 token——实现复杂度高于回退，不建议。
3. **冻结缓存值（M-2）**：`messageCache.set(message, { epoch, masked: freezeMasked(masked), ids })`，递归冻结 `content`/block。已验证不改变命中率、id 重放、restore、重试路径。
4. **修 perf 计量（m-3～m-6）**：
   - `wrapStream` 改为 `const out = restorer.processChunk(chunk); ...计时...; yield* out;`；
   - `maskMs` 与 `stringsScanned` 口径统一（要么都把 egress/boundaries 计入，要么都不计，并在 README 说明）；
   - `detectorPasses` / `screenSkips` 注释改为实际语义，或拆成 `stringsScanned` / `detectorInvocations` 两个字段。
5. **补测试（M-1）**：把 §3.1 的 7 个组合做成"token × 分隔符 × 顺序"全对偶用例，并加"输出不得残留 ≥16 字符高熵片段"断言；`smoke` 的 15 组之外再加一组"跨族相邻/重叠"。
6. **修 README/commit 文案**：删掉"融合与顺序执行的等价性由测试 15 的哨兵标注法锁定"、"测试 15 语料"等过度声明；`prepend:true` 的"最外层"应改为"尽最大努力靠外（后注册的 prepend 监听器会覆盖）"。
7. **可选**：`maskMessage` 的缓存条件加"内容也已冻结"校验（m-7），并把"仅深冻结消息可缓存"写进引擎注释/README。

---

## 六、未验证 / 局限（明确标注）

1. **未在运行中的 DSH GUI 进程内做端到端注入**：本会话权限为 workspace-write 且属沙箱审查，我通过 asar 源码静态核实了 `llm/stream` 的全部监听器与 `deepFreeze` 调用点，但**没有**在真实进程里插桩验证 `prepend` 的实际挂载顺序（§3.10）与缓存命中的实际分布。
2. **缓存污染的可达性未证实**：未找到就地修改出站消息的运行时/第一方 adapter 代码，但**未穷举**所有 adapter 实现与第三方插件；M-2 按"结构性风险 + 廉价修复"定级。
3. **性能数字**：§3.7 为本机同进程微基准（567KB / 300 消息），与 commit 声称的 800KB / 3.6ms→0.06ms 同量级但绝对值不可直接对比（机器、corpus 内容不同）；只用于"融合没有净收益"的方向性结论。
4. **Slack 真实 token 形态**：§3.1 的可达性讨论基于公开格式（`xoxb-<数字>-<数字>-<字母数字>`），未用真实凭据（全程合成）。
5. **未运行 Mimosa git-gate / 未审阅本 commit 之外的 egress.js 新逻辑**（egress 的 exempt 缓存不在我的写作用域与任务范围内，仅确认其 diff 不改动 engine 语义）。

---

## 附录 A：关键实验数字汇总

| 实验 | 语料/规模 | 结果 |
| --- | --- | --- |
| 融合 vs 顺序（隔离预筛） | 73,160（内置族）/ 18,671（exact+extra）/ 73,160（redact） | 少遮蔽 46 / 30 / 45；多遮蔽 2,232 / 707 / 2,569；完整 token 残留 0 |
| HEAD vs HEAD~1（端到端 maskText） | 49,333 | canonical 差异 2,460（内置）/ 2,862（exact+extra），全部可由融合解释；`noscreen` 变体逐字复现 |
| 预筛超集 | 3,014 | 漏命中 0，假阳性 13 |
| 跨族吞并穷举 | 10 族×9 族×32 分隔符×2 顺序 = 5,760 | 触发 70 例，去重 7 组合；剔除 1 字符误报后 6 组有效，最大 40/46 |
| memoization hits | 300 消息 × 220 请求 | hits 65,700，misses 300，stringsScanned 300（只有首轮扫全量） |
| 基准（567KB/300 消息） | 同进程 | v0.4.0 暖 1.713ms；v0.5.0 暖 0.016ms；修复候选 暖 0.014ms |
| perf 计数偏差 | 12 个针对性用例 | P1-P12 全部复现（见 §3.6 / m-3～m-6） |
| smoke | 18 + 14 组 | 全部通过（声明属实） |

## 附录 B：临时脚本清单（`/tmp/kgtest/`，会话结束即失效）

`ref-engine.mjs`（HEAD~1）、`new-engine.mjs`（HEAD）、`new-noscreen.mjs`、`new-seq.mjs`、`new-seqscreen.mjs`、`fuzz.mjs`（端到端差分）、`exp1-fused.mjs`/`exp1b-leak.mjs`/`exp1c-suffix.mjs`（融合隔离与泄露量化）、`exp3-cache.mjs`（memoization 攻击面）、`exp5-perf.mjs`（计数器）、`exp6-fix.mjs`（冻结修复验证）、`exp7-bench.mjs`/`exp9-seqscreen.mjs`（基准与修复候选等价性）、`exp8-controls.mjs`（restore/id/重试对照）、`corpus.mjs`/`common.mjs`（语料与脱敏辅助）。
