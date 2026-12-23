# From a browser report to an inbox

[English](getting-started.md) · [简体中文](getting-started.zh-CN.md)

Use a fresh checkout and a test web app at `http://localhost:5173`. This walkthrough uses a local inbox. For a persistent service behind HTTPS, follow the [self-hosting playbook](../skills/shipbox-selfhost/SKILL.md).

## 1. Start the inbox

Run these commands in the Shipbox directory in a Bash or Zsh terminal. The installer puts two launchers in `~/.local/bin`. They point at this checkout, so keep it in place.

```sh
bun install --frozen-lockfile
bun run build:widget
bun run install:local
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

Stop the foreground daemon with Ctrl+C. In the original shell, run `kill "$inbox_pid"` to stop the test inbox and `unset SHIPBOX_ADMIN_TOKEN SHIPBOX_INBOX_URL` to clear its credentials.
