# `@zhuyeqi/dsh-orchestrator`

一个面向 DeepSeek Harness (`DSH 0.2.x / 0.3.x`) 的**极简统一模型编排插件**，把三件事做深做透：

1. **确定性 `/plan` 联动（对齐 Claude Code `opusplan`）**
   - 进入原生 `/plan` 时确定性切换为 **Strong 模型**（显式配置的 Planner 或会话初始主模型，`auto-high`）深度规划；
   - 离开 `/plan`（Approve 批准执行及后续多轮追问微调）确定性保持在 **Executor 模型**，不自动重新进 `/plan` 也不无故跳回强模型破坏 KV Cache；
   - 以 DSH **已提交**的 `/plan` 状态为准：回合进行中排队的切换（pending）由宿主在下一步落盘后才触发切模，取消排队不会留下错误状态。

2. **三通道顾问协作（`ask_advisor` 同步咨询 + 原生 Subagent + 缓存无损路线）**
   - 提供全局配置开关 `adviseEnabled` 与输入框工具行（`conversation.input.left`）的单会话一键开关（`● 顾问` / `○ 顾问`）；
   - **三通道分流（取证归 Executor/Explorer，拍板归 Strong）**：
     | 通道 | 适用场景 | 机制 |
     |---|---|---|
     | 0. 直接执行 | 琐碎改动、按已批准 `/plan` 推进 | Executor 直接处理，不升级 |
     | 1. `ask_advisor` 同步咨询 | 重大设计分歧、修复假设失效、证据矛盾或高风险交付前复核 | 少量缺失证据先自行补读（通常 1–3 个文件，并非硬上限）。顾问只读分析有限的对话转录；问题中应附上关键证据和已尝试的方案。超 `advisorConsultContextTokens`（默认 60K）自动截断早期工具输出 |
     | 2. 原生 `subagent` | 需要独立检索、大量阅读或运行命令收集新证据 | 独立上下文异步排查；注：Desktop 预设对 `subagent_fork` 关闭显式选模，因此 `ask_advisor` 承担原 fork 的「透视现场」定位，仅在前端放行 fork 选模时才回退 `subagent_fork` |
   - **缓存无损动态注入**：优先通过宿主 `systemPrompt.context({ required: true })`（runtime-context snapshot，仅在变化时追加到历史尾部）注入顾问与子代理选模指引，既在 `includeRuntimeContext: false` 部署下保持生效，又避免重写 node 0 击穿主模型 Prompt Cache；
   - **结构化只读顾问契约**：要求顾问区分事实和假设、主动寻找反证；证据不足时提出能区分不同解释的最小验证步骤。回复限 300 词以内，执行者以实测结果为准；
   - **修复轮次提醒**：同一用户回合内，相关前台验证在编辑后反复失败时，第 2 轮建议咨询顾问，第 4 轮提示停止盲目修改并尽快求助，第 8 轮最后一次提醒求助或报告具体阻塞。此后同一失败记录不再触发修复提醒，直到重置；普通工具报错和周期性审查仍按各自规则提醒。
     - 同一轮内，全量检查与其不同筛选条件（如 `pytest a.py` 和 `pytest a.py -k login`）合计最多提醒一次。同轮达到阈值的其他筛选检查不会在下一轮补发。不同验证组可分别提醒。
     - 未重新编辑的重跑不累计。读取、搜索和普通工具报错提醒不清除验证记录。验证通过会清除对应记录，全量通过也会清除其筛选记录；咨询成功、切换阶段或开启新用户回合会重置全部轮次。
     - **编辑判定**：具名编辑工具（`edit` / `write` / `apply_patch` / `str_replace_editor` 的写操作，`view` 除外）与文件写入类 shell 命令（`sed -i`、`perl -i`、`git apply|checkout|restore|stash` 等写工作区子命令、`cp` / `mv` / `rm` / `touch` / `tee` / 非 `/dev/null` 重定向与闭合 heredoc 写文件）均计入一轮编辑。**验证命令优先**：能被识别为验证命令的调用（含 `npm run build`、`go build` 等会产出构建物的任务）只记检查结果，不计为编辑，避免构建产物自己武装它要验证的那一轮。
     - 按工作目录、运行器、任务和模块区分验证。支持 Maven、Gradle 及 Wrapper，以及 Node.js、Python、Go、Rust、.NET 和 Make 的常见命令。识别简单环境变量前缀、`cd … &&`、包管理器目录参数、`npx` / `bunx` / `python -m` 前缀和尾部 `2>&1`；不推断管道、组合命令或后台任务的结果。
     - 同一目标加 `pytest -k`（含 `-k=x`、`-k"x"` 写法）、Maven `-Dtest=` 或 Gradle `--tests` 缩小范围后仍失败，可与此前未筛选的失败关联。通过仅清除精确匹配的记录，单测通过不会清除整组失败。
     - 沙箱拒绝与沙箱运行器自身失败（`sandbox.denied` / `sandbox.runnerFailed`）不计为验证失败：命令并未真正执行，不应据此建议更换思路。
     - **已知边界**：通过脚本或解释器写文件（如 `node fix.js`、`python gen.py`）无法静态判定，不计入编辑。
   - **振荡检测 + 可选步数检查点 + 故障静默降级**：除连续 2 次非人为工具报错外，额外捕获最近 6 次工具调用 ≥3 次失败的“改-测振荡”循环；`ask_advisor` 可用时提醒优先推荐同步咨询，不可用时回退 `subagent`；支持可选 `periodicReviewSteps`（默认 `0` 关闭）；顾问调用自身失败时注入降级提醒并停止本回合重复重试；
   - **角色分账与软预算护栏**：监听 `assistant/message` 与 `ask_advisor` 的 `usage` 按角色（`planner` / `executor` / `advisor` / `explorer`）汇总步数、Token 与缓存命中；支持可选 `advisorMaxCallsPerSession` 与 `advisorBudgetTokens` 软上限，超额后暂停自动提醒与同步咨询并在 Dock 精准提示原因。

