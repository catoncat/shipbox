import { type CriticalErrorEvent, getOriginalFetch } from './diagnostics.ts';

export interface FrontendErrorMeta {
  readonly kind?: 'render_crash' | 'unhandled_error';
  readonly route?: string;
}

export type SlowMetric = 'longtask' | 'slow_capture';
export type CaptureFailureMetricReason = 'timeout' | 'error' | 'empty';

export interface ErrorBeaconOptions {
  readonly endpoint: string;
  readonly appId: string;
  readonly ingestKey: string;
  readonly release?: string;
  readonly getActorRole?: () => string | undefined;
  readonly enabled?: boolean;
  readonly getFetch?: () => typeof window.fetch | undefined;
  readonly now?: () => number;
}

export interface ErrorBeacon {
  reportEvent(event: CriticalErrorEvent): boolean;
  reportManualError(err: unknown, meta?: FrontendErrorMeta): boolean;
  /** RUM: errorName = metric ('longtask' | 'slow_capture'); throttled per route + metric + bucket. */
  reportSlowInteraction(metric: SlowMetric, message: string, bucket: string): boolean;
  /** High-signal error emitted whenever viewport screenshot capture falls back to null. */
  reportCaptureFailure(reason: CaptureFailureMetricReason, durationMs: number, detail?: string): boolean;
}

