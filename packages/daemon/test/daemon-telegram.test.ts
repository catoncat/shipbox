import { afterEach, expect, test } from 'bun:test';
import { readFileSync, statSync } from 'node:fs';
import { loadGlobalConfig, saveGlobalConfig } from '@shipbox/core';
import { createTelegram, type Telegram } from '../src/telegram';
import { resolveGlobalConfigPath } from '../src/env';
import type { PipelineFault } from '../src/client';
import { transitionWorkOrder } from '../src/work-order-transitions';
import { createTestHarness } from './helpers';
import { controlApi, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());
const TOKEN = '123:good_token';

/** Telegram as its Bot API answers, with the messages it delivered. */
function fakeTelegram() {
  const sent: { chat_id: number; text: string }[] = [], refuse = { with: 0 };
  let updates: { update_id: number; message: object }[] = [];
  const answer = (body: object, status = 200) => Response.json(body, { status });
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const [, token, method] = /\/bot([^/]+)\/(\w+)$/.exec(url)!, body = JSON.parse(String(init.body)) as { offset?: number; chat_id: number; text: string };
    if (token !== TOKEN) return answer({ ok: false, error_code: 401, description: 'Unauthorized' }, 401);
    if (method === 'getMe') return answer({ ok: true, result: { username: 'my_shipbox_bot' } });
    if (method === 'getUpdates') {
      updates = updates.filter(u => u.update_id >= (body.offset ?? 0));
      return answer({ ok: true, result: updates });
    }
    if (refuse.with) return answer({ ok: false, error_code: refuse.with, description: 'Forbidden' }, refuse.with);
    sent.push(body);
    return answer({ ok: true, result: {} });
  }) as unknown as typeof fetch;
  let id = 0;
  return { sent, refuse, fetchImpl, write: (chat: number, username: string, text: string) => updates.push({ update_id: ++id, message: { text, chat: { id: chat, type: 'private', username } } }) };
}

function start(store: TestStore, faults: PipelineFault[] = []) {
  const homeDir = harness.makeTempDir('telegram'), bot = fakeTelegram();
  let telegram!: Telegram;
  const api = controlApi(store, {
    homeDir, listFaults: () => faults,
    createTelegram: readBoard => telegram = createTelegram({ store, homeDir, readBoard, fetchImpl: bot.fetchImpl, consoleUrl: () => 'https://mac.example/console/' }),
  });
  const pair = async () => {
    const { data } = await api.post('telegram', { botToken: TOKEN, language: 'zh' });
    bot.write(7, 'me', `/start ${new URL(String(data.link)).searchParams.get('start')}`);
    for (let i = 0; i < 40 && !(await api.get('telegram')).data.chat; i++) await Bun.sleep(100);
    bot.sent.length = 0;
  };
  return { api, bot, homeDir, pair, pass: () => telegram.runOnce(), [Symbol.dispose]() { telegram.stop(); api.close(); } };
}

test('only the person who opens the link gets the messages, and the token stays on this computer', async () => {
  using store = new TestStore();
  store.seed('old', 'ready_review');
  using at = start(store);
  const file = resolveGlobalConfigPath(at.homeDir);

  expect(await at.api.post('telegram', { botToken: '123:other' })).toMatchObject({ status: 400, data: { code: 'telegram_token' } });
  expect((await at.api.get('telegram')).data).toMatchObject({ bot: null, chat: null });

  const { data } = await at.api.post('telegram', { botToken: ` ${TOKEN} `, language: 'zh' });
  expect(data).toMatchObject({ bot: 'my_shipbox_bot', chat: null });
  at.bot.write(666, 'stranger', '/start');
  at.bot.write(666, 'stranger', '/start guess');
  await Bun.sleep(1_300);
  expect((await at.api.get('telegram')).data.chat).toBeNull();
  at.bot.write(7, 'me', `/start ${new URL(String(data.link)).searchParams.get('start')}`);
  // Nobody asks for the state meanwhile: the phone stopped the page.
  await Bun.sleep(1_500);
  const paired = await at.api.get('telegram');
  expect(paired.data).toMatchObject({ chat: '@me', link: null, problem: null });
  expect(at.bot.sent).toMatchObject([{ chat_id: 7, text: expect.stringContaining('当前有 1 个工单需要处理') }]);
  expect(JSON.stringify([paired.data, (await at.api.get('health')).data])).not.toContain(TOKEN);
  expect(statSync(file).mode & 0o777).toBe(0o600);

  // Another setting that is saved keeps the connection.
  saveGlobalConfig(loadGlobalConfig({ configPath: file }), file);
  expect((await at.api.post('telegram/test')).status).toBe(200);
  // What waited before the connection was only counted.
  await at.pass(); await at.pass();
  expect(at.bot.sent).toHaveLength(2);

  await at.api.request('telegram', 'DELETE');
  expect(readFileSync(file, 'utf8')).not.toContain(TOKEN);
  expect(await at.api.post('telegram/test')).toMatchObject({ status: 409 });
}, 15_000);

