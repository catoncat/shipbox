import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInboxApp } from '../../server/src/app';
import { createConsoleFeedback, consoleWidgetScript, type ConsoleWidget } from '../src/console-feedback';
import { CONSOLE_APP_ID } from '../src/inbox-client';
import { createInboxAdminClient } from '../src/inbox-client';
import { registerWebConsole } from '../src/web-console';

const adminToken = 'console-test-admin';

test('console registers itself in the configured inbox and keeps its existing app settings', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'console-feedback-'));
  const cloud = createInboxApp({
    dataDir, adminToken,
    initialApps: [{ appId: CONSOLE_APP_ID, name: 'Console', allowedOrigins: ['https://old.example'], ingestKey: 'sbk_existing' }],
  });
  try {
    const fetchImpl = ((url: string, init?: RequestInit) => cloud.app.request(url.replace('https://inbox.example/shipbox', 'https://inbox.example'), init)) as typeof fetch;
    const inbox = createInboxAdminClient('https://inbox.example/shipbox', adminToken, fetchImpl);
    const widget = await createConsoleFeedback({
      baseUrl: 'https://inbox.example/shipbox/', inbox,
      remoteUrl: () => 'https://mac.example.ts.net:8447/console/',
    })();
    expect(widget).toEqual({
      appId: CONSOLE_APP_ID, ingestKey: 'sbk_existing', reporterSecret: cloud.store.getApp(CONSOLE_APP_ID)!.reporterSecret,
      baseUrl: 'https://inbox.example/shipbox', origin: 'https://inbox.example',
    });
    const saved = cloud.store.getApp(CONSOLE_APP_ID)!;
    expect(saved.name).toBe('Console');
    expect(saved.allowedOrigins).toEqual([
      'http://127.0.0.1:*', 'http://localhost:*', 'http://[::1]:*',
      'https://mac.example.ts.net:8447', 'https://old.example',
    ]);

    const submitted = await cloud.app.request('https://inbox.example/v1/feedback', {
      method: 'POST',
      headers: { Origin: 'http://127.0.0.1:4195', 'X-Shipbox-Key': 'sbk_existing', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appId: CONSOLE_APP_ID, message: 'Console feedback', route: '/console/',
        viewport: { width: 1280, height: 800, dpr: 1 },
      }),
    });
    expect(submitted.status).toBe(201);
  } finally {
    cloud.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('every console browser shares one feedback history, including feedback sent before it was shared', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'console-feedback-'));
  const cloud = createInboxApp({ dataDir, adminToken });
  try {
    const inbox = createInboxAdminClient('https://inbox.example', adminToken, ((url: string, init?: RequestInit) => cloud.app.request(url, init)) as typeof fetch);
    const widget = (await createConsoleFeedback({ baseUrl: 'https://inbox.example', inbox })())!;
    const browser = () => ({
      Origin: 'http://127.0.0.1:4195', 'X-Shipbox-Key': widget.ingestKey, 'Content-Type': 'application/json',
      'X-Shipbox-Assertion': /data-assertion="([^"]+)"/.exec(consoleWidgetScript(widget))![1]!,
    });
    const send = async (message: string, { 'X-Shipbox-Assertion': assertion, ...headers }: ReturnType<typeof browser>, signed = true) => {
      const res = await cloud.app.request('https://inbox.example/v1/feedback', {
        method: 'POST', headers: signed ? { ...headers, 'X-Shipbox-Assertion': assertion } : headers,
        body: JSON.stringify({ appId: CONSOLE_APP_ID, message, route: '/console/', viewport: { width: 390, height: 844, dpr: 1 } }),
      });
      expect(res.status).toBe(201);
    };
    const list = async (scope: string) => {
      const res = await cloud.app.request(`https://inbox.example/v1/me/feedback?appId=${CONSOLE_APP_ID}&scope=${scope}`, { headers: browser() });
      return (await res.json() as { items: { excerpt: string }[] }).items.map(item => item.excerpt).sort();
    };
    await send('before', browser(), false);
    await send('from the computer', browser());
    expect(await list('self')).toEqual(['from the computer']);
    expect(await list('team')).toEqual(['before', 'from the computer']);
  } finally {
    cloud.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a new console app is created with a generated key and loopback origins', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'console-feedback-'));
  const cloud = createInboxApp({ dataDir, adminToken });
  try {
    const inbox = createInboxAdminClient('https://inbox.example', adminToken, ((url: string, init?: RequestInit) => cloud.app.request(url, init)) as typeof fetch);
    const widget = await createConsoleFeedback({ baseUrl: 'https://inbox.example', inbox })();
    expect(widget?.appId).toBe(CONSOLE_APP_ID);
    expect(widget?.ingestKey).toMatch(/^sbk_/);
    const saved = cloud.store.getApp(CONSOLE_APP_ID)!;
    expect(saved.name).toBe('Shipbox 控制台');
    expect(saved.allowedOrigins).toEqual(['http://127.0.0.1:*', 'http://localhost:*', 'http://[::1]:*']);
    expect(saved.requireAssertion).toBe(false);
  } finally {
    cloud.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('console feedback stays off until the daemon config opts in', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'console-feedback-'));
  const cloud = createInboxApp({ dataDir, adminToken });
  try {
    const inbox = createInboxAdminClient('https://inbox.example', adminToken, ((url: string, init?: RequestInit) => cloud.app.request(url, init)) as typeof fetch);
    let enabled = false;
    const widget = createConsoleFeedback({ baseUrl: 'https://inbox.example', inbox, enabled: () => enabled });
    expect(await widget()).toBeNull();
    expect(cloud.store.getApp(CONSOLE_APP_ID)).toBeNull();
    enabled = true;
    expect((await widget())?.appId).toBe(CONSOLE_APP_ID);
    expect(cloud.store.getApp(CONSOLE_APP_ID)?.ingestKey).toMatch(/^sbk_/);
  } finally {
    cloud.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('the served console page loads the local widget and allows only its origin for API and images', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'web-console-widget-'));
  const dir = path.join(root, 'web');
  const widget: ConsoleWidget = {
    appId: CONSOLE_APP_ID, ingestKey: 'sbk_console_key', reporterSecret: 'sbs_test', baseUrl: 'https://inbox.example/shipbox', origin: 'https://inbox.example',
  };
  try {
    await Bun.write(path.join(dir, 'index.html'), '<html><body><p>console</p></body></html>');
    writeFileSync(path.join(dir, 'app.js'), 'console.log(1)');
    const app = new Hono();
    registerWebConsole(app, dir, { widget: async () => widget });
    const page = await app.request('/console/');
    const html = await page.text();
    expect(html).toMatch(/^<html><body><p>console<\/p><script [^>]*data-assertion="sba1\.[^"]+"[^>]*><\/script><\/body><\/html>$/);
    expect(consoleWidgetScript(widget)).toContain('src="/console/widget.js"');
    expect(consoleWidgetScript(widget)).toContain('data-endpoint="https://inbox.example/shipbox"');
    expect(consoleWidgetScript(widget)).toContain('data-mode="menu"');
    expect(consoleWidgetScript(widget)).toContain('data-error-reporting="false"');
    expect(consoleWidgetScript(widget)).toContain('data-notifications="false"');
    const csp = page.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).not.toContain("script-src 'self' https://inbox.example");
    expect(csp).not.toContain('https://inbox.example/widget.js');
    expect(csp).toContain("connect-src 'self' https://inbox.example");
    expect(csp).toContain("img-src 'self' blob: data: https://inbox.example");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(await (await app.request('/console/app.js')).text()).toBe('console.log(1)');

    const without = new Hono();
    registerWebConsole(without, dir, { widget: async () => { throw new Error('inbox down'); } });
    const fallback = await without.request('/console/');
    expect(await fallback.text()).toBe('<html><body><p>console</p></body></html>');
    expect(fallback.headers.get('content-security-policy')).not.toContain('script-src');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
