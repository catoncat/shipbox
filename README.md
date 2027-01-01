# Shipbox

[English](README.md) · [简体中文](README.zh-CN.md)

**Someone marks a problem on your web page. You or a coding agent fix it, and the answer lands right back where they asked.**

Shipbox keeps every report and runtime error in an inbox on your own server, and turns them into tracked work orders with clear rules for triage, verification, delivery, and undo. You can also run just the inbox and feedback widget with no AI account at all.

| 1. Mark the problem on the page | 2. Read the answer in the same place |
| --- | --- |
| ![A person draws a red box around the Amount column of an orders page, types a note and can send it.](docs/images/widget-report.webp) | ![The same page later. The report is marked resolved and the reply sits under the original screenshot.](docs/images/widget-reply.webp) |

When Shipbox runs agents for you, the web console puts what needs your decision first—with one-tap answers and grouped cards—followed by orders in progress, orders waiting on customers, and finished work. It runs in English and Chinese and shows costs in USD or CNY.

![The web console. Questions from the AI are at the top with buttons to answer them. Below are the orders the AI is working on, the ones waiting for a customer and the finished ones.](docs/images/web-console.webp)

*Screenshots show the real interface with sample data.*

## Install in one step

**Let your coding agent set it up.** Open your agent in your web project folder and send:

```text
Install Shipbox and set it up in this project. Run `curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/setup.md` and follow it, including its install script.
```

It installs Shipbox, connects the project, and checks that a first report arrives. You choose where reports live, sign in, and enter keys on the setup page.

**Or install by hand** on macOS or Linux (no Bun, Node.js, or root required):

```sh
curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/install.sh | sh
```

It opens a local page to [connect an inbox, your project, and your agent](docs/getting-started.md). Run `shipbox doctor` to diagnose missing pieces, and `shipbox upgrade` to update safely (it waits for active orders, backs up orders and settings, and rolls back if the new version fails). See [what changed](CHANGELOG.md) or [self-host the inbox](skills/shipbox-selfhost/SKILL.md) with Docker or systemd.

<details>
<summary>Try a report from source (Bun 1.4+ and Git)</summary>

```sh
git clone https://github.com/catoncat/shipbox.git
cd shipbox
bun install --frozen-lockfile
bun run demo
```

