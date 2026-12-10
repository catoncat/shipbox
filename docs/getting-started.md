# From Zero to Autonomous Feedback-to-Ship: A Real-World Guide

> [English](getting-started.md) | [简体中文](getting-started.zh-CN.md)

Shipbox ships **Safe by Default** so you never have to trust an autonomous agent on day one. Most teams adopt it in **three progressive levels**, stopping at whichever level fits their workflow:

| Level | What You Get | Setup Time | Required Pieces |
| :--- | :--- | :--- | :--- |
| **Level 1 — Capture → Agent Sees It** | Users annotate screenshots in your app; your coding agent inspects them via MCP and replies in-app. | ~15 min | `@shipbox/server` + `@shipbox/widget` + `shipbox mcp` |
| **Level 2 — Unattended Fix & Ship** | `shipboxd` watches incoming feedback via SSE, triages it, fixes bugs in isolated `git worktree`s, verifies, ships, and replies to the user. | +30 min | `shipboxd` + one-command `verifyCommand` & `shipCommand` + clear `AGENTS.md` |
| **Level 3 — Custom Ops & Control Surface** | Team alerts (Slack / Discord / Feishu), custom terminal handoff, multi-key / model routing, or a macOS menu bar console. | Optional | `~/.config/shipbox/hooks.ts` + optional Metrix.Bar |

```mermaid
flowchart LR
  U["1. User annotates UI<br/>(@shipbox/widget)"] --> S["2. Inbox Server<br/>(Hono + SQLite + SSE)"]
  S -->|"Level 1 (Manual)"| MCP["Your Coding Agent<br/>via shipbox mcp"]
  S -->|"Level 2 (Daemon)"| D["shipboxd<br/>Triage → Isolated Worktree"]
  D --> V["verifyCommand +<br/>High-Risk Diff Review"]
  V -->|"allowAutoShip: true"| SH["shipCommand<br/>Merge → Deploy → Reply User"]
  D -.->|"Level 3 (Optional)"| H["hooks.ts / Menu Bar /<br/>Terminal Handoff"]
```

---

## How We Actually Run Shipbox in Production (Sanitized Examples)

We run this exact open-source repository across **two different production web apps** on a single developer machine and one small VPS — with zero forks:

- **Example A — `acme-ops` (Internal Operations Workbench)**: SPA frontend + Bun/Node API + self-hosted VPS deploy script. Used daily by staff, branch managers, and admins.
- **Example B — `acme-studio` (SaaS Creator App)**: Next.js app using `pnpm` + Git-push auto-deploy + `.env.local` secrets.

Below is the exact pattern both apps use, step by step.

---

## Level 1: Capture Feedback & Let Your Coding Agent Inspect It

### 1.1 Deploy One Shared Inbox Server

A single `$5/mo` VPS (or container host) serves all your apps via SQLite + local disk:

```bash
export SHIPBOX_ADMIN_TOKEN="$(openssl rand -hex 24)"
export SHIPBOX_BOOTSTRAP_APPS_JSON='[
  {"appId":"acme-ops","name":"Acme Ops","allowedOrigins":["https://ops.example.com","http://localhost:5173"]},
  {"appId":"acme-studio","name":"Acme Studio","allowedOrigins":["https://studio.example.com","http://localhost:3000"]}
]'
docker compose up -d --build
```

> **Reverse proxy tip (Nginx / Caddy / Cloudflare)**: Mount it on a dedicated domain (`https://inbox.example.com`) or a subpath (`https://ops.example.com/shipbox`). Make sure proxy buffering is **disabled** on `/v1/admin/events` (SSE) and request body limit is at least `10 MB` for screenshots/attachments. See `deploy/Caddyfile.snippet` and `skills/shipbox-selfhost/SKILL.md`.

### 1.2 Bind Each Target Repository (`.shipbox.json`)

Commit a non-secret `.shipbox.json` to each project root.

**Example A (`acme-ops/.shipbox.json`)** — SPA + backend with release-note gating:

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

**Example B (`acme-studio/.shipbox.json`)** — Next.js app that needs `.env.local` in worktrees:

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

> `worktree.linkIgnoredPaths` safely symlinks git-ignored config files (like `.env.local`) from your main checkout into isolated git worktrees so autonomous workers can build and test immediately without copying secrets into git.

### 1.3 Embed the Widget (Floating Pill vs. Native App Menu)

- **Fastest (floating pill)** — drop one `<script>` tag in `index.html`:

```html
<script
  defer
  src="https://inbox.example.com/widget.js"
  data-app="acme-studio"
  data-key="sbk_your_public_ingest_key"
  data-locale="auto"
  data-mode="pill"
></script>
```

