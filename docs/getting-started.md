# From a browser report to an inbox

[English](getting-started.md) · [简体中文](getting-started.zh-CN.md)

You need Git, a web page whose code is in a Git repository on this computer, and a coding agent such as Claude Code, Codex, agy, pi or Amp.

## Let your coding agent do it

Open the agent in the folder of your web project and send:

```text
Install Shipbox and set it up in this project. Run `curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/setup.md` and follow it, including its install script.
```

It follows [the guide for agents](../skills/shipbox-setup/SKILL.md): it installs Shipbox, connects the project, adds one line to the page and checks that a report arrives. It asks you where reports are kept and to sign in where needed. An admin token goes into the setup page, never into the chat. If Shipbox is installed already, the setup page has a shorter prompt and shows the progress.

The rest of this page is the same by hand.

## 1. Install

```sh
curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/install.sh | sh
```

The program goes to `~/.local/share/shipbox` and its commands to `~/.local/bin`. The first installation in a terminal also starts a [background service](#the-background-service) and opens the setup page at <http://127.0.0.1:4195/>. Set `SHIPBOX_NO_SERVICE=1` for `sh` to skip both, then run `shipbox daemon install` when you want them.

On a computer without a screen, open the page from your own: `ssh -L 4195:127.0.0.1:4195 you@server`.

To run from a source checkout instead, use `bun install --frozen-lockfile && bun run build:widget && bun run install:local && shipbox daemon install` and keep the checkout in place.

## 2. Finish the setup on the page

1. **Inbox.** It keeps the reports. *This computer* starts one right away for pages you open on this computer. For a site that other people use, [run an inbox on a server](../skills/shipbox-selfhost/SKILL.md) and enter its address and admin token.
2. **Project.** Choose the folder with the code. Enter the live address if the page is already online, or the inbox refuses reports from it.
3. **Agent.** Choose the default program that changes the code. Amp runs in a local copy of the code and uses the Amp service. Reports only notify you at first. You turn on automatic work later, under Flow.
4. **Web page code.** Paste the line into the page before `</body>`, open the page, mark a button and send “Save stays disabled”. The setup page shows when the report arrives.

To add another project later, choose *Set up a project* in the project menu of the page.

Open [Tools and models](../integrations/web-console/README.md#tools-and-models) (`#/models`) from the main navigation to give individual steps their own tools and models. You can save several presets, preview one, adjust a few choices and apply them together. For a one-time change, choose the tool on the order itself.

The line turns automatic error reports off. A submitted screenshot can still contain private information. Use [signed identity](../skills/shipbox-integrate/SKILL.md) for authenticated history and team access.

## Get messages on Telegram

Shipbox can write to you when an order needs you or goes live, also while the page is closed. In the settings of the page, open *Notifications*.

1. Send `/newbot` to [@BotFather](https://t.me/BotFather) in Telegram and choose a name. It answers with a token.
2. Paste the token and choose *Connect*.
3. Open the link that the page shows and press *Start*. The bot answers, and only you get its messages.

The computer that runs Shipbox needs to reach `api.telegram.org`. The bot sends titles and questions of your orders through Telegram. The token stays in `~/.config/shipbox/config.json`.

## If something does not work

```sh
shipbox doctor
```

It checks the daemon, Git, the inbox, the agent and every project, and says how to fix what is missing.

## Inspect a report

The page shows each report as an order. An agent or a script reads the same reports with these commands. The last two show findings awaiting review and the requirements backlog.

```sh
shipbox feedback list --app demo-web
shipbox feedback list --app demo-web --source observations
shipbox requirements digest --app demo-web
```

For an MCP client, configure stdio in the project. It uses the inbox saved in `~/.config/shipbox/config.json`.

```json
{ "mcpServers": { "shipbox": { "command": "shipbox", "args": ["mcp"] } } }
```

Start with `feedback_list` and `feedback_get`. `feedback_reply` sends a visible message. `shipbox init --app demo-web` in the project selects the default app. The admin token can reach other apps on the inbox. See [API reference](api-reference.md), and review [worker permissions](hooks-and-runners.md) before enabling model calls.

## Set up with commands

`shipbox setup` does the same as the page, without questions. In the folder of the project, run

```sh
shipbox setup --local-inbox --agent claude
```

It prints the line for the page and what is still missing. `--site https://example.com` adds the live address. For an inbox on a server, leave out `--local-inbox` and connect it on the page, or save it in `~/.config/shipbox/config.json` as `"inbox": { "url": "...", "adminToken": "..." }` and keep the file readable only by you. Never put the admin token or reporter secret in HTML.

An inbox also runs without the daemon: `SHIPBOX_ADMIN_TOKEN=... shipbox serve`.

## Move the inbox to a server

Take the data along. The daemon remembers the number of the last report it read, so an empty inbox would start again at 1 and its first reports would be skipped.

1. Run `shipbox daemon stop` and copy `~/.local/state/shipbox/inbox` to the server as its [data directory](../skills/shipbox-selfhost/SKILL.md#move-an-inbox-to-the-server).
2. In `~/.config/shipbox/config.json`, set `inbox.url` and `inbox.adminToken` to those of the server and remove `"local": true`.
3. Run `shipbox daemon start`, then `shipbox doctor`.
4. Replace the address in the line on your page, and add the live address of the project on the setup page.

## The background service

It starts at login and after a crash. It is a LaunchAgent on macOS and a systemd user service on Linux.

```sh
shipbox daemon status
```

The service keeps the `PATH` of the terminal that installed it. If it cannot find your agent, run `shipbox daemon install` again from a terminal that can start it. On Linux the installation also asks systemd to keep the service running after you log out. `shipbox daemon stop`, `start`, `restart` and `uninstall` control it.

## Upgrade

```sh
shipbox upgrade
```

The upgrade waits for running orders and takes no new ones. Then it backs up `daemon.db`, `daemon.json` and `config.json` to `~/.local/state/shipbox/backups`, starts the new version and checks for five seconds that it answers and has reached the inbox. If not, the old version starts again. It gets the backup back only if it cannot use the current data. Ctrl+C gives up while orders are still running. The last seven backups stay, together with the [daily ones](#back-up-restore-and-delete). `shipbox upgrade 0.6.0` installs a certain version.

## Back up, restore and delete

The inbox and the orders are backed up every day, and the last seven copies stay. In the console, open Flow and then Intake to back up now, go back to a backup or choose how long closed feedback stays. By default it stays forever. The customer data of one person is in the menu of their order, to export or to delete. The same works in a terminal, or for your agent:

```sh
shipbox data          # lists the backups
shipbox data --help   # restore, keep, export and delete
```

Orders and settings can only be restored in the terminal, because the daemon has to stop for that. The backups are on the same disk as the data. Copy them elsewhere if you want to survive losing it.

Deleting a person removes their reports, messages and uploads from the inbox, and from this computer the text of their orders, the agent sessions, the working folders and the copies in all backups. An order that is still running for somebody else is cleaned once it ends. Not removed are commits in your project, messages already sent to Telegram, backups you copied elsewhere, and from the time before 0.8 comments in feedback of others and the sessions of questions you asked the AI.

## Remove

To remove Shipbox, run `shipbox daemon uninstall` and delete `~/.local/share/shipbox`, `~/.local/bin/shipbox` and `~/.local/bin/dev-cost`. Your orders, settings and the inbox on this computer are in `~/.config/shipbox` and `~/.local/state/shipbox`.