test('each thing that waits for the owner is sent once, again only when it comes back, and never lost', async () => {
  using store = new TestStore();
  using at = start(store);
  await at.pair();
  const texts = () => at.bot.sent.splice(0).map(m => m.text);

  store.seed('wo-1', 'ready_review', { title: 'Cart <b> & total' });
  await at.pass();
  expect(texts()).toEqual([]);
  at.bot.refuse.with = 403;
  await at.pass();
  expect((await at.api.get('health')).data.telegram).toEqual({ chat: '@me', problem: 'telegram_blocked' });
  at.bot.refuse.with = 0;
  await at.pass(); await at.pass(); await at.pass();
  const [first, ...more] = texts();
  expect(more).toEqual([]);
  expect(first).toContain('<a href="https://mac.example/console/#/orders/wo-1">Cart &lt;b&gt; &amp; total</a>');
  expect((await at.api.get('health')).data.telegram).toEqual({ chat: '@me' });

  store.seed('wo-1', 'queued');
  await at.pass();
  store.seed('wo-1', 'ready_review');
  await at.pass(); await at.pass(); await at.pass();
  expect(texts()).toHaveLength(1);

  const ship = (id: string, resolutionKind: 'deployed' | 'merged_only') => transitionWorkOrder(store, { id, appId: 'shop-web', title: id, track: 'A', status: 'shipped', resolutionKind });
  store.seed('wo-2', 'ready_review');
  ship('wo-1', 'deployed'); ship('wo-2', 'merged_only');
  await at.pass(); await at.pass();
  const live = texts();
  expect(live).toHaveLength(1);
  expect(live[0]).toContain('已上线');
  expect(live[0]).not.toContain('wo-2');

  transitionWorkOrder(store, { id: 'wo-1', appId: 'shop-web', title: 'wo-1', track: 'A', status: 'dropped', resolutionKind: 'undone' }, { correctClosure: true });
  await at.pass(); await at.pass();
  expect(texts()).toEqual([expect.stringContaining('已撤回')]);
}, 15_000);

test('orders that stopped for one cause are one entry, and a takeover is no news', async () => {
  using store = new TestStore();
  const faults: PipelineFault[] = [];
  using at = start(store, faults);
  await at.pair();
  const orders = ['a', 'b'].map(id => {
    const wo = store.seed(id, 'needs_human', { workerError: 'You exceeded your current quota' });
    return { id: wo.id, appId: wo.appId, title: wo.title, blocked: null };
  });
  faults.push({ id: 'f1', cause: 'quota', message: 'raw provider text', appId: null, state: 'stopped', nextAt: null, since: '2026-12-29T00:00:00Z', orders });
  store.seed('mine', 'needs_human', { manualControl: true });
  await at.pass(); await at.pass(); await at.pass();
  expect(at.bot.sent).toHaveLength(1);
  expect(at.bot.sent[0]!.text).toBe('<b>已停止，需要处理</b>\n<a href="https://mac.example/console/#/orders">2 个工单</a>\n模型额度不足');
}, 15_000);
