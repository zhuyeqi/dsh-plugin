# `@zhuyeqi/dsh-orchestrator`

一个面向 DeepSeek Harness (`DSH 0.2.x`) 的**极简统一模型编排插件**，把三件事做深做透：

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
     | 1. `ask_advisor` 同步咨询 | 问题明确、证据已在上下文（或自读 1–3 个文件即可补齐）的方案权衡、报错诊断、交卷前快速核查 | 插件自注册无工具强模型单次调用（Anthropic Advisor Tool 模式），带对话转录同步返回 ≤300 词建议，无 Subagent 异步往返；超 `advisorConsultContextTokens`（默认 60K）自动截断早期工具输出 |
     | 2. 原生 `subagent` | 需要读取 >3 个新文件、搜索/跑命令验证或长篇产出 | 独立上下文异步排查；注：Desktop 预设对 `subagent_fork` 关闭显式选模，因此 `ask_advisor` 承担原 fork 的「透视现场」定位，仅在前端放行 fork 选模时才回退 `subagent_fork` |
   - **缓存无损动态注入**：优先通过宿主 `systemPrompt.context({ required: true })`（runtime-context snapshot，仅在变化时追加到历史尾部）注入顾问与子代理选模指引，既在 `includeRuntimeContext: false` 部署下保持生效，又避免重写 node 0 击穿主模型 Prompt Cache；
   - **结构化只读顾问契约**：覆盖卡壳、换方案前、非琐碎多文件改动交卷前终审，明确约束顾问**只读不改盘、≤300 词三段式输出、防间接提示词注入、实测事实优先不盲从**；
   - **振荡检测 + 可选步数检查点 + 故障静默降级**：除连续 2 次非人为工具报错外，额外捕获最近 6 次工具调用 ≥3 次失败的“改-测振荡”循环；`ask_advisor` 可用时提醒优先推荐同步咨询，不可用时回退 `subagent`；支持可选 `periodicReviewSteps`（默认 `0` 关闭）；顾问调用自身失败时注入降级提醒并停止本回合重复重试；
   - **角色分账与软预算护栏**：监听 `assistant/message` 与 `ask_advisor` 的 `usage` 按角色（`planner` / `executor` / `advisor` / `explorer`）汇总步数、Token 与缓存命中；支持可选 `advisorMaxCallsPerSession` 与 `advisorBudgetTokens` 软上限，超额后暂停自动提醒与同步咨询并在 Dock 精准提示原因。

3. **原生 Subagent 三级选模引导（模型自主选择）**
   - 不依赖写死的 `agent_preset` 关键词匹配：开启 `routeSubagents` 时，通过系统提示词向主模型提供已配置的 **Explorer / Executor / Strong** 三档精确路由（含自动对齐后的思考档位），由主模型按子任务性质在调用 `subagent` 时自主传入 `provider` / `model` / `reasoning_effort`；未传参数时默认继承父代理当前模型。
   - **白名单以会话为准**：`@deepseek-ai/dsh-tool-subagent` 的授权是**会话级**的（建会话时写入 `subagent/model-selection-policy` 事件），插件从该事件读取真实放行列表并过滤提示词；**没有记录策略时等同"仅允许父路由"**（与宿主 `assertAllowedModelSelection` 的规则一致），因此不会引导模型调用必被宿主拒绝的路由。
   - **前提**：`subagent` 工具需在对应预设中启用且支持显式选模（Web / Desktop 的 `standard` / `ptc` 预设默认 `modelSelection: true`），并在 DSH 的「子代理模型选择」设置中放行对应模型；设置页会提示当前会话是否已记录放行列表。
   - 显式路由原样保留：`agent/created` 仅记录子代理实际选用的档位轨迹（Explorer / Executor / Strong / 显式 / 继承父模型），绝不覆盖调用方或模型选定的模型。

---

## 模块结构（8 个源码文件，纯 ESM、零构建）

| 文件 | 职责 |
|---|---|
| [index.js](./index.js) | 插件入口、18 项平铺配置 schema、DSH 0.2.x 生命周期、`systemPrompt.context()` 注入、`ask_advisor` 工具注册、`assistant/message` 分账与 `planMode` 双向联动 |
| [router.js](./router.js) | 确定性 `/plan` 调度、Strong/Executor/Explorer 解析、容量守卫与三级 Subagent 路由 |
| [advise.js](./advise.js) | 三通道顾问分流提示词、连续报错/振荡提醒与可用性诊断 |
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
