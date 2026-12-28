# From a browser report to an inbox

[English](getting-started.md) · [简体中文](getting-started.zh-CN.md)

Use a test web app at `http://localhost:5173`. This walkthrough uses a local inbox. For a persistent service behind HTTPS, follow the [self-hosting playbook](../skills/shipbox-selfhost/SKILL.md).

## 1. Start the inbox

Run these commands in a Bash or Zsh terminal. The program goes to `~/.local/share/shipbox` and its commands to `~/.local/bin`. To run from a source checkout instead, replace the first line with `bun install --frozen-lockfile && bun run build:widget && bun run install:local` and keep the checkout in place.

```sh
curl -fsSL https://github.com/catoncat/shipbox/releases/latest/download/install.sh | sh
export PATH="$HOME/.local/bin:$PATH"
export SHIPBOX_INBOX_URL=http://127.0.0.1:4190
export SHIPBOX_ADMIN_TOKEN="$(openssl rand -hex 32)"
shipbox serve &
inbox_pid=$!
curl --retry 5 --retry-connrefused -fsS "$SHIPBOX_INBOX_URL/health"
```

Expect `ok: true`. Keep this shell open. The token is temporary and the data under `data/` persists. Check for an existing service on port 4190 before starting a second copy.

## 2. Register the test app

Change into your test app repository first. Verify its existing `.shipbox.json` if present. Registration updates an existing app of the same name and replaces its origin list. This example filters the JSON response with jq to display only the public widget key.

```sh
shipbox init --app demo-web --inbox "$SHIPBOX_INBOX_URL"
shipbox feedback register-app demo-web --name 'Demo Web' \
  --origin http://localhost:5173 --json | jq -er '.app.ingestKey'
```

Replace `INGEST_KEY` below with that value. Match the exact scheme, host and port of the page. Never put the admin token or reporter secret in HTML.

```html
<script defer src="http://127.0.0.1:4190/widget.js"
  data-app="demo-web" data-key="INGEST_KEY" data-error-reporting="false"></script>
```

This example disables automatic error beacons. A submitted screenshot or diagnostic can still contain private information. Use [signed identity](../skills/shipbox-integrate/SKILL.md) for authenticated history and team access.

## Inspect a report

Reload the test app, annotate a button and submit “Save stays disabled”. Check the app ID and title in the first result. The other commands show findings awaiting review and the requirements backlog.

```sh
shipbox feedback list --app demo-web
shipbox feedback list --app demo-web --source observations
shipbox requirements digest --app demo-web
```

For an MCP client, configure stdio in the test repo and supply the inbox environment through the client’s secret store. A GUI launched separately may not inherit your shell environment.

```json
{ "mcpServers": { "shipbox": { "command": "shipbox", "args": ["mcp"] } } }
```

Start with `feedback_list` and `feedback_get`. `feedback_reply` sends a visible message. The project binding selects defaults and the admin token can reach other apps on the inbox. See [API reference](api-reference.md).

## Optional local worker service

For a fresh profile, inspect the effective policy before starting the foreground service. Existing profiles may already automate work.

```sh
shipbox daemon bind-repo demo-web "$PWD"
shipbox daemon policy --app demo-web --json
shipbox daemon run --app demo-web
```

Check `http://127.0.0.1:4195/api/health` for `sseConnected` from another terminal. Submit a new test report while connected. Inspect it in [Metrix.Bar](../dashboards/README.md) or with `shipbox daemon work-orders --app demo-web`. Review [worker permissions](hooks-and-runners.md) before enabling model calls.

## Keep the daemon running

A background service starts at login and after a crash. It cannot see your shell variables, so save the inbox address and token first: set `"inbox": { "url": "...", "adminToken": "..." }` in `~/.config/shipbox/config.json` and keep the file readable only by you.

```sh
shipbox daemon install
shipbox daemon status
```

This creates a LaunchAgent on macOS and a systemd user service on Linux. Run it from a terminal that can start your agent, because the service keeps that `PATH`. On Linux it also asks systemd to keep the service running after you log out. `shipbox daemon stop`, `start`, `restart` and `uninstall` control it.

## Upgrade

```sh
shipbox upgrade
```

The upgrade waits for running orders and takes no new ones. Then it backs up `daemon.db`, `daemon.json` and `config.json` to `~/.local/state/shipbox/backups`, starts the new version and checks for five seconds that it answers and has reached the inbox. If not, the old version starts again. It gets the backup back only if it cannot use the current data. Ctrl+C gives up while orders are still running. The last five backups stay. `shipbox upgrade 0.6.0` installs a certain version.

To remove Shipbox, run `shipbox daemon uninstall` and delete `~/.local/share/shipbox`, `~/.local/bin/shipbox` and `~/.local/bin/dev-cost`. Your orders and settings are in `~/.config/shipbox` and `~/.local/state/shipbox`.

## Stop the test

Stop the foreground daemon with Ctrl+C. In the original shell, run `kill "$inbox_pid"` to stop the test inbox and `unset SHIPBOX_ADMIN_TOKEN SHIPBOX_INBOX_URL` to clear its credentials.
