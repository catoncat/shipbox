import { Hono, type Context } from 'hono';
import type { InboxConfig } from '@shipbox/core';
import { DAEMON_VERSION, errMsg, resolveHomeDir } from './env';
import { accessGuard, HttpApiError, isRemoteRequest, optBool, optString, readJsonObject } from './http-helpers';
import { loadDaemonLocalConfig, resolveDaemonConfigPath, resolveDaemonHttpPort } from './policy';
import { createSetup, type Setup } from './setup';
import type { DaemonLogger } from './types';
import { registerWebConsole } from './web-console';
import { readStartupRevision } from './startup-revision';

/** Addresses, keys and paths decide what runs here, so only this computer may change them. */
function assertLocal(c: Context) {
  if (isRemoteRequest(c)) throw new HttpApiError(403, 'local_only_setting', '命令和路径只能在运行 Shipbox 的电脑上改。');
}

export function registerSetup(app: Hono, setup: Setup) {
  app.get('/api/setup', async c => c.json({ ok: true, ...await setup.read({ app: c.req.query('app')?.trim() || undefined, fresh: c.req.query('fresh') === '1' }) }));

  app.get('/api/setup/folders', c => {
    assertLocal(c);
    return c.json({ ok: true, folders: setup.folders(c.req.query('path') ?? '') });
  });

  app.post('/api/setup/inbox', async c => {
    assertLocal(c);
    const body = await readJsonObject(c, false);
    const url = optString(body.url, 'url'), adminToken = optString(body.adminToken, 'adminToken');
    if (!optBool(body.local, 'local') && (!url || !adminToken)) throw new HttpApiError(400, 'invalid_inbox', 'Pass url and adminToken, or local: true');
    await setup.connect(url && adminToken ? { url, adminToken } : null);
    return c.json({ ok: true });
  });

  app.post('/api/setup/projects', async c => {
    assertLocal(c);
    const body = await readJsonObject(c, false);
    const path = optString(body.path, 'path');
    if (!path) throw new HttpApiError(400, 'folder_missing', '找不到这个文件夹');
    return c.json({ ok: true, project: await setup.addProject({ path, appId: optString(body.appId, 'appId'), site: optString(body.site, 'site') }) });
  });
}

/** Serves only the console and its setup until an inbox is saved. Resolves to null when asked to stop first. */
export async function awaitInbox(options: { readonly homeDir?: string; readonly logger?: DaemonLogger; readonly signal?: AbortSignal; readonly startupRevisionRoot?: string } = {}): Promise<InboxConfig | null> {
  const homeDir = resolveHomeDir(options.homeDir);
  const startedAt = Date.now();
  const runtimeRevision = readStartupRevision({ root: options.startupRevisionRoot });
  const done = Promise.withResolvers<InboxConfig | null>();
  const stop = () => done.resolve(null);
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof HttpApiError) return c.json({ ok: false, code: error.code, error: error.message }, error.status);
    options.logger?.error('setup error', { path: c.req.path, error: errMsg(error) });
    return c.json({ ok: false, code: 'internal_error', error: errMsg(error) }, 500);
  });
  app.use('*', accessGuard(() => loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir))));
  registerWebConsole(app);
  app.get('/api/health', async c => c.json({
    ok: true, service: 'shipboxd', version: DAEMON_VERSION, needsInbox: true, sseConnected: false, draining: false, activeWorkers: [],
    runtimeRevision: await runtimeRevision, uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
  }));
  registerSetup(app, createSetup({ homeDir, inbox: null, onConnected: done.resolve }));
  app.post('/api/daemon/restart', async c => {
    if (!optBool((await readJsonObject(c)).cancel, 'cancel')) stop();
    return c.json({ ok: true, state: 'restarting', draining: false, activeWorkers: [], requestedAt: null, message: '正在优雅重启' });
  });
  app.notFound(c => c.json({ ok: false, code: 'inbox_missing', error: '收件箱未连接' }, 503));

  const server = Bun.serve({ hostname: '127.0.0.1', port: resolveDaemonHttpPort(homeDir), fetch: app.fetch, idleTimeout: 60 });
  options.logger?.info('No inbox yet. Finish the setup in the console', { url: `http://127.0.0.1:${server.port}/` });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  options.signal?.addEventListener('abort', stop, { once: true });
  try { return await done.promise; } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    // Let the answer leave first. Open connections must close, or the browser keeps talking to this server.
    await Bun.sleep(100);
    await server.stop(true);
  }
}
