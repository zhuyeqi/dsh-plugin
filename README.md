# dsh-plugin

DeepSeek Harness（DSH）社区插件集合，包含多模型智能编排、密钥出站安全守卫、原生 MMSP 协议适配器、A 股行情与日常喝水提醒等独立插件包，支持按需单个安装。

## 插件列表

| 插件 | 包名 | 版本 | 简介 | 文档 |
|---|---|---|---|---|
| `dsh-plugin-orchestrator` | `@zhuyeqi/dsh-plugin-orchestrator` | `0.3.2` | 多模型编排：原生 `/plan` 联动 Strong/Executor 切模 + 强模型子代理顾问升级 + 三级 Subagent 选模引导 | [README](./dsh-plugin-orchestrator/README.md) |
| `dsh-plugin-key-guard` | `@zhuyeqi/dsh-plugin-key-guard` | `0.5.1` | 密钥安全守卫：出站自动脱敏、入站本地还原，真实 Key 不出本机 | [README](./dsh-plugin-key-guard/README.md) |
| `dsh-plugin-llm-mmsp` | `@zhuyeqi/dsh-plugin-llm-mmsp` | `0.1.0` | 原生 MMSP LLM 适配器：直连 MMSP 服务端，无需本地桥接代理 | [README](./dsh-plugin-llm-mmsp/README.md) |
| `dsh-plugin-quote-cn` | `@zhuyeqi/dsh-plugin-quote-cn` | `0.2.0` | A 股行情：设置页自选/指数/分时/K 线 + 模型行情工具 | [README](./dsh-plugin-quote-cn/README.md) |
| `dsh-plugin-water-reminder` | `@zhuyeqi/dsh-plugin-water-reminder` | `1.0.4` | 喝水提醒：输入框下方 dock 行饮水胶囊与定时浮层提醒 | [README](./dsh-plugin-water-reminder/README.md) |

## 快速开始

### 从 GitHub 安装

构建类插件已在仓库内包含预构建的 `lib/` 产物，可直接通过 GitHub 安装：

```bash
dsh plugin --profile web add github:zhuyeqi/dsh-plugin/<插件目录>
# 例如：
dsh plugin --profile web add github:zhuyeqi/dsh-plugin/dsh-plugin-key-guard
```

### 本地目录安装

推荐用于本地修改与调试。目录形式安装会生成 `link:` 软链直指本仓库（请勿使用 `file:` 方式安装快照）：

```bash
git clone https://github.com/zhuyeqi/dsh-plugin.git
cd dsh-plugin
dsh plugin --profile web add ./<插件目录>
```

### 验证与生效

```bash
dsh --profile web --dump-config
```

确认目标插件已出现在输出配置中后，重启 `dsh web` 即可生效。

### 卸载

```bash
dsh plugin --profile web remove @zhuyeqi/<插件目录名>
```

## 插件详情

### dsh-plugin-orchestrator

多模型编排插件：以 DSH 原生 `/plan` 为唯一真实来源，实现 **`/plan` 内 Strong、`/plan` 外 Executor** 的确定性切模，并让执行期的 Executor 在真正卡住时派发强模型原生 Subagent 求助，在不牺牲决策质量的前提下尽可能节省高价模型 token。

- **确定性 `/plan` 联动**：进入 `/plan` 切 Strong 深度规划，批准或退出后确定性停在 Executor；以宿主已提交的 `plan/mode` 为准，回合中排队的切换不会留下错误状态。
- **强模型顾问升级（Amp Oracle 路线）**：不注册自定义求助工具，全部走原生 `subagent`；仅在执行期、Strong 与 Executor 不同、且会话白名单放行该路由时注入克制提示词，连续 2 次非人为工具报错时追加一次 `<system-reminder>` 提醒。
- **三级 Subagent 选模引导**：向主模型提供 Explorer / Executor / Strong 三档精确路由（含对齐后的思考档位），由模型按子任务自主选择；严格按会话级 `subagent/model-selection-policy` 白名单过滤，无策略时不注入任何跨模型引导。
- **可观测与热更新**：输入框工具行的紧凑胶囊实时展示阶段与顾问开关（生效模型经 tooltip 查看），支持一键切换原生 `/plan` 与会话锁模；设置页全字段免重启热更新，并提示当前会话是否已记录白名单。

安装：

```bash
dsh plugin --profile web add github:zhuyeqi/dsh-plugin/dsh-plugin-orchestrator
```

