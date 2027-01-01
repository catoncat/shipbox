# Shipbox

[English](README.md) · [简体中文](README.zh-CN.md)

**用户在你的网页上圈出问题，你或编码 Agent 把它改好，结果回到用户提问的原处。**

Shipbox 把每一条用户反馈和线上报错收进你自己服务器上的收件箱，再按一套清晰、可回退的纪律完成分诊、修改、核查和上线。只当自建反馈收件箱用也完全可以，不需要任何 AI 账号。

| 1. 在网页上圈出问题 | 2. 在原处看到结果 |
| --- | --- |
| ![用户在订单页上用红框圈出金额一列，写了一句说明，可以直接发送。](docs/images/widget-report.zh-CN.webp) | ![同一个页面，反馈已标为解决，处理结果就在原来的截图下面。](docs/images/widget-reply.zh-CN.webp) |

让 Shipbox 自己派 AI 干活时，网页控制台会把需要你拍板的事排在最前面，支持一键点选答案、同因合并卡片；下方依次是 AI 处理中、待客户回复和已完成的工单。界面支持中英文，费用按人民币或美元显示。

![网页控制台。最上面是 AI 问你的问题和能直接点的答案，下面依次是 AI 正在处理的、在等客户回复的和已经完成的工单。](docs/images/web-console.webp)

*截图为真实界面，内容为示例数据。*

## 一行装好

**交给你的编码 Agent。** 在网页项目目录里打开 Agent，发送：

```text
安装 Shipbox 并接入当前项目。运行 `curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/setup.md`，按说明完成，包括运行里面的安装脚本。
```

它会自动安装 Shipbox、接入当前项目，并确认收到第一条反馈。你只需在接入页面决定反馈存在哪里、登录并填写密钥。

**或者自己动手**（macOS / Linux，不需要先装 Bun、Node.js，也不需要 root 权限）：

```sh
curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/install.sh | sh
```

装好后会自动打开本机页面，引导你[接入收件箱、项目和 Agent](docs/getting-started.zh-CN.md)。排查问题运行 `shipbox doctor`，更新版本运行 `shipbox upgrade`（会先等进行中的工单结束、备份工单与设置，新版异常时自动退回旧版）。版本变化见[更新记录](CHANGELOG.md)，在服务器上用 Docker 或 systemd 自托管收件箱见[部署指南](skills/shipbox-selfhost/SKILL.md)。

<details>
<summary>从源码试一条反馈（需要 Bun 1.4+ 和 Git）</summary>

```sh
git clone https://github.com/catoncat/shipbox.git
cd shipbox
bun install --frozen-lockfile
bun run demo
```

