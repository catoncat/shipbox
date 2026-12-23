import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Hono } from 'hono';
import { EventRepo } from '../src/db-events';
import { mountAdminRoutes } from '../src/routes-admin';
import { admin, adminToken, appId, json, openInbox } from './helpers';

test('only committed savepoints reach listeners and the durable event log', () => {
  using db = new Database(':memory:');
  const repo = new EventRepo(db);
  repo.initSchema();
  const received: string[] = [];
  repo.subscribe(e => received.push(e.threadId));
  const event = (threadId: string) => ({ threadId, appId, eventType: 'feedback.created' as const, payload: {} });
  expect(() => repo.runInTransaction(record => {
    record(event('outer'));
    repo.runInTransaction(inner => inner(event('inner')));
    expect(received).toEqual([]);
    throw Error('rollback');
  })).toThrow('rollback');
  expect(received).toEqual([]);
  expect(repo.listEventsSince(0)).toEqual([]);

  repo.runInTransaction(record => {
    record(event('first'));
    expect(() => repo.runInTransaction(() => {
      record(event('aborted'));
      throw Error('rollback savepoint');
    })).toThrow('rollback savepoint');
    record(event('second'));
  });
  expect(() => db.transaction(() => repo.runInTransaction(record => record(event('raw'))))()).toThrow('external raw SQLite transaction');
  expect(received).toEqual(['first', 'second']);
  expect(repo.listEventsSince(0).map(e => e.threadId)).toEqual(received);
  expect(repo.pruneOldEvents(1)).toBe(1);
  expect(repo.listEventsSince(0).map(e => e.threadId)).toEqual(['second']);
});

test('authenticated SSE resumes across pages then streams only this app until abort', async () => {
  using inbox = openInbox();
  const { get, store } = inbox;
  for (const path of ['admin/events', 'admin/events/poll']) expect((await get(path, {})).status).toBe(401);
  for (const suffix of ['?sinceId=-1', '?sinceId=bad', '/poll?limit=500', '/poll?appId=bad!app']) {
    expect((await get('admin/events' + suffix)).status).toBe(400);
  }
  expect((await get('admin/events', { ...admin, 'Last-Event-ID': 'bad' })).status).toBe(400);

  async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, marker: string) {
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes(marker)) {
      const { done, value } = await reader.read();
      if (done) throw Error('SSE closed before ' + marker);
      text += decoder.decode(value, { stream: true });
    }
    return text;
  }
  const app = new Hono();
  mountAdminRoutes(app, store, adminToken, { keepaliveIntervalMs: 30 });
  const idle = await app.request('/v1/admin/events', { headers: admin });
  const idleReader = idle.body!.getReader();
  expect(await readUntil(idleReader, ': keepalive')).toContain(': keepalive');
  await idleReader.cancel();
  expect(store.eventSubscriberCount).toBe(0);

  store.upsertApp({ appId: 'beta', name: 'Beta', allowedOrigins: ['*'] });
  const emit = (id: string, title: string) => store.createFeedback({
    submission: { appId: id, title, message: title, route: '/', viewport: { width: 1280, height: 720, dpr: 1 } },
  });
  emit(appId, 'Already delivered');
  emit('beta', 'Private history');
  for (let i = 1; i <= 205; i++) emit(appId, 'Report ' + i);

  const ac = new AbortController();
  const stream = await inbox.app.request('/v1/admin/events?appId=' + appId, {
    headers: { ...admin, 'Last-Event-ID': '1' }, signal: ac.signal,
  });
  expect(stream.headers.get('content-type')).toContain('text/event-stream');
  expect(store.eventSubscriberCount).toBe(1);
  const reader = stream.body!.getReader();
  const replay = await readUntil(reader, ': connected\n\n');
  expect([...replay.matchAll(/^id: (\d+)$/gm)].map(m => Number(m[1]))).toEqual(Array.from({ length: 205 }, (_, i) => i + 3));
  emit('beta', 'Private update');
  emit(appId, 'New issue');
  const live = await readUntil(reader, 'id: 209\n');
  const [event] = store.listEventsSince(208);
  expect(live).toBe(`id: 209\nevent: feedback.created\ndata: ${JSON.stringify(event)}\n\n`);
  ac.abort();
  expect((await reader.read()).done).toBe(true);
  expect(store.eventSubscriberCount).toBe(0);
  expect(await json(get('admin/events/poll?appId=beta'))).toMatchObject({ events: [{ id: 2 }, { id: 208 }], lastEventId: 208 });
});
