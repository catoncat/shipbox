# Shipbox

> [English](README.md) | **简体中文** · **项目官网**：[m0m.app/shipbox](https://m0m.app/shipbox/)

**面向 Web 产品的 AI 原生反馈收件箱、本地 MCP 服务与隔离 `git worktree` 编码 Agent 守护进程。**

Shipbox 打通了「线上用户圈选页面问题 → 编码 Agent（Claude Code / Codex / Cursor / Antigravity 或任意 CLI）自动看图定位、修复、验证、上线并回复用户」的完整闭环——底层仅依赖 **Bun + SQLite + 本地磁盘**，无需第三方 SaaS 或重型数据库。

> **刚接触 Shipbox？** 先看 [**从零到全自动闭环：真实生产落地指南**](docs/getting-started.zh-CN.md)（包含两套脱敏真实业务示例，讲清从 15 分钟快速接入到无人值守自动上线的全部步骤）。

## 30 秒本地体验

```bash
git clone https://github.com/catoncat/shipbox.git
cd shipbox
bun install
bun run demo
```

浏览器打开 `http://127.0.0.1:4199`，点击右下角悬浮胶囊圈选任意指标卡片提交反馈，即可看到标注截图、DOM 锚点与脱敏后的控制台/网络报错实时落入本地收件箱。

---

## 架构：三个可按需组合的 Unix 分层

每一层都可以独立使用，无需一步到位：

```
浏览器端 (@shipbox/widget, MIT)
   │  页面截图 + 框选标注 + DOM 锚点 + 脱敏诊断日志 + 前端报错信标
   ▼
自托管收件箱 (@shipbox/server, AGPL-3.0)
   │  Hono + bun:sqlite (WAL) + 本地磁盘 + 实时 SSE 流 (/v1/admin/events)
   ├─────────────────────────────────────────────┐
   ▼                                             ▼
第 2 层：CLI 与 MCP (@shipbox/cli)            第 3 层：后台守护进程 (@shipbox/daemon，可选)
   • `shipbox mcp`（8 个按仓隔离的 MCP 工具）      • 实时消费云端 SSE（`shipboxd`）
   • `shipbox feedback / errors / release`       • Safe by Default 默认只读提醒（`mode: "notify"`）
   • `dev-cost` 多 Agent 成本账本                 • 隔离 `git worktree` 自动修复（`claude` / `codex` / `agy-acp` / 自定义 `command`）
                                                 • 单文件生命周期钩子（`~/.config/shipbox/hooks.ts`）
                                                 • 可选 macOS 菜单栏控制台（`integrations/metrix-bar`）
```

完整说明见：[真实生产落地指南](docs/getting-started.zh-CN.md) · [架构与设计理念](docs/architecture.md) · [API 参考](docs/api-reference.md) · [Hooks 与 Runner 指南](docs/hooks-and-runners.md) · [组件国际化与主题](docs/widget-theming.md)。

---

## 内置 Agent Skills（`skills/`）

与其手写接入胶水代码，不如直接把内置 `SKILL.md` 交给你的编码 Agent 帮你落地：

| Skill | 你的编码 Agent 会自动帮你完成什么 |
| :--- | :--- |
| [`skills/shipbox-integrate/SKILL.md`](skills/shipbox-integrate/SKILL.md) | 在你的 Web 项目中接入 `<script src=".../widget.js">`、可选的 `sba1.` 身份签名与团队可见范围、生成 `.shipbox.json` 并配置 `shipbox mcp`。 |
| [`skills/shipbox-selfhost/SKILL.md`](skills/shipbox-selfhost/SKILL.md) | 用 Docker Compose 或 `systemd` + 反向代理部署 `@shipbox/server`（含 SSE 防缓冲配置）与 SQLite 在线备份。 |
| [`skills/shipbox-customize/SKILL.md`](skills/shipbox-customize/SKILL.md) | 配置你自己的 `AgentRunner`（`claude` / `codex` / `agy-acp` / `command`）、编写 `~/.config/shipbox/hooks.ts` 钩子并配置开机自启。 |

---

## 快速开始

### 1. 自托管收件箱（Docker Compose）

```bash
export SHIPBOX_ADMIN_TOKEN="$(openssl rand -hex 24)"
export SHIPBOX_BOOTSTRAP_APPS_JSON='[{"appId":"my-app","name":"My App","allowedOrigins":["https://app.example.com","http://localhost:5173"]}]'
docker compose up -d --build
curl -fsS http://127.0.0.1:4190/health
```

### 2. 前端嵌入反馈组件（`@shipbox/widget`，MIT 许可）

```html
<script
  defer
  src="https://inbox.example.com/widget.js"
  data-app="my-app"
  data-key="sbk_your_ingest_key"
  data-locale="auto"
  data-mode="pill"
></script>
```

- 默认 `data-locale="auto"` 自动识别中英文，支持 `--shipbox-*` CSS 变量换肤与深浅色自适应（见 [`docs/widget-theming.md`](docs/widget-theming.md)）。
- 可选接入后端 HMAC-SHA256 身份断言（`@shipbox/core` 的 `signReporterAssertion`），支持 `self` / `group` / `all` 团队可见范围与应用内多轮回复。

### 3. 通过 MCP 接入你的编码 Agent

安装本机 CLI 命令（写入 `~/.local/bin/shipbox` 与 `dev-cost`）：

```bash
bun run install:local
shipbox init --app my-app --inbox https://inbox.example.com
```

在 Claude Code / Codex / Cursor / Antigravity 的 MCP 配置中加入：

```json
{
  "mcpServers": {
    "shipbox": {
      "command": "shipbox",
      "args": ["mcp"]
    }
  }
}
```

内置 8 个按项目作用域隔离的 MCP 工具：`feedback_list`、`feedback_get`、`feedback_update`、`feedback_reply`、`requirements_digest`、`errors_list`、`error_get`、`dev_cost_summary`。

### 4. 可选：启动后台守护进程（`shipboxd`）

`shipboxd` 默认 **Safe by Default**（`mode: "notify"`、`triage.engine: "heuristic"`、`allowAutoShip: false`）：

```bash
shipbox daemon bind-repo my-app /path/to/my-app
shipbox daemon run
```

准备好开启自动分诊与隔离 worktree 自动修复时：

```bash
shipbox daemon policy \
  --mode acp-triage \
  --engine claude \
  --runner claude \
  --triage-model claude-haiku-4-5 \
  --worker-model claude-sonnet-4-6 \
  --auto-bugfix true \
  --hooks-module ~/.config/shipbox/hooks.ts
```

可以给分诊和简单工单分别配置执行器支持的低成本模型：

```bash
shipbox daemon policy --triage-model gemini-4-hydrogen-low --economy-worker-model gemini-4-hydrogen-medium
```

启用模型分诊后，范围明确的小改动走低成本模型，复杂或尚未分类的工单沿用 `dispatch.workerModelByTrack`。分诊建议会保存在工单上，之后手动执行也会沿用；明确指定 `run-acp --model <id>` 时以手动选择为准。可以用 `--app <id>` 单独配置应用，或用 `--no-economy-worker-model` 在当前配置范围关闭低成本派单。

配置为系统后台服务：
- **macOS（`launchd`）**：`shipbox daemon install`（安装 `dev.shipbox.daemon`）
- **Linux（`systemd --user`）**：`shipbox daemon install` 会输出可直接保存的 `~/.config/systemd/user/shipboxd.service`

---

## 本地开发与验证

```bash
bun run lint        # oxlint 检查 packages/、integrations/、scripts/
bun run typecheck   # TypeScript 严格类型检查
bun run build       # 构建 widget.iife.js + dashboards/shipbox-inbox.bar 并做类型检查
bun test            # 全量单元与集成测试
```

## 双轨开源许可

- **`packages/core/`**（`@shipbox/core`）与 **`packages/widget/`**（`@shipbox/widget`）：**MIT License** — 可零顾虑直接嵌入闭源或商业 Web 应用。
- **仓库根目录、`packages/server/`、`packages/daemon/`、`packages/cli/`、`integrations/metrix-bar/`**：**AGPL-3.0-only**（[`LICENSE`](LICENSE)）。

详情见 [`LICENSING.md`](LICENSING.md)，安全漏洞披露见 [`SECURITY.md`](SECURITY.md)。
