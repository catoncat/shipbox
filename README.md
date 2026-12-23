# Shipbox

[English](README.md) · [简体中文](README.zh-CN.md)

Collect annotated feedback inside a web app, investigate it from your editor and reply in the same thread. Shipbox stores reports in a self-hosted Bun + SQLite inbox. You can use it without an AI account.

![A report goes from the widget in your web app to a self-hosted inbox. You read the evidence and reply from your editor through the CLI or MCP. An optional local daemon can start a coding agent in a separate Git worktree.](docs/images/how-shipbox-works.svg)

The web app, inbox and editor are enough to collect and answer feedback. The daemon and coding agent on the right are optional.

## Try a report locally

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
| Read evidence, reply or plan features in an editor | [CLI and MCP](docs/getting-started.md#inspect-a-report) · [API reference](docs/api-reference.md) |
| Run a coding agent in a separate Git worktree | [Workers, hooks and permissions](docs/hooks-and-runners.md) · [Automatic checks](docs/auto-check.md) · [Automatic recovery](docs/auto-recovery.md) · [Split a work order](docs/split-merge-design.md) |
| Watch the pipeline and resume stopped orders in a browser | [Web console](integrations/web-console/README.md) at `http://127.0.0.1:4195/console/` |
| Review findings and monitor delivery on macOS | [Metrix.Bar setup](dashboards/README.md) · [Dashboard file](dashboards/shipbox-inbox.bar) |
| Ask an agent to set up Shipbox | [Task-specific skills](skills/README.md) |

The optional daemon starts in notification mode. Automatic bug fixes and shipping are off. An assistant finding waits for review before it enters the normal queue. A closed order can mean an answer, a merge or a deployment. [How delivery receipts work](docs/architecture.md#what-a-result-means).

**Privacy** · Screenshots, attachments, diagnostics and original error messages can contain sensitive data. Review [data handling](SECURITY.md) before connecting a real app or an external model.

## Development

See [architecture](docs/architecture.md), [contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md). Run `bun run lint`, `bun run build`, `bun run docs:check` and `bun test` before submitting changes.

The browser widget and shared core are MIT licensed. The server, CLI, daemon, dashboard and repository documentation use AGPL-3.0-only. See [licensing by directory](LICENSING.md).
