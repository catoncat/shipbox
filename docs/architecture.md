# Shipbox Architecture & Design Philosophy

Shipbox turns live user feedback and production runtime errors into verifiable, AI-assisted code fixes — without forcing you into a SaaS vendor, a heavy database stack, or a single coding agent.

## Design Principles

1. **KISS (Keep It Simple, Stupid)**: Retain *essential complexity* (DOM annotation, privacy-safe diagnostics, isolated git worktrees, delivery mutexes, rollback safety, claim-ledger cost deduplication) and delete *accidental complexity* (no PostgreSQL/Redis, no heavy Web admin dashboard, no hardcoded personal account managers).
2. **Unix Composable Layers**: Each layer works independently and communicates through plain HTTP, SSE, stdio JSON-RPC (MCP), or local SQLite. You can adopt Layer 1 alone, Layers 1+2, or all three.
3. **Safe by Default**: Out of the box, `shipboxd` runs in `notify` mode (`triage.engine: "heuristic"`, `autoRunBugfix: false`, `allowAutoShip: false`). Nothing edits code, runs builds, or deploys until you explicitly opt in per policy or per app.
4. **AI-Native Extension over Forks**: Instead of expecting teams to fork Shipbox or build a complex plugin registry, Shipbox combines three minimalist primitives:
   - **CLI `AgentRunner`** (`claude`, `codex`, `agy-acp`, or any custom `command` template)
   - **Single-file lifecycle hooks** (`~/.config/shipbox/hooks.ts`)
   - **Built-in Agent Skills** (`skills/*.md`) so your own coding agent integrates, deploys, and tailors Shipbox to your stack.

## Three Composable Layers

```mermaid
flowchart LR
  subgraph L1["Layer 1: Capture & Self-Hosted Inbox"]
    W["@shipbox/widget (MIT)<br/>Shadow DOM + Screenshot + Error Beacon"] -->|POST /v1/feedback<br/>POST /v1/errors| S["@shipbox/server (AGPL-3.0)<br/>Hono + bun:sqlite + Local Disk"]
  end

  subgraph L2["Layer 2: Local CLI & MCP"]
    CLI["@shipbox/cli (AGPL-3.0)<br/>shipbox · dev-cost · shipbox mcp (8 tools)"]
    S <-->|HTTPS Admin API| CLI
    CLI <-->|stdio JSON-RPC| AGENT["Any Coding Agent<br/>(Claude Code / Codex / Cursor / AGY)"]
  end

  subgraph L3["Layer 3: Autonomous Worktree Daemon (Optional)"]
    S -->|SSE /v1/admin/events| D["@shipbox/daemon (AGPL-3.0)<br/>shipboxd + SQLite + 127.0.0.1:4195"]
    D -->|hooks.ts + AgentRunner| WT["Isolated Git Worktree<br/>Fix · Verify · Risk Review · Ship"]
    D <-->|Loopback HTTP| BAR["integrations/metrix-bar (AGPL-3.0)<br/>Optional macOS Menu Bar Console"]
  end
```

### Layer 1 — Capture & Inbox (`packages/core`, `packages/widget`, `packages/server`)

- **`@shipbox/core` (MIT)**: Pure TypeScript types, strict boundary validation, `HMAC-SHA256` reporter assertions (`sba1.`) and server error signatures (`sbs1.`), multi-agent session cost accounting with session-interval claim deduplication, and release-note gating.
- **`@shipbox/widget` (MIT)**: Single-file Shadow DOM bundle (`widget.iife.js`) with pin/rectangle annotation, `modern-screenshot` capture, bilingual `en`/`zh` i18n (`locale: 'auto'`), automatic console/network diagnostic collection with PII & secret redaction, authenticated reporter thread history (`self` / `group` / `all`), and a zero-token error beacon.
- **`@shipbox/server` (AGPL-3.0)**: Lightweight Hono + `bun:sqlite` (WAL mode) server that stores threads, messages, verified image/file assets, requirements, and deduplicated runtime error groups, and streams real-time events over SSE (`/v1/admin/events`).

### Layer 2 — Developer CLI & MCP Server (`packages/cli`)

- **`shipbox mcp`**: Project-scoped MCP server over stdio (supports both newline JSONL and `Content-Length` framing). Resolves the bound app from the repository's `.shipbox.json` so agents never leak or cross-query unrelated projects.
- **`shipbox feedback` / `errors` / `release` / `daemon` / `dev-cost`**: Scriptable CLI covering feedback management, watermark-tracked release note gating (`shipbox release check` / `write` / `audit`), multi-agent cost tracking (`dev-cost`), and daemon lifecycle control.

### Layer 3 — Autonomous Local Daemon (`packages/daemon`) & Optional Console (`integrations/metrix-bar`)

- **Event-Driven Pipeline**: Subscribes to `/v1/admin/events` over SSE with durable cursor persistence (`PluginBus` holds cursor advancement behind in-flight work so crashes never drop events).
- **Isolated Worktree Execution**: Each autonomous bugfix runs in a dedicated `git worktree` (never touching your dirty working tree), with bounded concurrency, activity timeout supervision, high-risk diff review, and repository-level delivery locks (`ship-isolated.ts`) with automatic rollback on deploy failure.
- **Zero-Blocker Extensibility**: All custom routing, credential slot selection, Slack/Discord alerts, or terminal handoff hooks live in `~/.config/shipbox/hooks.ts`.
- **Optional macOS Console**: `integrations/metrix-bar` compiles to `dashboards/shipbox-inbox.bar` for Metrix.Bar, talking exclusively to `http://127.0.0.1:4195`.

## Data & Security Boundaries

- **Browser → Server**: Public `ingestKey` (`sbk_...`) + strict `Origin` allowlist + rate limits + optional HMAC-SHA256 `X-Shipbox-Assertion` (`sba1.`) signed by the host app's backend.
- **Server → Local Machine**: Single `SHIPBOX_ADMIN_TOKEN` stored locally in `~/.config/shipbox/config.json` (`0600`), never committed to `.shipbox.json`.
- **Local Daemon Control API**: Bound strictly to `127.0.0.1` (default port `4195`) with same-origin CSRF checks on every mutating route.
