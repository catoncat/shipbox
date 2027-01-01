# Shipbox

[English](README.md) · [简体中文](README.zh-CN.md)

**用户在你的网页上圈出问题，你或编码 Agent 改好后，结果回到原处。**

自托管反馈收件箱、运行报错分拣台与可选的编码 Agent 调度器。不接任何 AI 账号，也能直接当自建反馈收件箱用。

| 1. 在网页上圈出问题 | 2. 在原处看到结果 |
| --- | --- |
| ![用户在订单页上用红框圈出金额一列，写了一句说明，可以直接发送。](docs/images/widget-report.zh-CN.webp) | ![同一个页面，反馈已标为解决，处理结果就在原来的截图下面。](docs/images/widget-reply.zh-CN.webp) |

网页控制台把需要你拍板的事排在最上面，点一下就能答复；下面依次是 AI 处理中、待客户回复、未建单报错和已完成工单。

![中文网页控制台。顶部是带一键推荐选项的待处理决策卡片，下方依次是 AI 处理中、待客户回复、未创建工单的报错入口和已完成工单，侧栏包含工具与模型以及内置自举反馈入口。](docs/images/web-console.zh-CN.webp)

*截图均为真实界面，使用示例数据。*

## 安装

**交给编码 Agent 安装。** 在你的网页项目目录里发送：

```text
安装 Shipbox 并接入当前项目。运行 `curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/setup.md`，按说明完成，包括运行里面的安装脚本。
```

**或者手动安装**（macOS / Linux，不需要先装 Bun、Node.js 或 root 权限）：

```sh
curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/install.sh | sh
```

装好后打开本机页面，引导接入[收件箱、项目和 Agent](docs/getting-started.zh-CN.md)。排查用 `shipbox doctor`，升级用 `shipbox upgrade`（自动备份并在异常时回退），服务端自部署见[部署指南](skills/shipbox-selfhost/SKILL.md)。

<details>
<summary>从源码试跑本地演示（需要 Bun 1.4+ 和 Git）</summary>

```sh
git clone https://github.com/catoncat/shipbox.git
cd shipbox
bun install --frozen-lockfile
bun run demo
```

