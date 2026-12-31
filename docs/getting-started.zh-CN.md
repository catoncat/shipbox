# 从网页提交第一条反馈

[English](getting-started.md) · [简体中文](getting-started.zh-CN.md)

需要 Git、一个代码放在本机 Git 仓库里的网页，以及一个编码 Agent，例如 Claude Code、Codex、agy、pi 或 Amp。

## 交给编码 Agent

在网页项目的文件夹里打开 Agent，发送：

```text
安装 Shipbox 并接入当前项目。运行 `curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/setup.md`，按说明完成，包括运行里面的安装脚本。
```

它按[给 Agent 的说明](../skills/shipbox-setup/SKILL.md)安装 Shipbox、接入项目、在网页里加一行代码，并确认收到反馈。它会问你反馈存在哪里，需要登录时也会叫你。管理密钥填在接入页面里，不要发到聊天里。已经装好 Shipbox 时，接入页面上有一句更短的提示词，还会显示进度。

下面是自己动手的步骤，结果相同。

## 1. 安装

```sh
curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/install.sh | sh
```

程序装在 `~/.local/share/shipbox`，命令装在 `~/.local/bin`。在终端里第一次安装时，还会启动[后台服务](#后台服务)并打开接入页面 <http://127.0.0.1:4195/>。给 `sh` 设置 `SHIPBOX_NO_SERVICE=1` 可以跳过这两步，需要时再运行 `shipbox daemon install`。

电脑没有屏幕时，从自己的电脑打开页面：`ssh -L 4195:127.0.0.1:4195 you@server`。

想从源码运行，改用 `bun install --frozen-lockfile && bun run build:widget && bun run install:local && shipbox daemon install`，并保留源码目录。

## 2. 在页面上完成接入

1. **收件箱**，用来保存反馈。选「本机」会立刻启动一个，只接收在这台电脑上打开的网页。网站要给别人用时，先[在服务器上运行收件箱](../skills/shipbox-selfhost/SKILL.md)，再填它的地址和管理密钥。
2. **项目**。选代码所在的文件夹。网页已经上线的话要填线上网址，否则收件箱会拒收那里的反馈。
3. **Agent**。选默认修改代码的程序。选择 Amp 时，工具在本机的代码副本里运行，仍会连接 Amp 服务。收到反馈后默认只通知你，自动处理以后在「流程」里打开。
4. **网页代码**。把这行代码粘贴到网页的 `</body>` 前，打开网页，圈选一个按钮，提交“保存按钮一直是灰色”。收到后页面会显示出来。

以后再加项目，在页面的项目菜单里选「接入项目」。

在主导航打开「工具与模型」（`#/models`），可以给不同阶段单独指定工具和模型。全局和每个项目都能分别保存多套方案。先预览，逐项调整后可以另存为新方案，确定后再一次应用。只想临时换一次工具时，直接在工单里选，项目设置和已保存的方案都会保留。

这行代码关闭了自动错误上报。主动提交的截图仍可能含有隐私。需要登录用户历史和团队可见范围时，按[身份签名说明](../skills/shipbox-integrate/SKILL.md)接入。

## 用 Telegram 接收通知

工单需要确认或上线后，Shipbox 可以发消息到你的 Telegram，关掉页面也能收到。在页面的设置里打开「通知」。

1. 在 Telegram 里向 [@BotFather](https://t.me/BotFather) 发送 `/newbot`，按提示取名，它会回复一个 Token。
2. 把 Token 粘贴到页面，点「连接」。
3. 打开页面显示的链接，点「开始」。机器人会回复一条消息，之后只发给你。

运行 Shipbox 的电脑要能访问 `api.telegram.org`。工单的标题和问题会经过 Telegram。Token 只保存在 `~/.config/shipbox/config.json`。

## 不正常时

```sh
shipbox doctor
```

它会检查守护进程、Git、收件箱、Agent 和每个项目，并说明缺什么、怎么补。

## 查看反馈

页面上每条反馈是一张工单。Agent 或脚本用下面的命令读同样的内容，后两条分别查看待审核的助手发现和需求摘要。

```sh
shipbox feedback list --app demo-web
shipbox feedback list --app demo-web --source observations
shipbox requirements digest --app demo-web
```

使用 MCP 时，在项目里配置以下 stdio 服务。它使用 `~/.config/shipbox/config.json` 里保存的收件箱。

```json
{ "mcpServers": { "shipbox": { "command": "shipbox", "args": ["mcp"] } } }
```

先调用 `feedback_list` 和 `feedback_get`。`feedback_reply` 会发出用户可见的消息。在项目里运行 `shipbox init --app demo-web` 可以指定默认应用，管理密钥还能访问同一收件箱的其他应用。参见[接口参考](api-reference.md)。启用模型前阅读[执行权限](hooks-and-runners.md)。

## 用命令接入

`shipbox setup` 和页面做的事一样，中途不提问。在项目文件夹里运行

```sh
shipbox setup --local-inbox --agent claude
```

它会输出要加进网页的那行代码，以及还缺什么。`--site https://example.com` 加上线上网址。收件箱在服务器上时，去掉 `--local-inbox`，在页面上连接它，或者写进 `~/.config/shipbox/config.json` 的 `"inbox": { "url": "...", "adminToken": "..." }`，并让这个文件只有你能读。管理密钥和签名密钥都不能放进 HTML。

只运行收件箱、不要守护进程：`SHIPBOX_ADMIN_TOKEN=... shipbox serve`。

## 把收件箱搬到服务器

要连数据一起搬。守护进程记着上次读到第几条，空的收件箱会从 1 重新编号，最初的几条反馈就会被跳过。

1. 运行 `shipbox daemon stop`，把 `~/.local/state/shipbox/inbox` 复制到服务器，作为它的[数据目录](../skills/shipbox-selfhost/SKILL.md#move-an-inbox-to-the-server)。
2. 在 `~/.config/shipbox/config.json` 里把 `inbox.url` 和 `inbox.adminToken` 改成服务器的，并删掉 `"local": true`。
3. 运行 `shipbox daemon start`，再运行 `shipbox doctor`。
4. 换掉网页代码里的地址，并在接入页面给项目补上线上网址。

## 后台服务

它在登录后和崩溃后自动启动。Mac 上是 LaunchAgent，Linux 上是 systemd 用户服务。

```sh
shipbox daemon status
```

服务沿用安装时那个终端的 `PATH`。它找不到 Agent 时，在能启动 Agent 的终端里重新运行 `shipbox daemon install`。在 Linux 上，安装时还会让服务在你退出登录后继续运行。用 `shipbox daemon stop`、`start`、`restart` 和 `uninstall` 控制它。

## 升级

```sh
shipbox upgrade
```

升级时不接新工单，等进行中的工单结束，再把 `daemon.db`、`daemon.json` 和 `config.json` 备份到 `~/.local/state/shipbox/backups`。新版启动后连续检查五秒，确认能响应、能连上收件箱，否则重新启动旧版。只有旧版用不了现有数据时才恢复备份。还在等工单时按 Ctrl+C 可以放弃。备份和[每天的备份](#备份恢复和删除)一起保留最近七份。`shipbox upgrade 0.6.0` 安装指定版本。

## 备份、恢复和删除

收件箱和工单每天自动备份，各保留最近七份。在控制台打开「流程」里的「接收」，可以立即备份、恢复到某份备份，或设置已结束的反馈保留多久，默认永久保留。一位客户的全部数据在他的工单菜单里，可以导出或删除。在终端里也能做，也可以交给 Agent：

```sh
shipbox data          # 列出备份
shipbox data --help   # 恢复、保留时间、导出和删除
```

工单和设置只能在终端恢复，因为要先停下后台服务。备份和数据在同一块硬盘上，要防硬盘损坏，请再复制一份到别处。

删除一位客户时，收件箱里他的反馈、消息和附件都会删掉，本机上相关工单的文字、Agent 会话、代码目录和所有备份里的副本也会删掉。工单还在为别的客户处理时，等它结束再清除。以下内容不会删除：项目里的提交、已经发到 Telegram 的消息、你复制到别处的备份，以及 0.8 之前他在别人反馈里的留言和你问 AI 的会话。

## 卸载

卸载时运行 `shipbox daemon uninstall`，再删除 `~/.local/share/shipbox`、`~/.local/bin/shipbox` 和 `~/.local/bin/dev-cost`。工单、设置和本机收件箱在 `~/.config/shipbox` 和 `~/.local/state/shipbox`。
