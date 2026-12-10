# 从零到全自动闭环：真实生产落地指南

> [English](getting-started.md) | [简体中文](getting-started.zh-CN.md)

Shipbox 默认遵循 **Safe by Default（安全优先）**，你不需要第一天就把代码修改和上线权限交给 AI。绝大多数团队会按**三个渐进阶段**接入，停在最适合自己的那一层即可：

| 阶段 | 你能获得的效果 | 接入耗时 | 需要的组件 |
| :--- | :--- | :--- | :--- |
| **阶段 1：收集反馈 → Agent 可见** | 用户在页面上圈选报错并截图；你的编码 Agent 通过 MCP 直接看图、修代码并在应用内回复用户。 | 约 15 分钟 | `@shipbox/server` + `@shipbox/widget` + `shipbox mcp` |
| **阶段 2：无人值守分诊、修复并上线** | `shipboxd` 实时监听云端 SSE，自动分诊、在隔离 `git worktree` 中修 Bug、跑校验、合入部署并回复用户。 | +30 分钟 | `shipboxd` + 一键校验/发布脚本 + 清晰的 `AGENTS.md` |
| **阶段 3：个性化通知、路由与操控面** | 飞书/企微/Slack 告警、自定义终端接管、多账号/多 Key 路由，或 macOS 菜单栏看板。 | 按需选配 | `~/.config/shipbox/hooks.ts` + 可选 Metrix.Bar |

```mermaid
flowchart LR
  U["1. 用户在页面圈选反馈<br/>(@shipbox/widget)"] --> S["2. 自托管收件箱<br/>(Hono + SQLite + SSE)"]
  S -->|"阶段 1（手动触发）"| MCP["你的编码 Agent<br/>通过 shipbox mcp 拉取"]
  S -->|"阶段 2（守护进程）"| D["shipboxd<br/>自动分诊 → 隔离 Worktree 修复"]
  D --> V["verifyCommand 校验 +<br/>高危 Diff 复核"]
  V -->|"allowAutoShip: true"| SH["shipCommand<br/>合入主干 → 部署 → 回复用户"]
  D -.->|"阶段 3（可选增强）"| H["hooks.ts 通知 / 菜单栏 /<br/>终端接管"]
```

---

## 我们自己是怎么跑在生产环境里的？（脱敏实例）

我们自己跑的就是这同一套公开仓库代码（无任何私有分支），用**一台小 VPS + 一台本机开发机**同时驱动**两款完全不同技术栈的线上业务**：

- **示例 A — `acme-ops`（内部经营工作台）**：前端 SPA + Bun/Node 后端 + 自建 VPS 部署脚本，员工、主管、管理员日常高频使用。
- **示例 B — `acme-studio`（SaaS 创作应用）**：Next.js 应用 + `pnpm` 构建 + 推送主干自动部署 + `.env.local` 本地环境变量。

下面按阶段拆解这两个真实场景的完整接法，你可以直接套用到自己的项目。

---

## 阶段 1：跑通「用户反馈 → Agent 看图修复并回复」

### 1.1 部署一个共享的云端收件箱

一台最便宜的云主机即可同时服务多个业务应用（SQLite + 本地磁盘，无需额外数据库）：

```bash
export SHIPBOX_ADMIN_TOKEN="$(openssl rand -hex 24)"
export SHIPBOX_BOOTSTRAP_APPS_JSON='[
  {"appId":"acme-ops","name":"Acme Ops","allowedOrigins":["https://ops.example.com","http://localhost:5173"]},
  {"appId":"acme-studio","name":"Acme Studio","allowedOrigins":["https://studio.example.com","http://localhost:3000"]}
]'
docker compose up -d --build
```

> **反向代理注意（Caddy / Nginx / Cloudflare）**：可以挂独立域名（`https://inbox.example.com`），也可以挂在现有业务域名子路径下（如 `https://ops.example.com/shipbox`）。务必对 `/v1/admin/events`（SSE 长连接）**关闭代理缓冲**，并放行至少 `10 MB` 请求体（用于截图和附件上传）。参考 `deploy/Caddyfile.snippet` 与 `skills/shipbox-selfhost/SKILL.md`。

### 1.2 给每个业务仓库加上 `.shipbox.json`（不含密钥）

**示例 A（`acme-ops/.shipbox.json`）** — 前后端同仓 + 发版说明门禁：

