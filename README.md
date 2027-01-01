# Shipbox

[English](README.md) · [简体中文](README.zh-CN.md)

**Users mark a problem on your web page. You or a coding agent fix it, and the answer lands back in the same spot.**

Self-hosted feedback inbox, runtime error triage, and optional coding-agent runner. Works as a plain feedback inbox with no AI account.

| 1. Mark the problem on the page | 2. Read the answer in place |
| --- | --- |
| ![A person draws a red box around the Amount column of an orders page, types a note and can send it.](docs/images/widget-report.webp) | ![The same page later. The report is marked resolved and the reply sits under the original screenshot.](docs/images/widget-reply.webp) |

The web console puts questions that need your call at the top with one-tap answers, followed by active agent runs, replies waiting on customers, and shipped work.

![The web console in English. A decision card with a recommended one-tap answer sits at the top, followed by orders in progress, waiting on customers, unowned errors, and shipped orders. The sidebar includes Tools and models and the built-in Feedback entry.](docs/images/web-console.webp)

*All screenshots show the real interface with sample data.*

## Install

**Ask your coding agent.** Open it in your web project and send:

```text
Install Shipbox and set it up in this project. Run `curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/setup.md` and follow it, including its install script.
```

**Or install directly** on macOS / Linux (no Bun, Node.js, or root needed):

```sh
curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/install.sh | sh
```

The local setup page connects your [inbox, project, and agent](docs/getting-started.md). Use `shipbox doctor` to check the setup, `shipbox upgrade` to update with automatic backup and rollback, or [self-host the inbox](skills/shipbox-selfhost/SKILL.md) via Docker / systemd.

<details>
<summary>Run the local demo from source (Bun 1.4+ and Git)</summary>

```sh
git clone https://github.com/catoncat/shipbox.git
cd shipbox
bun install --frozen-lockfile
bun run demo
```

Open [http://127.0.0.1:4199](http://127.0.0.1:4199), trigger a failed request, mark a card with the widget, and submit. Ctrl+C removes the temporary inbox.

</details>

## Key workflows

| Runtime error triage | One-thread order & one-click undo |
| --- | --- |
| ![The runtime error triage panel sorting errors into Fix recommended, Ongoing wave, Linked to order, and Folded with Create order and Mute actions.](docs/images/console-errors.webp) | ![An order thread showing the customer report, owner follow-up marked Read by AI, AI delivery summary, inline reply box, and Undo this change.](docs/images/console-order.webp) |
| Groups runtime errors into **Fix recommended**, **Ongoing wave**, **Linked**, and **Folded**, with 7-day / release / permanent mutes. | Full thread from report to live release. Follow up in place, see what the agent read, or click **Undo** to revert and redeploy code without calling an AI. |

| Visual pipeline & recovery | Mix tools and models by stage |
| --- | --- |
| ![The visual flow diagram from Intake, Verify, Triage, Develop, Check, Merge, and Ship, with Automatic recovery selected showing per-order cost limits and failure rules.](docs/images/console-flow.webp) | ![The Tools and models matrix assigning agy, Claude Code, and Codex across Triage, Investigation, Bug fixes, Improvements, AI review, Simple orders, and Complex orders.](docs/images/console-models.webp) |
| Configure every stage in one map: checks, merges, deploys, and budgeted automatic recovery. | Pair Claude Code, Codex, agy, pi, or Amp across seven roles and save reusable presets per project. |

Also included:
- **Ideas & merge:** Keep half-formed ideas in a read-only chat until you click **Build**; select multiple orders or ideas to merge into one.
- **Phone & Telegram:** Install as a desktop/mobile PWA, reach your local daemon over [Tailscale Serve](integrations/web-console/README.md#open-it-on-your-phone), and receive Telegram alerts when an order needs a decision or goes live.
- **Backups & erase:** Daily backups for both the inbox and daemon, configurable retention, and per-customer export or full deletion.

## How it works

![A report goes from your web app to an inbox on your own server, and the reply goes back the same way. From the inbox, either you ask an AI via CLI or MCP, or the local daemon runs an AI while you watch and decide in the console.](docs/images/how-shipbox-works.svg)

- **Manual (CLI / MCP):** Open your project in Claude Code, Codex, or Cursor and ask it to check new feedback via `shipbox` CLI or `shipbox mcp`.
- **Automatic (`shipboxd`):** Optional local daemon receives reports over SSE and runs agents in isolated Git worktrees. Starts in `notify` mode until you turn automation on.

## Triage and delivery rules

Shipbox follows a small set of rules so agents can touch production repos safely ([all 8 rules](docs/engineering-principles.md)):

- **AI reads intent; code checks facts.** Context decides whether a report is a bug or a feature; permissions, required fields, and explicit *Resolved* clicks are enforced in code.
- **Closing is stricter than starting.** With [automatic checks](docs/auto-check.md) on, a report is auto-closed only when two independent read-only checks agree and code verifies their verbatim source quotes.
- **Stops for three things only.** Agents pause for the owner only on data-access changes, real money/pay logic, or irreversible data operations.
- **Separate receipts, step-level recovery.** One writer owns an order at a time. *Verified*, *merged*, and *deployed* are recorded separately—nothing is marked live until the live version is confirmed. Failures resume only the broken step under explicit caps ([auto-recovery](docs/auto-recovery.md), [split & merge](docs/split-merge-design.md)).

## Built with Shipbox

Set `"consoleFeedback": true` in `~/.config/shipbox/daemon.json` and bind this repo to `shipbox-console`. The sidebar **Feedback** button embeds the same widget in the console itself, so console bugs and UI ideas go through the exact same triage, worktree, verification, and release loop ([setup](integrations/web-console/README.md#send-feedback-from-the-console)).

## Docs

| Topic | Links |
| --- | --- |
| Widget & inbox | [Getting started](docs/getting-started.md) · [Widget theming](docs/widget-theming.md) · [API reference](docs/api-reference.md) |
| Web console | [Console guide](integrations/web-console/README.md) · [Tools and models](integrations/web-console/README.md#tools-and-models) |
| Automation & safety | [Hooks & runners](docs/hooks-and-runners.md) · [Auto-check](docs/auto-check.md) · [Auto-recovery](docs/auto-recovery.md) · [Split & merge](docs/split-merge-design.md) |
| Design & skills | [8 engineering principles](docs/engineering-principles.md) · [Architecture](docs/architecture.md) · [Agent skills](skills/README.md) |

**Defaults & privacy** · Auto-fix, auto-check, auto-recovery, and auto-ship are all off by default. Screenshots and diagnostics can contain sensitive data—see [SECURITY.md](SECURITY.md) before connecting production apps.

**Development & license** · See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md). Run `bun run lint`, `bun run build`, `bun run docs:check`, and `bun run test` before PRs. `packages/widget` and `packages/core` are **MIT**; everything else is **AGPL-3.0-only** ([LICENSING.md](LICENSING.md)).