- **Seamless in-app button (what we use in `acme-ops`)** — mount with `mode: 'menu'` so no floating pill obscures your UI, bind your own sidebar/header "Feedback" button to `window.ShipboxFeedback.open()`, and subscribe to unread counts for a red dot badge:

```ts
window.ShipboxFeedback?.mount({
  endpoint: 'https://inbox.example.com',
  appId: 'acme-ops',
  ingestKey: import.meta.env.VITE_SHIPBOX_INGEST_KEY,
  mode: 'menu',
  locale: 'auto',
});

// Show unread dot on your app's own Feedback menu item
window.ShipboxFeedback?.subscribe(({ unreadCount }) => {
  setBadgeCount(unreadCount);
});
```

### 1.4 Optional: Signed Reporter Identity & Team Visibility (`sba1.`)

Without backend auth, reporters are tracked anonymously per browser. If your app has logged-in users and roles (e.g., staff see their own threads, branch managers see their team/group, admins see all), add one small backend endpoint using `@shipbox/core` (MIT):

```ts
import { signReporterAssertion } from '@shipbox/core';

// Inside your authenticated GET /api/feedback-session route
const assertion = signReporterAssertion(process.env.SHIPBOX_REPORTER_SECRET!, {
  appId: 'acme-ops',
  sub: user.id,
  name: user.displayName,
  viewScope: user.isAdmin ? 'all' : user.managedGroups.length ? 'group' : 'self',
  groups: user.managedGroups, // e.g. ['North Team']
  ttlSec: 24 * 60 * 60,
});
```

Pass the token to the widget after login:

```ts
window.ShipboxFeedback?.setContext({ user: user.displayName, role: user.role, group: user.groupName });
window.ShipboxFeedback?.setReporterAssertion(assertion);
```

### 1.5 Optional: Backend Error Beacon (`sbs1.`)

Frontend JS errors are captured automatically by the widget. To also route backend 500s into the same Shipbox inbox (`errors_list` / `error_get`), sign a JSON POST to `/v1/errors/server` with `signServerErrorAuth` from `@shipbox/core` (MIT).

### 1.6 Connect Your Coding Agent via MCP

Install the CLI shims locally and add `shipbox mcp` to Claude Code / Codex / Cursor / Antigravity:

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

**At Level 1, you already have a huge upgrade**: open your coding agent in `acme-ops`, say *"Check open Shipbox feedback"*, and the agent calls `feedback_list` → `feedback_get` (downloads annotated screenshots + redacted console/network errors locally) → fixes the bug → calls `feedback_reply(..., status="resolved")` so the reporter gets an in-app notification.

> **Tip**: You don't have to wire any of Step 1.2–1.5 by hand — point your coding agent at [`skills/shipbox-integrate/SKILL.md`](../skills/shipbox-integrate/SKILL.md) and let it inspect your repo and wire it for you.

---

## Level 2: Unattended Triage, Worktree Fixing & Auto-Ship (`shipboxd`)

The core autonomous engine is already built into `@shipbox/daemon`. Reaching a reliable unattended loop depends on **three engineering prerequisites**:

### 2.1 Prerequisite #1: Non-Interactive Verify & Ship Commands in Target Repos

An autonomous worker can only ship safely if your target repo can verify and deploy **without mouse clicks, interactive prompts, or manual passwords**:

- **Example A (`acme-ops`)**: Has a root `package.json` script named `"sync"`:
  ```json
  {
    "scripts": {
      "sync": "shipbox release check && git push origin main && ./scripts/deploy-cloud.sh"
    }
  }
  ```
  `shipboxd` auto-detects `scripts.sync` as the default `shipCommand` and runs it under a repo-level lock (rolling back automatically if deploy exits non-zero).
- **Example B (`acme-studio`)**: Uses Git-push CI/CD (e.g., Vercel / Cloudflare / Railway), so we configure explicit commands in `~/.config/shipbox/daemon.json`:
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

### 2.2 Prerequisite #2: A Clear `AGENTS.md` in Each Target Repo

Autonomous workers inherit the target repository's `AGENTS.md`. The biggest quality multiplier is documenting 4 things clearly in your app repo's `AGENTS.md`:
1. How to run fast verification (`lint`, `typecheck`, key tests, UI smoke check).
2. Which files/directories are high-risk (migrations, billing, auth) and should pause for human review.
3. Your commit / release-note convention (`shipbox release write ...`).
4. Never leave stub code or skip verification.

### 2.3 Prerequisite #3: Opt Out of Safe-by-Default in `~/.config/shipbox/daemon.json`

Bind your local repos, pick your installed CLI runner (`claude`, `codex`, `agy-acp`, or custom `command`), and turn on the autonomy flags you are comfortable with:

```bash
shipbox daemon bind-repo acme-ops /path/to/acme-ops
shipbox daemon bind-repo acme-studio /path/to/acme-studio

# Start conservatively first: auto-triage + auto-fix in worktrees, manual ship approval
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

When you trust your `verifyCommand` + `shipCommand` + built-in high-risk diff review, enable `--auto-ship true` (globally or per app via `--app acme-studio --auto-ship true`).

Here is what a real multi-project `~/.config/shipbox/daemon.json` looks like:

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

Install `shipboxd` as a background service:
- **macOS (`launchd`)**: `shipbox daemon install` (loads `dev.shipbox.daemon`), check with `shipbox daemon status`.
- **Linux (`systemd --user`)**: `shipbox daemon install` prints the unit file to save to `~/.config/systemd/user/shipboxd.service`.

---

## Level 3: Personalizing Notifications, Routing & Takeover (Optional)

We intentionally keep Shipbox free of a heavy Web admin UI or opinionated SaaS connectors. Instead, everything personal lives in one local file: **`~/.config/shipbox/hooks.ts`**.

### Example `~/.config/shipbox/hooks.ts` (Slack/Feishu Alerts + Per-App API Routing + Terminal Handoff)

```ts
import type { ShipboxDaemonHooks } from '@shipbox/daemon';

const hooks: ShipboxDaemonHooks = {
  // 1. Notify your team chat whenever new feedback lands
  async onFeedbackReceived({ event }) {
    const webhook = process.env.TEAM_WEBHOOK_URL;
    if (!webhook || event.eventType !== 'feedback.created') return;
    await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: `[Shipbox/${event.appId}] ${event.payload.title ?? event.threadId}`,
      }),
    });
  },

  // 2. Route billing/auth tasks to human review even when auto-bugfix is on
  async afterTriage({ workOrder, verdict }) {
    if (verdict.route === 'auto_acp' && /billing|payment|migration/i.test(workOrder.title)) {
      return { ...verdict, route: 'needs_human', reason: 'Sensitive area: requires human review' };
    }
  },

  // 3. Inject custom credentials, API keys, or account slots per project/model
  async resolveExecution({ model, appId }) {
    if (appId === 'acme-ops' && process.env.WORK_ANTHROPIC_API_KEY) {
      return { model, env: { ANTHROPIC_API_KEY: process.env.WORK_ANTHROPIC_API_KEY } };
    }
    return { model };
  },

  // 4. Custom interactive takeover (e.g., open a tmux window or IDE at worktreePath)
  async onHandoff({ workOrder, worktreePath, repoRoot }) {
    const targetDir = worktreePath || repoRoot;
    console.log(`[handoff] Open ${workOrder.id} in ${targetDir}`);
    return { handled: false }; // return { handled: true, targetRef } if you spawned your own terminal
  },

  // 5. Post a release update to team chat after auto-ship succeeds
  async onShipped({ workOrder }) {
    const webhook = process.env.TEAM_WEBHOOK_URL;
    if (!webhook) return;
    await fetch(webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `Shipped [${workOrder.appId}] ${workOrder.title}` }),
    });
  },
};

export default hooks;
```

### Day-to-Day Control Surfaces

Choose whichever fits your OS and habits:
- **CLI (macOS & Linux)**:
  - `shipbox daemon work-orders --open` — list active / ready-for-review work orders
  - `shipbox daemon ship <workOrderId>` — merge, verify, and deploy a `ready_review` worktree
  - `shipbox daemon logs --tail 100` — inspect daemon activity
  - `shipbox daemon restart` — hot-reload after editing `hooks.ts` without killing running workers
- **Loopback HTTP API (`http://127.0.0.1:4195`)**: Build your own Raycast script, TUI, or internal panel against `/api/inbox`, `/api/work-orders/:id`, and `/api/policy` (see [`docs/api-reference.md`](api-reference.md)).
- **Optional macOS Menu Bar & Notch Console**: If you use [Metrix.Bar](https://metrix.bar), load the bundled [`dashboards/shipbox-inbox.bar`](../dashboards/shipbox-inbox.bar) for one-click triage, live worker progress, screenshots, and ship/reply controls.

---

## Quick Verification Checklist

1. **Inbox reachable**: `curl -fsS https://inbox.example.com/health` returns `{"ok":true,"service":"shipbox-inbox","version":"0.5.0"}`.
2. **Widget submits & captures**: Open your app, annotate an element, submit → `shipbox feedback list --cwd /path/to/app` shows the new item and `shipbox feedback get <id>` downloads the screenshot.
3. **Daemon connected**: `shipbox daemon status` shows `sse=true` and your bound apps.
4. **First safe fix**: Leave `allowAutoShip: false` for the first 2–3 real bugfixes; inspect the generated worktree diff and run `shipbox daemon ship <workOrderId>` manually before enabling `allowAutoShip: true`.
