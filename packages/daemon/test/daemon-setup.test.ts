import { afterEach, expect, test } from 'bun:test';
import { git, initGitRepo } from './worker-fixture';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { serveInbox } from '@shipbox/server';
import { awaitInbox, createInboxAdminClient, createSetup, resolveDaemonConfigPath, resolveGlobalConfigPath } from '../src/index';
import { ADMIN_TOKEN, createTestHarness } from './helpers';

const harness = createTestHarness();
const closing: (() => void)[] = [];
afterEach(() => { for (const close of closing.splice(0)) close(); harness.cleanupAll(); });

function start() {
  const homeDir = harness.makeTempDir('setup-home');
  const inbox = serveInbox({ host: '127.0.0.1', port: 0, adminToken: ADMIN_TOKEN, dataDir: harness.makeTempDir('setup-inbox') });
  closing.push(inbox.close);
  mkdirSync(path.dirname(resolveDaemonConfigPath(homeDir)), { recursive: true });
  const repo = (name: string) => {
    const dir = path.join(homeDir, name);
    initGitRepo(dir);
    return dir;
  };
  return { homeDir, url: inbox.url, repo };
}

test('without an inbox the daemon serves only the setup, and connects once the inbox accepts the token', async () => {
  const { homeDir, url, repo } = start();
  const root = repo('source');
  const first = git(root, 'rev-parse', 'HEAD');
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  probe.stop(true);
  writeFileSync(resolveDaemonConfigPath(homeDir), JSON.stringify({ httpPort: port, remoteUsers: ['me@example.com'] }));
  const stop = new AbortController();
  closing.push(() => stop.abort());
  const connected = awaitInbox({ homeDir, signal: stop.signal, startupRevisionRoot: root });
  const base = `http://127.0.0.1:${port}/api`;
  const connect = async (body: object, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/setup/inbox`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return [res.status, (await res.json() as { code?: string }).code];
  };

  expect(await (await fetch(`${base}/health`)).json()).toMatchObject({ needsInbox: true, sseConnected: false, runtimeRevision: first });
  git(root, 'commit', '--allow-empty', '-m', 'after startup');
  const later = await (await fetch(`${base}/health`)).json();
  expect(later).toMatchObject({ runtimeRevision: first });
  expect(JSON.stringify(later)).not.toContain(root);
  expect((await fetch(`${base}/inbox`)).status).toBe(503);
  const phone = { 'Tailscale-User-Login': 'me@example.com', 'X-Forwarded-For': '100.64.0.2', Origin: `https://127.0.0.1:${port}` };
  expect(await connect({ url, adminToken: ADMIN_TOKEN }, phone)).toEqual([403, 'local_only_setting']);
  expect(await connect({ url, adminToken: 'wrong' })).toEqual([502, 'inbox_refused']);
  expect(existsSync(resolveGlobalConfigPath(homeDir))).toBe(false);

  stop.abort();
  expect(await connected).toBeNull();
  const retry = new AbortController();
  closing.push(() => retry.abort());
  const restarted = awaitInbox({ homeDir, startupRevisionRoot: root, signal: retry.signal });
  expect(await connect({ url: `${url}/`, adminToken: ADMIN_TOKEN })).toEqual([200, undefined]);
  expect(await restarted).toEqual({ url, adminToken: ADMIN_TOKEN });
  expect(JSON.parse(readFileSync(resolveGlobalConfigPath(homeDir), 'utf8')).inbox).toEqual({ url, adminToken: ADMIN_TOKEN });
});

test('adding a project keeps the addresses it already accepts and never moves a name to another folder', async () => {
  const { homeDir, url, repo } = start();
  const client = createInboxAdminClient(url, ADMIN_TOKEN);
  await client.upsertApp!({ appId: 'shop', name: 'The shop', allowedOrigins: ['https://old.example.com'] });
  const setup = createSetup({ homeDir, inbox: { url, adminToken: ADMIN_TOKEN } });
  const shop = repo('Shop');

  const added = await setup.addProject({ path: '~/Shop', site: 'new.example.com/path' });
  expect(added).toMatchObject({ appId: 'shop', problem: null, reported: false });
  const [app] = await client.listApps!();
  expect(app).toMatchObject({ name: 'The shop' });
  expect(app!.allowedOrigins).toEqual(expect.arrayContaining(['https://old.example.com', 'https://new.example.com', 'http://localhost:*']));
  expect(added.code).toContain(`data-key="${app!.ingestKey}"`);

  await expect(setup.addProject({ path: repo('other'), appId: 'shop' })).rejects.toMatchObject({ code: 'app_taken' });
  expect(JSON.parse(readFileSync(resolveDaemonConfigPath(homeDir), 'utf8')).repoPaths.shop).toEndWith(shop);
});
