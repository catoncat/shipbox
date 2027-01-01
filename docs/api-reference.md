# Shipbox API Reference

Use these interfaces to connect an application or build a local console.
1. Cloud Inbox HTTP & SSE API (`@shipbox/server`)
2. Local MCP Tools (`shipbox mcp`)
3. Daemon Loopback Control API (`shipboxd`, `127.0.0.1:4195`)
4. Configuration Files (`.shipbox.json`, `~/.config/shipbox/config.json`, `~/.config/shipbox/daemon.json`)

---

## 1. Cloud Inbox HTTP & SSE API (`@shipbox/server`)

### Public / Health Routes

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | None | Returns `{ ok: true, service: "shipbox-inbox", version, appsCount }` |
| `GET` | `/guide` | None | In-app reporting guide |
| `GET` | `/widget.js` | None | Serves compiled `@shipbox/widget` bundle (`widget.iife.js`) |

### Ingest & Reporter Routes

Browser credentials follow. Backend events use a separate signature.
- `X-Shipbox-Key: <ingestKey>` (ingest POSTs also accept `ingestKey` in the body)
- `Origin: <allowedOrigin>` (must match app's `allowedOrigins`)
- `X-Shipbox-Assertion: sba1.<payload>.<sig>` (optional unless `app.requireAssertion === true`; signed with `signReporterAssertion` from `@shipbox/core`)

| Method | Path | Description |
| :--- | :--- | :--- |
| `POST` | `/v1/assets` | Upload screenshot or attachment (`multipart/form-data` or JSON `dataUrl`), magic-byte verified, 4 MiB for screenshots, 5 MiB for other assets |
| `POST` | `/v1/feedback` | Create feedback or requirement thread (`kind: "feedback" \| "requirement"`, items, annotation, anchors, context, diagnostics) |
| `GET` | `/v1/me/feedback?appId=<id>&scope=self\|team&kind=feedback\|requirement` | List reporter's threads (respects `viewScope: "self" \| "group" \| "shop" \| "all"` from signed assertion) |
| `GET` | `/v1/me/feedback/:id?appId=<id>` | Fetch messages and evidence. Add `&peek=1` to keep unread status |
| `POST` | `/v1/me/feedback/:id/messages` | Append a follow-up or act on the latest suggestion with `actionFor` and `clientMessageId` |
| `POST` | `/v1/me/feedback/:id/create-click` | Record a signed reporter’s create action |
| `POST` | `/v1/me/feedback/:id/delivery` | Signed host callback for a personal application (`start`, `created`, `failed`) or a previously recorded observation (`claimFeedback`) |
| `GET` | `/v1/me/assets/:assetId?appId=<id>` | Fetch an asset belonging to a visible thread |
| `POST` | `/v1/errors` | Ingest a browser runtime error (`@shipbox/widget` error beacon) |
| `POST` | `/v1/errors` | Backend event with `source: "backend"` and `X-Shipbox-Server-Auth` from `signServerErrorAuth(secret, appId, rawBody)` |

### Admin Routes (`Authorization: Bearer <SHIPBOX_ADMIN_TOKEN>`)

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/v1/admin/apps` | List registered apps |
| `POST` | `/v1/admin/apps` | Create or update an app (`appId`, `name`, `allowedOrigins`, optional `ingestKey`, `reporterSecret`, `requireAssertion`) |
| `GET` | `/v1/admin/feedback?appId=<id>&status=<status>&kind=<kind>&source=<source>&limit=<n>` | List feedback and requirements. The default excludes unconfirmed assistant reports |
| `GET` | `/v1/admin/feedback/:id` | Get full feedback detail with messages, evidences, diagnostics, and anchors |
| `PATCH` | `/v1/admin/feedback/:id` | Update status, `kind`, `topic`, `priority`, `aiSummary`, `relatedIds`, `resolutionNote`, `resolvedCommit`, `releaseNoteId` |
| `POST` | `/v1/admin/inquiries` | Ask an [identified recipient](#inquiry-recipients) a separate question. Requires `Idempotency-Key`, `appId`, matching `recipient` name, `title`, `body`, optional `author` and up to four `quickReplies`. Read the returned `id` by admin feedback detail. Only the recipient can answer via the regular widget. Each recipient can have one pending question per app. Send the next question as soon as the recipient answers or the question expires after seven days. No work order or regular list entry. |
| `POST` | `/v1/admin/feedback` | Create a thread without an ingest key or reporter. Takes the same body as `POST /v1/feedback`. A repeated `clientMessageId` returns the first thread. An unknown app returns `404 unknown_app` |
| `POST` | `/v1/admin/feedback/:id/messages` | Post a reply (`role`, `body`, optional `items[]` with uploaded assets, `status`, `quickReplies[]`, `resolvedCommit`, `releaseNoteId`). Send the same `Idempotency-Key` header on retries |
| `POST` | `/v1/admin/feedback/:id/review` | Accept an observation with `{"decision":"confirm"}` or dismiss it with `{"decision":"dismiss"}`. A conflicting decision returns HTTP 409 |
| `GET` | `/v1/admin/feedback/:id/screenshot` | Download primary legacy screenshot binary |
| `POST` | `/v1/admin/assets?appId=<id>&name=<file name>` | Upload an attachment as the raw request body, up to 5 MiB. Use its `asset.id` as an `assetId` in `items` |
| `GET` | `/v1/admin/assets/:assetId` | Download uploaded asset binary |
| `GET` | `/v1/admin/requirements/digest?appId=<id>` | Aggregated digest of active requirements, in-flight items, and recent history |
| `GET` | `/v1/admin/errors?appId=<id>&status=open\|resolved\|ignored` | List deduplicated runtime error groups |
| `GET` | `/v1/admin/errors/:key` | Look up by fingerprint or request ID. Get error group detail + recent occurrences |
| `PATCH` | `/v1/admin/errors/:fingerprint` | Update error group status or resolution metadata |
| `GET` | `/v1/admin/feedback/count` | Count matching threads |
| `POST` | `/v1/admin/errors` | Submit an admin error event |
| `GET` | `/v1/admin/data?keepDays=<n>` | `keepDays` (null keeps feedback forever), `backups` with the newest first, and `backupError`. With the query, `expired` counts the closed feedback that such a setting would delete now |
| `PATCH` | `/v1/admin/data` | Set `{ keepDays }`: closed feedback goes this many days after its last change, with its uploads. `null` keeps it |
| `POST` | `/v1/admin/data/backups` | Back up now. The inbox also does it every day and before a new version, and keeps seven |
| `POST` | `/v1/admin/data/backups/:name/restore` | Put a backup in place of the current data, which is backed up first as `saved`. Sets `keepDays` to null, or the feedback it brings back could be deleted again |
| `GET` | `/v1/admin/person?feedback=<id>` | How much the sender of this feedback sent to the app. `?appId=<id>&user=<sub>` finds a signed user instead. `anonymous` means that only this one report is known |
| `GET` | `/v1/admin/person/export?feedback=<id>` | The same person as `tar.gz` with `feedback.json` and the uploads |
| `DELETE` | `/v1/admin/person?feedback=<id>` | Delete all of it, also from the backups, and what the person wrote in feedback of others. Emits `feedback.deleted`, so that daemons remove their copies |
| `GET` | `/v1/admin/events/poll?sinceId=<cursor>` | Poll a page and save lastEventId |
| `GET` | `/v1/admin/events?sinceId=<cursor>` | Real-time SSE stream (`feedback.created`, `feedback.replied`, `feedback.updated`, `feedback.deleted`, `error.created`, etc.); supports `Last-Event-ID` |

### Inquiry recipients

Choose one way to address a question sent to `POST /v1/admin/inquiries`.

- Provide `anchorId` for an existing feedback thread from the signed reporter in this app.
- To reach someone without feedback, provide their stable `recipientId` and a short-lived `recipientAssertion` from the host backend. Check the employee is active and matches the intended account before signing. Set `recipient` to the employee’s current display name.

Encode the UTF-8 JSON object `{appId, sub, name, exp}` with unpadded base64url. Use the same `sub` as the employee’s widget identity. It must match `recipientId` and `name` must match `recipient`. Set `exp` to a Unix timestamp in seconds, at most five minutes ahead. Sign the string `sbi1.<encoded object>` with HMAC-SHA256 using the app’s `reporterSecret`, then append a dot and the unpadded base64url signature. This address can only identify a recipient for an authorized admin request. Widget login requires its own assertion.

Retry the same question with the original idempotency key and a fresh address if needed. Both addressing methods share the same inbox and recipient limit.

### From a report to a work order

An agent can offer advice with `status: "needs_info"` and `confirmResolution: true`. The original reporter can confirm it by sending the displayed reply with `actionFor` set to that agent message ID. The server reads `replyAction` from the message. Confirmation closes the report without another triage call. Selecting the public feature option records an explicit request and continues the conversation. Plain text stays a normal reply. A stale selection returns HTTP 412.

- Keep a draft in the conversation until the employee approves it. Then post the displayed body with `context.extra.source = "delegated"`, a signed reporter assertion and a stable `clientMessageId` for that confirmation.
- Use `context.extra.source = "agent"` or `"external"` for unsolicited assistant findings. They stay out of the default inbox, requirements digest and `feedback.created` stream. `source=observations` lists unconfirmed findings still awaiting a decision, including unfinished work from earlier versions. `source=all` includes the archive. An exact source filter includes both confirmed and unconfirmed items.
- Confirmation queues an open finding once. A legacy case already in progress keeps its status. Dismissal marks it `wontfix`. Host callbacks require `X-Shipbox-Delivery`, the hex HMAC-SHA256 of `JSON.stringify([id, reporterKey, body])` with the app reporter secret, plus the signed reporter assertion. `claimFeedback` requires the same app, reporter and conversation.
- On admin updates and replies, `expectedMessageId` checks the last non-system message before writing. HTTP 412 means a newer message arrived or the thread closed. Read it before deciding what to send. An explicit `reopen: true` can restart a closed case. The CLI and MCP reply tools send it with `status: "needs_info"`, so a question about finished work puts the order back to waiting for the reporter, and the answer starts a worker.
- Use one `Idempotency-Key` per send on the admin or local reply endpoint. For a retry on the same thread, keep the original key and payload. A replay returns the original `messageId` and `replayed: true` with current state, even after the conversation changes. Check that state before acting again. Omit the key or choose a fresh one for an independent send.
- The CLI equivalents are `shipbox feedback reply <id> --body <text> --idempotency-key <key> --expected-message-id <id>`. Both flags are optional.

---

## 2. Local MCP Server (`shipbox mcp`)

Runs over stdio supporting both newline-delimited JSON-RPC and LSP-style `Content-Length` framing. List tools can use a project binding or explicit app ID. The admin credential can span apps. Use `tools/list` for full schemas.

| Tool | Purpose | Key Arguments |
| :--- | :--- | :--- |
| `feedback_list` | List feedback/requirement summaries (no raw screenshot payloads) | `cwd?`, `appId?`, `status?`, `kind?`, `source?`, `q?`, `limit?` |
| `feedback_get` | Fetch a thread and optionally cache assets. Use `reporterOnly` for the reporter’s messages and private page text without agent replies. No downloads in this mode unless `assetId` selects one attachment from these messages. Specifying `assetId` implies `reporterOnly` | `id`, `cwd?`, `reporterOnly?`, `assetId?`, `includeScreenshot?`, `includeEvidences?`, `maxAssets?` |
| `feedback_update` | Update feedback/requirement status, triage metadata, or commit/release links | `id`, `status?`, `kind?`, `topic?`, `priority?`, `aiSummary?`, `relatedIds?`, `resolutionNote?`, `resolvedCommit?`, `releaseNoteId?` |
| `feedback_reply` | Reply once per key and return the current thread | `id`, `body`, `idempotencyKey?`, `expectedMessageId?`, `role?`, `author?`, `status?`, `progressNote?`, `quickReplies?`, `resolvedCommit?`, `releaseNoteId?`, `cwd?` |
| `requirements_digest` | Fetch clustered requirements backlog + recent history for planning | `cwd?`, `appId?` |
| `errors_list` | List deduplicated runtime error groups | `cwd?`, `appId?`, `status?`, `source?`, `since?`, `limit?` |
| `error_get` | Fetch full error group stack trace & recent occurrences | `key`, `cwd?`, `appId?` |
| `dev_cost_summary` | Calculate multi-agent (AGY / Claude Code / Codex) token & cost totals | `cwd?`, `sinceLast?`, `sinceDay?`, `untilDay?`, `convIds?`, `project?` |
| `orders_list` | List work orders with the actions each allows now. Covers every app by default | `appId?`, `bucket?`, `q?`, `limit?` |
| `order_get` | Read one work order, its delivery attempts, notes and blocked actions. `appId` scopes the lookup. `ownerHistoryOnly: true` requires `appId` and returns only the local timeline described below | `id`, `appId?`, `ownerHistoryOnly?` |
| `order_act` | Run any published action, including `ship`, `undo` and `close`. There is no extra confirmation | `id`, `action`, `text?`, `idempotencyKey?` |
| `faults_list` | List stopped work orders by cause | `appId?` |
| `fault_resume` | Resume every work order with one cause | `id` |
| `order_split` | Split one work order into child orders and start them | `id`, `items`, `mode?` |
| `lead_review` | Open a work order for a pending assistant finding, or close the finding | `id`, `decision` |
| `error_resolve` | Mark a runtime error with the same cause as handled | `fingerprint` |
| `settings_get` | Read the settings in effect, those stored and the available models | `appId?` |
| `settings_update` | Change pipeline settings and list what the daemon ignored or adjusted | `change`, `appId?` |

The last ten tools need a running daemon on the same computer. They read the [published actions](#build-a-console), so an action added to the daemon needs no change here. The CLI equivalents are `shipbox daemon do <id> [action] [text]`, `shipbox daemon faults` and `shipbox daemon resume <faultId>`. `shipbox errors list` and `shipbox errors get <key>` match `errors_list` and `error_get`. The other commands are `shipbox split <id>`, `shipbox feedback review <id> confirm|dismiss`, `shipbox errors resolve <fingerprint>` and `shipbox daemon settings [--app <id>] ['<json change>']`.

`settings_update` has the same reach as the web console, including project commands and automatic shipping. The daemon ignores unknown names and keeps numbers within limits, so read `notSaved`.

---

## 3. Daemon Loopback Control API (`http://127.0.0.1:4195`)

Strictly loopback-only (`127.0.0.1`). Requests passed on by Tailscale Serve are refused with `403 forbidden_user` unless `remoteUsers` in `daemon.json` lists the login, with `403 forbidden_device` when `remoteDevices` is set and does not list the address, and with `403 local_only_setting` when they change commands or paths. Mutating routes (`POST` / `PATCH`) enforce same-origin CSRF protection and `Content-Type: application/json`.

| Method | Path | Description |
| :--- | :--- | :--- |
| `GET` | `/` | Redirects to the web console |
| `GET` | `/console/*` | The built [web console](../integrations/web-console/README.md) |
| `GET` | `/api/health` | Daemon version, `runtimeRevision` (Git commit at startup, or `null` when unavailable), `sseConnected`, SSE `cursor`, draining state, work-order counts, self-heal status, `usdToCny` for showing costs in dollars, `telegram` with `chat` and the code of the current `problem`. `needsInbox: true` means that no inbox is set yet. Then the daemon serves only the console, this route, `/api/setup*` and `/api/daemon/restart`, and answers others with `503 inbox_missing` |
| `GET` | `/api/setup?app=<id>` | What a working Shipbox needs: `inbox` with its `state`, `git`, installed `agents` and whether they are signed in, the chosen `runner`, and `projects` with `problem`, the script tag as `code` and `reported`. `fresh=1` asks the agents again |
| `GET` | `/api/setup/folders?path=<start>` | Folders that complete a path. This computer only, like the next two |
| `POST` | `/api/setup/inbox` | Connect the first inbox with `{ url, adminToken }`, or start one on this computer with `{ local: true }`. Checks the address and token before saving. Returns `409` when an inbox is set |
| `POST` | `/api/setup/projects` | Register the project in the inbox and remember its folder with `{ path, appId?, site? }`. Origins that were already accepted stay |
| `GET` | `/api/telegram` | Telegram messages for the owner: `bot`, `chat` (who gets them), `link` that connects this person while `chat` is null, and `problem` when Telegram does not work. Reading it starts waiting for the link to be opened |
| `POST` | `/api/telegram` | Connect a bot with `{ botToken, language? }`. `language` is `zh` or `en` (default). Checks the token before saving it in `config.json`. No route returns the token |
| `DELETE` | `/api/telegram` | Disconnect and delete the token |
| `POST` | `/api/telegram/test` | Send a test message |
| `GET` | `/api/data?keepDays=<n>` | The answer of the inbox to `/v1/admin/data`, plus `orderBackups`: the daily backups of orders and settings on this computer. An inbox older than 0.8 answers this and the next routes with `409 inbox_outdated` |
| `PATCH` | `/api/data` | Forwarded to the inbox, like the rest of this group |
| `POST` | `/api/data/backups` | Back up the inbox now |
| `POST` | `/api/data/backups/:name/restore` | Restore the inbox |
| `GET` `DELETE` | `/api/person?feedback=<id>` | Read or delete what one person sent |
| `GET` | `/api/person/export?feedback=<id>` | Download it |
| `GET` | `/api/inbox?app=<id>&bucket=actionable\|active\|waiting\|archived\|requirements\|all` | Work-order inbox list, counts, bound apps, and delivery overview metrics. Supports conditional `If-None-Match` (`304`) with `Cache-Control: no-store`. Archived items trim full worker/triage prose (available on `/api/work-orders/:id`) while keeping search (`q`) and concise user summaries intact. An omitted bucket means `all`. An unknown one returns `400 invalid_bucket`. `stage` says where each order is in the pipeline, or where it stopped. `pendingNotes` counts what a person added since the last run. `startsAfterRestart` is true while the daemon drains and will start the order for such a note once it is back |
| `POST` | `/api/feedback` | Create a report or requirement as the owner with `{ appId, kind, body, assetIds? }`. `kind` is `feedback` or `requirement`. Only admins see it in the app. Returns the future `workOrderId`: the order appears once triage has read the report. Retry with the same `Idempotency-Key` header |
| `GET` | `/api/observations?app=<id>` | List up to 200 pending assistant findings |
| `GET` | `/api/observations/:id` | Read a pending finding before taking action |
| `POST` | `/api/observations/:id/review` | Forward the same `decision` as the admin review route |
| `GET` | `/api/errors?app=<id>&days=<n>` | Open runtime errors seen in the last `days` days (default `7`; `days=0` returns every open group; invalid values return `400 invalid_days`), merged by cause across request ids, builds and pages, excluding muted or actively covered families. Returns both raw `items` and grouped/prioritized `incidents` (hydrated from cached Error Desk analysis with live `count15m` / `uniqueSessions15m`), `muted`, `badgeCount`, and `deskStatus`. Supports conditional `If-None-Match` (`304`) |
| `POST` | `/api/errors/organize` | Run the cheap-model Error Desk organizer on demand for `appId` (or all configured apps) and refresh cached incidents |
| `GET` | `/api/errors/:fingerprint` | Latest original message and stack |
| `POST` | `/api/errors/:fingerprint/resolve` | Close (and optionally mute via `mode`: `once`, `7d`, `release`, or `forever`) an error family or batch of `familyIds` |
| `POST` | `/api/errors/:familyId/unmute` | Restore a locally muted error family back into the unbilled errors list |
| `POST` | `/api/errors/:fingerprint/promote` | Open or reuse a work order for an error family (and optionally cover clustered sibling `familyIds`) |
| `GET` | `/api/faults?app=<id>` | Stopped work orders by cause, those that need a person first |
| `POST` | `/api/faults/:id/resume` | Continue every order with that cause. One goes first. Returns `404` when none is left, `409` when each needs its own decision |
| `GET` | `/api/work-orders?app=<id>&status=<status>&bucket=<bucket>` | List local work orders. An unknown status or bucket returns `400` |
| `GET` | `/api/work-orders/:id` | Optional `appId` filter. Detailed work order, its `deliveries` (as in `shipbox daemon work-orders --id ID --json`, historical candidate, merge target and observed SHA. Plain receipts only record the target. Missing values are null), `actions`, `questions` that the agent stopped to ask you, `discussions`, screenshot URLs, rounds ledger, live progress, and cloud thread |
| `GET` | `/api/work-orders/:id?appId=APP&ownerHistoryOnly=1` | Local record for an exact order ID, also available from `shipbox daemon work-orders --app APP --id ORDER --owner-history`. Includes stored questions, operator notes, discussions, worker choices and round boundaries by recorded time. A note is a record, its author and meaning can be uncertain. Use the returned `threadIds` with `feedback_get` for the separate reporter conversations. No cloud fetch, attachment contents or inferred approvals |
| `GET` | `/api/work-orders/:id/activity` | Structured worker timeline (steps, milestones, subagents, changed files) |
| `POST` | `/api/assets` | Upload an attachment with `{ appId, name, data }`, where `data` is base64 of up to 5 MiB. Pass the returned `assetId` to `POST /api/feedback` or to a reply |
| `GET` | `/api/assets/:assetId` | Proxy/cache asset image for local UI clients |
| `GET` / `PATCH` | `/api/policy?app=<id>` | Read stored `config`, effective `resolved` policy and available models, or update settings in `daemon.json`. See [tools and models](#tools-and-models). |
| `POST` | `/api/sync-inbox` | Pull open cloud feedback into local daemon store (optional `{ autoTriage: true }`) |
| `POST` | `/api/work-orders/:id/triage` | Trigger manual triage (`{ model?, dispatch? }`), or check a collected requirement (`{ check: true }`) |
| `POST` | `/api/work-orders/:id/run-acp` | Start a worker. Optional `runner` and `model` apply to this action only. For `manualControl: true`, close the interactive session first and pass `{ "handback": true }` (CLI: `shipbox daemon run-acp <id> --handback`). Returns `409` if the takeover session is still open or unverifiable. |
| `POST` | `/api/work-orders/:id/cancel` | Cancel a queued/in-progress worker |
| `POST` | `/api/work-orders/ship-batch` | Supply `ids` with two or more distinct reviewed orders for one customer. Verify the combined checkouts and deploy once. Each keeps its own history and receipt. Returns `ids`, `deployed` and `releaseId`. Retry the same selection after an uncertain result to check the receipt. |
| `POST` | `/api/work-orders/:id/ship` | Check the chosen revision, merge it and run the configured delivery command. With `verifyOnly: true`, check a pending release against the running version. A missing or ineligible receipt stops the request without publishing. See `resolutionKind` for the outcome |
| `POST` | `/api/work-orders/:id/undo` | Take a deployed change off the live site. Answers at once and runs in the background. `undo` on the order says `running` or `failed` with the reason. See [Undo](architecture.md#undo) |
| `POST` | `/api/work-orders/:id/reply` | Reply to the primary thread with `{ body, assetIds?, status?, quickReplies?, expectedMessageId? }`. Retry with the same `Idempotency-Key` header. Replays leave the current work order and linked threads untouched |
| `POST` | `/api/work-orders/:id/status` | Transition local/cloud work-order status. For a paired order, pass `status: "shipped"` and the full installed product SHA in `resolvedCommit`. Both reviewed commits must be present in the installed release and on their main branches. If later edits overlap, provide a nonempty `resolutionNote` describing the manual acceptance. A revert still blocks confirmation. |
| `POST` | `/api/work-orders/:id/attach-rex` | Stop the worker and take manual control until explicit handback or closure. Without a terminal program, `terminal.command` in the response is the command a person runs. Reading the activity timeline does not take control. |
| `GET` | `/api/work-orders/:id/proof/:file` | Inspect internal capture evidence |
| `GET` | `/api/feedback/:threadId/screenshot` | Retrieve a thread screenshot |
| `POST` | `/api/work-orders/:id/note-assets` | Save a file for a note or a question with `{ name, data }`, where `data` is base64 of up to 5 MiB. It stays on this computer. Pass the returned `assetId` to `notes` or `discuss` |
| `GET` | `/api/work-orders/:id/note-assets/:hash/:name` | Read a file of a saved note or question |
| `POST` | `/api/work-orders/:id/notes` | Save an operator note from `{ body, assetIds? }` and start or steer the worker when the order can run. Otherwise it stays `queued` and `message` says why |
| `POST` | `/api/work-orders/:id/discuss` | Ask a read-only question about the latest main branch (`{ body, assetIds?, model?, mayStart? }`). The AI can open the attached files and those of the last three questions. It changes no files and does not write to the cloud thread. With `mayStart: true`, which the console sends for finished orders, a message that asks for a change or gets no answer becomes a note and starts the next round. The response is then that of `notes` |
| `POST` | `/api/work-orders/:id/kind` | Change work order type |
| `POST` | `/api/work-orders/:id/digest` | Edit the requirement digest |
| `POST` | `/api/work-orders/:id/research` | Start requirement research |
| `POST` | `/api/work-orders/:id/split/propose` | Validate a split proposal |
| `POST` | `/api/work-orders/:id/split/apply` | Apply a reviewed plan |
| `POST` | `/api/work-orders/:id/split/rollback` | Undo an eligible split |
| `POST` | `/api/work-orders/:id/merge` | Combine same-app orders (`sourceIds`) into this one. Open orders and requirements move into it and close. Finished ones stay as they are and are only quoted. `body` adds what the owner wants, `dispatch: true` starts the work, `later: true` keeps the result as a requirement. Returns `mergedIds` and `relatedIds` |
| `GET` | `/api/pricing` | Read pricing rules |
| `PATCH` | `/api/pricing` | Change pricing rules |
| `POST` | `/api/self-heal/focus` | Focus the investigation |
| `POST` | `/api/self-heal/dismiss` | Dismiss an incident |
| `POST` | `/api/backlog/analyze-rex` | Launch backlog analysis |
| `POST` | `/api/requirements/analyze-rex` | Launch requirement analysis |
| `GET` | `/api/self-heal` | Read recent incidents and active investigation |
| `POST` | `/api/work-orders/:id/self-heal` | Explicitly request diagnosis and repair for one order |
| `POST` | `/api/daemon/restart` | Pass `{"drain":true}` to wait for active workers, or `{"cancel":true}` to abort a pending drain |

### Build a console

Import the types from `@shipbox/daemon/client`. The [example console](../integrations/example-console/src/index.ts) lists orders, runs actions and retries replies with nothing else.

- `GET /api/work-orders/:id` returns `actions`. Each entry has `action`, `path`, `body`, optional `input` and `blocked`. When `blocked` is null, POST `body` plus the `input` fields to `path`. Otherwise show `blocked.message`.
- Every listed order carries `availableActions`, the names of its unblocked actions. The daemon checks again on execution and refuses with `409` if the order changed.
- `split` creates the orders of the plan in `workOrder.splitPlan`. `unsplit` removes them while none has started. See [split and merge](split-merge-design.md).
- `not_applicable` marks an action with nothing to do now. The daemon may still accept a harmless repeat.
- `review` describes a ready order. A `preview` includes a commit URL or `null` if no link is available. A `local` review stays on the machine. A `verify` review awaits evidence for an earlier push. Check `recovery.action` to see whether an automatic check is scheduled. An `automatic` review means automatic delivery is enabled. For an ordinary review with automatic delivery off, this field is `null`. Use `availableActions` for permissions.
- `issue` classifies the current problem as `{ code, message, providerStatus?, deliveryAction? }`. Use `deliveryAction` to label a delivery failure. For `verify`, send the published `ship` action with `verifyOnly: true`. For `retry`, retry delivery with `ship`. For `batch`, select the original group and use `ship-batch`. Check `recovery` before offering manual intervention.
- `takeover` is `open`, `closed` or null. `terminal` is `{ command, started }` while a person takes over in their own terminal, otherwise null. Do not parse `workerError` or `workerSummary`.
- `recovery` is the daemon's next automatic step, or null when [automatic recovery](auto-recovery.md) and [automatic checks](auto-check.md) are off or do not apply. A joint request does not change it. `state` is `scheduled`, `checking`, `waiting_main` or `stopped`. `action` is `check` or `start` before a worker ran, then `resume`, `rebuild`, `ship` or `split`, and null once stopped. `cause` is an `issue` code, `unchecked`, `confirmed`, `new_note` or `split_plan`. `attempt` counts automatic runs since a person last acted. `nextAt` is the earliest time. `reason` says why it stopped: `attempts`, `budget`, `daily`, `stale`, `environment`, `unverifiable`, `edited` or `reverted`. `daily` is the limit for all automatic work in 24 hours. The step follows by itself once there is room.
- `/api/faults` returns `items`. Each has `id`, `cause`, `message` with the latest error, `appId` (null when the cause spans apps), `since`, `nextAt`, `orders` and `state`. `state` is `trying` while one order tests the cause, `resuming` after a request, `waiting` when recovery continues by itself, and `stopped` when a person has to act. With `app`, a fault that spans apps still lists all of its orders, because one request covers all of them. `blocked` on an order says why a joint request leaves it out. See [the rules](auto-recovery.md#resuming-by-hand).
- `selfHeal.lastRepair` on `/api/health` and `lastRepair` on `/api/self-heal` describe the latest self-heal for a stopped order: `workOrderId`, `outcome` (`investigating`, `running`, `adopted` or `rolled_back`), `commit`, `note`, `startedAt` and `endedAt`.
- Poll these routes for updates. The daemon has no event stream of its own.

Queued workers report `liveProgress.queueReason` (`project_limit` | `global_limit`) when waiting on a concurrency cap; `counts.inProgress` includes workers already admitted to a slot.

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

With `"local": true` in `inbox`, the daemon runs the inbox itself at `url` and keeps its data in `~/.local/state/shipbox/inbox`. The setup page writes it when you choose *This computer*. The console adds `telegram` when you [connect a bot](getting-started.md#get-messages-on-telegram).

### `~/.config/shipbox/daemon.json` (local daemon policy)

For a migrated app, `sourceArchives` maps the app ID to a list of absolute paths to its old Git checkouts. These directories never receive work or deployments. On a single order, `shipbox daemon work-orders --id ID` and the local `order_get` MCP tool look for each recorded target in the app's configured repository and archives. Each matching checkout contributes its path and parent commits to `deliveries[].localSources`. An absent match leaves the receipt unchanged. A local match says nothing about what currently runs.

See [`docs/hooks-and-runners.md`](hooks-and-runners.md) for CLI runners and hooks. [Policy defaults and parsing](../packages/daemon/src/policy.ts) define accepted settings.

### Tools and models

`GET /api/policy` returns the stored configuration in `config`. Use `?app=<id>` to inspect the policy that applies to one project in `resolved`. The [console](../integrations/web-console/README.md#tools-and-models) uses the same JSON fields for editing and applying choices.

| JSON field | What a `PATCH /api/policy` changes |
| --- | --- |
| `modelPresets` | Named presets for the global scope |
| `perApp.<id>.modelPresets` | Named presets for one project, independent of the global names |
| `dispatch` or `perApp.<id>.dispatch` | The active default tool (`runner`), per-tool models (`runnerProfiles`) and stage overrides (`modelRoutes`) |

Each preset name maps to an object with `runner`, `runnerProfiles` and `modelRoutes`. Names are trimmed and must contain 1–60 characters. The parser skips `prototype` and names defined on `Object.prototype`. Send the complete preset for each name you add or replace. Send `null` for a name to delete it. Omitted names stay in place.

Presets contain only tool and model choices. Saving, replacing or deleting one leaves active policy unchanged. To apply a preview, send the edited fields together under the corresponding `dispatch` key.

The seven route keys are `triage`, `investigate`, `bug`, `improve`, `review`, `light` and `heavy`. Each override holds a `runner` and a `model`. Set one role to `null` to clear it in that scope. A project then follows the global route when present. Without an explicit route, the default tool's profile supplies the models. Worker tiers with no model of their own fall back to the work order's track.