```json
{
  "appId": "acme-ops",
  "inboxUrl": "https://inbox.example.com",
  "releaseNotes": {
    "dir": "release-notes",
    "watchPaths": ["web/src", "server/src"]
  }
}
```

**示例 B（`acme-studio/.shipbox.json`）** — Next.js 项目，需要在隔离 worktree 中复用 `.env.local`：

```json
{
  "appId": "acme-studio",
  "inboxUrl": "https://inbox.example.com",
  "releaseNotes": {
    "dir": "release-notes",
    "watchPaths": ["src"]
  },
  "worktree": {
    "linkIgnoredPaths": [".env.local"]
  }
}
```

> `worktree.linkIgnoredPaths` 会在 `shipboxd` 创建隔离 worktree 时，把主仓库的 `.env.local` 安全软链进去（不进 Git），让后台 Worker 能直接构建和跑测试。

### 1.3 前端嵌入反馈组件（悬浮胶囊 vs 融入自有菜单）

- **最简接入（悬浮胶囊）** — 在 `index.html` 加一行 `<script>`：

```html
<script
  defer
  src="https://inbox.example.com/widget.js"
  data-app="acme-studio"
  data-key="sbk_你的公开ingestKey"
  data-locale="auto"
  data-mode="pill"
></script>
```

- **无感融入业务导航（`acme-ops` 采用的方式）** — 使用 `mode: 'menu'` 隐藏默认悬浮按钮，绑定到应用自己侧边栏/顶栏的“问题反馈”入口，并订阅未读数显示红点：

```ts
window.ShipboxFeedback?.mount({
  endpoint: 'https://inbox.example.com',
  appId: 'acme-ops',
  ingestKey: import.meta.env.VITE_SHIPBOX_INGEST_KEY,
  mode: 'menu',
  locale: 'auto',
});

// 订阅未读数，挂到你自己导航栏的角标上
window.ShipboxFeedback?.subscribe(({ unreadCount }) => {
  setBadgeCount(unreadCount);
});
```

### 1.4 可选：对接业务登录态与分组可见范围（`sba1.`）

不接后端鉴权也能用（按浏览器匿名标识追踪）。如果你的应用有真实账号与角色（例如普通成员只看自己、小组负责人看本组、管理员看全部），在业务后端加一个小接口，调用 `@shipbox/core`（MIT 协议）签发断言：

```ts
import { signReporterAssertion } from '@shipbox/core';

// 在你的已登录接口 GET /api/feedback-session 中签发
const assertion = signReporterAssertion(process.env.SHIPBOX_REPORTER_SECRET!, {
  appId: 'acme-ops',
  sub: user.id,
  name: user.displayName,
  viewScope: user.isAdmin ? 'all' : user.managedGroups.length ? 'group' : 'self',
  groups: user.managedGroups, // 例如 ['华北区']
  ttlSec: 24 * 60 * 60,
});
```

前端登录后喂给组件即可：

```ts
window.ShipboxFeedback?.setContext({ user: user.displayName, role: user.role, group: user.groupName });
window.ShipboxFeedback?.setReporterAssertion(assertion);
```

### 1.5 可选：后端异常自动上报（`sbs1.`）

前端 JS 报错会自动被 Widget 捕获上报。如果希望后端 500 异常也汇总进同一个错误池（让 Agent 通过 `errors_list` / `error_get` 直接排查），用 `@shipbox/core` 里的 `signServerErrorAuth` 签名后 POST 到 `/v1/errors/server` 即可。

### 1.6 把 `shipbox mcp` 接进你的编码 Agent

在本地安装 CLI 并配进 Claude Code / Codex / Cursor / Antigravity 的 MCP 配置：

```bash
bun run install:local
shipbox init --app acme-ops --inbox https://inbox.example.com
```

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

**做到阶段 1 就已经非常好用了**：你在 `acme-ops` 仓库里直接对自己的编码 Agent 说「看看 Shipbox 里有什么未处理反馈」，它就会自动调 `feedback_list` → `feedback_get`（把标注截图和脱敏后的报错日志拉到本地）→ 定位修复 → 调 `feedback_reply(..., status="resolved")` 通知提报用户。

> **偷懒技巧**：上面 1.2–1.5 不用自己手敲，直接把仓库内置的 [`skills/shipbox-integrate/SKILL.md`](../skills/shipbox-integrate/SKILL.md) 喂给你的编码 Agent，让它读完你的业务代码自动帮你接好。

---

## 阶段 2：跑通「无人值守分诊 + 自动修复并上线」（`shipboxd`）