打开[本地演示](http://127.0.0.1:4199)，先点一次模拟请求失败，再打开反馈组件圈选卡片并提交一句说明，反馈会直接出现在页面下方。请只用示例数据，按 Ctrl+C 清理临时收件箱。

</details>

## 它现在能做什么

- **收反馈，也自动分拣线上报错。** 网页里加一行脚本即可嵌入 Shadow DOM 反馈组件，支持圈选页面元素、打开中的菜单和弹窗，自动附上截图与控制台/网络诊断；回复卡片在客户打开或关闭前会一直保留、不漏看，点推荐答复后还能改完再发。无主运行报错按项目自动分进四列——**建议修复、持续波动、已关联工单、偶发收纳**，支持按 7 天、本版本或永久静音并随时恢复。
- **对话式改单、想法孵化、多单合并与分阶段选模型。** 一条工单就是一段从反馈到上线的完整对话，随时写补充、纠偏或返工，界面会标出 AI 是否已读。**想法**单独存放，先和只读 AI 聊透，点了**开始**才动代码。多个工单和想法可以直接多选合并成一单。7 个环节（分诊、排查、修 Bug、做改进、复核、轻量任务、重型任务）可自由混用 Claude Code、Codex、agy、pi、Amp 等工具与模型，并存成全局或项目方案。
- **桌面、手机和 Telegram 随时盯盘。** 网页控制台可装成独立桌面或手机应用（PWA），通过 [Tailscale Serve](integrations/web-console/README.md#open-it-on-your-phone) 带身份与设备白名单安全连回本机守护进程。接上自己的 Telegram 机器人后，关着页面也能在需要拍板、上线完成或撤销发布时收到提醒，点链接直达工单。
- **数据自己掌控，上线还能一键撤回。** 收件箱（数据库与上传文件）和本机守护进程（工单与设置）每天及每次升级前自动备份，恢复前会先备份当前状态；支持设置已结反馈保留天数，以及按单个客户导出或彻底删除（同步清理备份、工单、会话和本机工作目录）。刚上线的改动出问题时，**撤销上线**不调用 AI，直接撤回该工单对应的代码、重跑检查并重新发布（仅回退代码，不回滚数据库数据）。

## 它怎么工作

![反馈从你的网页进入你自己服务器上的收件箱，回复原路返回。收件箱里的反馈有两种处理方式：你在 Claude Code、Codex 或 Cursor 里叫 AI 处理，AI 通过 CLI 或 MCP 读取；或者由你电脑上的后台程序自动启动 AI，你在浏览器里查看和拍板，这一种是可选的。](docs/images/how-shipbox-works.zh-CN.svg)

由谁开工，有两种方式，也可以同时用：

- **你叫 AI 处理。** 在 Claude Code、Codex、Cursor 等编码助手里打开项目，说一句“看看新反馈”。AI 通过 `shipbox` CLI 或 `shipbox mcp`（两条路通向同一个收件箱和守护进程能力）读截图和报错、改代码，你让它回复时再发给用户。
- **Shipbox 派给 AI。** 本机后台程序 `shipboxd`（可选）通过 SSE 接收新反馈，在独立 Git 工作区里启动 Agent。你手动打开自动处理前，它默认**只通知**。

## 它凭什么敢上生产：分诊与编排哲学

让 AI 改代码不难，难的是敢让这套流程接上真实线上业务而不乱套。Shipbox 的核心竞争力不在“堆更多自动开关”，而在背后的编排纪律：

- **AI 负责理解意思，程序负责核对事实。** “我每周手工整理客户表”到底是报错还是想要新功能，由 AI 结合上下文判断，不用死板的关键词规则覆盖 AI；权限、必填项和用户点“已解决”则由程序直接把关，不花 Token 让 AI 猜。
- **关单比开工更谨慎。** 误开工只多花一次运行费，误关会让真问题消失。开启[自动核查](docs/auto-check.md)后，只有两次独立只读核查都判定“不属实”，且程序能在代码里核对到它引用的原文，才会自动关单。
- **平时不打扰人，只为三件事停下。** AI 自行敲定常规细节、绝不替用户提交；只有涉及（1）扩大谁能看或改数据的范围、（2）真金白银或薪资提成计算、（3）不可逆的数据操作时，才停下来请负责人拍板。
- **单写者、诚实记账、按步恢复。** 同一张工单同一时间只归一个人或一个 AI 改；“测试通过 / 已合并 / 已上线”分开记账，确认新版本真的在跑才报上线。哪步失败就从哪步恢复，[自动恢复](docs/auto-recovery.md)自带次数和费用上限；[拆分工单](docs/split-merge-design.md)严控粒度，子单不直接打扰用户。

完整 8 条规则见[《改 Shipbox 之前先读这 8 条》](docs/engineering-principles.zh-CN.md)，状态与交付记录说明见[交付记录](docs/architecture.md#what-a-result-means)。

## 我们自己也在用它改 Shipbox（自举）

Shipbox 自己就是自己的第一个重度用户。在 `~/.config/shipbox/daemon.json` 里加上 `"consoleFeedback": true` 并把 Shipbox 仓库绑定到 `shipbox-console`，控制台侧边栏和手机端顶栏就会出现内置反馈入口——直接圈出控制台自己的界面问题或提想法，反馈就会进入你自己的收件箱，走完全相同的分诊、独立工作区修改、校验和发布闭环来改 Shipbox 自己。详见[在控制台里发反馈](integrations/web-console/README.md#send-feedback-from-the-console)。

## 按目标查阅文档

| 想做什么 | 从这里开始 |
| --- | --- |
| 在网页里收集反馈和运行错误 | [接入指南](docs/getting-started.zh-CN.md) · [外观和语言](docs/widget-theming.md) |
| 让编码助手读取和回复反馈 | [CLI 和 MCP](docs/getting-started.zh-CN.md#查看反馈) · [接口参考](docs/api-reference.md) |
| 按阶段混用不同工具和模型，保存多套方案 | [工具与模型](integrations/web-console/README.md#tools-and-models) |
| 让编码助手在独立 Git 工作区处理工单 | [执行器、钩子和权限](docs/hooks-and-runners.md) · [自动核查](docs/auto-check.md) · [自动恢复](docs/auto-recovery.md) · [拆分与合并](docs/split-merge-design.md) |
| 在桌面、手机上使用控制台或开启自举反馈 | [网页控制台](integrations/web-console/README.md)（`http://127.0.0.1:4195/console/`） |
| 了解设计哲学与系统架构 | [8 条工程原则](docs/engineering-principles.zh-CN.md) · [架构说明](docs/architecture.md) |
| 让助手协助安装、部署或配置 | [按任务选择 Skill](skills/README.md) |

**默认安全** · 守护进程默认处于只通知模式，自动修复、自动核查、自动恢复与自动发布均关闭；助手主动发现的问题需经审核才进入常规队列。

**数据隐私** · 截图、附件、诊断和原始报错可能包含敏感信息。接入生产应用或外部模型前，请先阅读[数据处理说明](SECURITY.md)。

## 参与开发与许可

阅读[架构](docs/architecture.md)、[贡献指南](CONTRIBUTING.md)和[安全问题报告方式](SECURITY.md)。提交前运行 `bun run lint`、`bun run build`、`bun run docs:check` 和 `bun run test`。

浏览器组件（`packages/widget`）和共享核心（`packages/core`）采用 MIT 许可；服务端、CLI、守护进程、控制台和仓库文档采用 AGPL-3.0-only。详见[许可范围](LICENSING.md)。
