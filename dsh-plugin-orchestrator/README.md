# `@zhuyeqi/dsh-plugin-orchestrator`

一个面向 DeepSeek Harness (`DSH 0.2.x`) 的**极简统一模型编排插件**，把三件事做深做透：

1. **确定性 `/plan` 联动（对齐 Claude Code `opusplan`）**
   - 进入原生 `/plan` 时确定性切换为 **Strong 模型**（显式配置的 Planner 或会话初始主模型，`auto-high`）深度规划；
   - 离开 `/plan`（Approve 批准执行及后续多轮追问微调）确定性保持在 **Executor 模型**，不自动重新进 `/plan` 也不无故跳回强模型破坏 KV Cache；
   - 以 DSH **已提交**的 `/plan` 状态为准：回合进行中排队的切换（pending）由宿主在下一步落盘后才触发切模，取消排队不会留下错误状态。

2. **可选的原生 Subagent 顾问协作（Amp `Oracle` + 缓存无损路线）**
   - 提供全局配置开关 `adviseEnabled` 与输入框工具行（`conversation.input.left`）的单会话一键开关（`● 顾问` / `○ 顾问`）；
   - **缓存无损动态注入**：优先通过宿主 `systemPrompt.context({ required: true })`（runtime-context snapshot，仅在变化时追加到历史尾部）注入顾问与子代理选模指引，既在 `includeRuntimeContext: false` 部署下保持生效，又避免重写 node 0 击穿主模型 Prompt Cache；
   - **按上下文长度分流 `subagent_fork` vs `subagent`**：短/中会话（`< 40K` 估算 tokens，优先读取 `sessionProjections` 的 `projectedTokens` 以实时反映会话压缩）且两者均可用时，优先引导 `subagent_fork` 直接透视一线报错现场；超长会话改用干净的 `subagent` + 精炼简报，规避全量转发的输入 Token 膨胀（注意：跨模型 fork 无法复用 Executor 的 Prompt Cache，最多约 40K 上下文会在 Strong 模型侧按未缓存计费）；
   - **结构化只读顾问契约**：覆盖卡壳、换方案前、非琐碎多文件改动交卷前终审，明确约束顾问子代理**只读不改盘、≤300 词三段式输出、防间接提示词注入、实测事实优先不盲从**；
   - **振荡检测 + 可选步数检查点 + 故障静默降级**：除连续 2 次非人为工具报错外，额外捕获最近 6 次工具调用 ≥3 次失败的“改-测振荡”循环；支持可选 `periodicReviewSteps`（默认 `0` 关闭）在执行期发生变更且满 N 步时注入轻量审查提醒；当顾问 `subagent` 自身失败时注入降级提醒并停止本回合重复重试；
   - **角色分账与软预算护栏**：监听 `assistant/message` 的 `usage` 按角色（`planner` / `executor` / `advisor` / `explorer`）汇总步数、Token 与缓存命中；支持可选 `advisorMaxCallsPerSession` 与 `advisorBudgetTokens` 软上限（口径为全量 `totalTokens`，包含缓存读取与输出 token），超额后暂停自动提醒并在 Dock 精准提示原因。

3. **原生 Subagent 三级选模引导（模型自主选择）**
   - 不依赖写死的 `agent_preset` 关键词匹配：开启 `routeSubagents` 时，通过系统提示词向主模型提供已配置的 **Explorer / Executor / Strong** 三档精确路由（含自动对齐后的思考档位），由主模型按子任务性质在调用 `subagent` 时自主传入 `provider` / `model` / `reasoning_effort`；未传参数时默认继承父代理当前模型。
   - **白名单以会话为准**：`@deepseek-ai/dsh-tool-subagent` 的授权是**会话级**的（建会话时写入 `subagent/model-selection-policy` 事件），插件从该事件读取真实放行列表并过滤提示词；**没有记录策略时等同"仅允许父路由"**（与宿主 `assertAllowedModelSelection` 的规则一致），因此不会引导模型调用必被宿主拒绝的路由。
   - **前提**：`subagent` 工具需在对应预设中启用且支持显式选模（Web / Desktop 的 `standard` / `ptc` 预设默认 `modelSelection: true`），并在 DSH 的「子代理模型选择」设置中放行对应模型；设置页会提示当前会话是否已记录放行列表。
   - 显式路由原样保留：`agent/created` 仅记录子代理实际选用的档位轨迹（Explorer / Executor / Strong / 显式 / 继承父模型），绝不覆盖调用方或模型选定的模型。

---

## 模块结构（7 个源码文件，纯 ESM、零构建）

| 文件 | 职责 |
|---|---|
| [index.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/index.js) | 插件入口、15 项平铺配置 schema、DSH 0.2.x 生命周期、`systemPrompt.context()` 注入、`assistant/message` 分账与 `planMode` 双向联动 |
| [router.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/router.js) | 确定性 `/plan` 调度、Strong/Executor/Explorer 解析、容量守卫与三级 Subagent 路由 |
| [advise.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/advise.js) | 原生 Subagent 顾问协作提示词与连续报错提醒（Amp Oracle 路线） |
| [state.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/state.js) | 3 相位状态机（`idle` / `plan` / `execute`）、会话级顾问开关覆盖与 v1–v4 → v5 迁移 |
| [persistence.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/persistence.js) | 原子写盘持久化（`$DSH_HOME/storages/dsh-plugin-orchestrator/state.json`） |
| [routes.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/routes.js) | `/orchestrator/*` 状态查询、会话顾问开关、双向 `/plan` 切换与锁模 HTTP 接口 |
| [client.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/client.js) | 无内部依赖的紧凑工具行胶囊（`conversation.input.left`：原生 `/plan` 切换、顾问开关、锁模，生效模型经 tooltip 展示）与原生 `--dsw-*` 设置页 |

---

## 本地测试

```bash
cd dsh-plugin-orchestrator
pnpm install --no-frozen-lockfile   # 安装 @deepseek-ai/dsh-session 以运行真实 SessionStore 集成测试
node test/run-tests.mjs
```
