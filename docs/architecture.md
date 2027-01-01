# Shipbox Architecture & Design Philosophy

Shipbox records what someone needs, routes the request and reports the result. A useful answer can finish a request without changing code. A deployment, its checks and its cost must be traceable to the work that produced them.

Start with the inbox alone. Add the CLI or the local daemon when the project needs them. The daemon defaults to `notify`, heuristic triage, `autoRunBugfix: false` and `allowAutoShip: false`. Projects can configure a [default tool and stage overrides](architecture-roadmap.md#stage-choices-and-handback), a local `hooks.ts` file and [agent skills](../skills). See [engineering principles](engineering-principles.md) for the review checklist.

## Three Composable Layers

```mermaid
flowchart LR
  subgraph L1["Layer 1: Capture & Self-Hosted Inbox"]
    W["@shipbox/widget (MIT)<br/>Shadow DOM + Screenshot + Error Beacon"] -->|POST /v1/feedback<br/>POST /v1/errors| S["@shipbox/server (AGPL-3.0)<br/>Hono + bun:sqlite + Local Disk"]
  end

  subgraph L2["Layer 2: Local CLI & MCP"]
    CLI["@shipbox/cli (AGPL-3.0)<br/>shipbox · dev-cost · shipbox mcp (18 tools)"]
    S <-->|HTTPS Admin API| CLI
    CLI <-->|stdio JSON-RPC| AGENT["Any Coding Agent<br/>(Claude Code / Codex / Cursor / AGY)"]
  end

  subgraph L3["Layer 3: Autonomous Worktree Daemon (Optional)"]
    S -->|SSE /v1/admin/events| D["@shipbox/daemon (AGPL-3.0)<br/>shipboxd + SQLite + 127.0.0.1:4195"]
    D -->|hooks.ts + AgentRunner| WT["Isolated Git Worktree<br/>Fix · Verify · Risk Review · Ship"]
    D <-->|Loopback HTTP| CONSOLE["integrations/ (AGPL-3.0)<br/>web-console: Browser Console<br/>example-console: Terminal Console"]
  end
```

### Layer 1 — Capture & Inbox (`packages/core`, `packages/widget`, `packages/server`)

- **`@shipbox/core` (MIT)**: Pure TypeScript types, strict boundary validation, `HMAC-SHA256` reporter assertions (`sba1.`) and server error signatures (`sbs1.`), multi-agent session cost accounting with session-interval claim deduplication, and release-note gating.
- **`@shipbox/widget` (MIT)**: Single-file Shadow DOM bundle (`widget.iife.js`) with pin/rectangle annotation, `modern-screenshot` capture, bilingual `en`/`zh` i18n (`locale: 'auto'`), automatic console/network diagnostic collection, authenticated reporter thread history (`self` / `group` / `shop` / `all`), and a zero-token error beacon.
- **`@shipbox/server` (AGPL-3.0)**: Lightweight Hono + `bun:sqlite` (WAL mode) server that stores threads, messages, verified image/file assets, requirements, and deduplicated runtime error groups, and streams real-time events over SSE (`/v1/admin/events`).

### Layer 2 — Developer CLI & MCP Server (`packages/cli`)

- **`shipbox mcp`**: Inbox admin client over stdio (supports both newline JSONL and `Content-Length` framing). Resolves the bound app from the repository's `.shipbox.json` for project-scoped queries. Its work order tools call the local daemon and offer the same actions as the web console.
- **`shipbox feedback` / `requirements` / `release` / `daemon` / `dev-cost`**: Scriptable CLI covering feedback management, watermark-tracked release note gating (`shipbox release check` / `write` / `audit`), multi-agent cost tracking (`dev-cost`), and daemon lifecycle control.

### Layer 3 — Autonomous Local Daemon (`packages/daemon`) & Optional Consoles (`integrations/`)

The inbox accepts signed employee submissions and keeps unsolicited assistant observations separately until review. The daemon consumes the event stream and commits its cursor behind pending work. It can replay interrupted reads and retry unsent replies. The [control API](api-reference.md) also powers the [web console](../integrations/web-console/README.md) and a small [example console](../integrations/example-console/src/index.ts). Both reach the daemon only through the public contract in `@shipbox/daemon/client`.

### Who owns delivery

Workers can edit different orders at the same time. If each could publish independently, two workers could race to update the same branch or restart the same service. The [original design](https://github.com/catoncat/shipbox/blob/74bf01f4bf2b5db937fd145cc330268eddb2cc31/docs/engineering-principles.md#L14-L24) also protects work that belongs to neither order.

| Scope | Who acts and why |
| --- | --- |
| Order worktree | The worker implements and checks the request. For a [source conflict](../packages/daemon/src/conflict-resolve.ts), the daemon prepares the merge on the order branch. The worker can resolve the named files there and commit the result. |
| Published branch | The daemon [locks the repository](../packages/daemon/src/ship.ts) across processes. With a remote named `origin`, it can [publish from a temporary checkout](../packages/daemon/src/ship-main.ts) when the developer's branch has diverged. A [retry test](../packages/daemon/test/daemon-ship.test.ts) checks that a local commit stays private and intact. |
| Running service | The project's release command updates the target. For [Shipbox source releases](source-release.md), each installation has a lock and the hosted inbox has its own lock. This coordinates different clones and manual releases that use the same script. Check [which step failed](auto-recovery.md#when-a-push-succeeds-and-the-runtime-update-fails) before deciding who should retry it. |

A [resumed session](architecture-roadmap.md#returning-to-a-conversation) keeps context. Starting a new conversation or resuming an old one grants no extra rights over shared resources. The [worker prompt](../packages/daemon/src/worker-prompt.ts) sets instructions. Actual restrictions depend on the runner, its tools and the operating system. For example, [writable AGY sessions](../packages/daemon/src/acp-client.ts) skip permission prompts, while the [Codex CLI runner](../packages/daemon/src/agent-runner.ts) requests a sandbox. Check the actual command and any denial before diagnosing a permission problem.

### What a result means

![A queued work order goes to an agent. With auto-ship on, commits are checked and shipped, and the order closes as deployed or merged only. A request that needs no code gets a reply and closes as answered. With auto-ship off, or when a check or ship fails, the order waits for review. A failed run waits for a person.](images/work-order-outcomes.svg)

The diagram shows the common path of one worker run. Auto-ship is off by default, so finished work waits in `ready_review`, including an answer that needs no code. Shipping from review can also end as `merged_only`. Questions to the reporter, split orders, manual closure and dismissal are left out.

| Record | What it proves |
| --- | --- |
| [Work order](../packages/daemon/src/work-order-transitions.ts) | The request, its current owner and the reason it ended. A takeover or cancellation invalidates the previous execution. |
| [Run](../packages/daemon/src/work-order-history.ts) | An execution, its trigger, session and attributable costs. One order can require multiple runs. |
| [Delivery](../packages/daemon/src/delivery-pipeline.ts) | A candidate commit, the checks for it, and separate outcomes for merge, push and deployment. A command already in flight can leave a receipt after takeover. |

`shipped` is a closed order. Only `resolutionKind = deployed` counts as deployed. Other outcomes include `merged_only`, `answered_no_code`, `manual_closed` and `cloud_resolved`. A `dropped` order has one only when its live change was [undone](#undo). A push can succeed while deployment fails. Shipbox can undo a local merge only while it still owns an unchanged checkout and has no successful push or deployment recorded.

### Undo

`undo` takes the change of a deployed order off the live site without an agent. The daemon finds the merges of the order on main by their candidate commits, reverts them in a checkout of its own as one commit, runs `verifyCommand` and delivers the result like any other change. The order then becomes `dropped` with `resolutionKind = undone`, and the reporter is told that the change was undone. A message to the order starts it again.

Undo restores code. It does not change stored data or run migrations backwards. It stops before anything is merged when later work changed the same lines, when the checks fail or when no deploy command is set. The order stays `deployed`, and an `undo_failed` event holds the reason. Conflicts only in `linguist-generated` files are settled by `generateCommand`. If the undo reached main but the deployment failed, the next try only deploys. A restart of the daemon waits for a running undo.

The commit carries the trailer `Shipbox-Undo: <order>`. `shipbox release check` accepts it without a release note. Orders without a recorded merge and split orders cannot be undone this way.

A repair that changes the candidate runs the relevant checks again. An unchanged UI can reuse valid screenshots from a release-note correction. The receipt keeps the original proof commit. A configured capture command must accept `--name` and write each PNG directly under `--out-dir` with that unique name as its filename prefix. Sandbox screenshots and diagnostics are internal references. Missing images, capture errors and failed page assertions do not pause delivery. An optional high-risk AI review blocks only on an explicit finding with a reason. A disconnected reviewer leaves an incomplete review record.

Failures that the current session can fix return there for bounded repair. With automatic investigation enabled, two or more currently blocked orders in one app must share the same failure phase and error text. A single failed order can still be investigated manually. Automatic investigation asks the agent to report evidence without editing or restarting services.

## Data & Security Boundaries

- **Browser → Server**: Public `ingestKey` (`sbk_...`) + strict `Origin` allowlist + rate limits + optional HMAC-SHA256 `X-Shipbox-Assertion` (`sba1.`) signed by the host app's backend.
- **Server → Local Machine**: Single `SHIPBOX_ADMIN_TOKEN` stored locally in `~/.config/shipbox/config.json` (`0600`), never committed to `.shipbox.json`.
- **Local Daemon Control API**: Bound strictly to `127.0.0.1` (default port `4195`) with same-origin CSRF checks on every mutating route. Requests passed on by Tailscale Serve need a login listed in `remoteUsers` and cannot change commands or paths.
