import { version } from '../package.json';
import { existsSync, readFileSync } from 'node:fs';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { BoundaryValidationError, parseErrorEventIngest } from '../../core/src/validation';
import { InboxStore, type UpsertAppInput } from './db';
import { renderTriageGuideHtml } from './guide-page';
import {
  applyPublicCorsIfAllowed,
  assignRequestId,
  getRequestId,
  isOriginAllowed,
  isPublicCorsPath,
  isValidOriginPattern,
  parseAllowedOrigins,
} from './http-helpers';
import { SlidingWindowRateLimiter } from './rate-limit';
import type { InboxBackup, InboxBackups } from './backup';
import { mountAdminRoutes } from './routes-admin';
import { mountDataRoutes } from './routes-data';
import { mountPublicRoutes } from './routes-public';

export { isOriginAllowed, isValidOriginPattern };

export interface InboxAppOptions {
  readonly dataDir: string;
  readonly adminToken: string;
  readonly widgetBundlePath?: string;
  readonly rateLimitMax?: number;
  readonly rateLimitWindowMs?: number;
  readonly initialApps?: readonly UpsertAppInput[];
  readonly backups?: InboxBackups;
  /** Replaces the data with a backup and returns where the current data was saved. Only the process that owns the inbox can do it. */
  readonly restore?: (name: string) => InboxBackup;
}

export interface InboxAppInstance {
  readonly app: Hono;
  readonly store: InboxStore;
  readonly close: () => void;
}


export function createInboxApp(options: InboxAppOptions): InboxAppInstance {
  const adminToken = options.adminToken.trim();
  if (!adminToken) {
    throw new Error('adminToken must be a non-empty string');
  }

  const store = new InboxStore(options.dataDir);
  if (options.initialApps) {
    for (const initial of options.initialApps) {
      store.upsertApp({
        ...initial,
        allowedOrigins: parseAllowedOrigins(initial.allowedOrigins),
      });
    }
  }

  const rateLimiter = new SlidingWindowRateLimiter({
    maxRequests: options.rateLimitMax,
    windowMs: options.rateLimitWindowMs,
  });

  const app = new Hono();

  app.use('*', async (c, next) => {
    const reqId = assignRequestId(c);
    c.header('X-Request-Id', reqId);
    await next();
    if (!c.res.headers.has('X-Request-Id')) {
      try {
        c.res.headers.set('X-Request-Id', reqId);
      } catch {
        // Ignore immutable response headers
      }
    }
  });

  app.onError((err, c) => {
    const reqId = getRequestId(c);
    c.header('X-Request-Id', reqId);
    if (isPublicCorsPath(c.req.path)) {
      applyPublicCorsIfAllowed(c, store);
    }
    if (err instanceof BoundaryValidationError) {
      return c.json(
        { ok: false, code: err.code, error: err.message },
        err.status as ContentfulStatusCode,
      );
    }
    try {
      const errorName = err instanceof Error && err.name ? err.name : 'Error';
      const rawMessage = err instanceof Error && err.message ? err.message : String(err || 'Internal server error');
      const rawStack = err instanceof Error ? err.stack : undefined;
      const parsed = parseErrorEventIngest({
        appId: 'shipbox-server',
        source: 'backend',
        kind: 'http_5xx',
        release: process.env.SHIPBOX_RELEASE?.trim() || version,
        requestId: reqId,
        route: c.req.path || '/',
        method: c.req.method,
        status: 500,
        errorName,
        message: rawMessage,
        stack: rawStack,
      });
      console.error(JSON.stringify({
        level: 'error',
        event: 'shipbox_server_error',
        ts: parsed.ts,
        requestId: reqId,
        method: parsed.method,
        route: parsed.route,
        status: 500,
        errorName: parsed.errorName,
        message: parsed.message,
        topFrame: parsed.topFrame,
        fingerprint: parsed.fingerprint,
      }));
      store.ingestErrorEvent(parsed);
    } catch {
      // Never allow telemetry logging to disrupt error responses
    }
    return c.json({ ok: false, code: 'internal_error', error: 'Internal server error', requestId: reqId }, 500);
  });

  app.get('/health', (c) => {
    return c.json({
      ok: true,
      service: 'shipbox-inbox',
      version,
      appsCount: store.listApps().length,
    });
  });

  app.get('/widget.js', (c) => {
    const bundlePath = options.widgetBundlePath;
    if (!bundlePath || !existsSync(bundlePath)) {
      return c.json({ ok: false, code: 'widget_not_built', error: 'Widget bundle not found' }, 404);
    }
    const content = readFileSync(bundlePath, 'utf8');
    c.header('Content-Type', 'application/javascript; charset=utf-8');
    c.header('Cache-Control', 'public, max-age=300');
    c.header('Cross-Origin-Resource-Policy', 'cross-origin');
    return c.body(content, 200);
  });

  app.get('/guide', (c) => {
    c.header('Content-Type', 'text/html; charset=utf-8');
    c.header('Cache-Control', 'public, max-age=300');
    return c.body(renderTriageGuideHtml(), 200);
  });

  mountPublicRoutes(app, store, rateLimiter);
  mountAdminRoutes(app, store, adminToken);
  if (options.backups && options.restore) mountDataRoutes(app, store, options.backups, options.restore);

  return {
    app,
    store,
    close: () => store.close(),
  };
}
