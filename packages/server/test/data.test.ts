import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { signReporterAssertion } from '@shipbox/core';
import { serveInbox } from '../src/serve';
import { admin, adminToken, appId, json, origin, png } from './helpers';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const step of cleanup.splice(0).reverse()) step(); });

const reporterSecret = 'data-test-reporter-secret';

function openServer() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'shipbox-data-'));
  const inbox = serveInbox({
    host: '127.0.0.1', port: 0, dataDir, adminToken,
    initialApps: [{ appId, name: 'Demo', allowedOrigins: [origin], ingestKey: 'data-key', reporterSecret }],
  });
  cleanup.push(() => rmSync(dataDir, { recursive: true }), inbox.close);
  const call = (method: string, route: string, body?: unknown, headers: Record<string, string> = admin) => fetch(`${inbox.url}/v1/${route}`, {
    method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const visitor = (sub: string, name: string) => ({
    Origin: origin, 'X-Shipbox-Key': 'data-key',
    'X-Shipbox-Assertion': signReporterAssertion(reporterSecret, { appId, sub, name, viewScope: 'all' }),
  });
  const upload = async (who: Record<string, string>, mark: string) => {
    const form = new FormData();
    form.set('appId', appId);
    form.set('kind', 'attachment');
    form.set('file', new File([mark], `${mark}.txt`, { type: 'text/plain' }));
    const res = await fetch(`${inbox.url}/v1/assets`, { method: 'POST', headers: who, body: form });
    return (await json<{ asset: { id: string } }>(res, 201)).asset.id;
  };
  const report = async (who: Record<string, string>, message: string, fields = {}) => (await json<{ id: string }>(
    call('POST', 'feedback', { appId, message, route: '/orders', viewport: { width: 1280, height: 800, dpr: 1 }, ...fields }, who), 201)).id;
  const screenshotDataUrl = 'data:image/png;base64,' + png.toString('base64');
  return { dataDir, call, visitor, upload, report, screenshotDataUrl, url: inbox.url };
}

/** Files under a directory whose bytes contain the text. */
function filesWith(dir: string, text: string) {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter(file => statSync(path.join(dir, file)).isFile() && (file.includes(text) || readFileSync(path.join(dir, file)).includes(text)));
}

test('a restored backup opens feedback with its uploads, and new events continue after those already seen', async () => {
  const { call, visitor, upload, report, screenshotDataUrl, dataDir } = openServer();
  const ann = visitor('ann', 'Ann');
  const kept = await report(ann, 'Kept report', { screenshotDataUrl, items: [{ kind: 'file', assetId: await upload(ann, 'kept-file') }] });
  await json(call('PATCH', 'admin/data', { keepDays: 1 }));
  const { backup } = await json<{ backup: { name: string } }>(call('POST', 'admin/data/backups'), 201);
  // The backup shares the bytes with the live files.
  expect(readdirSync(path.join(dataDir, 'assets')).every(file => statSync(path.join(dataDir, 'assets', file)).nlink === 2)).toBe(true);

  const later = await report(ann, 'Later report', { items: [{ kind: 'file', assetId: await upload(ann, 'later-file') }] });
  await json(call('PATCH', `admin/feedback/${kept}`, { status: 'resolved' }));
  rmSync(path.join(dataDir, 'assets'), { recursive: true });
  const { lastEventId } = await json<{ lastEventId: number }>(call('GET', 'admin/events/poll'));
  const stream = await call('GET', 'admin/events?sinceId=' + lastEventId);

  await json(call('POST', 'admin/data/backups/nope/restore'), 404);
  const { saved } = await json<{ saved: { name: string } }>(call('POST', `admin/data/backups/${backup.name}/restore`));
  // Otherwise the retention time deletes again what this brings back.
  expect(await json(call('GET', 'admin/data'))).toMatchObject({ keepDays: null });
  // The daemon must reconnect, or it would wait on the closed store forever.
  expect(await stream.text()).toContain('connected');
  const { feedback } = await json<{ feedback: { status: string; messages: { evidences: { asset: { id: string } | null }[] }[] } }>(call('GET', `admin/feedback/${kept}`));
  expect(feedback.status).toBe('open');
  const assets = feedback.messages.flatMap(m => m.evidences.flatMap(e => e.asset?.id ?? []));
  expect(assets.length).toBeGreaterThan(0);
  for (const id of assets) expect((await call('GET', `admin/assets/${id}`)).status).toBe(200);
  expect((await call('GET', `admin/feedback/${kept}/screenshot`)).status).toBe(200);
  await json(call('GET', `admin/feedback/${later}`), 404);

  for (let round = 0; round < 2; round++) {
    const seen = (await json<{ lastEventId: number }>(call('GET', 'admin/events/poll'))).lastEventId;
    const fresh = await report(ann, `After restore ${round}`);
    const { events } = await json<{ events: { id: number; threadId: string }[] }>(call('GET', `admin/events/poll?sinceId=${Math.max(seen, lastEventId)}`));
    expect(events.map(e => e.threadId)).toEqual([fresh]);
    // Restoring the same backup again must not go back to numbers used since the first time.
    if (!round) {
      await json(call('POST', `admin/data/backups/${backup.name}/restore`));
      const again = await report(ann, 'Again');
      const next = await json<{ events: { threadId: string }[] }>(call('GET', `admin/events/poll?sinceId=${events[0]!.id}`));
      expect(next.events.map(e => e.threadId)).toEqual([again]);
    }
  }
  // What the restore replaced is itself a backup.
  await json(call('POST', `admin/data/backups/${saved.name}/restore`));
  await json(call('GET', `admin/feedback/${later}`));
});

test('deleting a person leaves none of their content in the inbox or its backups, and all of everybody else', async () => {
  const { call, visitor, upload, report, dataDir } = openServer();
  const ann = visitor('ann', 'Ann Zebra');
  const bob = visitor('bob', 'Bob');
  const mine = await report(ann, 'zebra complaint', { items: [{ kind: 'file', assetId: await upload(ann, 'zebra-file') }] });
  const second = await report(ann, 'zebra again');
  const others = await report(bob, 'giraffe complaint', { items: [{ kind: 'file', assetId: await upload(bob, 'giraffe-file') }] });
  const unsent = await upload(ann, 'zebra-draft');
  await json(call('POST', `me/feedback/${others}/messages?appId=${appId}`, { appId, body: 'zebra comment' }, ann), 201);
  await json(call('POST', `admin/feedback/${mine}/messages`, { role: 'agent', body: 'About your zebra' }), 201);
  await json(call('PATCH', `admin/feedback/${mine}`, { progressNote: 'zebra progress' }));
  await json(call('PATCH', `admin/feedback/${mine}`, { progressNote: null }));
  await json(call('POST', 'admin/data/backups'), 201);
  // Before 0.8 a backup was only the database.
  const [backup] = readdirSync(path.join(dataDir, 'backups'));
  copyFileSync(path.join(dataDir, 'backups', backup!, 'inbox.db'), path.join(dataDir, 'backups/inbox-2026-12-01T00-00-00-000Z-0.6.0.db'));
  expect(filesWith(dataDir, 'zebra').length).toBeGreaterThan(4);

  const who = `appId=${appId}&user=ann`;
  expect(await json(call('GET', `admin/person?feedback=${second}`))).toMatchObject({ person: { appId, name: 'Ann Zebra', anonymous: false, feedback: 2 } });
  const archive = new Bun.Archive(await (await call('GET', `admin/person/export?${who}`)).bytes());
  const exported = await archive.files();
  const listed = JSON.parse(await exported.get('feedback.json')!.text());
  expect(listed.feedback.map((f: { id: string }) => f.id)).toEqual([mine, second]);
  expect(await Promise.all([...exported].filter(([name]) => name.startsWith('files/')).map(([, file]) => file.text()))).toEqual(['zebra-file']);

  const { lastEventId } = await json<{ lastEventId: number }>(call('GET', 'admin/events/poll'));
  expect(await json(call('DELETE', `admin/person?${who}`))).toMatchObject({ deleted: { feedback: 2, files: 2 } });
  expect(filesWith(dataDir, 'zebra')).toEqual([]);
  expect(filesWith(dataDir, 'Zebra')).toEqual([]);
  await json(call('GET', `admin/assets/${unsent}`), 404);
  await json(call('GET', `admin/person?${who}`), 404);
  const { events } = await json<{ events: { eventType: string; threadId: string; payload: { remains: boolean } }[] }>(call('GET', `admin/events/poll?sinceId=${lastEventId}`));
  expect(events.map(e => [e.eventType, e.threadId, e.payload.remains])).toEqual([
    ['feedback.deleted', mine, false], ['feedback.deleted', second, false], ['feedback.deleted', others, true],
  ]);

  const { feedback } = await json<{ feedback: { messages: { body: string }[] } }>(call('GET', `admin/feedback/${others}`));
  expect(feedback.messages.map(m => m.body)).toEqual(['giraffe complaint']);
  expect(filesWith(dataDir, 'giraffe-file').length).toBeGreaterThan(1);
});

test('only closed feedback past the chosen time is deleted, and nothing is by default', async () => {
  const { call, visitor, report, dataDir } = openServer();
  const ann = visitor('ann', 'Ann');
  const [open, old, recent] = [await report(ann, 'Open'), await report(ann, 'Old'), await report(ann, 'Recent')];
  for (const id of [old, recent]) await json(call('PATCH', `admin/feedback/${id}`, { status: 'resolved' }));
  using db = new Database(path.join(dataDir, 'inbox.db'));
  db.run('UPDATE feedback SET updated_at = ? WHERE id != ?', [new Date(Date.now() - 40 * 86_400_000).toISOString(), recent]);
  expect(await json(call('GET', 'admin/data?keepDays=30'))).toMatchObject({ keepDays: null, expired: 1 });
  expect(await json(call('GET', 'admin/data?keepDays=50'))).toMatchObject({ expired: 0 });
  for (const keepDays of [0, 1.5, 'x', 4000]) await json(call('PATCH', 'admin/data', { keepDays }), 400);

  const { InboxStore } = await import('../src/db');
  const store = new InboxStore(dataDir);
  cleanup.push(() => store.close());
  expect(store.deleteExpired()).toBe(0);
  await json(call('PATCH', 'admin/data', { keepDays: 30 }));
  expect(store.deleteExpired()).toBe(1);
  await json(call('GET', `admin/feedback/${old}`), 404);
  for (const id of [open, recent]) await json(call('GET', `admin/feedback/${id}`));
});
