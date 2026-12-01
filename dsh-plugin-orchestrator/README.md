# @zhuyeqi/dsh-plugin-orchestrator

DeepSeek Harness（DSH 0.2.x）多模型智能编排插件：严格遵循 DSH 0.2.x `agent.model.select()` 前置选模契约，实现**主会话 Plan → Execute 双阶段切模**与**原生 Subagent 自动选模**，结合 **Prompt Cache 成本精算守卫**、**思考档位能力自适应**与**四层入口分流**，在不损失主模型规划与决策质量的前提下最大化节省高价模型 token。

## 核心能力

1. **Plan → Execute 双阶段切模（主会话省 token）**
   - **Planner（强模型）**：直接复用当前会话选定的主模型，负责理解需求、做只读分析与规划方案；纯问答直接答，不需要盲目切模。
   - **Executor（快/低价模型）**：Planner 确定方案后调用 `orchestrator_handoff_to_executor` 交接，后续多步文件读写、构建、跑测循环自动运行在 Executor 与低思考档位上。
2. **原生 Subagent 自动路由（不造重复轮子）**
   - 直接识别 `origin === 'subagent'`，将只读/探索类子代理（如 `research`、`explore`、`review`）自动路由到轻量 **Explorer** 模型（未配置时回退 Executor），读写类子代理路由到 **Executor**。
   - 若调用方已显式为某子代理指定了不同模型（且未开启覆盖），则保留调用方选择。
3. **四层 Fail-to-Planner 入口分流（`triage.js`）**
   - 不再对每条新用户消息无脑切回强模型，也不靠简单的字数/黑名单冒险：
     - **硬前提门禁**：仅当上一轮在 Execute 正常结束、Executor 缓存仍在 TTL 内、且新消息为无图/无代码块/无报错堆栈的单行短文本时才进入判断；
     - **一票否决词表**：命中否定/纠错/新需求/架构词（如「不对」「改成微服务」「顺便加个登录」）或问句立即回 Plan；
     - **严格正向白名单**：只有「继续」「再跑下测试」「把刚才那个变量改名成 foo」等无歧义延续指令留在 Executor 热缓存，其余灰区一律安全回 Plan（可选开启 `llm-assist` 灰区小模型判别）。
4. **Prompt Cache & 切模成本守卫（`cache-guard.js`）**
   - 实时消费 DSH `session/event` 的真实 `usage`（含 `cacheReadTokens`），自动探测中转站/Provider 是否真有缓存支持（连续多次 `cachedTokens === 0` 时自动取消保护不存在的缓存）。
   - 每次切模前比较三路预期成本：**留在 Planner**、**同模型降思考档位保缓存**、**切到 Executor（计入冷启动税 + 增量回读税 + Planner TTL 过期惩罚 + `requireReview` 终审税）**，净省超过门槛（默认 15%）才跨模型切换。
5. **Plan 阶段工具门禁（`plan-gate.js`）**
   - 默认启用 `planWritePolicy: 'strict'`（Fail-Closed 严格只读白名单门禁）：仅放行显式白名单内的只读工具与无副作用命令（支持 `planAllowedTools` 扩展放行）。
   - 如在纯审查/诊断场景中需要放行只读内联探测脚本（如只读 `node -e` / `python -c`、`"$DSH_NODE_EXECUTABLE"` 探测、`jq`、`gh pr view` 等），可在设置页显式切换为 `guarded`；`guarded` 仅定位为**防误操作护栏（非安全边界）**，拦截文件写/改/删、写操作 HTTP/SQL/MCP、包管理器脚本运行、文件重定向、多 `-exec` 逃逸与写盘脚本等，但默认仍推荐保持 `strict`。
   - 此外，即使主会话设为 `guarded` 或 `soft`，只读 Worker（`readOnly: true`）仍强制使用 `strict` 白名单门禁。
6. **显式 Worker 派发、复用与生命周期管理（`workers.js`）**
   - **`orchestrator_dispatch_workers`**：支持单任务或批量并行任务，按任务指定 `model`（`provider/model@effort`）或 `role`，通过 `maxConcurrency`（默认 3）限制并发，支持 `readOnly` 只读隔离及 `workerId` + `keepAlive: true` 复用已读过代码的热上下文 Worker。
   - **`orchestrator_manage_workers`**：支持 `list` / `cancel` / `dispose` / `dispose_all`，配合空闲 TTL（默认 10 分钟）与最大委派深度（默认 2）防泄漏与防递归。
7. **多级安全网与可观测性**
   - 主动求助（`orchestrator_escalate_to_planner`）、连续 2 次工具失败自动升级、10 步检查点复盘（同时覆盖 Cache Guard 留在 Planner 时的 Burst 写权限步数预算）、`requireReview` 终审；
   - **DSH 0.2.x 降级备选恢复**：`agent/request-error` 会先让内置 `llm-retry` 对当前模型完成同模重试；若仍失败，通过 `agent.model.select()` 切换 `executorFallbacks`（或耗尽后升级回 Planner），并以合规 `AgentCancelCause` 中止当前受损 turn 并派发合成 `followup` 拉起下一轮恢复执行（绕开 DSH 单步内 `{ kind: 'retry' }` 复用冻结 `selection` 的限制）。
   - 输入框下方状态条实时展示阶段、生效模型与节省统计并支持一键锁模；设置页全字段免重启热更新。

