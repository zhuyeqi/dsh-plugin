# `@zhuyeqi/dsh-plugin-orchestrator`

一个面向 DeepSeek Harness (`DSH 0.2.x`) 的**极简统一模型编排插件**，把三件事做深做透：

1. **确定性 `/plan` 联动（对齐 Claude Code `opusplan`）**
   - 进入原生 `/plan` 时确定性切换为 **Strong 模型**（显式配置的 Planner 或会话初始主模型，`auto-high`）深度规划；
   - 离开 `/plan`（Approve 批准执行及后续多轮追问微调）确定性保持在 **Executor 模型**，不自动重新进 `/plan` 也不无故跳回强模型破坏 KV Cache；
   - 以 DSH **已提交**的 `/plan` 状态为准：回合进行中排队的切换（pending）由宿主在下一步落盘后才触发切模，取消排队不会留下错误状态。

2. **可选的原生 Subagent 顾问协作（Amp `Oracle` 路线）**
   - 提供全局配置开关 `adviseEnabled` 与输入框工具行（`conversation.input.left`）的单会话一键开关（`● 顾问` / `○ 顾问`）；
   - **不注册自定义 `advise` 工具，不把超长历史灌入无工具 LLM 调用**：所有顾问求助均走宿主原生 `subagent` / `subagent_fork`，让强模型在独立上下文窗口中按需自主读文件、查日志并返回精炼方案；
   - 仅在执行期（非 `/plan`）、`subagent` 工具**确实支持显式选模**、Strong 路由被当前会话白名单放行、且 Strong 与 Executor 不完全相同时注入克制的协作提示词；任一条件不满足则整段不注入——否则派发出去的子代理只会继承 Executor 模型，"强模型顾问"名不副实；
   - 连续出现 2 次非人为工具报错（排除审批拒绝、沙箱策略、用户关闭/未回答提问与用户取消）时，通过 `tools/post-execute` 注入单次轻量 `<system-reminder>`，提醒暂停盲试并派发强模型 `subagent` 排查。

3. **原生 Subagent 三级选模引导（模型自主选择）**
   - 不依赖写死的 `agent_preset` 关键词匹配：开启 `routeSubagents` 时，通过系统提示词向主模型提供已配置的 **Explorer / Executor / Strong** 三档精确路由（含自动对齐后的思考档位），由主模型按子任务性质在调用 `subagent` 时自主传入 `provider` / `model` / `reasoning_effort`；未传参数时默认继承父代理当前模型。
   - **白名单以会话为准**：`@deepseek-ai/dsh-tool-subagent` 的授权是**会话级**的（建会话时写入 `subagent/model-selection-policy` 事件），插件从该事件读取真实放行列表并过滤提示词；**没有记录策略时等同"仅允许父路由"**（与宿主 `assertAllowedModelSelection` 的规则一致），因此不会引导模型调用必被宿主拒绝的路由。
   - **前提**：`subagent` 工具需在对应预设中启用且支持显式选模（Web / Desktop 的 `standard` / `ptc` 预设默认 `modelSelection: true`），并在 DSH 的「子代理模型选择」设置中放行对应模型；设置页会提示当前会话是否已记录放行列表。
   - 显式路由原样保留：`agent/created` 仅记录子代理实际选用的档位轨迹（Explorer / Executor / Strong / 显式 / 继承父模型），绝不覆盖调用方或模型选定的模型。

---

## 模块结构（7 个源码文件，纯 ESM、零构建）

| 文件 | 职责 |
|---|---|
| [index.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/index.js) | 插件入口、12 项平铺配置 schema、DSH 0.2.x 生命周期与 `planMode` 双向联动 |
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
