import type {
  ConsoleErrorEntry,
  FailedRequestEntry,
  FeedbackDiagnostics,
} from '../../core/src/types.ts';

export interface CriticalErrorEvent {
  readonly kind: 'unhandled_error' | 'unhandled_rejection' | 'http_5xx';
  readonly errorName: string;
  readonly message: string;
  readonly stack?: string;
  readonly route: string;
  readonly method?: string;
  readonly status?: number;
  readonly requestId?: string;
  readonly filename?: string;
  readonly requestUrl?: string;
}

export type CriticalErrorListener = (event: CriticalErrorEvent) => void;

export interface DiagnosticsCollectorOptions {
  readonly onCriticalError?: CriticalErrorListener;
}

export interface DiagnosticsCollector {
  snapshot(): FeedbackDiagnostics;
  subscribeCriticalError(listener: CriticalErrorListener): () => void;
  getRawFetch(): typeof window.fetch | undefined;
  uninstall(): void;
}

const MAX_CONSOLE_ERRORS = 20;
const MAX_FAILED_REQUESTS = 10;
const MAX_MESSAGE_LEN = 400;
const MAX_PATH_LEN = 240;
const MAX_REQUEST_ID_LEN = 120;
const URL_QUERY_RE = /((?:https?:\/\/[^\s?#]+|(?<=^|[\s"'`(])\/[A-Za-z0-9._~:/@!$&'*+,;=-]*))\?[^\s#"'`)]*/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const ERROR_NAME_PREFIX_RE = /^(?:Uncaught\s+)?([A-Za-z_$][\w$]*Error)\s*:/;
const SHIPBOX_SELF_PATH_RE = /(?:^|\/)v1\/(?:errors|feedback)$/;

interface SingletonState {
  refCount: number;
  consoleErrors: ConsoleErrorEntry[];
  failedRequests: FailedRequestEntry[];
  criticalListeners: Set<CriticalErrorListener>;
  origConsoleError: typeof console.error;
  origFetch: typeof window.fetch | undefined;
  onError: (event: ErrorEvent) => void;
  onRejection: (event: PromiseRejectionEvent) => void;
}

let singleton: SingletonState | null = null;

function pushRing<T>(list: T[], item: T, limit: number): void {
  list.push(item);
  if (list.length > limit) {
    list.splice(0, list.length - limit);
  }
}

function sanitizeText(raw: string, maxLen: number): string {
  return raw
    .replace(URL_QUERY_RE, '$1')
    .replace(BEARER_RE, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function formatUnknown(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) {
    return value.message ? `${value.name}: ${value.message}` : value.name;
  }
  if (value === null || value === undefined) return String(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function sanitizeUrlMeta(rawUrl: string): { path: string | null; requestUrl: string | null } {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return { path: null, requestUrl: null };
  }
  try {
    const parsed = new URL(trimmed, window.location.href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { path: null, requestUrl: null };
    }
    const path = parsed.pathname.slice(0, MAX_PATH_LEN) || '/';
    return { path, requestUrl: `${parsed.origin}${parsed.pathname}` };
  } catch {
    const clean = trimmed.split(/[?#]/)[0] ?? '';
    return { path: clean ? clean.slice(0, MAX_PATH_LEN) : null, requestUrl: null };
  }
}

function sanitizePath(rawUrl: string): string | null {
  return sanitizeUrlMeta(rawUrl).path;
}

function currentPathname(): string {
  try {
    return window.location?.pathname || '/';
  } catch {
    return '/';
  }
}

function stripQueryFromFilename(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return trimmed.split(/[?#]/, 1)[0] || undefined;
}

function extractRequestMeta(
  input: RequestInfo | URL,
  init?: RequestInit,
): { method: string; path: string | null; requestUrl: string | null } {
  let rawUrl = '';
  let reqMethod: string | undefined;
  if (typeof input === 'string') {
    rawUrl = input;
  } else if (input instanceof URL) {
    rawUrl = input.href;
  } else if (typeof Request !== 'undefined' && input instanceof Request) {
    rawUrl = input.url;
    reqMethod = input.method;
  }
  const method = (init?.method ?? reqMethod ?? 'GET').toUpperCase().slice(0, 12);
  const { path, requestUrl } = sanitizeUrlMeta(rawUrl);
  return { method, path, requestUrl };
}

function recordError(state: SingletonState, rawMessage: string): void {
  const message = sanitizeText(rawMessage, MAX_MESSAGE_LEN);
  if (!message) return;
  pushRing(
    state.consoleErrors,
    { ts: new Date().toISOString(), level: 'error', message },
    MAX_CONSOLE_ERRORS,
  );
}

function emitCriticalError(state: SingletonState, event: CriticalErrorEvent): void {
  if (state.criticalListeners.size === 0) return;
  for (const listener of [...state.criticalListeners]) {
    if (!state.criticalListeners.has(listener)) continue;
    try {
      listener(event);
    } catch {
    }
  }
}

function recordFailedRequest(
  state: SingletonState,
  method: string,
  path: string,
  status: number,
  durationMs: number,
  requestId?: string,
): void {
  pushRing(
    state.failedRequests,
    {
      ts: new Date().toISOString(),
      method,
      path,
      status,
      durationMs: Math.max(0, Math.round(durationMs)),
      ...(requestId ? { requestId } : {}),
    },
    MAX_FAILED_REQUESTS,
  );
}

function createSingleton(): SingletonState {
  const consoleErrors: ConsoleErrorEntry[] = [];
  const failedRequests: FailedRequestEntry[] = [];
  const criticalListeners = new Set<CriticalErrorListener>();
  const origConsoleError = console.error;
  const origFetch = typeof window.fetch === 'function' ? window.fetch : undefined;

  const state: SingletonState = {
    refCount: 0,
    consoleErrors,
    failedRequests,
    criticalListeners,
    origConsoleError,
    origFetch,
    onError: (event: ErrorEvent) => {
      const errObj = event.error instanceof Error ? event.error : null;
      const base = event.message || (errObj ? formatUnknown(errObj) : 'Uncaught error');
      const file = event.filename ? sanitizePath(event.filename) : null;
      const loc = file && event.lineno ? ` (${file}:${event.lineno})` : '';
      recordError(state, `${base}${loc}`);

      const matchedName = !errObj && event.message ? ERROR_NAME_PREFIX_RE.exec(event.message)?.[1] : undefined;
      const errorName = errObj?.name || matchedName || 'Error';
      const message = (errObj?.message || event.message || 'Uncaught error').trim();
      const filename = stripQueryFromFilename(event.filename);
      emitCriticalError(state, {
        kind: 'unhandled_error',
        errorName,
        message,
        ...(errObj?.stack ? { stack: errObj.stack } : {}),
        route: currentPathname(),
        ...(filename ? { filename } : {}),
      });
    },
    onRejection: (event: PromiseRejectionEvent) => {
      recordError(state, `UnhandledRejection: ${formatUnknown(event.reason)}`);

      const reason = event.reason;
      if (reason instanceof Error) {
        emitCriticalError(state, {
          kind: 'unhandled_rejection',
          errorName: reason.name || 'UnhandledRejection',
          message: (reason.message || reason.name || 'Unhandled promise rejection').trim(),
          ...(reason.stack ? { stack: reason.stack } : {}),
          route: currentPathname(),
        });
      } else {
        emitCriticalError(state, {
          kind: 'unhandled_rejection',
          errorName: 'UnhandledRejection',
          message: formatUnknown(reason).trim() || 'Unhandled promise rejection',
          route: currentPathname(),
        });
      }
    },
  };

  console.error = function wrappedConsoleError(...args: unknown[]): void {
    try {
      const joined = args.map(formatUnknown).join(' ');
      recordError(state, joined);
    } catch {
    }
    return origConsoleError.apply(this, args);
  };

  window.addEventListener('error', state.onError);
  window.addEventListener('unhandledrejection', state.onRejection);

  if (origFetch) {
    const wrappedFetch = function wrappedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const { method, path, requestUrl } = extractRequestMeta(input, init);
      const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const promise = origFetch.call(window, input, init);
      if (!path) return promise;

      return promise.then(
        (response) => {
          if (response.status >= 400) {
            const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
            const rawReqId = response.headers?.get?.('x-request-id')?.trim();
            const requestId = rawReqId ? rawReqId.slice(0, MAX_REQUEST_ID_LEN) : undefined;
            recordFailedRequest(state, method, path, response.status, elapsed, requestId);
            if (response.status >= 500 && !SHIPBOX_SELF_PATH_RE.test(path)) {
              emitCriticalError(state, {
                kind: 'http_5xx',
                errorName: `HTTP ${response.status}`,
                message: `${method} ${path} failed with HTTP ${response.status}`,
                route: path,
                method,
                status: response.status,
                ...(requestId ? { requestId } : {}),
                ...(requestUrl ? { requestUrl } : {}),
              });
            }
          }
          return response;
        },
        (err: unknown) => {
          const isAbort = err instanceof Error && err.name === 'AbortError';
          if (!isAbort) {
            const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
            recordFailedRequest(state, method, path, 0, elapsed);
          }
          throw err;
        },
      );
    };
    window.fetch = Object.assign(wrappedFetch, origFetch);
  }

  return state;
}

function teardownSingleton(state: SingletonState): void {
  console.error = state.origConsoleError;
  if (state.origFetch) {
    window.fetch = state.origFetch;
  }
  window.removeEventListener('error', state.onError);
  window.removeEventListener('unhandledrejection', state.onRejection);
  state.criticalListeners.clear();
  singleton = null;
}

export function getOriginalFetch(): typeof window.fetch | undefined {
  if (singleton?.origFetch) return singleton.origFetch;
  return typeof window !== 'undefined' && typeof window.fetch === 'function' ? window.fetch : undefined;
}

export function installDiagnosticsCollector(opts?: DiagnosticsCollectorOptions): DiagnosticsCollector {
  if (typeof window === 'undefined') {
    return {
      snapshot: () => ({ consoleErrors: [], failedRequests: [] }),
      subscribeCriticalError: () => () => {},
      getRawFetch: () => undefined,
      uninstall: () => {},
    };
  }

  if (!singleton) {
    singleton = createSingleton();
  }
  const active = singleton;
  active.refCount += 1;
  let released = false;
  const ownedListeners = new Set<CriticalErrorListener>();

  const subscribeCriticalError = (listener: CriticalErrorListener): (() => void) => {
    if (released) return () => {};
    ownedListeners.add(listener);
    active.criticalListeners.add(listener);
    return () => {
      ownedListeners.delete(listener);
      active.criticalListeners.delete(listener);
    };
  };

  if (opts?.onCriticalError) {
    subscribeCriticalError(opts.onCriticalError);
  }

  return {
    snapshot(): FeedbackDiagnostics {
      return {
        consoleErrors: [...active.consoleErrors],
        failedRequests: [...active.failedRequests],
      };
    },
    subscribeCriticalError,
    getRawFetch(): typeof window.fetch | undefined {
      return active.origFetch ?? (typeof window.fetch === 'function' ? window.fetch : undefined);
    },
    uninstall(): void {
      if (released) return;
      released = true;
      for (const listener of ownedListeners) {
        active.criticalListeners.delete(listener);
      }
      ownedListeners.clear();
      active.refCount -= 1;
      if (active.refCount <= 0 && singleton === active) {
        teardownSingleton(active);
      }
    },
  };
}