打开 [http://127.0.0.1:4199](http://127.0.0.1:4199)，点一次模拟请求失败，再用反馈组件圈选卡片提交。按 Ctrl+C 清理临时收件箱。

</details>

## 核心界面与交互

| 运行报错分拣 | 一单一段对话与一键撤回 |
| --- | --- |
| ![运行报错分拣面板，将无主报错按建议修复、持续波动、已关联工单和已收纳分列，支持创建工单与多档静音。](docs/images/console-errors.zh-CN.webp) | ![工单详情对话流，展示客户反馈、负责人补充说明及 AI 已读标记、AI 决策说明、底部回复框和撤回本次改动按钮。](docs/images/console-order.zh-CN.webp) |
| 自动将无主报错分为**建议修复、持续波动、已关联工单、已收纳**，支持按 7 天、本版本或永久静音。 | 从反馈到上线在同一对话流里完成；随时插话并看 AI 是否已读，上线出错可不调 AI 直接**撤回本次改动**。 |

| 可视化流程与自动恢复 | 按阶段混用工具与模型 |
| --- | --- |
| ![可视化流程图，展示接收、核实、分诊、开发、检查、合并、上线与自动恢复节点，下方显示单工单费用上限与异常处理规则。](docs/images/console-flow.zh-CN.webp) | ![工具与模型配置页，为分诊、调查、缺陷修复、小改进、AI 复查、简单工单和复杂工单分别指定不同工具和模型。](docs/images/console-models.zh-CN.webp) |
| 在一张图里配置每个阶段的开关、检查/部署命令，以及带次数和费用上限的自动恢复。 | 7 个环节可自由混用 Claude Code、Codex、agy、pi、Amp 等工具与模型，并保存为可复用方案。 |

其他常用能力：
- **想法与多单合并**：想法在只读对话里聊透，点**开始开发**才动代码；可多选工单和想法合并成一单。
- **手机端与 Telegram**：可装成桌面/手机 PWA，经 [Tailscale Serve](integrations/web-console/README.md#open-it-on-your-phone) 远程访问，或接 Telegram 机器人收拍板与上线提醒。
- **备份与隐私清理**：收件箱与守护进程每天自动备份，支持按天数清理及按单个客户导出或彻底删除。

## 它怎么工作

![反馈从你的网页进入自托管收件箱，回复原路返回。你可以用 CLI/MCP 让编码助手处理，也可以开启本机守护进程自动派单并在控制台拍板。](docs/images/how-shipbox-works.zh-CN.svg)

- **你叫 AI 处理**：在 Claude Code、Codex、Cursor 里通过 `shipbox` CLI 或 `shipbox mcp` 读截图、报错并改代码。
- **本机守护进程派单**：可选运行 `shipboxd`，通过 SSE 收件并在独立 Git worktree 里跑 Agent；默认处于 `notify` 只通知模式。

## 分诊与交付原则

让 AI 改真实仓库，靠的是一套明确边界（完整 8 条见[《改 Shipbox 之前先读这 8 条》](docs/engineering-principles.zh-CN.md)）：

- **AI 理解意思，程序核对事实**：是否属于 Bug 由 AI 结合上下文判断，权限、必填项和用户点“已解决”由程序直接把关。
- **关单比开工更严格**：开启[自动核查](docs/auto-check.md)后，必须两次独立只读核查都判定不属实、且代码原文核对通过才会自动关单。
- **只为三件事打断负责人**：涉及扩大数据访问权限、真实资金/薪资计算、不可逆数据操作时才停下问你，其余常规细节由 AI 决定。
- **单写者、分开记账、按步恢复**：同一工单同一时间只归一个执行者；“测试通过 / 已合并 / 已上线”分开记录，确认线上版本生效才报上线；失败只重做坏掉的那一步（[自动恢复](docs/auto-recovery.md)、[拆分与合并](docs/split-merge-design.md)）。

## 用自己改自己（自举）

在 `~/.config/shipbox/daemon.json` 里开启 `"consoleFeedback": true` 并把本仓库绑定到 `shipbox-console`，控制台侧栏就会出现**反馈**按钮——直接圈选控制台自己的问题，走同一套分诊、隔离 worktree、校验和上线流程修改 Shipbox 自己（见[配置说明](integrations/web-console/README.md#send-feedback-from-the-console)）。

## 文档导航

| 主题 | 入口 |
| --- | --- |
| 反馈组件与收件箱 | [接入指南](docs/getting-started.zh-CN.md) · [外观和语言](docs/widget-theming.md) · [接口参考](docs/api-reference.md) |
| 网页控制台 | [控制台说明](integrations/web-console/README.md) · [工具与模型](integrations/web-console/README.md#tools-and-models) |
| 自动化与兜底 | [执行器与钩子](docs/hooks-and-runners.md) · [自动核查](docs/auto-check.md) · [自动恢复](docs/auto-recovery.md) · [拆分与合并](docs/split-merge-design.md) |
| 设计原则与 Skill | [8 条工程原则](docs/engineering-principles.zh-CN.md) · [架构说明](docs/architecture.md) · [Agent Skills](skills/README.md) |

**默认安全与隐私** · 自动修复、自动核查、自动恢复和自动上线默认全部关闭。截图与诊断可能包含敏感信息，接入生产前请先看 [SECURITY.md](SECURITY.md)。

**开发与许可** · 见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CHANGELOG.md](CHANGELOG.md)。提交前运行 `bun run lint`、`bun run build`、`bun run docs:check` 和 `bun run test`。`packages/widget` 与 `packages/core` 为 **MIT**，其余目录为 **AGPL-3.0-only**（[LICENSING.md](LICENSING.md)）。