3. **原生 Subagent 三级选模引导（模型自主选择）**
   - 不依赖写死的 `agent_preset` 关键词匹配：开启 `routeSubagents` 时，通过系统提示词向主模型提供已配置的 **Explorer / Executor / Strong** 三档精确路由（含自动对齐后的思考档位），由主模型按子任务性质在调用 `subagent` 时自主传入 `provider` / `model` / `reasoning_effort`；未传参数时默认继承父代理当前模型。
   - **白名单以会话为准**：`@deepseek-ai/dsh-tool-subagent` 的授权是**会话级**的（建会话时写入 `subagent/model-selection-policy` 事件），插件从该事件读取真实放行列表并过滤提示词；**没有记录策略时等同"仅允许父路由"**（与宿主 `assertAllowedModelSelection` 的规则一致），因此不会引导模型调用必被宿主拒绝的路由。
   - **前提**：`subagent` 工具需在对应预设中启用且支持显式选模（Web / Desktop 的 `standard` / `ptc` 预设默认 `modelSelection: true`），并在 DSH 的「子代理模型选择」设置中放行对应模型；设置页会提示当前会话是否已记录放行列表。
   - 显式路由原样保留：`agent/created` 仅记录子代理实际选用的档位轨迹（Explorer / Executor / Strong / 显式 / 继承父模型），绝不覆盖调用方或模型选定的模型。

---

## 模块结构（9 个源码文件，纯 ESM、零构建）

| 文件 | 职责 |
|---|---|
| [index.js](./index.js) | 插件入口、18 项平铺配置 schema、DSH 0.2.x / 0.3.x 生命周期（优先 `tools.include()` 按 Agent 门控并回退 `register()`、`sessionProjections.getProjections()` 并回退 `snapshot()`、预设隔离的 `planMode`）、`systemPrompt.context()` 注入、`ask_advisor` 工具注册、`assistant/message` 分账与 `planMode` 双向联动 |
| [router.js](./router.js) | 确定性 `/plan` 调度、Strong/Executor/Explorer 解析、容量守卫与三级 Subagent 路由 |
| [advise.js](./advise.js) | 三通道顾问分流提示词、修复轮次/连续报错/振荡提醒与可用性诊断 |
| [verification.js](./verification.js) | 前台验证命令规范化解析与缩圈失败关联（Node / Python / Java / Go / Rust / .NET / Make） |
| [consult.js](./consult.js) | `ask_advisor` 同步强模型咨询工具（对话转录、超长截断、流式收集与分账） |
| [state.js](./state.js) | 3 相位状态机（`idle` / `plan` / `execute`）、会话级顾问开关覆盖与 v1–v4 → v5 迁移 |
| [persistence.js](./persistence.js) | 原子写盘持久化（`$DSH_HOME/storages/dsh-orchestrator/state.json`） |
| [routes.js](./routes.js) | `/orchestrator/*` 状态查询、会话顾问开关、双向 `/plan` 切换与锁模 HTTP 接口 |
| [client.js](./client.js) | 无内部依赖的紧凑工具行胶囊（`conversation.input.left`：原生 `/plan` 切换、顾问开关、锁模，生效模型经 tooltip 展示）与原生 `--dsw-*` 设置页 |

---

## 本地测试

```bash
cd dsh-orchestrator
pnpm install --no-frozen-lockfile   # 安装 @deepseek-ai/dsh-session 以运行真实 SessionStore 集成测试
node test/run-tests.mjs
```
