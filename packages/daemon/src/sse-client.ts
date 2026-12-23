import { errMsg, isPlainObject } from './env';
import { DAEMON_EVENT_TYPES, type DaemonEvent, type DaemonEventType, type DaemonLogger } from './types';

export interface SseClientOptions {
  readonly baseUrl: string;
  readonly adminToken: string;
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly baseRetryMs?: number;
  readonly maxRetryMs?: number;
  readonly logger?: DaemonLogger;
}

export interface StreamEventsOptions {
  readonly getCursor: () => number;
  readonly onEvent: (ev: DaemonEvent) => Promise<void>;
  readonly onStateChange?: (connected: boolean) => void;
  readonly appId?: string;
  readonly signal?: AbortSignal;
}

const VALID_TYPES = new Set<string>(DAEMON_EVENT_TYPES);

export function computeBackoffMs(attempt: number, baseMs = 1000, maxMs = 30_000): number {
  return Math.min(maxMs, baseMs * 2 ** Math.min(20, Math.max(0, Math.trunc(attempt))));
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function normalizeDaemonEvent(raw: unknown, fallbackId?: number, fallbackType?: string): DaemonEvent | null {
  if (!isPlainObject(raw)) return null;
  const obj = raw;
  const id = typeof obj.id === 'number' ? obj.id : fallbackId;
  const eventType = typeof obj.eventType === 'string' ? obj.eventType : fallbackType;
  if (id === undefined || !Number.isInteger(id) || id < 0) return null;
  if (!eventType || !VALID_TYPES.has(eventType)) return null;
  if (typeof obj.appId !== 'string' || !obj.appId.trim()) return null;
  if (typeof obj.threadId !== 'string' || !obj.threadId.trim()) return null;
  const payload = isPlainObject(obj.payload) ? obj.payload : {};
  const createdAt = typeof obj.createdAt === 'string' && obj.createdAt ? obj.createdAt : new Date().toISOString();
  return { id, eventType: eventType as DaemonEventType, appId: obj.appId.trim(), threadId: obj.threadId.trim(), payload, createdAt };
}

export async function consumeSseByteStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (ev: DaemonEvent) => Promise<void>,
  logger?: DaemonLogger,
): Promise<{ framesReceived: number }> {
  let framesReceived = 0;
  async function dispatch(frame: string) {
    let id: number | undefined, type: string | undefined;
    const lines = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith('id:')) id = Number(line.slice(3));
      if (line.startsWith('event:')) type = line.slice(6).trim();
      if (line.startsWith('data:')) lines.push(line.slice(5).replace(/^ /, ''));
    }
    if (!lines.length) return;
    let event: DaemonEvent | null;
    try { event = normalizeDaemonEvent(JSON.parse(lines.join('\n')), id, type); }
    catch { event = null; }
    if (!event) return logger?.warn('Ignored malformed SSE event', { id, type });
    // A handler failure must reconnect from the last committed cursor.
    await onEvent(event);
    ++framesReceived;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      const frames = (pending + decoder.decode(value, { stream: !done })).split(/\r?\n\r?\n/);
      pending = frames.pop()!;
      for (const frame of frames) await dispatch(frame);
      if (done) break;
    }
    if (pending) await dispatch(pending);
    return { framesReceived };
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function createSseClient(options: SseClientOptions) {
  const baseUrl = options.baseUrl.trim().replace(/\/+$/, '');
  const adminToken = options.adminToken.trim();
  const fetchFn = options.fetchImpl ?? fetch;
  const sleepFn = options.sleepImpl ?? defaultSleep;
  const [baseRetryMs, maxRetryMs] = [options.baseRetryMs ?? 1000, options.maxRetryMs ?? 30_000];

  return {
    async pollOnce(
      sinceId: number,
      opts: { readonly appId?: string; readonly limit?: number; readonly signal?: AbortSignal } = {},
    ): Promise<{ readonly events: DaemonEvent[]; readonly lastEventId: number }> {
      const params = new URLSearchParams({ sinceId: String(Math.max(0, Math.trunc(sinceId))) });
      if (opts.appId) params.set('appId', opts.appId);
      if (opts.limit !== undefined) params.set('limit', String(opts.limit));
      const res = await fetchFn(`${baseUrl}/v1/admin/events/poll?${params.toString()}`, {
        headers: { Authorization: `Bearer ${adminToken}`, Accept: 'application/json' },
        signal: opts.signal,
      });
      if (!res.ok) throw new Error(`Poll events failed with HTTP ${res.status}`);
      const data = (await res.json()) as { events?: unknown[]; lastEventId?: unknown };
      const events = (Array.isArray(data.events) ? data.events : [])
        .map(item => normalizeDaemonEvent(item))
        .filter((e): e is DaemonEvent => e !== null);
      const maxFromEvents = events.reduce((acc, ev) => Math.max(acc, ev.id), sinceId);
      const lastEventId = typeof data.lastEventId === 'number' && Number.isInteger(data.lastEventId)
        ? Math.max(data.lastEventId, maxFromEvents)
        : maxFromEvents;
      return { events, lastEventId };
    },

    async connectStream(opts: StreamEventsOptions): Promise<void> {
      let attempt = 0;
      let isConnected = false;
      const setConnected = (next: boolean) => {
        if (isConnected === next) return;
        isConnected = next;
        opts.onStateChange?.(next);
      };
      try {
        while (!opts.signal?.aborted) {
          const cursor = opts.getCursor();
          let connectedAt: number | null = null;
          const lastedLongEnough = () => connectedAt !== null && Date.now() - connectedAt >= 10_000;
          const qs = opts.appId ? `?appId=${encodeURIComponent(opts.appId)}` : '';
          try {
            const res = await fetchFn(`${baseUrl}/v1/admin/events${qs}`, {
              headers: {
                Authorization: `Bearer ${adminToken}`,
                Accept: 'text/event-stream',
                'Last-Event-ID': String(cursor),
              },
              signal: opts.signal,
            });
            if (!res.ok || !res.body) throw new Error(`SSE connect failed with HTTP ${res.status}`);
            connectedAt = Date.now();
            setConnected(true);
            options.logger?.info('SSE stream connected', { cursor, appId: opts.appId ?? null });
            const { framesReceived } = await consumeSseByteStream(res.body, opts.onEvent, options.logger);
            setConnected(false);
            if (opts.signal?.aborted) return;
            if (framesReceived > 0 || lastedLongEnough()) attempt = 0;
          } catch (err) {
            setConnected(false);
            if (opts.signal?.aborted) return;
            // A long-lived stream that dies mid-read (ECONNRESET) is a fresh outage, not a retry streak.
            if (lastedLongEnough()) attempt = 0;
            options.logger?.warn('SSE stream disconnected; scheduling reconnect', {
              attempt: attempt + 1,
              error: errMsg(err),
            });
          }
          await sleepFn(computeBackoffMs(attempt, baseRetryMs, maxRetryMs), opts.signal);
          attempt += 1;
        }
      } finally {
        setConnected(false);
      }
    },
  };
}
