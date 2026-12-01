# dsh-plugin

DeepSeek Harness（DSH）社区插件集合，包含密钥出站安全守卫、原生 MMSP 协议适配器、A 股行情与日常喝水提醒等独立插件包，支持按需单个安装。

## 插件列表

| 插件 | 包名 | 版本 | 简介 | 文档 |
|---|---|---|---|---|
| `dsh-plugin-key-guard` | `@zhuyeqi/dsh-plugin-key-guard` | `0.5.1` | 密钥安全守卫：出站自动脱敏、入站本地还原，真实 Key 不出本机 | [README](./dsh-plugin-key-guard/README.md) |
| `dsh-plugin-llm-mmsp` | `@zhuyeqi/dsh-plugin-llm-mmsp` | `0.1.0` | 原生 MMSP LLM 适配器：直连 MMSP 服务端，无需本地桥接代理 | [README](./dsh-plugin-llm-mmsp/README.md) |
| `dsh-plugin-quote-cn` | `@zhuyeqi/dsh-plugin-quote-cn` | `0.2.0` | A 股行情：设置页自选/指数/分时/K 线 + 模型行情工具 | [README](./dsh-plugin-quote-cn/README.md) |
| `dsh-plugin-water-reminder` | `@zhuyeqi/dsh-plugin-water-reminder` | `1.0.1` | 喝水提醒：输入框下方饮水进度条与定时浮层提醒 | [README](./dsh-plugin-water-reminder/README.md) |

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
├── dsh-plugin-key-guard/       # 密钥出站脱敏与本地还原插件
├── dsh-plugin-llm-mmsp/        # MMSP 原生 LLM 适配器插件
├── dsh-plugin-quote-cn/        # A 股行情插件（含构建源码与预构建产物）
├── dsh-plugin-water-reminder/  # 喝水提醒插件
├── docs/
│   └── TROUBLESHOOTING.md      # 安装、加载与调试故障排查指南
└── README.md
```

## 本地开发与测试

- **纯 JS 插件**（`dsh-plugin-key-guard`、`dsh-plugin-water-reminder`）：无需构建步骤，目录安装后修改源码并重启 `dsh web` 即可生效。
- **需要构建的插件**（`dsh-plugin-quote-cn`、`dsh-plugin-llm-mmsp`）：修改 `src/` 后需重新打包生成 `lib/` 再重启 `dsh web`：
  - `dsh-plugin-quote-cn`：`pnpm install && pnpm run bundle`（或 `pnpm run watch` 实时重编）
  - `dsh-plugin-llm-mmsp`：`pnpm install && pnpm run bundle`

运行测试：

```bash
# dsh-plugin-key-guard
cd dsh-plugin-key-guard
node smoke.mjs
node smoke-egress.mjs

# dsh-plugin-llm-mmsp
cd dsh-plugin-llm-mmsp
node test/run-tests.mjs
```

## 故障排查

安装失败、插件未加载、修改未生效或需要了解 `link:` 与 `file:` 区别，请参阅 [故障排查指南](./docs/TROUBLESHOOTING.md)。

## 许可证

MIT（具体以各插件目录下的 `package.json` 声明为准）。
