# Shipbox Repository Guide for Coding Agents

Read [the engineering principles](docs/engineering-principles.md) before changing behavior. Track cross-client changes in the [architecture roadmap](docs/architecture-roadmap.md).

When a worker reports a conflict or missing permission, check what the owner requested and what the delivery record proves. Identify the failing command and where it ran. Before proposing broader access, read [why workers stay in their own worktrees](docs/architecture.md#who-owns-delivery) and check the runner's actual permissions. A successful push followed by a [failed runtime update](docs/auto-recovery.md#when-a-push-succeeds-and-the-runtime-update-fails) can affect several orders. Preserve unpublished work and check the running version before retrying.

Identify the user action and the concrete loss a rule prevents. Check the callers and try removing duplication before introducing another policy, fallback or switch. If a product choice changes access, automatic work or recurring cost, use a real example to explain the recommendation, cost and trade-offs to the owner.

Keep one writer for each fact. Use [work-order transitions](packages/daemon/src/work-order-transitions.ts) for state changes. Link evidence and charges to the execution or commit that produced them. Reproduce a bug before fixing it, then repeat the same steps after the fix. Limit new tests to complex core logic and external interfaces. Prefer existing workflows and generated state checks. When removing tests, compare coverage on unchanged production code.

## Architecture Overview

Shipbox is a Bun + TypeScript monorepo organized into three composable Unix layers:
- **L1 — Capture & Inbox**:
  - `packages/core/` (**MIT**): Shared types, validation, `HMAC-SHA256` reporter assertion signing (`sba1.`), server error signature (`sbs1.`), multi-agent cost ledger, and release-note gate.
  - `packages/widget/` (**MIT**): Embeddable Shadow DOM feedback/annotation widget + zero-token error beacon (`widget.iife.js`).
  - `packages/server/` (**AGPL-3.0**): Self-hosted Hono + SQLite (`bun:sqlite`) inbox API & SSE event stream (`/v1/admin/events`).
- **L2 — CLI & MCP**:
  - `packages/cli/` (**AGPL-3.0**): `shipbox` and `dev-cost` CLIs plus the local MCP stdio server (18 tools: `feedback_list`, `feedback_get`, `feedback_update`, `feedback_reply`, `requirements_digest`, `errors_list`, `error_get`, `dev_cost_summary`, `orders_list`, `order_get`, `order_act`, `faults_list`, `fault_resume`, `order_split`, `lead_review`, `error_resolve`, `settings_get`, `settings_update`).
- **L3 — Autonomous Daemon & Optional Integrations**:
  - `packages/daemon/` (**AGPL-3.0**): `shipboxd` SSE consumer, triage engine (`heuristic` / `runner` / `agy-acp`), isolated git-worktree worker runner, single-file lifecycle hooks (`~/.config/shipbox/hooks.ts`), and loopback HTTP control API (`127.0.0.1:4195`).
  - `integrations/web-console/` (**AGPL-3.0**): Browser console (Solid 2, Vite+) built into `dashboards/web/` and served by the daemon at `/console/`.
  - `integrations/example-console/` (**AGPL-3.0**): Small terminal console on the public daemon API. Consoles import daemon code only from `@shipbox/daemon/client`. Action rules live in `packages/daemon/src/work-order-eligibility.ts`.
  - `skills/`: Built-in `SKILL.md` playbooks for agents integrating, self-hosting, or customizing Shipbox.

## Key Constraints

1. **Dual-Scope Licensing**: Never import from `packages/server`, `packages/daemon`, `packages/cli`, or `integrations/` inside `packages/core` or `packages/widget`. Keep `packages/core` and `packages/widget` strictly MIT-compatible.
2. **Safe by Default**: Daemon defaults must remain read-only/notification-first (`mode: 'notify'`, `allowAutoShip: false`, `autoRunBugfix: false`, `triage.engine: 'heuristic'`). Do not hardcode personal tools, internal model codenames, or private deployment hosts.
3. **Code Hygiene**: Keep files modular and single-responsibility (prefer < 450 lines). Never commit `.env*`, `*.db*`, secrets, private IPs, or personal paths.

## Workspace & Worktree Hygiene

Before editing runtime code, check which checkout the running daemon uses. [Each worker starts from the CLI on disk](packages/daemon/src/worker-sidecar.ts). Develop in a separate worktree when the daemon uses this checkout. Changing the files under a live daemon can pair an old scheduler with new workers and strand incoming orders. Keep the runtime at one revision until rollout, then verify that queued orders have an active owner.

Leave a clean checkout for the next agent.

1. **Clean up after yourself.** The task is not done until the scratch you created is gone: remove the worktree (`git worktree remove <path>`), delete the branch (`git branch -d <branch>`; `-d` refuses unmerged work on purpose), drop temp stashes/patch backups, then `git worktree prune`. Keep the artifacts that matter (commits pushed to `origin/main`, the PR, the shipped change), not the directory.
2. **Sweep leftovers you find.** If you notice a worktree, branch, or stash from an earlier session that is already on `origin/main` (`git rev-list --count origin/main..<branch>` is `0`, or the stash's commit is an ancestor of `origin/main`), clean it up in the same pass instead of leaving it for later. Say what you removed.
3. **Never clean work that is still in progress.** Skip anything that shows any of:
   - a live process using it (`ps aux | grep <path>`), a `daemon worker-run` child, or an active work order;
   - the directory a running `shipboxd` / launchd unit executes from;
   - uncommitted changes or unpushed commits whose content is *not* already contained in `origin/main`.

Before any `git worktree remove --force` or `git branch -D`, prove the work is superseded: confirm each added line of the diff already exists in the `origin/main` version of that file, or save the patch outside the repo first (`git diff > /tmp/<name>.patch`) and mention where it went. A stash is only droppable once its patch is verified as contained upstream.

Daemon-owned worktrees live under the shipbox state dir (`~/.local/state/shipbox/worktrees/<appId>/<workOrderId>`). shipboxd owns their lifecycle: retire them through the daemon/CLI, never by deleting the directory behind a live worker.

## Verification Commands

Run the gates corresponding to your changes:

```bash
bun run lint        # oxlint, then web console text against its glossary
bun run docs:check  # links, skills and public interfaces
bun run build       # builds widget.iife.js and the web console, and runs typecheck
git diff --exit-code -- dashboards
bun run verify:state
bun run test        # full Bun test suite
```

Additional targeted checks:
- **Widget screenshot capture**: Run `bun run build:widget && bun run test:widget:chrome` for changes to widget code, the built `dashboards/web/widget.js`, build inputs, the capture test, or the [CI workflow](.github/workflows/ci.yml). Rebuild with `bun run build:web` after a core change to check whether the widget changed. Only use `-- --allow-missing-chrome` locally on machines without Chrome.
- **Web console (`integrations/web-console/`)**: `bun run build:web && bun run test integrations/web-console`. Commit `dashboards/web/` with the source. Before adding or changing any text on the page, read [the glossary](integrations/web-console/GLOSSARY.md) and update it in the same commit when a concept is new or renamed.
- **Release**: For a daemon still running from a development checkout, [migrate it once](docs/source-release.md). Then release with `bun scripts/ship.ts` from a clean worktree based on `origin/main` after running the gates. It pushes `HEAD` to `main` and updates every place that runs Shipbox: the inbox server, the widget that customer pages load from it, and the checkout that runs shipboxd. It compares each place with what runs there now, so it also catches up on a release that someone missed. A pushed commit is not live until this command ends with `Released`. If it fails after pushing, check which targets changed and whether main has advanced. Rerun only a release that is still authorized and safe to repeat.
- **Daemon-only rollout**: When the inbox and hosted widget must stay at their current revisions, use `bun scripts/ship.ts --daemon-only`. This still pushes to main and switches the daemon to the checked revision. Verify `health.runtimeRevision` and the event connection. The next full release compares against the actual inbox revision.
- **Release setup, once per clone**: `git config core.hooksPath .githooks` blocks direct pushes to `main` and [checks state before relevant branch pushes](CONTRIBUTING.md#local-development-setup). `git config shipbox.inboxHost <ssh host>` names the inbox server.
- **Local daemon reload**: Use `shipbox daemon restart --drain` to wait for active work. The default restart can preserve detached workers. Check `/api/health` for the event connection and active workers after restart.
