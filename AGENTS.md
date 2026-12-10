# Shipbox Repository Guide for Coding Agents

This file documents repository conventions and verification gates for AI coding agents working on Shipbox.

## Architecture Overview

Shipbox is a Bun + TypeScript monorepo organized into three composable Unix layers:
- **L1 — Capture & Inbox**:
  - `packages/core/` (**MIT**): Shared types, validation, `HMAC-SHA256` reporter assertion signing (`sba1.`), server error signature (`sbs1.`), multi-agent cost ledger, and release-note gate.
  - `packages/widget/` (**MIT**): Embeddable Shadow DOM feedback/annotation widget + zero-token error beacon (`widget.iife.js`).
  - `packages/server/` (**AGPL-3.0**): Self-hosted Hono + SQLite (`bun:sqlite`) inbox API & SSE event stream (`/v1/admin/events`).
- **L2 — CLI & MCP**:
  - `packages/cli/` (**AGPL-3.0**): `shipbox` and `dev-cost` CLIs plus the local MCP stdio server (8 tools: `feedback_list`, `feedback_get`, `feedback_update`, `feedback_reply`, `requirements_digest`, `errors_list`, `error_get`, `dev_cost_summary`).
- **L3 — Autonomous Daemon & Optional Integrations**:
  - `packages/daemon/` (**AGPL-3.0**): `shipboxd` SSE consumer, triage engine (`heuristic` / `claude` / `codex` / `agy-acp` / `command`), isolated git-worktree worker runner, single-file lifecycle hooks (`~/.config/shipbox/hooks.ts`), and loopback HTTP control API (`127.0.0.1:4195`).
  - `integrations/metrix-bar/` (**AGPL-3.0**): Optional macOS Metrix.Bar console compiled to `dashboards/shipbox-inbox.bar`.
  - `skills/`: Built-in `SKILL.md` playbooks for agents integrating, self-hosting, or customizing Shipbox.

## Key Constraints

1. **Dual-Scope Licensing**: Never import from `packages/server`, `packages/daemon`, `packages/cli`, or `integrations/` inside `packages/core` or `packages/widget`. Keep `packages/core` and `packages/widget` strictly MIT-compatible.
2. **Safe by Default**: Daemon defaults must remain read-only/notification-first (`mode: 'notify'`, `allowAutoShip: false`, `autoRunBugfix: false`, `triage.engine: 'heuristic'`). Do not hardcode personal tools, internal model codenames, or private deployment hosts.
3. **Code Hygiene**: Keep files modular and single-responsibility (prefer < 450 lines). Never commit `.env*`, `*.db*`, secrets, private IPs, or personal paths.

## Verification Commands

Run the gates corresponding to your changes:

```bash
bun run lint        # oxlint across packages/, integrations/, scripts/
bun run typecheck   # tsc --noEmit
bun run build       # builds widget.iife.js, dashboards/shipbox-inbox.bar, and runs typecheck
bun test            # full Bun test suite
```

Additional targeted checks:
- **Widget screenshot capture (`packages/widget/src/capture.ts`)**: `bun run build:widget && bun run test:widget:chrome` (add `-- --allow-missing-chrome` in environments without Chrome).
- **Metrix.Bar console (`integrations/metrix-bar/`)**: `bun run build:bar && bun test packages/cli/test/metrix-bar-dashboard.test.ts`.
- **Local daemon reload**: `shipbox daemon restart` (gracefully drains active workers before restart; `--force` restarts immediately).
