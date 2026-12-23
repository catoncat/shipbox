import { expect, test } from 'bun:test';
import { appId, openInbox } from './helpers';
import type { InboxEventRecord } from '../src/db-events';

function setup(inbox: ReturnType<typeof openInbox>) {
  const { store, submit: send, deliver, reporter, request } = inbox;
  const events: InboxEventRecord[] = [];
  store.subscribeEvents(event => events.push(event));
  const submit = async (source: string, extra = {}, sub = 'staff', message = 'Check the missing fields') => {
    const res = await send(message, {
      context: { extra: { source, thread: 'chat', businessShop: 'north', level: 'blocked', ...extra } },
    }, reporter(sub, { viewScope: 'all' }));
    expect(res.ok).toBe(true);
    return (await res.json() as { id: string }).id;
  };
  const claim = (id: string, conversation = 'chat', sub = 'staff') => deliver(id, sub, 'claimFeedback', conversation);
  const review = (id: string, decision = 'confirm') => request('POST', `admin/feedback/${id}/review`, { decision });
  return { store, events, submit, claim, review };
}

test('assistant observations have no inbox, unread, demand or worker effects until confirmed', async () => {
  using inbox = openInbox();
  const { store, events, submit, claim, review } = setup(inbox);
  for (const source of ['user', 'delegated', 'audit', 'error']) await submit(source);
  const agent = await submit('agent');
  const external = await submit('external', { level: 'awkward' });
  const key = 'sub:' + appId + ':staff';
  expect(store.countFeedback()).toBe(4);
  expect(store.countFeedback({ source: 'agent' })).toBe(1);
  expect(store.listFeedback({ source: 'observations' }).map(f => f.id).sort()).toEqual([agent, external].sort());
  expect(store.listFeedback({ limit: 1 })[0]?.source).toBe('error');
  expect(store.getRequirementsDigest().inFlight).toHaveLength(4);
  expect(store.listReporterThreads(appId, key).items).toHaveLength(4);
  expect(store.listReporterThreads(appId, key, 50, { scope: 'team', viewScope: 'all' }).items).toHaveLength(4);
  expect(store.addReporterReply({
    appId, reporterKey: key, threadId: agent, reply: { body: 'follow up', items: [] },
  })).toBeNull();
  expect(events).toHaveLength(4);

  expect((await claim(agent, 'wrong')).status).toBe(409);
  expect((await claim(agent, 'chat', 'other')).status).toBe(409);
  expect((await claim(external)).status).toBe(409);
  expect(events).toHaveLength(4);
  expect((await claim(agent)).ok).toBe(true);
  expect((await claim(agent)).ok).toBe(true);
  expect(store.getFeedback(agent)).toMatchObject({ source: 'delegated', confirmedAt: expect.any(String) });
  expect(store.countFeedback()).toBe(5);
  expect(store.listReporterThreads(appId, key).items.map(i => i.id)).toContain(agent);
  expect(events.slice(4)).toMatchObject([{ threadId: agent, eventType: 'feedback.created', payload: { source: 'delegated' } }]);

  expect((await review(external)).ok).toBe(true);
  expect((await review(external)).ok).toBe(true);
  expect(store.getFeedback(external)).toMatchObject({ source: 'external', confirmedAt: expect.any(String) });
  expect(events.slice(5)).toMatchObject([{ threadId: external, eventType: 'feedback.created', payload: { source: 'external' } }]);
  expect(store.countFeedback()).toBe(6);
  expect(store.countFeedback({ source: 'observations' })).toBe(0);
  expect((await review(external, 'dismiss')).status).toBe(409);
});

test('only the same unconfirmed issue in the same signed conversation and shop shares a receipt', async () => {
  using inbox = openInbox();
  const { submit, review, store, events } = setup(inbox);
  const key = { observationKey: 'exact-issue' };
  const id = await submit('agent', key);
  expect(await submit('agent', key, 'staff', 'Different attempts, same issue')).toBe(id);
  expect(await submit('agent', key, 'other')).not.toBe(id);
  expect(await submit('agent', { ...key, businessShop: 'south' })).not.toBe(id);
  expect(await submit('agent', { ...key, thread: 'another' })).not.toBe(id);
  expect(await submit('agent', { observationKey: 'other-issue' })).not.toBe(id);
  expect(await submit('external')).not.toBe(await submit('external'));
  expect((await review(id, 'dismiss')).ok).toBe(true);
  expect(store.getFeedback(id)?.status).toBe('wontfix');
  expect((await review(id)).status).toBe(409);
  expect(store.listReporterThreads(appId, 'sub:' + appId + ':staff').unreadCount).toBe(0);
  expect(await submit('agent', key)).not.toBe(id);
  expect(events.filter(e => e.eventType === 'feedback.created')).toHaveLength(0);
});

test('ignoring an assistant finding does not reject a later explicit request by the owner', async () => {
  using inbox = openInbox();
  const { store, events, submit, review, claim } = setup(inbox);
  const id = await submit('agent');
  await review(id, 'dismiss');
  await review(id, 'dismiss');
  await claim(id);
  await claim(id);
  expect(events).toMatchObject([
    { eventType: 'feedback.updated', threadId: id, payload: { status: 'wontfix' } },
    { eventType: 'feedback.created', threadId: id, payload: { status: 'open', source: 'delegated' } },
  ]);
  expect(store.listFeedback()).toMatchObject([{ id, status: 'open', source: 'delegated' }]);
});
