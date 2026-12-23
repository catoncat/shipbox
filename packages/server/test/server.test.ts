import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { appId, json, openInbox, origin, png, screenshot } from './helpers';
import type { AppRecord } from '../src/db';

test('admin changes preserve keys, isolate applications and enforce signed submissions per app', async () => {
  using inbox = openInbox();
  const { app, request, get, submit, create, reporter, ingestKey } = inbox;
  expect((await get('admin/apps', {})).status).toBe(401);
  expect((await get('admin/feedback', { Authorization: 'Bearer wrong' })).status).toBe(401);
  const beta = { appId: 'beta', name: 'Beta', allowedOrigins: ['https://beta.test'] };
  const { app: other } = await json<{ app: AppRecord }>(request('POST', 'admin/apps', beta), 201);
  expect(other.ingestKey).not.toBe(ingestKey);
  expect(await json(request('POST', 'admin/apps', { appId, name: 'Renamed', allowedOrigins: [origin], requireAssertion: true })))
    .toMatchObject({ app: { ingestKey, requireAssertion: true } });
  expect(await json(get('admin/apps'))).toMatchObject({ apps: expect.arrayContaining([other]) });
  expect(await json(app.request('/health'))).toMatchObject({ appsCount: 2 });
  expect((await app.request('/widget.js')).status).toBe(404);
  writeFileSync(path.join(inbox.dataDir, 'widget.js'), 'window.__SHIPBOX__ = true');
  expect(await (await app.request('/widget.js')).text()).toContain('window.__SHIPBOX__');

  expect(await json(submit('anonymous'), 401)).toMatchObject({ code: 'reporter_assertion_required' });
  await create('Signed report', {}, reporter('staff'));
  await create('Anonymous report', { appId: 'beta', ingestKey: other.ingestKey }, { Origin: 'https://beta.test' });
  for (const id of [appId, 'beta']) {
    expect(await json(get('admin/feedback?appId=' + id))).toMatchObject({ items: [{ appId: id }] });
    expect(await json(get(`admin/feedback/count?appId=${id}&status=open`))).toMatchObject({ count: 1 });
  }
});

test('CORS is scoped to the app even on preflight, invalid credentials and early body limits', async () => {
  using inbox = openInbox({}, { allowedOrigins: [origin, 'http://127.0.0.1:*'] });
  const { app, visitor, submit, store } = inbox;
  const local = 'http://127.0.0.1:5173';
  const beta = 'https://beta.test';
  store.upsertApp({ appId: 'beta', name: 'Beta', allowedOrigins: [beta] });
  const options = (Origin: string) => app.request('/v1/feedback', { method: 'OPTIONS', headers: { Origin } });
  const preflight = await options(local);
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('access-control-allow-headers')).toContain('X-Shipbox-Assertion');
  expect((await options('https://evil.test')).status).toBe(403);
  expect((await submit('Local report', {}, { ...visitor, Origin: local })).status).toBe(201);
  for (const Origin of ['https://127.0.0.1:5173', beta, '']) {
    const blocked = await submit('Foreign report', {}, { ...visitor, Origin });
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get('access-control-allow-origin')).toBeNull();
  }
  const badKey = await submit('Bad key', {}, { Origin: origin, 'X-Shipbox-Key': 'wrong' });
  expect(badKey.status).toBe(401);
  expect(badKey.headers.get('access-control-allow-origin')).toBe(origin);

  for (const Origin of [origin, beta, 'https://evil.test']) {
    const res = await app.request('/v1/assets?appId=' + appId, {
      method: 'POST', body: 'small', headers: { Origin, 'Content-Length': '7340032', 'Content-Type': 'multipart/form-data' },
    });
    expect(res.status).toBe(413);
    expect(res.headers.get('access-control-allow-origin')).toBe(Origin === origin ? origin : null);
  }
  let pulls = 0;
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024 * 1024));
      if (++pulls === 20) controller.close();
    },
  });
  expect((await app.request('/v1/feedback', { method: 'POST', headers: visitor, body })).status).toBe(413);
  expect(pulls).toBeLessThanOrEqual(8);
});

