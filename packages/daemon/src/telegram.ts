import { saveGlobalConfig, type TelegramConfig } from '@shipbox/core';
import type { Hono } from 'hono';
import type { PipelineFault } from './client';
import { assertNotLiveStateInTest, errMsg, loadDaemonGlobalConfig, resolveGlobalConfigPath } from './env';
import { HttpApiError, optString, readJsonObject, type InboxItem } from './http-helpers';
import { issueLabels } from './issue-labels';
import { cleanAgentText, orderStanding, stripMarkdown } from './order-standing';
import { readRequirementBrief } from './requirement-brief';
import type { DaemonLogger, DaemonStoreApi } from './types';
import { extractConciseResolution } from './work-order-overview';

const API = 'https://api.telegram.org';
const PASS_MS = 15_000;
const TIMEOUT_MS = 10_000;
/** How long the daemon waits for the owner to start the bot. Opening the page again goes on waiting. */
const PAIRING_MS = 10 * 60_000;
/** One message holds at most 4096 characters. */
const MAX_ENTRIES = 8;
const SENT = 'telegram_sent', CURSOR = 'telegram_event';

export interface TelegramStatus {
  /** Null while no bot is set. */
  readonly bot: string | null;
  /** Who gets the messages. Null until this person has started the bot. */
  readonly chat: string | null;
  /** Opens the bot with the code that proves who may get the messages. */
  readonly link: string | null;
  /** Why Telegram does not work now. */
  readonly problem: { readonly code: string; readonly message: string } | null;
}

export type ReadBoard = () => Promise<{ readonly items: readonly InboxItem[]; readonly faults: readonly PipelineFault[] } | null>;

export interface TelegramOptions {
  readonly store: DaemonStoreApi;
  readonly homeDir?: string;
  readonly fetchImpl?: typeof fetch;
  readonly readBoard: ReadBoard;
  /** Null when the console can be opened only on this computer. */
  readonly consoleUrl: () => string | null;
  readonly logger?: DaemonLogger;
}

interface Entry { readonly head: string; readonly title: string; readonly app: string; readonly text: string; readonly order?: string }

const words = {
  zh: {
    reply: '需要确认', question: '需要确认', ship: '开发完成，待上线', look: '开发完成，待确认', plan: '拆分方案待确认', unchecked: '未自动核实，需要确认', check: '待开始核实', judge: '收到新反馈', fix: '待开始开发',
    stopped: '已停止，需要处理', live: '已上线', undone: '已撤回', undo_failed: '撤回失败', orders: (n: number) => `${n} 个工单`, more: (n: number) => `另有 ${n} 条`,
    hello: (n: number) => `Shipbox 已连接${n ? `，当前有 ${n} 个工单需要处理` : ''}。工单需要确认或上线后会发送到这里。`, test: 'Shipbox 测试消息',
  },
  en: {
    reply: 'Needs your decision', question: 'Needs your decision', ship: 'Done, waiting for you to ship', look: 'Done, waiting for your review', plan: 'A split is waiting for you', unchecked: 'Not verified, waiting for you', check: 'Waiting for you to verify', judge: 'New feedback', fix: 'Waiting for you to start',
    stopped: 'Stopped, needs you', live: 'Live', undone: 'Undone', undo_failed: 'Undo failed', orders: (n: number) => `${n} orders`, more: (n: number) => `${n} more`,
    hello: (n: number) => `Shipbox is connected. ${n ? `Waiting for you now: ${n}. ` : ''}You get a message here when something needs you or goes live.`, test: 'Test message from Shipbox',
  },
};

