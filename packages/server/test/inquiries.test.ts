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
