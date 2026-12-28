import type { Hono } from 'hono';
import path from 'node:path';
import { consoleWidgetScript, type ConsoleWidget } from './console-feedback';

const DEFAULT_DIR = path.resolve(import.meta.dir, '../../../dashboards/web');
const TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  webmanifest: 'application/manifest+json', svg: 'image/svg+xml', png: 'image/png',
};
const BASE_CSP = "default-src 'self'; media-src blob:; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const HEADERS = {
  'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  // The page can deliver and change settings, so no other site may show it in a frame and collect clicks.
  'Content-Security-Policy': BASE_CSP,
};

export interface WebConsoleOptions {
  /** The feedback widget settings, when the configured inbox accepted the console app. */
  readonly widget?: () => Promise<ConsoleWidget | null>;
}

/** The widget is served by the inbox; only that origin may be loaded and called from the console. */
function consoleCsp(widget: ConsoleWidget | null): string {
  if (!widget) return BASE_CSP;
  const origin = widget.origin;
  return [
    "default-src 'self'", `script-src 'self' ${origin}`, `connect-src 'self' ${origin}`,
    'media-src blob:', "style-src 'self' 'unsafe-inline'", `img-src 'self' blob: data: ${origin}`,
    "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'",
  ].join('; ');
}

function injectWidget(html: string, widget: ConsoleWidget): string {
  const tag = consoleWidgetScript(widget);
  const body = /<\/body>/i.exec(html);
  return body ? `${html.slice(0, body.index)}${tag}${html.slice(body.index)}` : `${html}${tag}`;
}

/** The built web console on the same origin as the API, so its requests pass the loopback guard. */
export function registerWebConsole(app: Hono, dir = DEFAULT_DIR, options: WebConsoleOptions = {}) {
  app.get('/', c => c.redirect('/console/'));
  app.get('/console/*', async c => {
    if (c.req.path === '/console') return c.redirect('/console/');
    const name = c.req.path.slice('/console/'.length) || 'index.html';
    const type = /^\w[\w-]*\.(\w+)$/.exec(name)?.[1];
    const file = type && TYPES[type] ? Bun.file(path.join(dir, name)) : null;
    if (!file || !await file.exists()) return c.json({ ok: false, code: 'not_found', error: 'Not found' }, 404);
    if (type === 'html') {
      const widget = options.widget ? await options.widget().catch(() => null) : null;
      const html = await file.text();
      return new Response(widget ? injectWidget(html, widget) : html, {
        headers: { ...HEADERS, 'Content-Type': TYPES.html!, 'Content-Security-Policy': consoleCsp(widget) },
      });
    }
    return new Response(file, { headers: { ...HEADERS, 'Content-Type': TYPES[type!]! } });
  });
}