## 安装

```bash
dsh plugin --profile web add github:zhuyeqi/dsh-plugin/dsh-plugin-orchestrator
# 或本地目录安装（生成 link: 软链，推荐开发调试）
dsh plugin --profile web add ./dsh-plugin-orchestrator
```

安装完成后检查配置并重启应用：

```bash
dsh --profile web --dump-config
```

> 启用后若未配置 `executorProvider` / `executorModel`，或当前会话主模型本身等于 Executor，插件会自动旁路，不影响正常使用。

## 配置说明

在 **设置 → 模型编排** 中可直接编辑（全部 `volatile`，保存后免重启生效）：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `profile` | `balanced` | 预设档位：`balanced`（均衡）、`economy`（极致省钱 + Plan 严格禁写）、`quality`（每轮必回强模）、`custom`（完全自定义） |
| `executorProvider` / `executorModel` | `''` | Execute 阶段与写操作 Subagent 的目标模型 |
| `executorReasoningEffort` | `low` | Executor 思考档位 |
| `executorFallbacks` | `[]` | 降级备选列表，每行 `provider/model` 或 `provider/model@effort` |
| `explorerProvider` / `explorerModel` | `''` | 只读/探索类 Subagent 与 Explorer Worker 目标模型（留空回退 Executor），思考档位默认 `off` |
| `plannerReasoningEffort` | `''` | Planner 思考档位：留空默认沿用对话栏当前模型自选；支持 `auto-max` / `auto-high` / `auto-balanced` / `auto-low` / `off` 按各模型能力自动映射 |
| `triageMode` | `rules` | `rules`（严格白名单）/ `llm-assist`（规则+灰区小模型）/ `always-plan` |
| `planWritePolicy` | `strict` | `strict`（默认推荐：严格只读白名单安全门禁）/ `guarded`（仅防误操作，非安全边界）/ `soft`（仅提示引导） |
| `planAllowedTools` | `[]` | Plan 阶段与只读 Worker 额外允许的只读工具名列表 |
| `workerMaxConcurrency` / `workerIdleTtlMs` / `maxDelegationDepth` | `3` / `600000` / `2` | 显式 Worker 池最大并行度、空闲自动回收时长与最大委派深度 |
| `maxExecuteSteps` / `maxConsecutiveErrors` | `10` / `2` | 单轮执行步数检查点与连续报错快速升级阈值 |
| `cacheReadDiscount` / `cacheTtlMs` / `minSwitchSavingsRatio` | `0.1` / `300000` / `0.18` | Prompt Cache 成本模型参数（Anthropic 族自动采用 `1.25×` 缓存写与 `5×` 输出倍率） |
| `costRatioPlanner` / `costRatioExecutor` / `costRatioExplorer` | `10` / `1` / `0.5` | 三角色相对单价权重（用于成本守卫与节省估算） |

## 状态持久化与重启恢复

插件会将关键运行状态以原子写（`0600` 权限临时文件 + `rename`）持久化到：

```text
~/.dsh/storages/dsh-plugin-orchestrator/state.json   # 支持 $DSH_HOME 与 $DSH_ORCHESTRATOR_STATE_FILE 覆盖
```

- **会话恢复**：主会话的 `phase`（`plan` / `execute` / `plan-review`）、锁定状态、`planSummary` / `verifyNote` / `requireReview`、`executeSteps` 与会话级 `modelCache` 会在重启后自动恢复（仅清理临时子代理，主会话保留最近 100 条 / 7 天内记录）。
- **跨重启账本与缓存学习**：累计节省统计、最近 25 条路由 trace 以及跨会话的 Provider 缓存支持度观察样本（`observedCacheSupport`、输出/增量 EMA）会在 `session/flush` 与进程退出时同步落盘，重启后无需重新学习。

## 测试与验证

```bash
cd dsh-plugin-orchestrator
pnpm install --offline   # 安装 @deepseek-ai/schemastery
node test/run-tests.mjs  # 运行 13 组单元、持久化、硬门禁、Worker 池与 DSH 0.2.x 严格前置选模集成测试
```

HTTP 控制与诊断端点：

- `GET /orchestrator/health`：健康检查
- `GET /orchestrator/status?sessionId=<id>`：查看当前会话状态、节省统计、可用模型与最近路由 trace

## 已知边界

- Token 节省百分比按用户配置的 `costRatioPlanner` / `costRatioExecutor` / `costRatioExplorer` 权重与实测 `usage` 估算，未内置各服务商实时账单汇率。
- Plan 阶段与只读 Worker 的工具门禁已挂载到 DSH 单调不可覆盖的 `ctx.tools.guard()`，并针对常见 Shell 逃逸（`awk system()`、`sort -o`、`git -c alias.*=!`、`git diff --output`、`env`/`xargs`/`timeout` 包装命令、文件重定向与写盘脚本）做了词法审计；但 Shell 词法审计属于防误操作护栏，对于不可信代码隔离仍应配合 DSH 自身的只读沙箱 / 权限预设。
