# `@zhuyeqi/dsh-plugin-orchestrator`

一个面向 DeepSeek Harness (`DSH 0.2.x`) 的**极简智能路由与健康控制面插件**。遵循“零重复造轮子”原则：**不注册自定义工具、不重复实现权限沙箱门禁、不注入冗余提示词**，只专注于 DSH 原生能力之外的核心增强：

1. **深度融合 DSH 原生 `/plan`**
   - 监听 DSH `planMode` 服务与 `plan/mode` 事件。
   - 进入 `/plan` 时自动确保主模型以强思考档位（默认 `auto-high` 或自定义 `plannerReasoningEffort`）规划；当用户在原生审批卡点击 **Approve** 离开 `/plan` 时，结合缓存经济学决定切换至 **Executor** 或留守主模降思考执行。
2. **确定性事件驱动思考档位（零启发式猜测，100% 可预测）**
   - 同模型调整 `reasoningEffort` 可保留服务端 KV Cache 前缀。
   - **仅绑定确定性事件**，不在对话中主观猜测降智：`/plan` 内固定强档 → 用户 Approve 且缓存守卫认为切模不划算时同模降思考执行（或切至 Execute 低思考档位）→ 工具首次报错原地升一档自愈 → 连续报错或达最大执行步数升级回强模。
3. **基于历史遥测的熔断器与自校准（Circuit Breaker & Self-Tuning）**
   - [health.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/health.js) 持久化统计各模型的滑窗失败率、EMA 延迟、真实缓存命中率与返工率。
   - 连续限流/超时自动打开熔断冷却，路由与降级链自动跳过病节点；冷却到期放行单探针探测，恢复即闭环；返工率过高的 Executor 会被 Cache Guard 自动识别并减少切模。
   - 在 DSH 0.2.x 上严格遵循 `llm-retry` 优先 → `agent.model.select()` + `agent.cancel({ kind: 'hook' }, { keepInbox: true })` + `agent.followup(...)` 跨 turn 切换备选链，绝不在 `agent/request` 内违约篡改冻结的选模。
4. **原生 Subagent 自动选模与能力防撞车**
   - 在 `agent/created` 阶段自动将只读探索类原生 Subagent 路由至 `Explorer`（默认 `off`），读写类路由至 `Executor`，并自动检查多模态图片与上下文窗口余量及熔断状态。

---

## 模块结构（纯 ESM、零构建）

| 文件 | 职责 |
|---|---|
| [index.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/index.js) | 插件入口与 15 项精简配置 schema，对接 DSH 0.2.x 生命周期与 `planMode` |
| [router.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/router.js) | 原生 `/plan` 联动、步级自适应思考、原生 Subagent 选模、熔断降级恢复 |
| [health.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/health.js) | 持久化模型健康账本、滑窗熔断器（`closed` / `open` / `half-open`）、返工率自校准 |
| [cache-guard.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/cache-guard.js) | 零配置自校准的 Prompt Cache 3 路切换评估器 |
| [state.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/state.js) | 会话相位状态机、Token/缓存命中账本、v1→v2 兼容序列化 |
| [persistence.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/persistence.js) | 原子写盘持久化（`$DSH_HOME/storages/dsh-plugin-orchestrator/state.json`） |
| [routes.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/routes.js) | `/orchestrator/*` 状态、锁模、清零统计与重置熔断 HTTP 接口 |
| [client.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/client.js) | 无内部依赖的 Dock 胶囊与原生 `--dsw-*` 设置页（含节点健康表） |

---

## 核心配置项（15 项精简平铺）

- **核心开关**：`enabled`、`adaptiveEffort`（默认 `true`）、`circuitBreaker`（默认 `true`）、`routeSubagents`（默认 `true`）
- **模型角色**：
  - `executorProvider` / `executorModel` / `executorReasoningEffort`（默认 `auto-low`）
  - `executorFallbacks`（支持 `provider/model` 或 `provider/model@effort`）
  - `explorerProvider` / `explorerModel` / `explorerReasoningEffort`（默认 `off`）
  - `plannerReasoningEffort`（留空沿用对话栏默认；原生 `/plan` 优先采用 `auto-high`）
- **安全网与覆盖**：`maxExecuteSteps`（默认 `10`）、`maxConsecutiveErrors`（默认 `2`）、`overrideExplicitSubagentModel`（默认 `false`）

`auto-*` 语义档位（`auto-max` / `auto-high` / `auto-balanced` / `auto-low`）会根据模型真实支持的思考级别自动映射，不推理的模型则自动忽略该参数。

---

## 本地测试

```bash
cd dsh-plugin-orchestrator
node test/run-tests.mjs
```