interface BeaconInput {
  readonly kind: 'unhandled_error' | 'unhandled_rejection' | 'http_5xx' | 'render_crash' | 'slow_interaction';
  readonly dedupeKey?: string;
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

const SESSION_HASH_KEY = 'shipbox_err_sid_v1';
const SESSION_HASH_RE = /^[0-9a-f]{16}$/i;
const THROTTLE_WINDOW_MS = 5 * 60 * 1000;
const MAX_THROTTLE_ENTRIES = 100;
const SELF_ENDPOINT_SUFFIXES = ['/v1/errors', '/v1/feedback', '/v1/assets'] as const;

const EXTENSION_URL_RE = /\b(?:chrome|moz|safari|safari-web)-extension:\/\//i;
const OPAQUE_SCRIPT_ERROR_RE = /^script error\.?$/i;
const URL_QUERY_RE = /(https?:\/\/[^\s?#"'`<>)\]]+|(?<=^|[\s("'`])\/[^\s?#"'`<>)\]]+)\?([^\s#"'`<>)\]]*)/g;
const SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;
const TRAILING_LINE_COL_RE = /(:\d+(?::\d+)?)$/;
const BEARER_RE = /\bBearer\s+[^\s"',;)}\]]+/gi;
const JWT_RE = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g;
const API_KEY_RE = /(?<![A-Za-z0-9_-])(?:sk-|ghp_|gho_|AIza)[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/g;
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9_%+-](?:[A-Za-z0-9._%+-]*[A-Za-z0-9_%+-])?@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g;
const CN_ID_CARD_RE = /(?<![0-9A-Za-z])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx](?![0-9A-Za-z])/g;
const CN_MOBILE_RE = /(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g;

function redactLine(raw: string): string {
  const withoutQuery = raw.replace(URL_QUERY_RE, (_full, base: string, query: string) => {
    if (SCRIPT_EXT_RE.test(base)) {
      const lineCol = TRAILING_LINE_COL_RE.exec(query);
      if (lineCol) return `${base}${lineCol[1]}`;
    }
    return base;
  });
  return withoutQuery
    .replace(BEARER_RE, 'Bearer <redacted>')
    .replace(JWT_RE, '<jwt_redacted>')
    .replace(API_KEY_RE, '<token_redacted>')
    .replace(EMAIL_RE, (match, offset: number, full: string) => {
      if (SCRIPT_EXT_RE.test(match) && /^:\d+/.test(full.slice(offset + match.length))) {
        return match;
      }
      return '<email_masked>';
    })
    .replace(CN_ID_CARD_RE, '<id_masked>')
    .replace(CN_MOBILE_RE, '$1****$2');
}

function sanitizeMessage(raw: string): string {
  return redactLine(raw).replace(/\s+/g, ' ').trim().slice(0, 500);
}

function sanitizeStack(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const lines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => redactLine(line).trimEnd())
    .filter((line) => line.trim().length > 0)
    .slice(0, 24);
  if (lines.length === 0) return undefined;
  return lines.join('\n').slice(0, 2048);
}

function sanitizeRoute(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '/';
  let pathname = trimmed;
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      pathname = pathname.replace(/^https?:\/\/[^/?#]*/i, '');
    }
  }
  pathname = (pathname.split(/[?#]/, 1)[0] ?? '').trim();
  if (!pathname) return '/';
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  return pathname.slice(0, 200);
}

function randomHex16(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  let out = '';
  while (out.length < 16) {
    out += Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  }
  return out.slice(0, 16);
}

function currentPathname(): string {
  try {
    return typeof window !== 'undefined' && window.location?.pathname ? window.location.pathname : '/';
  } catch {
    return '/';
  }
}

function matchesPrefixPath(candidate: string, prefix: string): boolean {
  return candidate === prefix || candidate.startsWith(`${prefix}/`);
}

function resolveEndpointParts(baseUrl: string): { resolvedBaseUrl: string; basePath: string } {
  try {
    const fallbackOrigin = typeof window !== 'undefined' && window.location?.href ? window.location.href : 'http://localhost';
    const parsed = new URL(baseUrl, fallbackOrigin);
    const basePath = parsed.pathname.replace(/\/+$/, '');
    return { resolvedBaseUrl: `${parsed.origin}${basePath}`, basePath };
  } catch {
    const clean = baseUrl.replace(/\/+$/, '');
    return { resolvedBaseUrl: clean, basePath: '' };
  }
}

export function createErrorBeacon(opts: ErrorBeaconOptions): ErrorBeacon {
  const enabled = opts.enabled !== false;
  const baseUrl = opts.endpoint.trim().replace(/\/+$/, '').replace(/\/v1\/feedback$/, '');
  const targetUrl = `${baseUrl}/v1/errors`;
  const { resolvedBaseUrl, basePath } = resolveEndpointParts(baseUrl);
  const release = opts.release?.trim().slice(0, 80) || 'unknown';
  const getNow = opts.now ?? (() => Date.now());
  const throttleMap = new Map<string, number>();
  let memSessionHash: string | null = null;

  function getSessionHash(): string {
    try {
      const storage = typeof window !== 'undefined' ? window.sessionStorage : undefined;
      const stored = storage?.getItem(SESSION_HASH_KEY)?.trim();
      if (stored && SESSION_HASH_RE.test(stored)) {
        memSessionHash = stored;
        return stored;
      }
    } catch {
    }
    if (!memSessionHash) {
      memSessionHash = randomHex16();
    }
    try {
      const storage = typeof window !== 'undefined' ? window.sessionStorage : undefined;
      storage?.setItem(SESSION_HASH_KEY, memSessionHash);
    } catch {
    }
    return memSessionHash;
  }

  function isSelfEndpointTarget(candidate: string | undefined, includeSelfMe: boolean): boolean {
    if (!candidate) return false;
    const clean = candidate.trim().split(/[?#]/, 1)[0]?.replace(/\/+$/, '') ?? '';
    if (!clean) return false;
    const suffixes: readonly string[] = includeSelfMe
      ? [...SELF_ENDPOINT_SUFFIXES, '/v1/me']
      : SELF_ENDPOINT_SUFFIXES;
    if (/^https?:\/\//i.test(clean)) {
      return suffixes.some((suffix) => matchesPrefixPath(clean, `${resolvedBaseUrl}${suffix}`));
    }
    if (clean.startsWith('/')) {
      return SELF_ENDPOINT_SUFFIXES.some((suffix) => matchesPrefixPath(clean, `${basePath}${suffix}`));
    }
    return false;
  }

  function shouldDrop(input: BeaconInput): boolean {
    if (
      (input.filename && EXTENSION_URL_RE.test(input.filename))
      || (input.stack && EXTENSION_URL_RE.test(input.stack))
      || EXTENSION_URL_RE.test(input.message)
    ) {
      return true;
    }
    const hasStack = Boolean(input.stack && input.stack.trim());
    if (!hasStack && OPAQUE_SCRIPT_ERROR_RE.test(input.message.trim())) {
      return true;
    }
    if (input.requestUrl) {
      return isSelfEndpointTarget(input.requestUrl, true);
    }
    return isSelfEndpointTarget(input.route, false);
  }

  function allowByThrottle(key: string, nowMs: number): boolean {
    const prev = throttleMap.get(key);
    if (prev !== undefined && nowMs - prev < THROTTLE_WINDOW_MS) {
      return false;
    }
    throttleMap.delete(key);
    throttleMap.set(key, nowMs);
    if (throttleMap.size > MAX_THROTTLE_ENTRIES) {
      for (const [k, ts] of throttleMap) {
        if (nowMs - ts >= THROTTLE_WINDOW_MS) throttleMap.delete(k);
        if (throttleMap.size <= MAX_THROTTLE_ENTRIES) break;
      }
      while (throttleMap.size > MAX_THROTTLE_ENTRIES) {
        const oldest = throttleMap.keys().next().value;
        if (oldest === undefined) break;
        throttleMap.delete(oldest);
      }
    }
    return true;
  }

  function dispatch(input: BeaconInput): boolean {
    if (!enabled || !baseUrl || !opts.appId || !opts.ingestKey) return false;
    if (shouldDrop(input)) return false;

    const route = sanitizeRoute(input.route);
    const errorName = input.errorName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80) || 'Error';
    const message = sanitizeMessage(input.message);
    if (!message) return false;
    const stack = sanitizeStack(input.stack);

    const nowMs = getNow();
    const dedupeKey = `${input.kind}|${route}|${errorName}|${input.dedupeKey ?? message.slice(0, 120)}`;
    if (!allowByThrottle(dedupeKey, nowMs)) return false;

    let actorRole: string | undefined;
    try {
      const rawRole = opts.getActorRole?.()?.trim();
      if (rawRole) actorRole = rawRole.slice(0, 64);
    } catch {
    }

    const requestId = input.requestId?.trim().slice(0, 120) || undefined;
    const method = input.method?.trim().toUpperCase().slice(0, 12) || undefined;
    const payload = {
      appId: opts.appId,
      ingestKey: opts.ingestKey,
      source: 'frontend' as const,
      kind: input.kind,
      release,
      ...(requestId ? { requestId } : {}),
      route,
      ...(method ? { method } : {}),
      ...(typeof input.status === 'number' ? { status: input.status } : {}),
      errorName,
      message,
      ...(stack ? { stack } : {}),
      sessionHash: getSessionHash(),
      ...(actorRole ? { actorRole } : {}),
      ts: new Date(nowMs).toISOString(),
    };

    const jsonString = JSON.stringify(payload);
    let sent = false;
    const nav = typeof navigator !== 'undefined' ? navigator : undefined;
    if (nav && typeof nav.sendBeacon === 'function') {
      try {
        sent = nav.sendBeacon(targetUrl, jsonString);
      } catch {
        sent = false;
      }
    }
    if (!sent) {
      const fetchFn = opts.getFetch?.() ?? getOriginalFetch();
      if (typeof fetchFn === 'function') {
        try {
          const pending = fetchFn.call(typeof window !== 'undefined' ? window : globalThis, targetUrl, {
            method: 'POST',
            keepalive: true,
            headers: { 'content-type': 'text/plain;charset=UTF-8' },
            body: jsonString,
          });
          if (pending && typeof pending.catch === 'function') {
            pending.catch(() => {});
          }
          sent = true;
        } catch {
          sent = false;
        }
      }
    }
    return sent;
  }

  return {
    reportEvent(event: CriticalErrorEvent): boolean {
      return dispatch(event);
    },
    reportSlowInteraction(metric: SlowMetric, message: string, bucket: string): boolean {
      return dispatch({
        kind: 'slow_interaction',
        errorName: metric,
        message,
        route: currentPathname(),
        dedupeKey: bucket,
      });
    },
    reportCaptureFailure(reason: CaptureFailureMetricReason, durationMs: number, detail?: string): boolean {
      let nodes = 0;
      let viewport = '';
      try {
        if (typeof document !== 'undefined' && typeof document.getElementsByTagName === 'function') {
          nodes = document.getElementsByTagName('*').length;
        }
        if (typeof window !== 'undefined' && window.innerWidth > 0 && window.innerHeight > 0) {
          viewport = `, viewport=${Math.round(window.innerWidth)}x${Math.round(window.innerHeight)}`;
        }
      } catch {}
      const suffix = detail?.trim() ? `, detail=${detail.trim().slice(0, 140)}` : '';
      return dispatch({
        kind: 'unhandled_error',
        errorName: reason === 'timeout' ? 'CaptureTimeoutError' : 'CaptureFailedError',
        message: `screenshot capture ${reason}: ${Math.round(durationMs)}ms, nodes=${nodes}${viewport}${suffix}`,
        route: currentPathname(),
        dedupeKey: `capture_${reason}`,
      });
    },
    reportManualError(err: unknown, meta?: FrontendErrorMeta): boolean {
      const kind = meta?.kind === 'unhandled_error' ? 'unhandled_error' : 'render_crash';
      const route = meta?.route?.trim() || currentPathname();
      if (err instanceof Error) {
        return dispatch({
          kind,
          errorName: err.name || 'Error',
          message: err.message || err.name || 'Error',
          stack: err.stack,
          route,
        });
      }
      let message: string;
      if (typeof err === 'string') {
        message = err;
      } else {
        try {
          message = JSON.stringify(err) ?? String(err);
        } catch {
          message = String(err);
        }
      }
      return dispatch({
        kind,
        errorName: 'Error',
        message,
        route,
      });
    },
  };
}