const clip = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max - 1)}…`;
const html = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const problemOf = (error: unknown) => ({ code: error instanceof HttpApiError ? error.code : 'telegram_failed', message: errMsg(error) });

export function createTelegram(options: TelegramOptions) {
  const { store, homeDir, logger, readBoard, fetchImpl = fetch } = options;
  let code = '', problem: TelegramStatus['problem'] = null, busy = false, pairing = false, stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** What waited in the pass before. Work that Shipbox picks up within seconds is not worth a message. */
  let before = new Set<string>();

  const load = () => loadDaemonGlobalConfig(false, homeDir).telegram;
  function save(telegram: TelegramConfig | undefined) {
    const file = resolveGlobalConfigPath(homeDir);
    assertNotLiveStateInTest(file);
    const { telegram: _, ...rest } = loadDaemonGlobalConfig(false, homeDir);
    saveGlobalConfig(telegram ? { ...rest, telegram } : rest, file);
  }

  async function call<T>(botToken: string, method: string, body: object = {}): Promise<T> {
    // The address contains the token, so no error of fetch may leave this function.
    const res = await fetchImpl(`${API}/bot${botToken}/${method}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch(() => null);
    const data = await res?.json().catch(() => null) as { ok: boolean; result: T; error_code?: number; description?: string } | null | undefined;
    if (!data) throw new HttpApiError(502, 'telegram_unreachable', '无法连接 Telegram');
    if (data.ok) return data.result;
    if (data.error_code === 401 || data.error_code === 404) throw new HttpApiError(400, 'telegram_token', 'Token 不正确');
    if (data.error_code === 403) throw new HttpApiError(502, 'telegram_blocked', '机器人已被停用，在 Telegram 重新开始后恢复');
    if (data.error_code === 409) throw new HttpApiError(409, 'telegram_in_use', '其他程序正在使用这个机器人');
    throw new HttpApiError(502, 'telegram_refused', data.description ?? 'Telegram refused the request');
  }

  const send = ({ botToken, chatId }: TelegramConfig, text: string) =>
    call(botToken, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } });

  /** Everything that waits for the owner. The key changes when there is something new to say. */
  function waiting({ items, faults }: NonNullable<Awaited<ReturnType<ReadBoard>>>, language: TelegramConfig['language']): Map<string, Entry> {
    const found = new Map<string, Entry>(), say = words[language], causes = issueLabels[language];
    const faultOf = new Map(faults.flatMap(fault => fault.orders.map(order => [order.id, fault] as const)));
    for (const item of items) {
      const fault = faultOf.get(item.workOrderId), at = orderStanding(item, fault), id = item.workOrderId;
      // The owner took these over or stopped them, so they know.
      if (at.state !== 'you' || at.why === 'hand' || at.why === 'resume') continue;
      const entry = { app: item.appId, title: item.title, order: id, text: '' };
      if (at.why === 'fault') {
        // Orders with one cause are one thing to do.
        const n = fault!.orders.length;
        found.set(`fault:${fault!.id}`, { ...entry, head: say.stopped, text: causes[fault!.cause], ...(n > 1 ? { title: say.orders(n), app: fault!.appId ?? '', order: undefined } : {}) });
      } else if (at.why === 'issue') found.set(`${id}:issue:${item.issue!.code}`, { ...entry, head: say.stopped, text: causes[item.issue!.code] });
      else {
        const text = 'question' in at ? stripMarkdown(readRequirementBrief(at.question).question ?? at.question) : '';
        found.set(`${id}:${at.why}${text && `:${Bun.hash(text).toString(36)}`}`, { ...entry, head: say[at.why], text });
      }
    }
    return found;
  }

  function compose(entries: readonly Entry[], language: TelegramConfig['language']) {
    const url = options.consoleUrl(), max = entries.length === 1 ? 1200 : 220, rest = entries.length - MAX_ENTRIES;
    const parts = entries.slice(0, MAX_ENTRIES).map(({ head, title, app, text, order }) => {
      const name = html(clip(title, 140)), body = clip(cleanAgentText(text), max);
      return [
        `<b>${head}</b>${app && ` · ${html(app)}`}`,
        url ? `<a href="${url}#/orders${order ? `/${encodeURIComponent(order)}` : ''}">${name}</a>` : name,
        ...(body && body !== title ? [html(body)] : []),
      ].join('\n');
    });
    return [...parts, ...(rest > 0 ? [words[language].more(rest)] : [])].join('\n\n');
  }

  /** Sends what is new. A message that failed stays due and goes out in a later pass. */
  async function runOnce(): Promise<void> {
    const telegram = load();
    if (!telegram?.chatId || busy) return;
    busy = true;
    try {
      const board = await readBoard();
      if (!board) return;
      const asks = waiting(board, telegram.language), sent = new Set(JSON.parse(store.readValue(SENT) ?? '[]') as string[]);
      const due = [...asks.keys()].filter(key => !sent.has(key) && before.has(key));
      before = new Set(asks.keys());
      const live = store.liveSince(Number(store.readValue(CURSOR) ?? 0));
      const shipped = live.flatMap(({ workOrderId, outcome }): Entry[] => {
        const wo = store.getWorkOrder(workOrderId);
        // The parent reports once for all parts of a split order.
        return wo && !wo.parentId ? [{ head: words[telegram.language][outcome], title: wo.title, app: wo.appId, order: wo.id, text: outcome === 'live' ? extractConciseResolution(wo.workerSummary) ?? '' : '' }] : [];
      });
      const entries = [...due.map(key => asks.get(key)!), ...shipped];
      if (entries.length) {
        await send(telegram, compose(entries, telegram.language));
        problem = null;
      }
      // What no longer waits is forgotten, so it is news again when it comes back.
      const told = [...asks.keys()].filter(key => sent.has(key) || due.includes(key));
      if (due.length || told.length !== sent.size) store.writeValue(SENT, JSON.stringify(told));
      if (live.length) store.writeValue(CURSOR, String(live.at(-1)!.id));
    } catch (error) {
      const next = problemOf(error);
      if (next.code !== problem?.code) logger?.warn('Telegram message not sent', { error: next.message });
      problem = next;
    } finally { busy = false; }
  }

  /** The person who opens the link gets the messages. Nobody else knows the code. */
  async function pair(telegram: TelegramConfig): Promise<void> {
    interface Update { update_id: number; message?: { text?: string; chat: { id: number; type: string; username?: string; first_name?: string } } }
    const updates = await call<Update[]>(telegram.botToken, 'getUpdates', { timeout: 5, allowed_updates: ['message'] });
    problem = null;
    if (!updates.length) return;
    const chat = updates.find(u => u.message?.text === `/start ${code}` && u.message.chat.type === 'private')?.message?.chat;
    await call(telegram.botToken, 'getUpdates', { timeout: 0, limit: 1, offset: updates.at(-1)!.update_id + 1 });
    if (!chat) return;
    // Only what happens from now on is news.
    const board = await readBoard(), asks = board ? [...waiting(board, telegram.language).keys()] : [];
    // The owner may have disconnected or changed the bot meanwhile.
    if (load()?.botToken !== telegram.botToken) return;
    store.writeValue(SENT, JSON.stringify(asks));
    store.writeValue(CURSOR, String(store.lastWorkOrderEventId()));
    const paired = { ...telegram, chatId: chat.id, chat: chat.username ? `@${chat.username}` : chat.first_name ?? String(chat.id) };
    save(paired);
    code = '';
    await send(paired, words[telegram.language].hello(asks.length));
  }

  /** Runs in the daemon, because a phone stops the page as soon as Telegram opens. */
  async function awaitStart(): Promise<void> {
    if (pairing) return;
    pairing = true;
    const until = Date.now() + PAIRING_MS;
    for (let telegram = load(); telegram && !telegram.chatId && !stopped && Date.now() < until; telegram = load()) {
      await pair(telegram).catch(error => { problem = problemOf(error); });
      await Bun.sleep(1_000);
    }
    pairing = false;
  }

  function read(): TelegramStatus {
    const telegram = load();
    if (!telegram) return { bot: null, chat: null, link: null, problem: null };
    return { bot: telegram.bot, chat: telegram.chat || null, link: code && `https://t.me/${telegram.bot}?start=${code}` || null, problem };
  }

  /** Whoever asks for the link is about to open it. */
  function status(): TelegramStatus {
    const telegram = load();
    if (telegram && !telegram.chatId) {
      code ||= crypto.randomUUID().replaceAll('-', '');
      void awaitStart();
    }
    return read();
  }

  return {
    read, status,
    async connect(raw: string, language: TelegramConfig['language']): Promise<TelegramStatus> {
      const botToken = raw.trim();
      if (!/^\d+:[\w-]+$/.test(botToken)) throw new HttpApiError(400, 'telegram_token', 'Token 不正确');
      const { username } = await call<{ username: string }>(botToken, 'getMe');
      problem = null;
      code = '';
      save({ botToken, bot: username, language });
      return status();
    },
    async test(): Promise<void> {
      const telegram = load();
      if (!telegram?.chatId) throw new HttpApiError(409, 'telegram_missing', 'Telegram 未连接');
      try {
        await send(telegram, words[telegram.language].test);
        problem = null;
      } catch (error) {
        problem = problemOf(error);
        throw error;
      }
    },
    disconnect() {
      save(undefined);
      problem = null;
      code = '';
    },
    runOnce,
    start() { timer ??= setInterval(() => void runOnce(), PASS_MS); },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

export type Telegram = ReturnType<typeof createTelegram>;

export function registerTelegram(app: Hono, telegram: Telegram) {
  app.get('/api/telegram', c => c.json({ ok: true, ...telegram.status() }));
  app.post('/api/telegram', async c => {
    const body = await readJsonObject(c, false);
    return c.json({ ok: true, ...await telegram.connect(optString(body.botToken, 'botToken') ?? '', body.language === 'zh' ? 'zh' : 'en') });
  });
  app.post('/api/telegram/test', async c => {
    await telegram.test();
    return c.json({ ok: true });
  });
  app.delete('/api/telegram', c => {
    telegram.disconnect();
    return c.json({ ok: true, ...telegram.status() });
  });
}
