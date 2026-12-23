import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import path from 'node:path';
import { signReporterAssertion, verifyReporterAssertion } from '@shipbox/core';
import { appId, json, openInbox, screenshot, type Headers } from './helpers';

test('signature, audience membership and expiry prevent scope escalation', () => {
  const secret = crypto.randomUUID();
  const now = Date.now();
  const sign = (claims = {}) => signReporterAssertion(secret, { appId, sub: 'u1', ttlSeconds: 60, ...claims }, now);
  const read = (token: string) => verifyReporterAssertion(token, secret, appId, now);
  const token = sign({ viewScope: 'shop', shops: ['示例一店', '示例一店', '全部门店'], memberOf: ['示例一店', '*'] });
  expect(read(token)).toMatchObject({ shops: ['示例一店'], memberOf: ['示例一店'] });
  expect(read(sign({ viewScope: 'shop', shops: [] }))?.viewScope).toBeUndefined();
  expect(read(sign({ memberOf: [] }))?.memberOf).toEqual([]);
  expect(read(sign())?.memberOf).toBeUndefined();
  expect(verifyReporterAssertion(token, secret, appId, now + 500_000)).toBeNull();
  expect(verifyReporterAssertion(token, 'wrong', appId, now)).toBeNull();
  expect(verifyReporterAssertion(token, secret, 'other', now)).toBeNull();
  const [version, , mac] = token.split('.');
  const [, elevated] = sign({ viewScope: 'all' }).split('.');
  expect(read([version, elevated, mac].join('.'))).toBeNull();
});

test('team access uses signed membership, including linked evidence and replies, without consuming reporter unread', async () => {
  using inbox = openInbox();
  const { create, reporter, get, request } = inbox;
  const staff = reporter('staff', { memberOf: ['示例一店'] });
  const other = reporter('other', { memberOf: ['示例二店'] });
  const manager = reporter('manager', { viewScope: 'shop', shops: ['示例一店'] });
  const lead = reporter('lead', { viewScope: 'group', groups: ['示例一店'] });
  const boss = reporter('boss', { name: 'Wu', viewScope: 'all', memberOf: [] });
  const shot = async (headers: Headers) => {
    const result = await json<{ asset: { id: string } }>(request('POST', 'assets', { appId, kind: 'screenshot', dataUrl: screenshot }, headers), 201);
    return result.asset.id;
  };
  const linked = await shot(staff);
  const draft = await shot(staff);
  const foreign = await shot(other);
  const evidence = (assetId: string) => [{ kind: 'frame', assetId, note: '核对排档' }];
  const page = { context: { shop: '示例一店' } };
  const visible = await create('示例一店排档为零', { context: { shop: '全部门店' }, items: evidence(linked) }, staff);
  const hidden = await create('仅管理员查看', { ...page, adminsOnly: true }, staff);
  const elsewhere = await create('异店问题', { ...page, items: evidence(foreign) }, other);
  const privatePost = await create('负责人意见', page, boss);
  expect([visible, hidden, privatePost].map(f => f.thread.audience)).toEqual(['group', 'admins', 'admins']);
  await json(inbox.answer(visible.id, '请核对', { status: 'needs_info' }), 201);

  const team = (headers: Headers) => json<{ items: { id: string }[] }>(get(`me/feedback?appId=${appId}&scope=team`, headers));
  const detail = (id: string, headers: Headers) => get(`me/feedback/${id}?appId=${appId}`, headers);
  const asset = (id: string, headers: Headers) => get(`me/assets/${id}?appId=${appId}`, headers);
  const respond = (id: string, headers: Headers, items: object[] = []) =>
    request('POST', `me/feedback/${id}/messages`, { appId, body: '应有三单', items }, headers);

  for (const viewer of [manager, lead]) {
    expect(await team(viewer)).toMatchObject({ items: [{ id: visible.id, isMine: false, unread: false }], unreadCount: 0 });
    expect((await asset(linked, viewer)).status).toBe(200);
    expect((await asset(foreign, viewer)).status).toBe(404);
    for (const { id } of [hidden, elsewhere, privatePost]) {
      expect((await detail(id, viewer)).status).toBe(404);
      expect((await respond(id, viewer)).status).toBe(404);
    }
  }
  expect((await team(boss)).items).toHaveLength(4);
  expect((await asset(draft, boss)).status).toBe(404);
  expect((await asset(foreign, boss)).status).toBe(200);
  expect((await detail(hidden.id, staff)).status).toBe(200);
  expect(await json(detail(visible.id, boss))).toMatchObject({ thread: { isMine: false } });
  expect(await team(staff)).toMatchObject({ viewScope: 'self', unreadCount: 1 });
  await json(respond(visible.id, boss, evidence(await shot(boss))), 201);
  expect(inbox.store.getFeedback(visible.id)?.messages?.at(-1)?.author).toBe('Wu');
  expect(await team(staff)).toMatchObject({ unreadCount: 1 });
  await json(detail(visible.id, staff));
  expect(await team(staff)).toMatchObject({ unreadCount: 0 });
});