开源代码里已经自带完整的后台引擎。能不能稳稳跑到「无人值守全自动上线」，真正决定成败的是**目标业务仓库必须具备以下 3 个工程条件**：

### 2.1 前置条件一：非交互式的一键校验与一键发布脚本（最关键）

后台 Worker 不会点网页按钮，也不会手动输密码，因此目标仓库必须能用一条命令完成验收和发布：

- **示例 A（`acme-ops`）**：在根目录 `package.json` 写了 `"sync"` 脚本：
  ```json
  {
    "scripts": {
      "sync": "shipbox release check && git push origin main && ./scripts/deploy-cloud.sh"
    }
  }
  ```
  `shipboxd` 会自动识别 `scripts.sync` 作为默认 `shipCommand`，并在仓级互斥锁下串行合入主干、执行部署；如果部署失败（非 0 退出），自动回滚主干，避免把线上搞挂。
- **示例 B（`acme-studio`）**：使用推送即自动部署平台（如 Vercel / Cloudflare / Railway），所以在 `~/.config/shipbox/daemon.json` 里按项目显式配置：
  ```json
  "perApp": {
    "acme-studio": {
      "dispatch": {
        "verifyCommand": "pnpm lint && pnpm build",
        "shipCommand": "shipbox release check && git push origin main"
      }
    }
  }
  ```

### 2.2 前置条件二：目标仓库有清晰的 `AGENTS.md`

无人值守 Worker 跑在你的业务仓库里时，会严格遵守你仓库里的 `AGENTS.md`。最有效的 4 件事：
1. 写清如何运行本地验证（`lint`、`typecheck`、核心测试或无头浏览器走查）；
2. 写清哪些目录/改动属于高危（数据库迁移、支付、鉴权），遇到时应停下来交由人工拍板；
3. 写清发版说明与提交规范（如 `shipbox release write`）；
4. 明确禁止占位代码或跳过验证。

### 2.3 前置条件三：显式打开自动化策略（`~/.config/shipbox/daemon.json`）

绑定本地业务仓库，选好你本机已安装并登录的 Agent CLI（`claude`、`codex`、`agy-acp` 或任意自定义 `command`）：

```bash
shipbox daemon bind-repo acme-ops /path/to/acme-ops
shipbox daemon bind-repo acme-studio /path/to/acme-studio

# 推荐先从「自动分诊 + 隔离修复，人工确认上线」起步
shipbox daemon policy \
  --mode acp-triage \
  --engine claude \
  --runner claude \
  --triage-model claude-haiku-4-5 \
  --worker-model claude-sonnet-4-6 \
  --auto-bugfix true \
  --auto-reply true \
  --auto-ship false
```

跑顺 2–3 单、确认 `verifyCommand`、`shipCommand` 与内置的高危 Diff 复核都靠谱之后，再把 `--auto-ship true` 打开（可全局开，也可以只给单个项目开：`--app acme-studio --auto-ship true`）。

一份真实的多项目 `~/.config/shipbox/daemon.json` 示例：

```json
{
  "mode": "acp-triage",
  "hooksModule": "~/.config/shipbox/hooks.ts",
  "triage": {
    "enabled": true,
    "engine": "claude",
    "model": "claude-haiku-4-5",
    "includeScreenshot": true,
    "autoCloseNoise": true,
    "autoReplyNeedsInfo": true,
    "autoRunBugfix": true,
    "autonomousDefault": true
  },
  "dispatch": {
    "runner": "claude",
    "maxConcurrentWorkers": 3,
    "allowAutoShip": true,
    "highRiskReview": true,
    "highRiskReviewModel": "claude-sonnet-4-6",
    "workerModelByTrack": {
      "A": "claude-sonnet-4-6",
      "B": "claude-opus-4-6",
      "C": "claude-sonnet-4-6"
    }
  },
  "repoPaths": {
    "acme-ops": "/path/to/acme-ops",
    "acme-studio": "/path/to/acme-studio"
  },
  "perApp": {
    "acme-studio": {
      "dispatch": {
        "verifyCommand": "pnpm lint && pnpm build",
        "shipCommand": "shipbox release check && git push origin main"
      }
    }
  }
}
```

配置开机常驻：
- **macOS（`launchd`）**：运行 `shipbox daemon install`（安装 `dev.shipbox.daemon`），用 `shipbox daemon status` 检查。
- **Linux（`systemd --user`）**：运行 `shipbox daemon install`，按输出将单元文件保存到 `~/.config/systemd/user/shipboxd.service` 并 `systemctl --user enable --now shipboxd.service`。

