---
name: shipbox-selfhost
description: Self-host the Shipbox Inbox Server (@shipbox/server) with Docker or systemd behind a reverse proxy, upgrade it, bootstrap apps, and verify health and SSE streaming.
---

# Shipbox Self-Hosting Playbook

Use this skill when deploying `@shipbox/server` to a Linux VPS or private network. Shipbox Server runs on **Bun + SQLite + local disk** with zero external database dependencies.

## Deploy with Docker

Use this unless the server already runs services with systemd. Copy [compose.yaml](../../deploy/docker/compose.yaml), [env.example](../../deploy/docker/env.example) and [upgrade.sh](../../deploy/docker/upgrade.sh) into one directory on the server.

1. Rename `env.example` to `.env`, make it readable only by its owner and set `SHIPBOX_ADMIN_TOKEN` to the output of `openssl rand -hex 24`. Keep that value on restarts.
2. Run `docker compose up -d --wait`, then check `curl -fsS http://127.0.0.1:4190/health`.

The port accepts connections from the server itself only, so the proxy below must run there too. That is why the Compose file sets `SHIPBOX_TRUST_PROXY=1`, which reads visitor addresses from the proxy. The database, screenshots and attachments live in the `shipbox-inbox` volume under `/data`.

To upgrade, run `./upgrade.sh <version>`. A new version backs up the data to `/data/backups` before it opens it. If it does not become healthy, the script starts the old version again.

## Deploy with systemd

1. Provision the `shipbox` system user and group, Bun 1.4 or newer at `/usr/local/bin/bun` and a writable release directory under `/opt/shipbox-inbox`. Confirm the SSH target and deployment scope before switching a running service.
2. Copy `deploy/systemd/shipbox-inbox.service` to `/etc/systemd/system/shipbox-inbox.service` and create `/etc/shipbox-inbox/env` (`chmod 600`) containing:

```env
SHIPBOX_ADMIN_TOKEN=<random-48-hex-chars>
# Optional: seed the first app on boot
SHIPBOX_BOOTSTRAP_APPS_JSON='[{"appId":"my-app","name":"My Web App","allowedOrigins":["https://app.example.com"]}]'
```

   Generate the token with `openssl rand -hex 24` and reuse it on restarts. (The unit file already sets `NODE_ENV=production`, `HOST=127.0.0.1`, `PORT=4190`, and `SHIPBOX_DATA_DIR=/var/lib/shipbox-inbox`.)

3. Reload systemd and enable the service on the host. Deploy from a clean local checkout after installing dependencies.

```bash
HOST=user@your-server.example.com ./scripts/deploy-server.sh
```

`deploy-server.sh` builds `widget.iife.js`, uploads a release tarball to `/opt/shipbox-inbox/releases/<id>`, switches `/opt/shipbox-inbox/current` atomically, restarts `shipbox-inbox`, probes `/health`, and rolls back automatically if the health check fails.

When only the widget changed, `HOST=user@your-server.example.com ./scripts/deploy-widget.sh` replaces that one file without a restart. Pages load it within five minutes. The old file stays next to it as `widget.iife.js.previous`.

For Shipbox development, set `git config shipbox.inboxHost user@your-server.example.com` in the publishing repository. Follow the [source release guide](../../docs/source-release.md) to move the daemon off the development checkout. Subsequent releases use `bun scripts/ship.ts`.

## Move an inbox to the server

An inbox that ran on someone's computer keeps its reports, project keys and numbering when its data directory moves along. Stop it first with `shipbox daemon stop`, then copy `~/.local/state/shipbox/inbox` to the server as `inbox`. Do this before the server receives its first report, because it replaces the data there. The server must run the same Shipbox version or a newer one.

- Docker, next to `compose.yaml`: `docker compose down`, then

```bash
docker compose run --rm --no-deps --user root -v "$PWD/inbox:/from:ro" inbox \
  sh -c 'rm -rf /data/* && cp -R /from/. /data/ && chown -R bun:bun /data'
docker compose up -d --wait
```

- systemd: stop `shipbox-inbox`, replace the contents of `/var/lib/shipbox-inbox` with the copy, run `chown -R shipbox:shipbox /var/lib/shipbox-inbox` and start it again.

Then point the computer at the server as described in [getting started](../../docs/getting-started.md#move-the-inbox-to-a-server).

## Reverse Proxy Configuration (CRITICAL for SSE & Uploads)

Whether using Nginx, Caddy, or Cloudflare Tunnel:
1. **Disable proxy buffering on `/v1/admin/events`** (and set long read timeouts, e.g., `proxy_read_timeout 3600s;`) so `shipboxd` SSE streams do not stall or buffer.
2. **Allow at least `10m` request body size** (`client_max_body_size 10m;`) for annotated screenshots and attachments (`MAX_ASSET_BYTES` = 5 MiB).
3. **Subpath mounting** (e.g., `https://example.com/shipbox/`): Strip the `/shipbox` prefix before forwarding to `127.0.0.1:4190`. The widget automatically preserves the subpath when resolving `/widget.js` unless `data-endpoint` overrides it.
4. **Run the proxy on the same host and let it append the client address to `X-Forwarded-For`.** Rate limits count the last entry and accept it only from a loopback connection. Caddy does this by default; Nginx needs `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`. Behind a proxy on another host, all visitors share one quota.

See `deploy/Caddyfile.snippet` for a complete Caddy reverse-proxy snippet (dedicated domain or subpath).

## Configure Your Local CLI & Daemon

From the target application repository, create the project binding. This does not install an admin token.

```bash
shipbox init --app my-app --inbox https://inbox.example.com
```

Then set `inbox.url` and `inbox.adminToken` in `~/.config/shipbox/config.json` (or export `SHIPBOX_INBOX_URL` and `SHIPBOX_ADMIN_TOKEN`), and verify:

```bash
shipbox feedback list --app my-app
shipbox daemon run --app my-app
```

Verify `/widget.js` is JavaScript, check `sseConnected` on the local daemon at `http://127.0.0.1:4195/api/health`, submit a synthetic report and verify its arrival. A healthy HTTP endpoint alone cannot detect SSE buffering. Check persistence after a planned restart. Confirm unauthenticated admin requests are denied. Never post full app registration JSON, shell output containing credentials or real reports.

## Backups and Deletion

The server backs up its database and uploads every day and before each new version, and keeps seven copies in `backups/` in the data directory. Uploads are hard links there, so a copy costs little more than the database. That protects against mistakes, not against losing the disk. Set `SHIPBOX_BACKUP_DIR` to a mounted path on another disk, or copy the `backups` directory elsewhere. The service must be allowed to write there, for example with `ReadWritePaths=` in systemd or a second volume in Docker. Each backup is a complete data directory: a new server started with it as `SHIPBOX_DATA_DIR` has everything.

Restore, retention, export and deletion need no access to the server. Use the console or run on the computer with the daemon:

```bash
shipbox data                    # backups and how long feedback stays
shipbox data restore <name>
shipbox data keep 365 --yes     # delete closed feedback a year after its last change
shipbox data export <feedback>  # everything its sender sent to the project
shipbox data delete <feedback> --yes
```

Restore a backup once with synthetic data before relying on it. Deleting a person also changes the backups in the current backup directory. Copies you made elsewhere are yours to delete.
