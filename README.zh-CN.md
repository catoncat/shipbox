# Shipbox

[English](README.md) · [简体中文](README.zh-CN.md)

用户在网页上圈出问题，你或 AI 把它改好，结果回到用户提问的地方。所有反馈都存在你自己服务器上的收件箱里。只收集和回复反馈，不需要 AI 账号。

| 1. 圈出问题 | 2. 在原处看到结果 |
| --- | --- |
| ![用户在订单页上用红框圈出金额一列，写了一句说明，可以直接发送。](docs/images/widget-report.zh-CN.webp) | ![同一个页面，反馈已标为解决，处理结果就在原来的截图下面。](docs/images/widget-reply.zh-CN.webp) |

让 Shipbox 自己派 AI 干活时，可以在网页控制台里看到每个 AI 在做什么、哪里停了、什么事要你拍板。

![网页控制台。上方是从收到到上线的各个环节，中间是两张等模型额度、到点会自己重试的工单，以及两张等负责人处理的工单，下方列出每张工单的状态和花费。](docs/images/web-console.webp)

截图是真实界面，内容是示例数据。

## 它怎么工作

![反馈从你的网页进入你自己服务器上的收件箱，回复原路返回。收件箱里的反馈有两种处理方式：你在 Claude Code、Codex 或 Cursor 里叫 AI 处理，AI 通过 CLI 或 MCP 读取；或者由你电脑上的后台程序自动启动 AI，你在浏览器里查看和拍板，这一种是可选的。](docs/images/how-shipbox-works.zh-CN.svg)

由谁来开工，有两种方式，也可以同时用。

- **你叫 AI 处理。** 在编码助手里打开项目，说一句“看看新反馈”。它会读截图和报错、改代码，你让它回复时再回复用户。
- **Shipbox 派给 AI。** 你电脑上的后台程序（守护进程）收到新反馈后，在一份独立的代码里启动 AI。你打开这个功能之前，它只通知你。

**CLI 和 MCP 是给 AI 用的**，两条路通向同一个收件箱。能运行终端命令的 AI 用 `shipbox` 命令，支持 MCP 的 AI 也可以改用 `shipbox mcp`。读反馈和回复，用哪个都行。后台程序开着时，你在网页控制台里能做的，AI 也能做：开工、拆单、上线、关闭工单，核实线索，改流程设置。第一次要告诉它用哪个：在项目的 `AGENTS.md` 里写一句，或者在它的 MCP 设置里加上 Shipbox。

## 安装

**交给编码 Agent。** 在网页项目的文件夹里打开它，发送：

```text
把当前项目接入 Shipbox。运行 `curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/setup.md`，按说明完成。
```

它会安装 Shipbox、接入项目，并确认收到第一条反馈。你只需要决定反馈存在哪里、登录和填写密钥。

**自己动手。** 在 Mac 或 Linux 上运行

```sh
curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/install.sh | sh
```

不需要先装 Bun、Node.js，也不需要管理员权限。装好后会打开一个页面，在上面[接入收件箱、项目和 Agent](docs/getting-started.zh-CN.md)。哪里不正常，运行 `shipbox doctor` 看缺什么。以后用 `shipbox upgrade` 升级：它会等进行中的工单结束，备份工单和设置，新版不能正常工作就退回旧版。每个版本改了什么见[更新记录](CHANGELOG.md)，在服务器上用 Docker 或 systemd 运行收件箱见[部署指南](skills/shipbox-selfhost/SKILL.md)。

## 从源码试一条反馈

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
| 让编码助手读取和回复反馈 | [CLI 和 MCP](docs/getting-started.zh-CN.md#查看反馈) · [接口参考](docs/api-reference.md) |
| 让编码助手在独立 Git 工作区处理工单 | [执行器、钩子和权限](docs/hooks-and-runners.md) · [自动核查](docs/auto-check.md) · [自动恢复](docs/auto-recovery.md) · [拆分工单](docs/split-merge-design.md) |
| 在浏览器里看进度、恢复停下的工单 | [网页控制台](integrations/web-console/README.md)，地址是 `http://127.0.0.1:4195/console/` |
| 在 Mac 上审核助手发现的问题、查看交付情况 | [Metrix.Bar 安装说明](dashboards/README.md) · [看板文件](dashboards/shipbox-inbox.bar) |
| 让助手协助接入、部署或配置 | [按任务选择 Skill](skills/README.md) |

守护进程默认只通知，自动修复和自动发布均关闭。助手主动发现的问题要经审核才进入常规队列。工单关闭可能表示已答复、已合并或已部署，具体看[交付记录](docs/architecture.md#what-a-result-means)。

**数据隐私** · 截图、附件、诊断和原始报错可能带有敏感信息。接入实际应用或外部模型前，请阅读[数据处理说明](SECURITY.md)。

## 参与开发

阅读[架构](docs/architecture.md)、[贡献指南](CONTRIBUTING.md)和[安全问题报告方式](SECURITY.md)。提交前运行 `bun run lint`、`bun run build`、`bun run docs:check` 和 `bun run test`。

浏览器组件和共享核心采用 MIT 许可。服务端、CLI、守护进程、看板和仓库文档采用 AGPL-3.0-only。详见[许可范围](LICENSING.md)。
