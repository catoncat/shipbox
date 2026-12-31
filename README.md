# Shipbox

[English](README.md) · [简体中文](README.zh-CN.md)

Someone marks a problem on your web page. You or a coding agent fix it, and the answer comes back to the same spot. Shipbox keeps every report in an inbox on your own server. You can collect and answer reports without an AI account.

| 1. Mark the problem | 2. Read the answer in the same place |
| --- | --- |
| ![A person draws a red box around the Amount column of an orders page, types a note and can send it.](docs/images/widget-report.webp) | ![The same page later. The report is marked resolved and the reply sits under the original screenshot.](docs/images/widget-reply.webp) |

If you let Shipbox start the agent, the web console puts the questions that need you first, with answers you can tap. The rest shows what each agent is doing. The console is in English and Chinese, and shows costs in US dollars or yuan.

![The web console. Questions from the AI are at the top with buttons to answer them. Below are the orders the AI is working on, the ones waiting for a customer and the finished ones.](docs/images/web-console.webp)

The screenshots show the real interface with sample data.

## How it works

![A report goes from your web app to an inbox on your own server, and the reply goes back the same way. From the inbox there are two ways to handle it. You ask an AI in Claude Code, Codex or Cursor, which uses the CLI or MCP. Or, optionally, a program on your computer starts the AI by itself while you watch and decide in the browser.](docs/images/how-shipbox-works.svg)

Choose who starts the work. You can use both.

- **You ask an AI.** Open the project in your coding agent and say "check the new feedback". The agent reads the screenshot and errors, changes the code and replies when you ask it to.
- **Shipbox assigns an AI.** A background program on your computer, the daemon, receives new reports and starts an agent in a separate copy of the code. It only notifies you until you turn that on.

**CLI and MCP are for the agent.** They are two ways to reach the same inbox. An agent that can run terminal commands uses the `shipbox` command. An agent that supports MCP can use `shipbox mcp` instead. Either one can read and answer feedback. While the daemon runs, either one can also do what you do in the web console: start, split, ship or close a work order, review findings, and change settings. Tell the agent once which to use, with a line in your `AGENTS.md` or an entry in its MCP settings.

## Install

**Let your coding agent do it.** Open it in the folder of your web project and send:

```text
Install Shipbox and set it up in this project. Run `curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/setup.md` and follow it, including its install script.
```

It installs Shipbox, connects the project and checks that a first report arrives. You decide where reports are kept, sign in and enter keys.

**Or do it by hand.** On macOS or Linux, run

```sh
curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/install.sh | sh
```

It needs no Bun, Node.js or root access. Then it opens a page where you [connect an inbox, your project and your agent](docs/getting-started.md). `shipbox doctor` says what is missing if something does not work. `shipbox upgrade` installs a newer version: it waits for running orders, backs up your orders and settings, and returns to the old version if the new one does not work. See [what changed](CHANGELOG.md), and [how to run the inbox on a server](skills/shipbox-selfhost/SKILL.md) with Docker or systemd.

## Try a report from source

Install [Bun](https://bun.sh) 1.4 or newer and Git, then run

```sh
git clone https://github.com/catoncat/shipbox.git
cd shipbox
bun install --frozen-lockfile
bun run demo
```

Open [the demo](http://127.0.0.1:4199), simulate a failed request, then open the feedback widget. Mark a card and submit a short note. The report appears below the cards. Use sample data only. Ctrl+C removes the temporary inbox.

## Choose a workflow

| Goal | Start here |
| --- | --- |
| Collect feedback and runtime errors | [Set up an inbox and widget](docs/getting-started.md) · [Appearance](docs/widget-theming.md) |
| Let your coding agent read and answer feedback | [CLI and MCP](docs/getting-started.md#inspect-a-report) · [API reference](docs/api-reference.md) |
| Choose different agents by stage and save presets | [Tools and models](integrations/web-console/README.md#tools-and-models) in the main navigation |
| Run a coding agent in a separate Git worktree | [Workers, hooks and permissions](docs/hooks-and-runners.md) · [Automatic checks](docs/auto-check.md) · [Automatic recovery](docs/auto-recovery.md) · [Split a work order](docs/split-merge-design.md) |
| Answer questions, follow orders and keep ideas in a browser | [Web console](integrations/web-console/README.md) at `http://127.0.0.1:4195/console/` |
| Ask an agent to set up Shipbox | [Task-specific skills](skills/README.md) |

The optional daemon starts in notification mode. Automatic bug fixes and shipping are off. An assistant finding waits for review before it enters the normal queue. A closed order can mean an answer, a merge or a deployment. [How delivery receipts work](docs/architecture.md#what-a-result-means).

**Privacy** · Screenshots, attachments, diagnostics and original error messages can contain sensitive data. Review [data handling](SECURITY.md) before connecting a real app or an external model.

## Development

See [architecture](docs/architecture.md), [contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md). Run `bun run lint`, `bun run build`, `bun run docs:check` and `bun run test` before submitting changes.

The browser widget and shared core are MIT licensed. The server, CLI, daemon, dashboard and repository documentation use AGPL-3.0-only. See [licensing by directory](LICENSING.md).
