import { createHmac } from 'node:crypto';
import { expect, test } from 'bun:test';
import { admin, appId, json, openInbox } from './helpers';

test('one direct question to a signed reporter, without a feedback or work order side effect', async () => {
  using inbox = openInbox();
  const { reporter, create, get, request, store } = inbox;
  const me = reporter('employee', { name: 'Lee', memberOf: ['shop'] });
  const other = reporter('other', { name: 'Lee', viewScope: 'all' });
  const ref = await create('Show both schedules', {}, me);
  const anon = await create('What about the new schedule?');
  await inbox.patch(ref.id, { status: 'resolved' });
  const events: string[] = [];
  store.subscribeEvents(e => events.push(e.eventType));
  const question = { appId, anchorId: ref.id, recipient: 'Lee', title: 'A scheduling question',
    body: 'What prompted the change?', quickReplies: ['Correction','Rescheduling','Skip'] };
  const ask = (overrides = {}, key = 'a') => request('POST','admin/inquiries', { ...question, ...overrides },
    { ...admin, 'Idempotency-Key': key });
  await json(ask({ recipient: 'Pat' }), 409);
  await json(ask({ anchorId: anon.id }), 409);
  await json(ask({ appId: 'other-hub' }), 409);
  await json(request('POST','admin/inquiries', question, me), 401);
  const { id } = await json<{id:string}>(ask(), 201);
  expect(await json(ask())).toMatchObject({ id, replayed: true });
  await json(ask({ body: 'A different question?' }), 409);
  await json(ask({}, 'b'), 429);
  const list = (who: typeof me) => json<{items:{id:string}[];unreadCount:number}>(
    get('me/feedback?appId=' + appId + '&scope=team', who));
  expect((await list(me)).items[0]).toMatchObject({ id, status: 'needs_info', unread: true, isMine: true, isInquiry: true });
  expect((await list(other)).items.some(x => x.id === id)).toBe(false);
  const path = 'me/feedback/' + id;
  const post = (who: typeof me, key = 'received1') => request('POST', path + '/messages',
    { appId, body: 'Correction', clientMessageId: key }, who);
  await json(get(path + '?appId=' + appId, other), 404);
  await json(post(other), 404);
  expect(await json(get(path + '?appId=' + appId, me))).toMatchObject({
    thread: { messages: [{ role: 'agent', body: question.body, quickReplies: question.quickReplies }] },
  });
  await json(post(me), 201);
  await json(post(me), 201);
  await json(post(me,'received2'), 409);
  expect(store.getFeedback(id)).toMatchObject({ status: 'resolved', messages: [
    { role: 'agent' }, { role: 'reporter', body: 'Correction' },
  ] });
  expect(store.getFeedback(ref.id)?.status).toBe('resolved');
  expect(await json(ask())).toMatchObject({ id, replayed: true });
  expect(store.countFeedback()).toBe(2);
  expect(store.getRequirementsDigest().recentHistory.some(x=>x.id===id)).toBe(false);
  expect(events).toEqual([]);
});

test('a signed delivery address reaches only the intended first-time reporter and cannot act as a login', async () => {
  using inbox = openInbox({}, { requireAssertion: true });
  const { reporter, reporterSecret, request, get, store, visitor } = inbox;
  const target = { appId, sub: 'employee-1', name: 'Lee' };
  const me = reporter(target.sub, { name: target.name });
  const manager = reporter('employee-2', { name: target.name, viewScope: 'all' });
  const exp = Math.floor(Date.now() / 1000) + 180;
  const sign = (overrides = {}, secret = reporterSecret) => {
    const payload = Buffer.from(JSON.stringify({ ...target, exp, ...overrides })).toString('base64url');
    const data = 'sbi1.' + payload;
    return data + '.' + createHmac('sha256', secret).update(data).digest('base64url');
  };
  const question = { appId, recipientId: target.sub, recipient: target.name, recipientAssertion: sign(),
    title: 'Follow-up', body: 'How do you choose the next person to call?' };
  const ask = (overrides = {}, key = 'first') => request('POST', 'admin/inquiries',
    { ...question, ...overrides }, { ...admin, 'Idempotency-Key': key });
  const list = 'me/feedback?appId=' + appId;
  const events: string[] = [];
  store.subscribeEvents(e => events.push(e.eventType));
  const { id } = await json<{ id: string }>(ask(), 201);
  expect(await json(ask({ recipientAssertion: sign({ exp: exp + 2 }) }))).toMatchObject({ id, replayed: true });
  await json(ask({ recipientAssertion: sign({ sub: 'employee-2' }), recipientId: 'employee-2' }), 409);
  await json(ask({}, 'second'), 429);
  await json(ask({ anchorId: 'mixed' }), 400);
  await json(ask({ recipientAssertion: undefined }), 400);
  for (const token of [me['X-Shipbox-Assertion'], sign({ exp: exp - 181 }), sign({ exp: exp + 500 }),
    sign({ appId: 'different-app' }), sign({ name: 'Pat' }), sign({ sub: 'employee-2' }), sign({}, 'other-secret')]) {
    await json(ask({ recipientAssertion: token }), 409);
  }
  await json(get(list, { ...visitor, 'X-Shipbox-Assertion': sign() }), 401);
  expect(await json(get(list, me))).toMatchObject({ items: [{ id, isInquiry: true, unread: true }] });
  expect(await json(get(list + '&scope=team', manager))).toMatchObject({ items: [] });
  await json(request('POST', 'me/feedback/' + id + '/messages',
    { appId, body: 'From the contact list.', clientMessageId: 'answered' }, me), 201);
  const receipt = store.getFeedback(id);
  expect(receipt).toMatchObject({ status: 'resolved', messages: [{ role: 'agent' }, { role: 'reporter' }] });
  expect(JSON.stringify(receipt)).not.toContain('sbi1.');
  const followUp = { body: 'Who confirms the appointment?' };
  const second = await json<{ id: string }>(ask(followUp, 'second'), 201);
  expect(second.id).not.toBe(id);
  expect(await json(ask(followUp, 'second'))).toMatchObject({ id: second.id, replayed: true });
  await json(ask({}, 'third'), 429);
  expect(await json(get(list + '&scope=team', manager))).toMatchObject({ items: [] });
  expect(store.countFeedback()).toBe(0);
  expect(events).toEqual([]);
});