test('reject forged or oversized evidence without mixing screenshot and attachment limits', async () => {
  using inbox = openInbox();
  const { app, upload, visitor, submit } = inbox;
  const MiB = 1024 * 1024;
  const bytes = new Uint8Array(4.5 * MiB);
  bytes.set(png);
  const file = new File([bytes], 'design.png', { type: 'image/png' });
  expect(await json(upload(file), 201)).toMatchObject({ asset: { sizeBytes: bytes.length } });
  expect(await json(upload(file, visitor, 'screenshot'), 413)).toMatchObject({ code: 'screenshot_size_invalid' });
  expect((await upload(new File([new Uint8Array(5 * MiB + 1)], 'huge.png'))).status).toBe(413);
  expect((await upload(null)).status).toBe(400);
  expect((await upload(new File([], 'empty.txt'))).status).toBe(400);
  const unknown = new File(['note'], 'readme', { type: 'application/octet-stream' });
  expect(await json(upload(unknown), 400)).toMatchObject({ code: 'unsupported_file_type' });
  const save = (dataUrl?: string) => inbox.request('POST', 'assets', { appId, dataUrl }, visitor);
  await json(save(), 400);
  await json(save('data:image/png;base64,AAAA'), 400);
  await json(save(screenshot), 201);
  for (const type of ['multipart/form-data', 'application/json']) {
    const res = await app.request('/v1/assets', { method: 'POST', headers: { ...visitor, 'Content-Type': type }, body: 'bad' });
    expect(res.status).toBe(400);
    expect(res.headers.get('access-control-allow-origin')).toBe(origin);
  }
  for (const ext of ['txt', 'log', 'csv']) {
    const bad = await upload(new File(['a'.repeat(5000), '\x00'], 'file.' + ext));
    expect(await json(bad, 400)).toMatchObject({ code: 'invalid_asset_magic' });
  }
  expect(await json(submit('Forged screenshot', { screenshotDataUrl: 'data:image/png;base64,' + Buffer.alloc(32).toString('base64') }), 400))
    .toMatchObject({ code: 'invalid_screenshot_magic' });
});

test('failed evidence insertion rolls back assets and events before a clean retry', async () => {
  using inbox = openInbox();
  using db = new Database(path.join(inbox.dataDir, 'inbox.db'));
  const create = (fields = {}) => inbox.submit('Export clipped', { screenshotDataUrl: screenshot, ...fields });
  const empty = () => {
    for (const dir of ['assets', 'shots']) expect(readdirSync(path.join(inbox.dataDir, dir))).toEqual([]);
    expect(db.query('SELECT count(*) AS n FROM assets').get()).toEqual({ n: 0 });
    expect(inbox.store.countFeedback()).toBe(0);
    expect(inbox.store.listEventsSince(0)).toEqual([]);
  };
  expect((await create({ items: [{ kind: 'frame', assetId: 'ast_nonexistent_9999', note: 'missing asset' }] })).status).toBe(400);
  empty();
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON feedback_evidences BEGIN SELECT RAISE(ABORT, 'reject'); END");
  expect((await create()).status).toBe(500);
  empty();
  db.exec('DROP TRIGGER fail');
  const annotation = { kind: 'box', x: 0.1, y: 0.2, w: 0.3, h: 0.15 };
  const { id } = await json<{ id: string }>(create({
    annotation, anchors: [{ tag: 'button', text: 'Export CSV', selector: '#export', heading: 'Monthly' }],
    context: { user: 'Alice', role: 'manager', shop: 'west', extra: { tab: 'summary' } },
  }), 201);
  expect(await json(inbox.get('admin/feedback/' + id))).toMatchObject({
    feedback: { annotation, anchors: [{ selector: '#export' }], screenshotExt: 'png' },
  });
  const shot = await inbox.get(`admin/feedback/${id}/screenshot`);
  expect(shot.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await shot.arrayBuffer())).toEqual(png);
});

test('resolved feedback keeps its receipt until a current rework or correction supersedes it', async () => {
  using inbox = openInbox();
  const headers = inbox.reporter('alice');
  const { id } = await inbox.create('Order filter resets', {}, headers);
  const update = (status: string, fields = {}) => inbox.patch(id, { status, ...fields });
  await json(update('in_progress', { progressNote: 'Investigating' }));
  const receipt = { resolutionNote: 'Filter restored', resolvedCommit: 'abc1234', releaseNoteId: 'fix-orders' };
  expect(await json(update('resolved', receipt))).toMatchObject({ feedback: receipt });
  expect(await json(inbox.get('me/feedback?appId=' + appId, headers)))
    .toMatchObject({ items: [{ excerpt: receipt.resolutionNote, progressNote: null }] });
  expect(await json(update('in_progress'), 409)).toMatchObject({ code: 'invalid_transition' });
  expect((await update('in_progress', { reopen: true, expectedMessageId: 'msg_stale' })).status).toBe(412);
  expect(inbox.store.getFeedback(id)).toMatchObject({ status: 'resolved', ...receipt });
  await json(update('in_progress', { reopen: true }));
  await json(update('wontfix'));
  expect(await json(inbox.answer(id, 'Please clarify', { status: 'needs_info', reopen: true }), 201))
    .toMatchObject({ feedback: { status: 'needs_info' } });
  await json(update('resolved'));
  expect(await json(update('open'))).toMatchObject({ feedback: { status: 'open' } });
});
