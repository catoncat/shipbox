---
name: shipbox-selfhost
description: Self-host the Shipbox Inbox Server (@shipbox/server) via Docker Compose or systemd + reverse proxy, bootstrap apps, and verify health and SSE streaming.
---

# Shipbox Self-Hosting Playbook

Use this skill when deploying `@shipbox/server` to a VPS, container host, or private network. Shipbox Server runs on **Bun + SQLite + local disk** with zero external database dependencies.

## Deployment Options

### Option 1: Docker Compose (Fastest)

1. For a new inbox, generate a strong `SHIPBOX_ADMIN_TOKEN` and persist it in a private secret store. Reuse the same value on restarts. Check port exposure first. The Compose file publishes on all interfaces by default. Set `SHIPBOX_PORT=127.0.0.1:4190` for a same-host proxy.

```bash
export SHIPBOX_PORT=127.0.0.1:4190
export SHIPBOX_ADMIN_TOKEN="$(openssl rand -hex 24)"
```

2. Optionally prepare `SHIPBOX_BOOTSTRAP_APPS_JSON` to seed your first app on boot:

```bash
export SHIPBOX_BOOTSTRAP_APPS_JSON='[
  {
    "appId": "my-app",
    "name": "My Web App",
    "allowedOrigins": ["https://app.example.com", "http://localhost:5173"]
  }
]'
```

3. Build and start:

```bash
docker compose up -d --build
curl -fsS http://127.0.0.1:4190/health
```

Persistent SQLite (`inbox.db`) and uploaded screenshots/attachments live in the `shipbox-data` volume (`/data`).

### Option 2: Linux Bare-Metal / VPS (`systemd` + `scripts/deploy-server.sh`)

1. Provision the `shipbox` system user and group, Bun at `/usr/local/bin/bun` and a writable release directory under `/opt/shipbox-inbox`. Confirm the SSH target and deployment scope before switching a running service.
2. Copy `deploy/systemd/shipbox-inbox.service` to `/etc/systemd/system/shipbox-inbox.service` and create `/etc/shipbox-inbox/env` (`chmod 600`) containing:

```env
SHIPBOX_ADMIN_TOKEN=<random-48-hex-chars>
```

   (The unit file already sets `NODE_ENV=production`, `HOST=127.0.0.1`, `PORT=4190`, and `SHIPBOX_DATA_DIR=/var/lib/shipbox-inbox`.)

3. Reload systemd and enable the service on the host. Deploy from a clean local checkout after installing dependencies.

```bash
HOST=user@your-server.example.com ./scripts/deploy-server.sh
```

`deploy-server.sh` builds `widget.iife.js`, uploads a release tarball to `/opt/shipbox-inbox/releases/<id>`, switches `/opt/shipbox-inbox/current` atomically, restarts `shipbox-inbox`, probes `/health`, and rolls back automatically if the health check fails.

## Reverse Proxy Configuration (CRITICAL for SSE & Uploads)

Whether using Nginx, Caddy, or Cloudflare Tunnel:
1. **Disable proxy buffering on `/v1/admin/events`** (and set long read timeouts, e.g., `proxy_read_timeout 3600s;`) so `shipboxd` SSE streams do not stall or buffer.
2. **Allow at least `10m` request body size** (`client_max_body_size 10m;`) for annotated screenshots and attachments (`MAX_ASSET_BYTES` = 5 MiB).
3. **Subpath mounting** (e.g., `https://example.com/shipbox/`): Strip the `/shipbox` prefix before forwarding to `127.0.0.1:4190`. The widget automatically preserves the subpath when resolving `/widget.js` unless `data-endpoint` overrides it.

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

## Backup Strategy

Run these commands from a maintenance environment with the volume mounted at `/data` and a protected destination mounted at `/backups`. Pause writes for a consistent database and asset pair. SQLite runs in WAL mode inside `SHIPBOX_DATA_DIR`. Back up safely using SQLite's online backup command rather than raw file copy while writes are active:

```bash
sqlite3 /data/inbox.db ".backup '/backups/inbox-$(date +%F).db'"
rsync -a /data/assets/ /backups/assets/
```

Restore to an isolated directory and open a synthetic attachment before relying on a backup. Protect legacy screenshots and any other files under the data directory as well.
