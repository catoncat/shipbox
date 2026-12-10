---
name: shipbox-integrate
description: Integrate Shipbox into an existing web application (frontend widget, optional HMAC reporter identity & team scope, optional server error beacon, project .shipbox.json binding, and MCP configuration).
---

# Shipbox Integration Playbook

Use this skill when wiring Shipbox into a target web application repository. Adapt every step to the host project's actual framework, authentication layer, and reverse-proxy setup — do not guess or leave placeholder credentials in git.

## Prerequisites

Ask or confirm with the user:
1. **Inbox URL** (e.g., `https://inbox.example.com` or `http://127.0.0.1:4190`)
2. **App ID** (lowercase alphanumeric + hyphens/underscores, e.g., `my-web-app`)
3. **Allowed Origins** (e.g., `https://app.example.com`, `http://localhost:5173`)
4. **Optional authenticated reporter identity**: Does the host app have logged-in users who should see their own feedback threads (`viewScope: 'self' | 'group' | 'all'`)?

## Step 1: Register the App & Bind the Repository

If the user has `shipbox` installed and configured (`~/.config/shipbox/config.json` with `inbox.url` and `inbox.adminToken`):

```bash
shipbox init --app <appId> --inbox <inboxUrl>
shipbox feedback register-app <appId> \
  --name "<App Display Name>" \
  --origin "https://app.example.com" \
  --origin "http://localhost:5173"
```

Record the generated `ingestKey` (`sbk_...`) and optional `reporterSecret` in the host app's environment variables — **never** commit secrets into `.shipbox.json`.

Verify `.shipbox.json` at the repository root contains only non-secret metadata:

```json
{
  "appId": "<appId>",
  "inboxUrl": "https://inbox.example.com",
  "releaseNotes": {
    "dir": "release-notes",
    "watchPaths": ["src"]
  }
}
```

## Step 2: Embed the Feedback Widget (`@shipbox/widget`, MIT)

Choose one of two clean approaches based on the host app:

### Option A: Zero-Build `<script>` Tag (Recommended)

Add to the host app's HTML entry (`index.html`, layout template, etc.):

```html
<script
  defer
  src="https://inbox.example.com/widget.js"
  data-app="<appId>"
  data-key="<ingestKey>"
  data-locale="auto"
  data-mode="pill"
></script>
```

Supported `data-*` attributes:
- `data-app`: Required app ID.
- `data-key`: Required public ingest key (`sbk_...`).
- `data-endpoint`: Explicit inbox base URL (optional; defaults to the script's origin + subpath).
- `data-locale`: `"auto"` (default, follows `document.documentElement.lang` / `navigator.language`), `"en"`, or `"zh"`.
- `data-mode`: `"pill"` (default floating capsule) or `"menu"` (headless mode; trigger via your own button calling `window.ShipboxFeedback.open()`).
- `data-theme`: `"auto"` (default), `"light"`, or `"dark"`.
- `data-error-reporting`: `"true"` (default) or `"false"` to disable the automatic frontend error beacon.

Pass user/group context after login (do not put secrets in context):

```ts
window.ShipboxFeedback?.setContext({
  user: currentUser.name,
  role: currentUser.role,
  group: currentUser.teamName,
});
```

### Option B: Programmatic Mount (SPA / Custom Button)

Import `mountShipboxFeedback` from `@shipbox/widget` (MIT) and call `mountShipboxFeedback({ endpoint, appId, ingestKey, locale: 'auto', mode: 'menu' })`, then wire your own sidebar/help button to `handle.open()`.

If you want the widget to match the host app's palette, override `--shipbox-*` CSS custom properties on `:root` (or `[data-shipbox-root="true"]`) and pass `theme: 'auto' | 'light' | 'dark'` (or `data-theme`). See `docs/widget-theming.md`.

## Step 3: Authenticated Reporter Threads & Group Scope (Optional)

To let logged-in users view their feedback history, receive agent replies, or collaborate across a team/group (`viewScope: 'self' | 'group' | 'all'`):

1. Keep `SHIPBOX_REPORTER_SECRET` on the host app's **backend** (never in browser code).
2. Add a backend endpoint (e.g., `GET /api/shipbox/reporter-token`) that verifies the user's session and signs an `sba1.` HMAC-SHA256 assertion using `signReporterAssertion` from `@shipbox/core` (MIT):

```ts
import { signReporterAssertion } from '@shipbox/core';

const token = signReporterAssertion(process.env.SHIPBOX_REPORTER_SECRET!, {
  appId: '<appId>',
  sub: session.userId,
  name: session.displayName,
  viewScope: session.isAdmin ? 'all' : session.managedGroups.length ? 'group' : 'self',
  groups: session.managedGroups,
  ttlSec: 3600,
});
```

3. On the frontend, pass `getReporterAssertion` (or call `window.ShipboxFeedback?.setReporterAssertion(token)` / refresh before expiry):

```ts
window.ShipboxFeedback?.setReporterAssertion(token);
```

4. If you want strict identity enforcement, enable `requireAssertion: true` on the app in Shipbox Server.

## Step 4: Connect Local Coding Agents via MCP

Register `shipbox mcp` in the developer's coding agent MCP config (Claude Code, Codex, Antigravity, Cursor):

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

This exposes 8 project-scoped tools (`feedback_list`, `feedback_get`, `feedback_update`, `feedback_reply`, `requirements_digest`, `errors_list`, `error_get`, `dev_cost_summary`).

## Step 5: Verify End-to-End

1. Start the host app locally and open it in a browser.
2. Open the Shipbox widget, annotate a UI element, and submit a test report.
3. Verify the report arrives via `shipbox feedback list --cwd <repoRoot>` and downloads the annotated screenshot via `shipbox feedback get <id> --cwd <repoRoot>`.
4. Mark the test report resolved (`shipbox feedback update <id> --status resolved --note "Verified integration"`).
