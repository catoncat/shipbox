# 从网页提交第一条反馈

[English](getting-started.md) · [简体中文](getting-started.zh-CN.md)

准备一份新的 Shipbox 仓库和一个运行在 `http://localhost:5173` 的测试应用。下面使用本地收件箱。需要长期运行和 HTTPS 时，参考[自托管指南](../skills/shipbox-selfhost/SKILL.md)。

## 1. 启动收件箱

在 Shipbox 目录用 Bash 或 Zsh 运行。安装命令会在 `~/.local/bin` 写入两个指向当前仓库的启动脚本，请保留这个目录。

```sh
bun install --frozen-lockfile
bun run build:widget
bun run install:local
export PATH="$HOME/.local/bin:$PATH"
export SHIPBOX_INBOX_URL=http://127.0.0.1:4190
export SHIPBOX_ADMIN_TOKEN="$(openssl rand -hex 32)"
shipbox serve &
inbox_pid=$!
curl --retry 5 --retry-connrefused -fsS "$SHIPBOX_INBOX_URL/health"
```

应看到 `ok: true`。继续用同一个终端。令牌只在当前环境生效，`data/` 目录会保留数据。若 4190 已有服务，先核对它的用途。

## 2. 注册测试应用

先进入测试应用的 Git 仓库。如果已有 `.shipbox.json`，先检查内容。注册同一 ID 会更新应用并替换来源列表。示例用 jq 过滤响应，只显示浏览器可用的接入标识。

```sh
shipbox init --app demo-web --inbox "$SHIPBOX_INBOX_URL"
shipbox feedback register-app demo-web --name 'Demo Web' \
  --origin http://localhost:5173 --json | jq -er '.app.ingestKey'
```

用输出替换下方的 `INGEST_KEY`。网页的协议、主机名和端口必须和注册来源一致。管理令牌和签名密钥都不能放进 HTML。

```html
<script defer src="http://127.0.0.1:4190/widget.js"
  data-app="demo-web" data-key="INGEST_KEY" data-error-reporting="false"></script>
```

这里关闭了自动错误上报。主动提交的截图和诊断仍可能含有隐私。需要登录用户历史和团队可见范围时，按[身份签名说明](../skills/shipbox-integrate/SKILL.md)接入。

## 查看反馈

刷新测试应用，圈选按钮，提交“保存按钮一直是灰色”。在第一条命令的结果中核对应用和标题。后两条分别查看待审核的助手发现和需求摘要。

```sh
shipbox feedback list --app demo-web
shipbox feedback list --app demo-web --source observations
shipbox requirements digest --app demo-web
```

使用 MCP 时，让客户端在测试仓库启动以下 stdio 服务，并通过客户端的密钥管理功能提供收件箱环境变量。单独启动的图形客户端可能无法继承终端变量。

```json
{ "mcpServers": { "shipbox": { "command": "shipbox", "args": ["mcp"] } } }
```

先调用 `feedback_list` 和 `feedback_get`。`feedback_reply` 会发出用户可见的消息。项目绑定用于选择默认应用，持有管理令牌的客户端还能访问同一收件箱的其他应用。参见[接口参考](api-reference.md)。

## 可选的本地守护进程

首次使用先检查实际策略，再前台运行。已有配置可能开启了自动处理。

```sh
shipbox daemon bind-repo demo-web "$PWD"
shipbox daemon policy --app demo-web --json
shipbox daemon run --app demo-web
```

从另一个终端检查 `http://127.0.0.1:4195/api/health` 的 `sseConnected`。连通后再提交一条测试反馈，在 [Metrix.Bar](../dashboards/README.md) 或 `shipbox daemon work-orders --app demo-web` 查看。启用模型前阅读[执行权限](hooks-and-runners.md)。

按 Ctrl+C 停止前台守护进程。在原终端执行 `kill "$inbox_pid"` 停止测试收件箱，再执行 `unset SHIPBOX_ADMIN_TOKEN SHIPBOX_INBOX_URL` 清除环境变量。
