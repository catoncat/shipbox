import { expect, test } from 'bun:test';
import type { InboxEventRecord } from '../src/db-events';
import { admin, appId, json, openInbox, origin, png, screenshot } from './helpers';

test('signed evidence survives retries, clarification and stale replies without duplicate events', async () => {
  using inbox = openInbox();
  const { store, request, get, reporter, upload, submit, patch } = inbox;
  const alice = reporter('a', { name: 'Alice' });
  const bob = reporter('b');
  const events: InboxEventRecord[] = [];
  store.subscribeEvents(e => events.push(e));
  type Uploaded = { asset: { id: string } };
  const shot = await json<Uploaded>(request('POST', 'assets', { appId, kind: 'screenshot', dataUrl: screenshot }, alice), 201);
  const file = await json<Uploaded>(upload(new File(['订单号,金额\nORD-1,12800'], 'report.csv'), alice), 201);
  const items = [
    { kind: 'frame', assetId: shot.asset.id, anchorLabel: '今日收款', note: '增加导出按钮' },
    { kind: 'file', assetId: file.asset.id, anchorLabel: 'report.csv' },
  ];
  expect((await submit('Wrong owner', { items }, bob)).status).toBe(403);
  const clientMessageId = 'cmsg-001';
  const send = () => submit('方便往群里发收款汇报', { items, clientMessageId }, alice);
  const { id } = await json<{ id: string }>(send(), 201);
  expect(await json(send())).toMatchObject({ id, deduplicated: true });
  expect(events).toMatchObject([{ threadId: id, payload: { author: 'Alice', evidenceCount: 2, hasScreenshot: true } }]);

  const mine = 'me/feedback?appId=' + appId;
  const detail = `me/feedback/${id}?appId=${appId}`;
  const asset = `me/assets/${file.asset.id}?appId=${appId}`;
  expect(await json(get(mine, bob))).toMatchObject({ items: [] });
  for (const route of [detail, asset]) expect((await get(route, bob)).status).toBe(404);
  const csv = await get(asset, alice);
  expect(csv.headers.get('content-security-policy')).toBe('sandbox');
  expect(csv.headers.get('content-disposition')).toContain('attachment');
  expect(csv.headers.get('cache-control')).toBe('private, no-store');
  expect(csv.headers.get('vary')).toContain('X-Shipbox-Assertion');
  expect(await csv.text()).toContain('ORD-1,12800');
  const image = await get('admin/assets/' + shot.asset.id);
  expect(Buffer.from(await image.arrayBuffer())).toEqual(png);

  const expectedMessageId = events[0]!.payload.messageId;
  expect(expectedMessageId).toBeString();
  const quickReplies = ['一键复制更方便', '仍需要 Excel'];
  const reply = () => request('POST', `admin/feedback/${id}/messages`, {
    role: 'agent', body: '复制到群里就够了吗？', status: 'needs_info', quickReplies, expectedMessageId,
  }, { ...admin, 'Idempotency-Key': clientMessageId });
  await json(reply(), 201);
  expect(await json(get(mine, alice))).toMatchObject({ unreadCount: 1, items: [{ status: 'needs_info', thumbAssetId: shot.asset.id }] });
  expect(await json(get(detail, alice))).toMatchObject({ thread: { messages: [{ role: 'reporter' }, { quickReplies }] } });
  const respond = (body: string) => request('POST', `me/feedback/${id}/messages`, { appId, body, clientMessageId: 'reply-1' }, alice);
  expect(await json(respond('......'), 400)).toMatchObject({ code: 'placeholder_message' });
  await json(respond(quickReplies[0]!), 201);
  await json(respond(quickReplies[0]!), 201);
  expect(await json(reply(), 201)).toMatchObject({ feedback: { status: 'in_progress', unreadByReporter: false, messageCount: 3 } });
  const stale = { status: 'resolved', expectedMessageId };
  for (const rejected of [patch(id, stale), inbox.answer(id, 'Delayed', stale)]) {
    expect(await json(rejected, 412)).toMatchObject({ code: 'feedback_changed' });
  }
  await json(patch(id, { status: 'resolved' }));
  await json(patch(id, { resolvedCommit: 'abc1234' }));
  await json(patch(id, { releaseNoteId: 'release-a' }));
  await json(patch(id, { releaseNoteId: 'release-a' }));
  expect(events).toMatchObject([
    { id: 1, eventType: 'feedback.created' }, { id: 2, payload: { role: 'agent' } },
    { id: 3, payload: { role: 'reporter' } }, { id: 4, payload: { status: 'resolved' } },
    { id: 5, payload: { resolvedCommit: 'abc1234' } }, { id: 6, payload: { releaseNoteId: 'release-a' } },
  ]);
  expect(await json(get('admin/events/poll?sinceId=0'))).toMatchObject({ events, lastEventId: 6 });
  expect(await json(get('admin/events/poll?sinceId=6'))).toMatchObject({ events: [], lastEventId: 6 });
});

