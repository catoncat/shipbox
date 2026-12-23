# Shipbox

[English](README.md) · [简体中文](README.zh-CN.md)

用户在网页上圈出问题，开发者在编辑器里查看截图和报错，再把处理结果回复到同一条对话。反馈保存在你自己托管的 Bun + SQLite 收件箱里。收集和查看反馈无需 AI 账号。

![反馈从网页里的组件进入自己托管的收件箱，开发者在编辑器里通过 CLI 或 MCP 查看证据并回复。可选的本地守护进程能在独立 Git 工作区启动编码助手。](docs/images/how-shipbox-works.zh-CN.svg)

有网页、收件箱和编辑器就能收集并回复反馈。右侧的守护进程和编码助手都是可选的。

## 本地试一条反馈

安装 [Bun](https://bun.sh) 1.4 或更新版本和 Git 后运行

```sh
git clone https://github.com/catoncat/shipbox.git
cd shipbox
bun install --frozen-lockfile
bun run demo
```

打开[本地演示](http://127.0.0.1:4199)，点击模拟请求失败的按钮，再打开反馈组件，圈选卡片并提交一句说明。页面下方会出现这条反馈。请只用模拟数据，按 Ctrl+C 可清理临时收件箱。

## 按需要接入

| 想做什么 | 从这里开始 |
| --- | --- |
| 在网页里收集反馈和运行错误 | [接入指南](docs/getting-started.zh-CN.md) · [外观和语言](docs/widget-theming.md) |
| 在编辑器里看证据、回复或整理需求 | [CLI 和 MCP](docs/getting-started.zh-CN.md#查看反馈) · [接口参考](docs/api-reference.md) |
| 让编码助手在独立 Git 工作区处理工单 | [执行器、钩子和权限](docs/hooks-and-runners.md) · [自动核查](docs/auto-check.md) · [自动恢复](docs/auto-recovery.md) · [拆分工单](docs/split-merge-design.md) |
| 在 Mac 上审核助手发现的问题、查看交付情况 | [Metrix.Bar 安装说明](dashboards/README.md) · [看板文件](dashboards/shipbox-inbox.bar) |
| 让助手协助接入、部署或配置 | [按任务选择 Skill](skills/README.md) |

守护进程默认只通知，自动修复和自动发布均关闭。助手主动发现的问题要经审核才进入常规队列。工单关闭可能表示已答复、已合并或已部署，具体看[交付记录](docs/architecture.md#what-a-result-means)。

**数据隐私** · 截图、附件、诊断和原始报错可能带有敏感信息。接入实际应用或外部模型前，请阅读[数据处理说明](SECURITY.md)。

## 参与开发

阅读[架构](docs/architecture.md)、[贡献指南](CONTRIBUTING.md)和[安全问题报告方式](SECURITY.md)。提交前运行 `bun run lint`、`bun run build`、`bun run docs:check` 和 `bun test`。

浏览器组件和共享核心采用 MIT 许可。服务端、CLI、守护进程、看板和仓库文档采用 AGPL-3.0-only。详见[许可范围](LICENSING.md)。