详见 [dsh-plugin-orchestrator/README.md](./dsh-plugin-orchestrator/README.md)。

### dsh-plugin-key-guard

密钥安全插件：挂在 Host 的 `llm/stream` waterfall 上包裹本进程内每一次模型调用（含子代理、压缩、标题生成与重试），出站自动脱敏、入站本地还原，真实密钥永远不会离开本机。

- **出站脱敏与入站还原**：将请求中的 AI/大模型 API Key 替换为 `<<DSHKEY#n>>` 占位符，系统提示自动注入占位符使用说明；模型回复（正文、思考、工具参数，含流式 delta 拆分）在本地还原为真实密钥。
- **防探测与只读保护**：DSH 深冻结请求对象，插件以脱敏副本重入 `llm.stream()`（无递归，其余中间件正常参与）；仅还原当次请求出站出现过的编号，防提示注入探测；支持切换为永久遮蔽的 `redact` 模式（`<<REDACTED>>`）。
- **零配置 + 热更新规则**：内置 10 类常见密钥格式（`sk-`、`sk-ant-`、`AKIA`、`AIza`、GitHub、Slack、GitLab、HuggingFace、Replicate 等），并在「设置 → 密钥守卫」支持免重启热更新自定义正则与 secret 语义精确密钥（保存后不回显）。
- **全出口守卫（v0.4.0）与热路径优化（v0.5.1）**：覆盖 `globalThis.fetch`、`node:http(s)`、思维链翻译及工具 URL 守卫（环回与内网豁免，请求头不脱敏）；通过前缀预筛、预编译顺序检测器与冻结消息 `WeakMap` 缓存降低常规上下文开销。

安装：

```bash
dsh plugin --profile web add github:zhuyeqi/dsh-plugin/dsh-plugin-key-guard
```

详见 [dsh-plugin-key-guard/README.md](./dsh-plugin-key-guard/README.md)。

### dsh-plugin-llm-mmsp

MMSP（Model Message Stream Protocol）原生 LLM 适配器：实现 MMSP `LlmAdapter` 并通过 `registerAdapter` 注册，使 DSH 的会话、子代理、工具调用与 thinking 直接运行在 MMSP 服务端（`POST {base}/stream` + SSE UniEvent、`GET {base}/models`），无需额外运行 `mmsp-bridge` 等 OpenAI 兼容代理。

- **开箱预置路由**：`cordis.patch.yml` 自带 `penguin-go` 路由预配置（`baseURL: https://go.penguin.ooo/api/v1`，凭据读 `MMSP_API_KEY`），可在模型设置页直接修改或删除。
- **完整协议对齐**：映射 `system`/`developer` 到 `config.system_prompt`、role `tool` 到 `tool_result.done`；透传 MMSP 0.5.9+ JSON 文本 `tool_call.done.arguments`；自动重映射越界工具调用 id；纠偏工具调用后的 `finish_reason` 为 `tool-calls`；支持 SSE keep-alive 看门狗喂狗与统一错误分类。
- **自包含打包**：依赖经 `tsdown` 打包进 `lib/index.js`，无需运行时外部 `node_modules`。

安装：

```bash
dsh plugin --profile web add github:zhuyeqi/dsh-plugin/dsh-plugin-llm-mmsp
```

详见 [dsh-plugin-llm-mmsp/README.md](./dsh-plugin-llm-mmsp/README.md)。

### dsh-plugin-quote-cn

A 股行情插件：提供设置页「行情」自选盯盘面板与模型可调用的行情工具，已适配 DSH 0.2.x 运行时。

- **设置页「行情」面板**：顶部常驻上证指数 / 深证成指 / 创业板指轮询刷新；支持按代码或名称实时搜索加入自选，展示现价、涨跌额、涨跌幅、30 日迷你走势、拖拽排序，点击可展开当日分时图、衍生指标与详情网格。
- **模型工具**：内置 `quote_get`（实时快照）、`quote_search`（名称搜索）与 `quote_kline`（K 线）。
- **多源自动降级**：默认使用腾讯行情，按「腾讯 → 东财 → 新浪」自动降级切换，并预留付费源 `premium` 适配器配置。

安装：

```bash
dsh plugin --profile web add github:zhuyeqi/dsh-plugin/dsh-plugin-quote-cn
```

详见 [dsh-plugin-quote-cn/README.md](./dsh-plugin-quote-cn/README.md)。

### dsh-plugin-water-reminder

