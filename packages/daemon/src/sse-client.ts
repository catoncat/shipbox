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
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'number' ? obj.id : fallbackId;
  const eventType = typeof obj.eventType === 'string' ? obj.eventType : fallbackType;
  if (id === undefined || !Number.isInteger(id) || id < 0) return null;
  if (!eventType || !VALID_TYPES.has(eventType)) return null;
  if (typeof obj.appId !== 'string' || !obj.appId.trim()) return null;
  if (typeof obj.threadId !== 'string' || !obj.threadId.trim()) return null;
  const payload = typeof obj.payload === 'object' && obj.payload !== null && !Array.isArray(obj.payload)
    ? (obj.payload as Record<string, unknown>)
    : {};
  const createdAt = typeof obj.createdAt === 'string' && obj.createdAt ? obj.createdAt : new Date().toISOString();
  return { id, eventType: eventType as DaemonEventType, appId: obj.appId.trim(), threadId: obj.threadId.trim(), payload, createdAt };
}

export async function consumeSseByteStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (ev: DaemonEvent) => Promise<void>,
  logger?: DaemonLogger,
): Promise<{ framesReceived: number }> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let frameId: number | undefined;
  let frameEvent: string | undefined;
  let dataLines: string[] = [];
  let framesReceived = 0;

  const flushFrame = async (): Promise<void> => {
    if (dataLines.length === 0 && frameId === undefined && frameEvent === undefined) return;
    const rawData = dataLines.join('\n');
    const [curId, curEvent] = [frameId, frameEvent];
    frameId = undefined; frameEvent = undefined; dataLines = [];
    if (!rawData) return;
    try {
      const ev = normalizeDaemonEvent(JSON.parse(rawData), curId, curEvent);
      if (ev) { framesReceived += 1; await onEvent(ev); }
      else logger?.warn('Ignored malformed SSE event payload', { rawData: rawData.slice(0, 200) });
    } catch {
      logger?.warn('Failed to parse SSE JSON frame', { rawData: rawData.slice(0, 200) });
    }
  };

  const processLines = async (flushAll: boolean): Promise<void> => {
    let nlIdx = buffer.indexOf('\n');
    while (nlIdx !== -1) {
      let line = buffer.slice(0, nlIdx);
      buffer = buffer.slice(nlIdx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        await flushFrame();
      } else if (!line.startsWith(':')) {
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'id') {
          const n = Number(value);
          if (Number.isInteger(n) && n >= 0) frameId = n;
        } else if (field === 'event') frameEvent = value;
        else if (field === 'data') dataLines.push(value);
      }
      nlIdx = buffer.indexOf('\n');
    }
    if (flushAll && buffer.length > 0) {
      buffer += '\n\n';
      await processLines(false);
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) { buffer += decoder.decode(); await processLines(true); break; }
      buffer += decoder.decode(value, { stream: true });
      await processLines(false);
    }
  } finally {
    reader.releaseLock();
  }
  return { framesReceived };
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
            const connectedAt = Date.now();
            setConnected(true);
            options.logger?.info('SSE stream connected', { cursor, appId: opts.appId ?? null });
            const { framesReceived } = await consumeSseByteStream(res.body, opts.onEvent, options.logger);
            setConnected(false);
            if (opts.signal?.aborted) return;
            if (framesReceived > 0 || Date.now() - connectedAt >= 10_000) attempt = 0;
          } catch (err) {
            setConnected(false);
            if (opts.signal?.aborted) return;
            options.logger?.warn('SSE stream disconnected; scheduling reconnect', {
              attempt: attempt + 1,
              error: err instanceof Error ? err.message : String(err),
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
