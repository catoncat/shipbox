# Shipbox

> **English** | [简体中文](README.zh-CN.md) · **Website**: [m0m.app/shipbox](https://m0m.app/shipbox/?lang=en)

**AI-native feedback inbox, local MCP server, and isolated git-worktree coding-agent daemon for web products.**

Shipbox closes the loop between a user clicking a broken button in production and your coding agent (Claude Code, Codex, Antigravity, Cursor, or any CLI) investigating, fixing, verifying, and replying — powered by **Bun + SQLite + local disk**, with zero external SaaS or database dependencies.

> **New to Shipbox?** Read [**From Zero to Autonomous Feedback-to-Ship: A Real-World Guide**](docs/getting-started.md) ([中文实战指南](docs/getting-started.zh-CN.md)) — a concrete, 3-level walkthrough based on two real production web apps.

## Try It in 30 Seconds

```bash
git clone https://github.com/catoncat/shipbox.git
cd shipbox
bun install
bun run demo
```

Open `http://127.0.0.1:4199`, click the floating feedback pill in the bottom-right corner, annotate any KPI card, and watch the screenshot, DOM anchors, and redacted console/network diagnostics land in the local inbox immediately.

---

## Architecture: Three Composable Layers

Use only the layer you need — each layer works standalone:

```
Browser (@shipbox/widget, MIT)
   │  Screenshot + Pin/Box Annotation + DOM Anchors + Redacted Diagnostics + Error Beacon
   ▼
Self-Hosted Inbox (@shipbox/server, AGPL-3.0)
   │  Hono + bun:sqlite (WAL) + Local Disk + SSE Stream (/v1/admin/events)
   ├─────────────────────────────────────────────┐
   ▼                                             ▼
Layer 2: CLI & MCP (@shipbox/cli)             Layer 3: Daemon (@shipbox/daemon, Optional)
   • `shipbox mcp` (8 project-scoped tools)      • Live SSE subscriber (`shipboxd`)
   • `shipbox feedback / errors / release`       • Safe-by-Default policy (`mode: "notify"`)
   • `dev-cost` multi-agent token ledger         • Isolated `git worktree` fixes via `claude` / `codex` / `agy-acp` / `command`
                                                 • Single-file hooks (`~/.config/shipbox/hooks.ts`)
                                                 • Optional macOS menu bar UI (`integrations/metrix-bar`)
```

See [`docs/getting-started.md`](docs/getting-started.md) ([中文](docs/getting-started.zh-CN.md)), [`docs/architecture.md`](docs/architecture.md), and [`docs/api-reference.md`](docs/api-reference.md) for full walkthroughs and specs.

---

## Built-in Agent Skills (`skills/`)

Rather than hand-configuring glue code, point your coding agent at Shipbox's bundled `SKILL.md` playbooks:

| Skill | What Your Coding Agent Does |
| :--- | :--- |
| [`skills/shipbox-integrate/SKILL.md`](skills/shipbox-integrate/SKILL.md) | Embeds `<script src=".../widget.js">`, wires optional HMAC reporter identity (`sba1.`) & group scope, creates `.shipbox.json`, and configures `shipbox mcp`. |
| [`skills/shipbox-selfhost/SKILL.md`](skills/shipbox-selfhost/SKILL.md) | Deploys `@shipbox/server` via Docker Compose or `systemd` + Nginx (with SSE proxy buffering disabled) and configures backups. |
| [`skills/shipbox-customize/SKILL.md`](skills/shipbox-customize/SKILL.md) | Configures your preferred `AgentRunner` (`claude` / `codex` / `agy-acp` / `command`), authors `~/.config/shipbox/hooks.ts`, and installs `launchd` or `systemd --user`. |

---

## Quick Start

### 1. Self-Host the Inbox Server (Docker Compose)

```bash
export SHIPBOX_ADMIN_TOKEN="$(openssl rand -hex 24)"
export SHIPBOX_BOOTSTRAP_APPS_JSON='[{"appId":"my-app","name":"My App","allowedOrigins":["https://app.example.com","http://localhost:5173"]}]'
docker compose up -d --build
curl -fsS http://127.0.0.1:4190/health
```

### 2. Embed the Widget (`@shipbox/widget`, MIT)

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

- Auto-detects English (`en`) or Chinese (`zh`) via `data-locale="auto"`, customizable via CSS variables (`--shipbox-*`) and light/dark mode. See [`docs/widget-theming.md`](docs/widget-theming.md).
- Supports optional HMAC-SHA256 signed reporter sessions (`signReporterAssertion` from `@shipbox/core`) with `self` / `group` / `all` visibility scopes so users can follow agent replies in-app.

### 3. Connect Your Coding Agent via MCP

Install local CLI shims (`shipbox` and `dev-cost` into `~/.local/bin`):

```bash
bun run install:local
shipbox init --app my-app --inbox https://inbox.example.com
```

Add to your coding agent's MCP config (Claude Code, Codex, Cursor, Antigravity):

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

Available project-scoped MCP tools (8):
`feedback_list`, `feedback_get`, `feedback_update`, `feedback_reply`, `requirements_digest`, `errors_list`, `error_get`, `dev_cost_summary`.

### 4. Optional: Run the Local Daemon (`shipboxd`)

`shipboxd` ships **Safe by Default** (`mode: "notify"`, `triage.engine: "heuristic"`, `allowAutoShip: false`):

```bash
shipbox daemon bind-repo my-app /path/to/my-app
shipbox daemon run
```

When you are ready for automated triage and isolated worktree bugfixes:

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

For cost-aware dispatch, set an intake model and an economy worker model supported by your runner:

```bash
shipbox daemon policy --triage-model gemini-4-hydrogen-low --economy-worker-model gemini-4-hydrogen-medium
```

With model-based triage enabled, Shipbox assigns clearly scoped fixes to the economy model and uses `dispatch.workerModelByTrack` for complex or unclassified work. The recommendation is stored on the work order and reused by `run-acp`. An explicit `run-acp --model <id>` takes precedence. Use `--app <id>` to configure a single app, or `--no-economy-worker-model` to disable economy routing in that scope.

Install as a background service:
- **macOS (`launchd`)**: `shipbox daemon install` (installs `dev.shipbox.daemon`)
- **Linux (`systemd --user`)**: `shipbox daemon install` prints a ready-to-save `~/.config/systemd/user/shipboxd.service` unit

See [`docs/hooks-and-runners.md`](docs/hooks-and-runners.md) for custom CLI runners and all 7 `hooks.ts` lifecycle hooks.

---

## Development & Verification

```bash
bun run lint        # oxlint across packages/, integrations/, scripts/
bun run typecheck   # TypeScript strict check
bun run build       # builds widget.iife.js + dashboards/shipbox-inbox.bar + typecheck
bun test            # full unit & integration test suite
```

## Licensing (Dual-Scope)

- **`packages/core/`** (`@shipbox/core`) and **`packages/widget/`** (`@shipbox/widget`): **MIT License** — embed freely in commercial and closed-source web apps.
- **Repository root, `packages/server/`, `packages/daemon/`, `packages/cli/`, `integrations/metrix-bar/`**: **AGPL-3.0-only** ([`LICENSE`](LICENSE)).

See [`LICENSING.md`](LICENSING.md) for details and [`SECURITY.md`](SECURITY.md) for vulnerability reporting.