喝水提醒 Web UI 插件：轻量级定时饮水追踪与桌面提醒。

- **常驻进度条与浮层提醒**：在输入框下方展示今日杯数 / 目标杯数、进度条与下次提醒倒计时，支持快捷 `+一杯` 与 `暂停/继续`；到点在右下角弹出提醒卡片（`喝好了 +1` / `5 分钟后再提醒` / 关闭），后台标签页可联动浏览器系统通知。
- **按日持久化**：状态保存在 `localStorage`（`water-reminder.v1`），按日期自动归零；默认提醒间隔 45 分钟、每日目标 8 杯。

安装：

```bash
dsh plugin --profile web add github:zhuyeqi/dsh-plugin/dsh-plugin-water-reminder
```

详见 [dsh-plugin-water-reminder/README.md](./dsh-plugin-water-reminder/README.md)。

## 仓库结构

```text
.
├── dsh-plugin-orchestrator/    # 多模型智能编排与 Prompt Cache 守卫插件
├── dsh-plugin-key-guard/       # 密钥出站脱敏与本地还原插件
├── dsh-plugin-llm-mmsp/        # MMSP 原生 LLM 适配器插件
├── dsh-plugin-quote-cn/        # A 股行情插件（含构建源码与预构建产物）
├── dsh-plugin-water-reminder/  # 喝水提醒插件
├── docs/
│   └── TROUBLESHOOTING.md      # 安装、加载与调试故障排查指南
└── README.md
```

## 本地开发与测试

- **纯 JS 插件**（`dsh-plugin-orchestrator`、`dsh-plugin-key-guard`、`dsh-plugin-water-reminder`）：无需构建步骤，目录安装后修改源码并重启 `dsh web` 即可生效。
- **需要构建的插件**（`dsh-plugin-quote-cn`、`dsh-plugin-llm-mmsp`）：修改 `src/` 后需重新打包生成 `lib/` 再重启 `dsh web`：
  - `dsh-plugin-quote-cn`：`pnpm install && pnpm run bundle`（或 `pnpm run watch` 实时重编）
  - `dsh-plugin-llm-mmsp`：`pnpm install && pnpm run bundle`

运行测试：

```bash
# dsh-plugin-orchestrator
cd dsh-plugin-orchestrator
pnpm install --offline
node test/run-tests.mjs

# dsh-plugin-key-guard
cd dsh-plugin-key-guard
node smoke.mjs
node smoke-egress.mjs

# dsh-plugin-llm-mmsp
cd dsh-plugin-llm-mmsp
node test/run-tests.mjs
```

### 插件集自检脚本

`scripts/plugin-showcase.mjs` 一次性体检本仓库全部插件：静态结构、构建产物新鲜度、在本机 profile 的安装状态，并可选运行各插件自带测试。零依赖、只读、不联网。

```bash
node scripts/plugin-showcase.mjs              # 静态自检 + 安装状态
node scripts/plugin-showcase.mjs --tests      # 额外运行各插件自带测试
node scripts/plugin-showcase.mjs --json       # 机器可读输出
node scripts/plugin-showcase.mjs --profile desktop   # 换 profile 检查
```

| 选项 | 说明 |
|---|---|
| `--profile <name>` | 检查哪个 DSH profile（默认 `web`），读取 `${DSH_HOME:-~/.dsh}/profiles/<name>` |
| `--tests` | 运行各插件的测试脚本（`scripts.test` → `test/run-tests.mjs` → `smoke*.mjs`），失败会如实标红 |
| `--json` | 输出结构化 JSON，便于 CI 或其他工具消费 |
| `--no-color` | 关闭 ANSI 颜色（非 TTY 时自动关闭） |

退出码：`0` 全部通过；`1` 有静态检查失败，或 `--tests` 下有测试失败；`2` 参数错误。

自检覆盖的静态项：`package.json` 合法性、`cordis.patch.yml` 是否声明自身包名、`icon.svg` / 双语 `locale` / `README` 是否齐全、入口文件是否存在、`lib/` 产物是否早于其源码（按 sourcemap 精确比对）、profile 内是否已 `link:` 安装且指向本仓库。

## 故障排查

安装失败、插件未加载、修改未生效或需要了解 `link:` 与 `file:` 区别，请参阅 [故障排查指南](./docs/TROUBLESHOOTING.md)。

## 许可证

MIT（具体以各插件目录下的 `package.json` 声明为准）。
