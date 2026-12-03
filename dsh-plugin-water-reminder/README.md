# dsh-plugin-water-reminder

喝水提醒插件（DeepSeek Harness Web UI 插件）。

## 功能

- **输入框下方 dock 行常驻胶囊**（`conversation.composer.dock`）：`💧 9/8 44:58 [+1] [⏸]`，与宿主的轮次·步数、token 用量两个统计胶囊同排，22px 高、12px 字号。水滴图标 + 今日杯数/目标 + 倒计时（到点显示"该喝水啦"，暂停显示"已暂停"），右侧 `+1` 与 `暂停/继续` 两个图标按钮；悬停能看到"今日喝水 9/8 · 下次提醒 44:58"。
- 阅读区（图标 + 杯数 + 时间）**不可点击**，加杯只走 `+1`，避免误点记错。
- 位置选择：dock 行是宿主的一条固定单行，orchestrator 的工具组已迁到输入框工具行（`conversation.input.left`），本插件以紧凑尺寸回到 dock 行，与两个统计胶囊、右侧上下文占比并排；窗口过窄时优先被省略号吃掉的是本插件的倒计时，可按下一节开启宿主的"简洁"统计模式腾出空间。
- **到点提醒卡片**（`shell.overlay`）：倒计时归零时右下角弹出，可 `喝好了 +1 / 5 分钟后再提醒 / 先关掉（10 分钟后）`。
- 页面处于后台标签时，若浏览器已授权通知，会额外发一条系统通知。
- 今日杯数、下次提醒时间、暂停状态存于 `localStorage`（键 `water-reminder.v1`），刷新后保留；杯数按日期分桶，跨天自动归零。

## 默认值

| 项 | 默认 | 位置 |
|---|---|---|
| 提醒间隔 | 45 分钟 | `client.js` 中 `DEFAULT_INTERVAL_MIN` |
| 每日目标 | 8 杯 | `client.js` 中 `DEFAULT_GOAL` |

界面文案通过 Client locale 服务注册（`locale/en.json`、`locale/zh.json` 提供插件元数据，界面字典在 `client.js` 的 `DICTS`）。

## dock 行还是太挤时

`conversation.composer.dock` 现在是：**两个统计胶囊**（轮次·步数与 token 用量）、本插件的喝水胶囊、右侧上下文占比。窗口窄时最先被省略号吃掉的是本插件的倒计时，宿主有开关可以腾出空间：

- **设置 → 通用 → 性能与用量 → 简洁**（`ui-chat` 的 `performanceUsage` = `compact`）。开启后两个胶囊只保留「输出速度」和「缓存命中%」两个短读数，dock 行约省下 400px。

## 安装

```bash
# 目录形式安装 → link: 软链本仓库，改码重启即生效；勿用 file: 快照
dsh plugin --profile web add ./dsh-plugin-water-reminder
```

也可以在 Harness 里让 plugin manager 以 `install_bundle` 安装本包目录。

安装后 `~/.dsh/profiles/<profile>/package.json` 会增加
`"@zhuyeqi/dsh-plugin-water-reminder": "link:.../dsh-plugin-water-reminder"`，
并由 bundle 层插入下面这行（不需要手写进 profile 的 `cordis.patch.yml`）：

```yaml
- insert:
    - id: water-reminder
      name: '@zhuyeqi/dsh-plugin-water-reminder'
```

## 结构

```
package.json          # dsh.bundle.patch + dsh.client
cordis.patch.yml      # 插入 Host 行
index.js              # Host half（无逻辑，渲染全在 Client）
client.js             # Client half：状态、定时器、两个 Slot 组件、样式
locale/en.json        # 插件标题/描述（英文）
locale/zh.json        # 插件标题/描述（中文）
icon.svg              # 插件图标
```

## 卸载

用 Harness 的 plugin manager `remove_bundle`（target `@zhuyeqi/dsh-plugin-water-reminder`）移除，或：

```bash
dsh plugin --profile web remove @zhuyeqi/dsh-plugin-water-reminder
```

残留的 `localStorage` 状态键（`water-reminder.v1`）可手动清理。