Open [the demo](http://127.0.0.1:4199), simulate a failed request, open the feedback widget, mark a card, and submit a short note. The report appears below the cards. Use sample data only; Ctrl+C removes the temporary inbox.

</details>

## What Shipbox does

- **Capture feedback and triage runtime errors.** Drop a single-file Shadow DOM widget onto any web app. Users can circle elements, open menus, or dialogs; Shipbox attaches screenshots and console/network diagnostics, keeps reply cards visible until opened so answers aren't missed, and lets users edit suggested replies before sending. Unowned runtime errors are automatically sorted per project into four lanes—fix recommended, ongoing upstream waves, linked to open orders, and folded noise—with reversible mutes (7 days, current release, or forever).
- **One conversation per order, ideas, merges, and multi-model stages.** Every order is a continuous thread from report to release: write corrections or follow-ups in place and see whether the agent read them. **Ideas** stay separate so you can think them through with a read-only agent and click **Start** only when ready. Select multiple orders and ideas to merge them into one. Mix tools and models (Claude Code, Codex, agy, pi, Amp) across seven roles—triage, investigation, bug fixes, improvements, review, light work, and heavy work—and save named presets globally or per project.
- **Follow and decide from desktop, phone, or Telegram.** Install the web console as a standalone desktop or mobile app (PWA), or reach your local daemon remotely over HTTPS via [Tailscale Serve](integrations/web-console/README.md#open-it-on-your-phone) with explicit user and device allowlists. Connect a Telegram bot to get notified when an order needs your call, goes live, or is undone—even when the console is closed.
- **Own your data and undo live releases.** Everything stays on your server and machine. Both the inbox (database + uploads) and the local daemon (orders + settings) back up daily and before every upgrade, with safe restore, configurable retention for closed feedback, and per-customer export or full deletion across backups, orders, sessions, and worktrees. Need to pull a live release back? **Undo** reverts that exact order's code, re-runs checks, and redeploys without invoking an AI (code only; does not roll back stored data).

## How it works

![A report goes from your web app to an inbox on your own server, and the reply goes back the same way. From the inbox there are two ways to handle it. You ask an AI in Claude Code, Codex or Cursor, which uses the CLI or MCP. Or, optionally, a program on your computer starts the AI by itself while you watch and decide in the browser.](docs/images/how-shipbox-works.svg)

Choose who starts the work—or use both:

- **You ask an AI.** Open your project in Claude Code, Codex, Cursor, or another coding agent and say *"check the new feedback"*. It reads screenshots and errors via the `shipbox` CLI or `shipbox mcp` (both reach the same inbox and daemon controls), edits the code, and replies when you ask.
- **Shipbox assigns an AI.** The optional local daemon (`shipboxd`) receives reports over SSE and starts an agent in an isolated Git worktree. It runs in **notify-only** mode until you enable automatic fixes or shipping.

## Why you can trust it in production

Many tools can hand a prompt to a coding agent. Shipbox is built around the triage and orchestration discipline required to let that loop touch real software without burning trust:

- **AI interprets intent; code checks facts.** Context decides whether *"I manually sort this sheet every week"* is a bug or a feature request—no brittle keyword rules overriding the model. Hard facts (permissions, required fields, explicit *Resolved* clicks) are enforced by code without spending model tokens.
- **Closing a report is stricter than starting work.** A false start costs one run; a false close hides a real bug. With [automatic checks](docs/auto-check.md) enabled, an order is rejected only when two independent read-only checks agree *and* code verifies the verbatim source lines they cite.
- **Quiet by default—it stops for you on three things only.** Agents settle routine details and never submit on a user's behalf. An order pauses for the owner only when it would (1) widen who can see or change data, (2) change real payments or pay, or (3) perform an irreversible operation on real data.
- **Single writer, honest receipts, step-level recovery.** One person or agent owns an order at a time. *Verified*, *merged*, and *deployed* are recorded as separate receipts—nothing is reported live until the live version is confirmed. When a step fails, [automatic recovery](docs/auto-recovery.md) resumes, retries, or rebuilds only what broke under explicit run and budget caps, and [splits](docs/split-merge-design.md) stay strictly bounded and silent to reporters.

Read all 8 rules in [Read these 8 rules before changing Shipbox](docs/engineering-principles.md) and see [how delivery receipts work](docs/architecture.md#what-a-result-means).

## Built with Shipbox

Shipbox uses itself to fix and evolve itself. Turn on `"consoleFeedback": true` in `~/.config/shipbox/daemon.json`, bind the Shipbox repository to `shipbox-console`, and the web console embeds the same Shipbox feedback widget in its sidebar and mobile header. Marking a UI bug or feature idea on the console sends it straight into your own inbox and through the exact same triage, isolated worktree, verification, and release pipeline. See [Send feedback from the console](integrations/web-console/README.md#send-feedback-from-the-console).

## Explore by goal

| Goal | Start here |
| --- | --- |
| Collect feedback and runtime errors | [Getting started](docs/getting-started.md) · [Widget appearance](docs/widget-theming.md) |
| Let your coding agent read and answer feedback | [CLI and MCP](docs/getting-started.md#inspect-a-report) · [API reference](docs/api-reference.md) |
| Mix tools and models by stage and save presets | [Tools and models](integrations/web-console/README.md#tools-and-models) |
| Run agents in isolated Git worktrees | [Hooks and runners](docs/hooks-and-runners.md) · [Automatic checks](docs/auto-check.md) · [Automatic recovery](docs/auto-recovery.md) · [Split and merge](docs/split-merge-design.md) |
| Use the console on desktop, phone, or self-bootstrapped | [Web console](integrations/web-console/README.md) (`http://127.0.0.1:4195/console/`) |
| Read the engineering and triage philosophy | [8 engineering principles](docs/engineering-principles.md) · [Architecture](docs/architecture.md) |
| Ask an agent to install, self-host, or configure Shipbox | [Task-specific skills](skills/README.md) |

**Safe by default** · The daemon starts in `notify` mode with automatic bug fixes, automatic checks, automatic recovery, and automatic shipping all off. Assistant findings wait for review before entering the normal queue.

**Privacy** · Screenshots, attachments, diagnostics, and raw error messages can contain sensitive data. Review [data handling](SECURITY.md) before connecting a production app or external model.

## Development and licensing

See [architecture](docs/architecture.md), [contributing](CONTRIBUTING.md), and [security reporting](SECURITY.md). Run `bun run lint`, `bun run build`, `bun run docs:check`, and `bun run test` before submitting changes.

The browser widget (`packages/widget`) and shared core (`packages/core`) are MIT licensed. The server, CLI, daemon, consoles, and documentation use AGPL-3.0-only. See [licensing by directory](LICENSING.md).