---

## 阶段 3：按自己习惯定制通知、路由与操控面（可选）

出于 KISS 原则，Shipbox 故意不做臃肿的 Web 后台，也不硬编码任何聊天软件或账号池。所有团队个性化逻辑都集中在你本机的一个文件：**`~/.config/shipbox/hooks.ts`**。

### 示例 `~/.config/shipbox/hooks.ts`（群机器人通知 + 敏感模块拦停 + 按项目切 API Key）

```ts
import type { ShipboxDaemonHooks } from '@shipbox/daemon';

const hooks: ShipboxDaemonHooks = {
  // 1. 收到新反馈时推送到飞书 / 企微 / Slack / Discord 群机器人
  async onFeedbackReceived({ event }) {
    const webhook = process.env.TEAM_WEBHOOK_URL;
    if (!webhook || event.eventType !== 'feedback.created') return;
    await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: `[Shipbox/${event.appId}] 新反馈：${event.payload.title ?? event.threadId}`,
      }),
    });
  },

  // 2. 涉及账单/支付/迁移等敏感需求时强制转人工确认
  async afterTriage({ workOrder, verdict }) {
    if (verdict.route === 'auto_acp' && /账单|支付|billing|payment|migration/i.test(workOrder.title)) {
      return { ...verdict, route: 'needs_human', reason: '涉及敏感模块，需人工确认后再动代码' };
    }
  },

  // 3. 按项目路由不同 API Key / 模型账号池（例如多账号错峰）
  async resolveExecution({ model, appId }) {
    if (appId === 'acme-ops' && process.env.WORK_ANTHROPIC_API_KEY) {
      return { model, env: { ANTHROPIC_API_KEY: process.env.WORK_ANTHROPIC_API_KEY } };
    }
    return { model };
  },

  // 4. 中途人工接管（可自定义拉起 tmux / Ghostty / Cursor 指向 worktreePath）
  async onHandoff({ workOrder, worktreePath, repoRoot }) {
    const targetDir = worktreePath || repoRoot;
    console.log(`[handoff] 请在终端或 IDE 打开 ${workOrder.id}：${targetDir}`);
    return { handled: false }; // 若你自己在钩子里拉起了终端，返回 { handled: true, targetRef }
  },

  // 5. 自动合入上线后发一条上线播报
  async onShipped({ workOrder }) {
    const webhook = process.env.TEAM_WEBHOOK_URL;
    if (!webhook) return;
    await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `已自动上线 [${workOrder.appId}] ${workOrder.title}` }),
    });
  },
};

export default hooks;
```

### 日常怎么查看和操控工单？

按你的系统和习惯任选一种：
- **命令行（macOS & Linux 通用）**：
  - `shipbox daemon work-orders --open` — 查看在途与待审核工单
  - `shipbox daemon ship <workOrderId>` — 手动确认合入、验证并部署某个 `ready_review` 工单
  - `shipbox daemon logs --tail 100` — 查看守护进程运行日志
  - `shipbox daemon restart` — 改完 `hooks.ts` 后热重载（不中断正在跑的 Worker）
- **本机 HTTP 控制 API（`http://127.0.0.1:4195`）**：可自行接 Raycast、TUI 或内部小看板（接口见 [`docs/api-reference.md`](api-reference.md)）。
- **macOS 可选菜单栏与灵动岛看板**：如果使用 [Metrix.Bar](https://metrix.bar)，可直接导入仓库预编译好的 [`dashboards/shipbox-inbox.bar`](../dashboards/shipbox-inbox.bar)，一站式看截图、实时执行进度、一键合入上线与回复用户。

---

## 上线前快速自检清单

1. **收件箱健康**：`curl -fsS https://inbox.example.com/health` 返回 `{"ok":true,"service":"shipbox-inbox","version":"0.5.0"}`。
2. **采集闭环**：在你的业务页点开组件圈选并提交一条测试反馈 → 执行 `shipbox feedback list --cwd /你的项目` 能看到条目，`shipbox feedback get <id>` 能拉下截图。
3. **守护进程在线**：`shipbox daemon status` 显示 `sse=true` 且能看到已绑定的项目。
4. **渐进放权**：前 2–3 单建议保持 `allowAutoShip: false`，先检查 AI 在隔离 worktree 里的改动质量并手动执行 `shipbox daemon ship <workOrderId>`，验证顺畅后再开启自动上线。