const plan = { title: '个人进度', topic: '目标', prompt: '只生成文案' };
const digest = 'admin/requirements/digest?appId=' + appId;

test('a signed personal delivery is private, bound to a single run and settled only on creation', async () => {
  using inbox = openInbox();
  const { reporter, deliver, create, get, answer } = inbox;
  for (const result of ['created', 'failed']) {
    const extra = { source: 'agent', thread: 'original', businessShop: 'shop-a' };
    const { id } = await create('我的进度', { context: { extra } }, reporter('owner'));
    const send = (action: string, run = 'chat', sub = 'owner', signed = true) => deliver(id, sub, action, run, signed);
    const view = (sub: string) => json<{ thread: { delivery?: { state: string }; status: string } }>(
      get(`me/feedback/${id}?appId=${appId}&peek=1`, reporter(sub, { viewScope: 'all' })),
    );
    await json(send('claimFeedback', 'original'));
    await json(answer(id, '创建进度看板', { status: 'needs_info', plan }), 201);
    expect((await view('manager')).thread.delivery).toBeUndefined();
    expect((await view('owner')).thread).toMatchObject({ source: 'delegated', status: 'needs_info', delivery: { state: 'offered' } });
    expect((await send('start', 'chat', 'manager')).status).toBe(409);
    expect((await send('start', 'chat', 'owner', false)).status).toBe(403);
    await json(send('start'));
    for (const action of ['start', 'created']) expect((await send(action, 'second')).status).toBe(409);
    await json(send(result));
    const { thread } = await view('owner');
    expect(thread.delivery?.state).toBe(result);
    expect(thread.status === 'resolved').toBe(result === 'created');
  }
  expect(await json(get(digest))).toMatchObject({ appTopics: [{ people: 1, shops: 1, topic: plan.topic, created: 1, failed: 1 }] });
});

test('private offers follow a shared change exactly once, including paired status and reply receipts', async () => {
  using inbox = openInbox();
  const headers = inbox.reporter('owner');
  for (const mode of ['ship', 'explain', 'decline']) {
    const { id } = await inbox.create('共享目标及我的早报', { context: { extra: { source: 'user', personalApps: '播报' } } }, headers);
    const view = async () => (await json<{ thread: { delivery?: unknown } }>(inbox.get(`me/feedback/${id}?appId=${appId}`, headers))).thread;
    await json(inbox.patch(id, { followUp: plan, status: 'in_progress' }));
    expect((await view()).delivery).toBeUndefined();
    if (mode === 'decline') {
      await json(inbox.patch(id, { status: 'wontfix' }));
      expect((await view()).delivery).toBeUndefined();
      continue;
    }
    const resolutionNote = '公共目标已上线';
    if (mode === 'ship') await json(inbox.patch(id, { status: 'resolved', resolutionNote }));
    await json(inbox.answer(id, '可查看公共目标', { status: 'resolved', resolutionNote: mode === 'explain' ? resolutionNote : undefined }), 201);
    expect(await view()).toMatchObject({ status: 'needs_info', resolutionNote, delivery: { ...plan, state: 'offered' } });
  }
});

test('demand pools distinct signed staff across shops and counts successful personal creations separately', async () => {
  using inbox = openInbox();
  const { create, get, reporter, answer, deliver } = inbox;
  const report = (sub: string, shop: string, source = 'user') =>
    create('门市看板能否增加业绩目标', { context: { role: '员工 · ' + shop, shop, extra: { source } } }, reporter(sub));
  const topics = async () => (await json<{ demandTopics: unknown[] }>(get(digest))).demandTopics;
  const { id } = await report('one', 'a');
  await report('one', 'a');
  await report('bot', 'b', 'agent');
  expect(await topics()).toEqual([]);
  await report('two', 'a', 'delegated');
  await report('three', 'a');
  expect(await topics()).toMatchObject([{ stage: 'watch', people: 3, shops: 1, roles: 1, threads: 4 }]);
  await report('four', 'b');
  await json(answer(id, '可继续定制', { status: 'needs_info', plan }), 201);
  for (const action of ['start', 'created']) await json(deliver(id, 'one', action, 'chat'));
  expect(await topics()).toMatchObject([{ stage: 'candidate', people: 4, shops: 2, roles: 1, threads: 5, created: 1 }]);
});

