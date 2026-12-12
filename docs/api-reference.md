# Shipbox API Reference

This document covers all four public interfaces in Shipbox `v0.5.0`:
1. Cloud Inbox HTTP & SSE API (`@shipbox/server`)
2. Local MCP Tools (`shipbox mcp`)
3. Daemon Loopback Control API (`shipboxd`, `127.0.0.1:4195`)
4. Configuration Files (`.shipbox.json`, `~/.config/shipbox/config.json`, `~/.config/shipbox/daemon.json`)

---

## 1. Cloud Inbox HTTP & SSE API (`@shipbox/server`)

### Public / Health Routes

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | None | Returns `{ ok: true, service: "shipbox-inbox", version: "0.5.0" }` |
| `GET` | `/widget.js` | None | Serves compiled `@shipbox/widget` bundle (`widget.iife.js`) |

### Ingest & Reporter Routes

Headers:
- `X-Shipbox-Key: <ingestKey>` (required)
- `Origin: <allowedOrigin>` (must match app's `allowedOrigins`)
- `X-Shipbox-Assertion: sba1.<payload>.<sig>` (optional unless `app.requireAssertion === true`; signed with `signReporterAssertion` from `@shipbox/core`)

| Method | Path | Description |
| :--- | :--- | :--- |
| `POST` | `/v1/assets` | Upload screenshot or attachment (`multipart/form-data` or JSON `dataUrl`), magic-byte verified, max 5 MiB |
| `POST` | `/v1/feedback` | Create feedback or requirement thread (`kind: "feedback" \| "requirement"`, items, annotation, anchors, context, diagnostics) |
| `GET` | `/v1/me/feedback?appId=<id>&scope=self\|team&kind=feedback\|requirement` | List reporter's threads (respects `viewScope: "self" \| "group" \| "shop" \| "all"` from signed assertion) |
| `GET` | `/v1/me/feedback/:id?appId=<id>` | Fetch full thread messages & evidences; marks reporter unread count read |
| `POST` | `/v1/me/feedback/:id/messages` | Append follow-up message or attachment to a thread |
| `GET` | `/v1/me/assets/:assetId?appId=<id>` | Fetch an asset belonging to a visible thread |
| `POST` | `/v1/errors` | Ingest browser runtime error batch (`@shipbox/widget` error beacon) |
| `POST` | `/v1/errors/server` | Ingest signed backend error event (`X-Shipbox-Timestamp` + `X-Shipbox-Signature: sbs1.<hmac>`) |

### Admin Routes (`Authorization: Bearer <SHIPBOX_ADMIN_TOKEN>`)

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/v1/admin/apps` | List registered apps |
| `POST` | `/v1/admin/apps` | Create or update an app (`appId`, `name`, `allowedOrigins`, optional `ingestKey`, `reporterSecret`, `requireAssertion`) |
| `GET` | `/v1/admin/feedback?appId=<id>&status=<status>&kind=<kind>&limit=<n>` | List feedback/requirement summaries |
| `GET` | `/v1/admin/feedback/:id` | Get full feedback detail with messages, evidences, diagnostics, and anchors |
| `PATCH` | `/v1/admin/feedback/:id` | Update status, `kind`, `topic`, `priority`, `aiSummary`, `relatedIds`, `resolutionNote`, `resolvedCommit`, `releaseNoteId` |
| `POST` | `/v1/admin/feedback/:id/reply` | Post an agent/developer reply (`body`, optional `status`, `quickReplies[]`, `resolvedCommit`, `releaseNoteId`) |
| `GET` | `/v1/admin/feedback/:id/screenshot` | Download primary legacy screenshot binary |
| `GET` | `/v1/admin/assets/:assetId` | Download uploaded asset binary |
| `GET` | `/v1/admin/requirements/digest?appId=<id>` | Aggregated digest of active requirements, in-flight items, and recent history |
| `GET` | `/v1/admin/errors?appId=<id>&status=open\|resolved\|ignored` | List deduplicated runtime error groups |
| `GET` | `/v1/admin/errors/:id` | Get error group detail + recent occurrences |
| `PATCH` | `/v1/admin/errors/:id` | Update error group status or resolution metadata |
| `GET` | `/v1/admin/events?after=<cursor>` | Real-time SSE stream (`feedback.created`, `feedback.replied`, `feedback.updated`, `error.created`, etc.); supports `Last-Event-ID` |

---

## 2. Local MCP Server (`shipbox mcp`)

Runs over stdio supporting both newline-delimited JSON-RPC and LSP-style `Content-Length` framing. All tools automatically resolve the bound `appId` from `.shipbox.json` in `cwd` (or `process.cwd()`).

| Tool | Purpose | Key Arguments |
| :--- | :--- | :--- |
| `feedback_list` | List feedback/requirement summaries (no raw screenshot payloads) | `cwd?`, `appId?`, `status?`, `kind?`, `limit?` |
| `feedback_get` | Fetch full thread detail & download screenshots/assets to local cache (`~/.cache/shipbox/`) | `id`, `cwd?`, `appId?` |
| `feedback_update` | Update feedback/requirement status, triage metadata, or commit/release links | `id`, `status?`, `kind?`, `topic?`, `priority?`, `aiSummary?`, `relatedIds?`, `resolutionNote?`, `resolvedCommit?`, `releaseNoteId?` |
| `feedback_reply` | Reply to the reporter with optional `quickReplies` and status transition | `id`, `body`, `status?`, `quickReplies?`, `resolvedCommit?`, `releaseNoteId?` |
| `requirements_digest` | Fetch clustered requirements backlog + recent history for planning | `cwd?`, `appId?` |
| `errors_list` | List deduplicated runtime error groups | `cwd?`, `appId?`, `status?`, `limit?` |
| `error_get` | Fetch full error group stack trace & recent occurrences | `id`, `cwd?`, `appId?` |
| `dev_cost_summary` | Calculate multi-agent (AGY / Claude Code / Codex) token & cost totals | `cwd?`, `sinceLast?`, `sinceIso?`, `sessionId?`, `agents?` |

---

## 3. Daemon Loopback Control API (`http://127.0.0.1:4195`)

Strictly loopback-only (`127.0.0.1`). Mutating routes (`POST` / `PATCH`) enforce same-origin CSRF protection and `Content-Type: application/json`.

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/api/health` | Daemon version, `sseConnected`, SSE `cursor`, draining state, work-order counts, self-heal status |
| `GET` | `/api/inbox?app=<id>&bucket=actionable\|active\|waiting\|done\|requirements\|all` | Work-order inbox list, counts, bound apps, and delivery overview metrics |
| `GET` | `/api/work-orders` | List all local work orders |
| `GET` | `/api/work-orders/:id` | Detailed work order, screenshot URLs, rounds ledger, live progress, and cloud thread |
| `GET` | `/api/work-orders/:id/activity` | Structured worker timeline (steps, milestones, subagents, changed files) |
| `GET` | `/api/assets/:assetId` | Proxy/cache asset image for local UI clients |
| `GET` / `PATCH` | `/api/policy?app=<id>` | Inspect or update `~/.config/shipbox/daemon.json` policy (deep-merged & clamped) |
| `POST` | `/api/sync-inbox` | Pull open cloud feedback into local daemon store (optional `{ autoTriage: true }`) |
| `POST` | `/api/work-orders/:id/triage` | Trigger manual triage (`{ model?, force? }`) |
| `POST` | `/api/work-orders/:id/run-acp` | Start a worker. For `manualControl: true`, close the interactive session first and pass `{ "handback": true }` (CLI: `shipbox daemon run-acp <id> --handback`). |
| `POST` | `/api/work-orders/:id/cancel` | Cancel a queued/in-progress worker |
| `POST` | `/api/work-orders/:id/ship` | Merge worktree to main, verify, deploy (if configured), and mark shipped |
| `POST` | `/api/work-orders/:id/reply` | Reply to reporter from local console (`{ body, status?, quickReplies? }`) |
| `POST` | `/api/work-orders/:id/status` | Transition local/cloud work-order status |
| `POST` | `/api/work-orders/:id/attach-rex` | Stop the worker and take manual control until explicit handback or closure. Reading the activity timeline does not take control. |
| `POST` | `/api/daemon/restart` | Graceful drain-and-restart (`{ cancel?: true }` to abort drain) |

---

## 4. Configuration Files

### `.shipbox.json` (committed to target repository — NO secrets)

```json
{
  "appId": "my-app",
  "inboxUrl": "https://inbox.example.com",
  "releaseNotes": {
    "dir": "release-notes",
    "watchPaths": ["src"]
  }
}
```

### `~/.config/shipbox/config.json` (`0600` local user config)

```json
{
  "version": 1,
  "currency": "USD",
  "usdToCny": 7.1,
  "inbox": {
    "url": "https://inbox.example.com",
    "adminToken": "your-admin-token"
  },
  "models": [],
  "projects": {}
}
```

### `~/.config/shipbox/daemon.json` (local daemon policy)

See [`docs/hooks-and-runners.md`](hooks-and-runners.md) for the full daemon policy schema, CLI runners, and `hooks.ts` reference.
