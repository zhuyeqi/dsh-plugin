# `@zhuyeqi/dsh-plugin-orchestrator`

一个面向 DeepSeek Harness (`DSH 0.2.x`) 的**极简确定性模型编排与健康控制面插件**。遵循「零重复造轮子、100% 可预测」原则：不注册自定义工具、不重复权限沙箱门禁、不使用黑盒切换公式，也不重复 `dsh-context` 的 Token 统计。

1. **双向联动 DSH 原生「计划」模式（`/plan`）**
   - 监听 DSH `planMode` 服务与 `plan/mode` 事件；同时 Dock 栏上的状态胶囊支持**点击一键进入/退出**原生计划模式，与输入框上的「计划」按钮实时双向同步。
   - 进入 `/plan` 自动确保主模型以强思考档位（`plannerReasoningEffort || 'auto-high'`）规划；在原生审批卡点击 **Approve** 离开 `/plan` 时，**确定性切换**为你配置的 **Executor 模型与思考档位**。
2. **确定性报错升档自愈**
   - 同模型调整 `reasoningEffort` 可保留服务端 KV Cache。
   - 不在正常对话步里启发式猜降智：仅在 `/plan` 强档 ↔ Execute 设定档位切换，遇到工具首次报错原地升 1 档思考自愈，连续报错或达 `maxExecuteSteps` 升级回主强模型。
3. **基于历史遥测的熔断器与降级恢复**
   - [health.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/health.js) 持久化记录各模型的失败滑窗、EMA 延迟、真实缓存命中率与返工率。
   - 连续限流/超时自动打开熔断冷却，路由与备选链自动跳过病节点，冷却到期放行单探针探测；遵循 `llm-retry` 优先 → `agent.model.select()` + `cancel({ kind: 'hook' }, { keepInbox: true })` + `followup(...)` 跨 turn 切换。
4. **原生 Subagent 自动选模与能力防撞车**
   - `agent/created` 阶段自动将只读探索类原生 Subagent 路由至 `Explorer`（默认 `off`），读写类路由至 `Executor`，自动校验图片模态、上下文窗口余量与熔断状态。

---

## 模块结构（7 个文件，纯 ESM、零构建）

| 文件 | 职责 |
|---|---|
| [index.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/index.js) | 插件入口、15 项平铺配置 schema、DSH 0.2.x 生命周期与 `planMode` 双向联动 |
| [router.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/router.js) | 原生 `/plan` 确定性切换、报错升档自愈、原生 Subagent 选模与熔断降级 |
| [health.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/health.js) | 持久化模型健康账本与三态熔断器（`closed` / `open` / `half-open`） |
| [state.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/state.js) | 4 相位会话状态机（`idle` / `plan` / `execute` / `escalated`）、决策轨迹与 v1/v2→v3 迁移 |
| [persistence.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/persistence.js) | 原子写盘持久化（`$DSH_HOME/storages/dsh-plugin-orchestrator/state.json`） |
| [routes.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/routes.js) | `/orchestrator/*` 状态、双向 `/plan` 切换、锁模与重置熔断 HTTP 接口 |
| [client.js](file:///Users/kk/Projects/deepseek-harness-plugin/dsh-plugin-orchestrator/client.js) | 无内部依赖的单行可点 Dock 胶囊与原生 `--dsw-*` 设置页 |

---

## 本地测试

```bash
cd dsh-plugin-orchestrator
node test/run-tests.mjs
```
