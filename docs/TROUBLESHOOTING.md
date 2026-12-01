# 故障排查指南

DeepSeek Harness（DSH）插件安装、加载与调试的通用排查指南。[返回 README](../README.md)

## 排查思路（四层定位法）

DSH 插件出问题时，建议按以下四个层级由浅入深定位根因，再对症处理：

1. **解析层**：profile 的 `node_modules` 中是否存在目标包、版本或软链指向是否最新。
2. **组合层**：`cordis.patch.yml` 的 entry 树是否正确叠出。
3. **加载层**：运行时 fiber 是否处于 `PENDING` 或 `FAILED` 状态。
4. **缓存层**：代码修改后是否受模块缓存或构建产物影响而未生效。

排查前，推荐先执行以下命令直接检查前两层状态：

```bash
dsh --profile web --dump-config
```

## 常见问题速查表

| 症状 | 根因 | 修复 |
|---|---|---|
| 启动报 `Cannot find package '<旧包名>'` | profile `node_modules` 里残留改名或重打包前的旧快照，其 `cordis.patch.yml` 仍按旧包名插入 loader entry | 删除 `node_modules/<scope>/` 后在 profile 目录重跑 `pnpm install`；长期根治请改用 `link:` 目录安装 |
| 改了代码重启也无效，或必须重装才能生效 | 安装时使用了 `file:` 方式（生成构建产物拷贝快照，不跟随源码） | 改用目录形式安装以生成 `link:` 软链：`dsh plugin --profile web add <目录>` |
| 启动时报 bundle 解析失败（`cannot resolve` 一类错误） | bundle 声明了 `link:` 但对应目录不存在，或声明后尚未执行 install | 先确保目录存在（含 `package.json` 与 `dsh.bundle` 声明）再执行 `add`，或补跑 `pnpm install` |
| 插件装了但“什么都没发生” | fiber 停留在 `PENDING` 状态：`inject` 声明依赖的服务无人提供 | 枚举 `ctx.registry` 检查 fiber 状态，补齐服务提供方或移除不需要的 `inject` |
| 代码改动只有部分生效（配置热了、代码没热） | web 端热重载仅覆盖配置层（`cordis.patch.yml` 重组），代码加载受 ESM 模块缓存限制 | 属于已知限制：热加载新装插件走 profile `cordis.patch.yml` 的 `insert`，修改已有插件代码后需重启 `dsh web` |

## `link:` 与 `file:` 安装方式说明 & 避免重复配置

- **本地开发优先使用目录安装（`link:`）**：执行 `dsh plugin --profile web add ./<插件目录>` 会在 profile 的 `node_modules` 中建立 `link:` 软链直指源码目录。修改源码并重新打包（如需要）后无需重装，直接重启即可生效。
- **避免使用 `file:` 快照**：`file:` 会将当前产物打包拷贝进 profile，不跟随本地仓库后续变更，容易导致运行旧版本。
- **不要重复抄写 `cordis.patch.yml`**：本仓库插件的 `package.json` 已通过 `dsh.bundle.patch` 声明各自的配置补丁；安装时 bundle 层会自动注入对应的 entry，请勿手动将插件的 `cordis.patch.yml` 内容再次复制到 profile 的 `cordis.patch.yml` 中，以免产生重复 `id` 冲突。

## 新增 / 调试插件的最小闭环

开发新插件或本地验证改动时，可按以下最小闭环推进：

1. **准备目录与产物**：新建或修改插件目录（含 `package.json` 与 `dsh.bundle` 声明）；需要构建的插件先执行 `pnpm install && pnpm run bundle`。
2. **链接到 profile**：执行 `dsh plugin --profile web add <目录>`。
3. **配置体检**：执行 `dsh --profile web --dump-config`，确认目标插件 entry 已出现在输出中。
4. **重启生效**：重启 `dsh web` 验证实际运行效果。

## 各插件专项排查与验证入口

不同插件的运行机制、测试脚本与已知边界各有差异，专项问题请参考对应插件文档：

- **[dsh-plugin-orchestrator](../dsh-plugin-orchestrator/README.md)**：提供 `node test/run-tests.mjs`（12 组单元、持久化、硬只读门禁、Worker 池与集成测试）及 `GET /orchestrator/health`、`GET /orchestrator/status` 诊断端点；若启用后未切模，优先查看 `/orchestrator/status` 中的最近路由 trace（常见原因为未配 Executor、图像/窗口能力拦截或 Prompt Cache 守卫判定切模不划算）。
- **[dsh-plugin-key-guard](../dsh-plugin-key-guard/README.md)**：提供 `node smoke.mjs` 与 `node smoke-egress.mjs` 两组验证脚本；文档内含 `llm/stream` 重入机制、`egress`/翻译/工具 URL 守卫以及已知残余风险与边界说明。
- **[dsh-plugin-llm-mmsp](../dsh-plugin-llm-mmsp/README.md)**：提供 `node test/run-tests.mjs` 单元测试；文档内含 MMSP 0.5.9+ 工具参数（JSON 文本）、工具 ID 重映射、错误码分类与 `stop` 序列等已知边界说明。
- **[dsh-plugin-quote-cn](../dsh-plugin-quote-cn/README.md)**：可通过 `pnpm run bundle` 校验产物完整性（`lib/client.js` 需以 `window.__ModuleLoader__.load` 开头）及 `GET /quote-cn/health` 健康检查；文档内含腾讯 → 东财 → 新浪免费数据源降级链及行情延时说明。
- **[dsh-plugin-water-reminder](../dsh-plugin-water-reminder/README.md)**：纯客户端与轻宿主插件，如卸载后需清理本地残留状态，可手动清除浏览器 `localStorage` 中的 `water-reminder.v1` 键。
