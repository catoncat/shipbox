import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInboxApp } from './app';
import type { UpsertAppInput } from './db';
import { backUpBeforeUpgrade } from './upgrade-backup';
import { version } from '../package.json';

function parsePort(raw: string | undefined): number {
  if (!raw?.trim()) return 4190;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT value: ${raw}`);
  }
  return port;
}

function parseOptionalPositiveInt(raw: string | undefined, name: string): number | undefined {
  if (!raw?.trim()) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${name} value: ${raw}`);
  }
  return value;
}

function resolveWidgetBundlePath(envPath: string | undefined): string {
  if (envPath?.trim()) {
    return path.resolve(envPath.trim());
  }
  const candidates = [
    path.resolve(import.meta.dir, '../../widget/dist/widget.js'),
    path.resolve(import.meta.dir, '../../widget/dist/widget.iife.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

function parseBootstrapApps(raw: string | undefined): UpsertAppInput[] | undefined {
  if (!raw?.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`SHIPBOX_BOOTSTRAP_APPS_JSON is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error('SHIPBOX_BOOTSTRAP_APPS_JSON must be a JSON array');
  }
  return parsed.map((entry, idx) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`SHIPBOX_BOOTSTRAP_APPS_JSON[${idx}] must be an object`);
    }
    const obj = entry as Record<string, unknown>;
    if (typeof obj.appId !== 'string' || typeof obj.name !== 'string' || !Array.isArray(obj.allowedOrigins)) {
      throw new Error(`SHIPBOX_BOOTSTRAP_APPS_JSON[${idx}] requires appId, name, and allowedOrigins`);
    }
    return {
      appId: obj.appId,
      name: obj.name,
      allowedOrigins: obj.allowedOrigins.map(String),
      ...(typeof obj.ingestKey === 'string' && obj.ingestKey.trim() ? { ingestKey: obj.ingestKey.trim() } : {}),
      ...(typeof obj.reporterSecret === 'string' && obj.reporterSecret.trim() ? { reporterSecret: obj.reporterSecret.trim() } : {}),
      ...(typeof obj.requireAssertion === 'boolean' ? { requireAssertion: obj.requireAssertion } : {}),
    };
  });
}

function resolveAdminToken(): { token: string; ephemeral: boolean } {
  const configured = process.env.SHIPBOX_ADMIN_TOKEN?.trim();
  if (configured) {
    return { token: configured, ephemeral: false };
  }
  const isProd = process.env.NODE_ENV === 'production' || process.env.SHIPBOX_ENV === 'production';
  if (isProd) {
    throw new Error('SHIPBOX_ADMIN_TOKEN is required when NODE_ENV=production');
  }
  return { token: `dev_${randomBytes(16).toString('hex')}`, ephemeral: true };
}

function start(): void {
  const host = process.env.HOST?.trim() || '127.0.0.1';
  const port = parsePort(process.env.PORT);
  const dataDir = path.resolve(process.env.SHIPBOX_DATA_DIR?.trim() || path.resolve(process.cwd(), 'data'));
  const widgetBundlePath = resolveWidgetBundlePath(process.env.SHIPBOX_WIDGET_BUNDLE);
  const initialApps = parseBootstrapApps(process.env.SHIPBOX_BOOTSTRAP_APPS_JSON);
  const rateLimitMax = parseOptionalPositiveInt(process.env.SHIPBOX_RATE_LIMIT_MAX, 'SHIPBOX_RATE_LIMIT_MAX');
  const rateLimitWindowMs = parseOptionalPositiveInt(
    process.env.SHIPBOX_RATE_LIMIT_WINDOW_MS,
    'SHIPBOX_RATE_LIMIT_WINDOW_MS',
  );
  const { token: adminToken, ephemeral } = resolveAdminToken();

  const backup = backUpBeforeUpgrade(dataDir, version);
  if (backup) console.log(`[shipbox-inbox] first start of ${version}, saved the database to ${backup}`);

  const instance = createInboxApp({
    dataDir,
    adminToken,
    widgetBundlePath,
    ...(rateLimitMax !== undefined ? { rateLimitMax } : {}),
    ...(rateLimitWindowMs !== undefined ? { rateLimitWindowMs } : {}),
    ...(initialApps ? { initialApps } : {}),
  });

  const server = Bun.serve({
    hostname: host,
    port,
    idleTimeout: 0,
    fetch: instance.app.fetch,
  });

  if (ephemeral) {
    console.warn(`[shipbox-inbox] SHIPBOX_ADMIN_TOKEN not set; using an ephemeral token. Set SHIPBOX_ADMIN_TOKEN for admin access.`);
  }
  console.log(`[shipbox-inbox] listening on http://${server.hostname}:${server.port} (dataDir=${dataDir})`);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[shipbox-inbox] received ${signal}, shutting down`);
    server.stop(true);
    instance.close();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (import.meta.main) {
  try {
    start();
  } catch (err) {
    console.error(`[shipbox-inbox] startup failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