test('overview deduplicates owners and excludes managers acting on another reporter’s offer', async () => {
  using inbox = openInbox();
  const { create, get, reporter, answer, request } = inbox;
  for (const owner of ['alice', 'alice', 'bob']) {
    const { id } = await create('我的报表', {}, reporter(owner));
    const { feedback } = await json<{ feedback: { messages: { id: string }[] } }>(
      answer(id, '创建报表', { status: 'needs_info', plan }), 201);
    for (const who of [owner === 'alice' ? owner : 'manager', 'manager']) {
      await request('POST', `me/feedback/${id}/create-click?appId=${appId}`, undefined, reporter(who, { viewScope: 'all' }));
    }
    const who = owner === 'alice' ? 'manager' : owner;
    await json(request('POST', `me/feedback/${id}/messages`, {
      appId, body: '希望改成公共功能', actionFor: who === owner ? feedback.messages.at(-1)!.id : undefined,
    }, reporter(who, { viewScope: 'all' })), 201);
  }
  expect(await json(get('admin/feedback?appId=' + appId + '&deliveryPeople=1&limit=1')))
    .toMatchObject({ deliveryPeople: { received: 2, clicked: 1, created: 0, requestedPublic: 1 } });
});

test('scoped team pagination filters access before slicing and preserves priority and legacy ordering', async () => {
  using inbox = openInbox({}, { requireAssertion: true });
  const ownerWest = inbox.reporter('owner-west', { memberOf: ['West'] });
  const managerWest = inbox.reporter('manager-west', { memberOf: ['West'], viewScope: 'shop', shops: ['West'] });
  const leadWest = inbox.reporter('lead-west', { viewScope: 'group', groups: ['West'] });
  const ownerEast = inbox.reporter('owner-east', { memberOf: ['East'] });
  const add = async (title: string, headers: Headers, shop: string, pending = true, adminsOnly = false) => {
    const { id } = await inbox.create(title, { context: { shop }, adminsOnly }, headers);
    if (pending) await json(inbox.answer(id, 'Clarify', { status: 'needs_info' }), 201);
    return id;
  };
  const legacyWest = await add('Legacy West', ownerWest, 'West');
  const sharedWest = await add('Shared West', ownerWest, 'West');
  await add('Signed East with West display context', ownerEast, 'West');
  await add('Other private West', ownerWest, 'West', true, true);
  const selfPrivateWest = await add('Manager private West', managerWest, 'West', true, true);
  const openWest = await add('Open West', ownerWest, 'West', false);
  const eastTemplate = await add('East template', ownerEast, 'East');

  using db = new Database(path.join(inbox.dataDir, 'inbox.db'), { readwrite: true });
  db.run("UPDATE feedback SET created_at='2026-01-01T00:00:00.000Z', updated_at='2026-01-01T00:00:00.000Z' WHERE id<>?", [eastTemplate]);
  db.run('UPDATE feedback SET audience_groups_json=NULL WHERE id=?', [legacyWest]);
  const cols = (db.query<{ name: string }, []>('PRAGMA table_info(feedback)').all()).map(c => c.name).filter(n => n !== 'id');
  const clone = db.prepare(`INSERT INTO feedback (id, ${cols.join(',')}) SELECT ?, ${cols.join(',')} FROM feedback WHERE id=?`);
  db.transaction(() => {
    for (let i = 0; i < 450; i++) clone.run(`fb_east_bulk_${i}`, eastTemplate);
  })();

  type Listing = { items: { id: string }[]; viewScope: string };
  const ids = async (headers: Headers, limit: number) =>
    (await json<Listing>(inbox.get(`me/feedback?appId=${appId}&scope=team&limit=${limit}`, headers))).items.map(i => i.id);
  expect(await ids(managerWest, 4)).toEqual([selfPrivateWest, sharedWest, legacyWest, openWest]);
  expect(await ids(managerWest, 2)).toEqual([selfPrivateWest, sharedWest]);
  expect(await ids(leadWest, 4)).toEqual([sharedWest, legacyWest, openWest]);
});