test('anonymous access requires a matching browser context and token; orphan collection spares linked shots', async () => {
  using inbox = openInbox();
  const { get, create, submit, store, visitor } = inbox;
  for (const message of ['1. 纯文字想法', '1. 纯文字想法\n2. image.png · 72 KB', '......']) {
    expect(await json(submit(message), 400)).toMatchObject({ code: 'placeholder_message' });
  }
  const { id, reporterToken } = await create('排档页面加载报错', { screenshotDataUrl: screenshot });
  expect(reporterToken).toStartWith('sbr_');
  const route = 'me/feedback?appId=' + appId;
  const token = { 'X-Shipbox-Key': visitor['X-Shipbox-Key'], 'X-Shipbox-Reporter-Token': reporterToken! };
  expect(await json(get(route, { ...token, Referer: origin + '/schedule' }))).toMatchObject({ items: [{ id }] });
  expect((await get(route, { ...token, Referer: 'https://evil.test/', 'Sec-Fetch-Site': 'same-origin' })).status).toBe(403);
  const orphan = store.createAsset({
    appId, reporterKey: null, kind: 'attachment', ext: 'txt', originalName: 'stale.txt', bytes: Buffer.from('old'),
  });
  expect(store.pruneOrphanAssets(0, Date.now() + 60_000)).toBe(1);
  expect(store.getAssetBinary(orphan.id)).toBeNull();
  expect((await get(`admin/feedback/${id}/screenshot`)).status).toBe(200);
});

test('the reporter sees unanswered questions first and unread counts across pages, never another user’s', async () => {
  using inbox = openInbox();
  const { create, get, reporter, answer } = inbox;
  const headers = reporter('staff');
  const other = reporter('other');
  const { id: question } = await create('问题等待补充', {}, headers);
  const { id: working } = await create('处理中', {}, headers);
  const { id: closed } = await create('已处理', {}, headers);
  const { id: foreign } = await create('其他反馈', {}, other);
  for (const [id, status] of [[question, 'needs_info'], [working, 'in_progress'], [closed, 'resolved'], [foreign, 'needs_info']]) {
    await json(answer(id, '回复内容', { status }), 201);
  }
  const path = 'me/feedback?appId=' + appId;
  expect(await json(get(path, headers))).toMatchObject({ items: [{ id: question }, { id: working }, { id: closed }] });
  expect(await json(get(path + '&limit=1', headers))).toMatchObject({ items: [{ id: question }], unreadCount: 3 });
  await json(get(`me/feedback/${closed}?appId=${appId}`, headers));
  expect(await json(get(path + '&limit=1', headers))).toMatchObject({ unreadCount: 2 });
  expect(await json(get(path, other))).toMatchObject({ unreadCount: 1, items: [{ id: foreign }] });
});
