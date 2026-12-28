import type { Hono } from 'hono';
import path from 'node:path';

const DEFAULT_DIR = path.resolve(import.meta.dir, '../../../dashboards/web');
const TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  webmanifest: 'application/manifest+json; charset=utf-8', svg: 'image/svg+xml', png: 'image/png',
};
const HEADERS = {
  'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  // The page can deliver and change settings, so no other site may show it in a frame and collect clicks.
  'Content-Security-Policy': "default-src 'self'; media-src blob:; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

/** The built web console on the same origin as the API, so its requests pass the loopback guard. */
export function registerWebConsole(app: Hono, dir = DEFAULT_DIR) {
  app.get('/', c => c.redirect('/console/'));
  app.get('/console/*', async c => {
    if (c.req.path === '/console') return c.redirect('/console/');
    const name = c.req.path.slice('/console/'.length) || 'index.html';
    const type = /^\w[\w-]*\.(\w+)$/.exec(name)?.[1];
    const file = type && TYPES[type] ? Bun.file(path.join(dir, name)) : null;
    if (!file || !await file.exists()) return c.json({ ok: false, code: 'not_found', error: 'Not found' }, 404);
    return new Response(file, { headers: { ...HEADERS, 'Content-Type': TYPES[type!]! } });
  });
}
