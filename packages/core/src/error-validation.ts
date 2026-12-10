import { BoundaryValidationError, parseAppId } from './boundary-error';
import {
  ERROR_GROUP_STATUSES,
  ERROR_KINDS,
  ERROR_SOURCES,
  type ErrorGroupStatus,
  type ErrorKind,
  type ErrorSource,
  type ParsedErrorEvent,
} from './error-types';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15]! >>> 7) | (w[i - 15]! << 25))
        ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14))
        ^ (w[i - 15]! >>> 3);
      const s1 = ((w[i - 2]! >>> 17) | (w[i - 2]! << 15))
        ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13))
        ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => (n >>> 0).toString(16).padStart(8, '0'))
    .join('');
}

const URL_QUERY_RE = /(https?:\/\/[^\s?#"'`<>)\]]+|(?<=^|[\s("'`])\/[^\s?#"'`<>)\]]+)\?([^\s#"'`<>)\]]*)/g;
const SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;
const TRAILING_LINE_COL_RE = /(:\d+(?::\d+)?)$/;
const BEARER_RE = /\bBearer\s+[^\s"',;)}\]]+/gi;
const CN_ID_CARD_RE = /(?<![0-9A-Za-z])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9Xx](?![0-9A-Za-z])/g;
const CN_MOBILE_RE = /(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g;

const NOISY_FRAME_RE = /(?:node_modules[\\/]|node:internal|\bbun:|internal\/modules\/|webpack\/bootstrap|\((?:unknown|native)\)\s*$)/i;
const V8_FRAME_RE = /^\s*at\s+(?:async\s+)?(?:(.+?)\s+\((.+?)\)|(.+?))\s*$/;
const FIREFOX_FRAME_RE = /^\s*([^@\s]*)@(.+?:\d+(?::\d+)?)\s*$/;

const UUID_SEG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_SEG_RE = /^\d+$/;
const HEX_SEG_RE = /^[0-9a-f]{8,}$/i;
const ORDER_CODE_SEG_RE = /^[A-Z]{2,5}\d{6,}[A-Z0-9_-]*$/;

const UUID_INLINE_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const MASKED_PHONE_RE = /\b1[3-9]\d\*{4}\d{4}\b/g;
const QUOTED_ORDER_ID_RE = /(['"`])[A-Z]{2,5}[-_]?\d{4,}[A-Z0-9_-]*\1/g;
const ORDER_CODE_INLINE_RE = /\b[A-Z]{2,5}\d{6,}[A-Z0-9_-]*\b/g;
const LONG_HEX_INLINE_RE = /\b(?:0x)?[0-9a-f]{8,}\b/gi;
const NUMBER_INLINE_RE = /(?<![a-zA-Z_])\d+(?:\.\d+)?/g;

function redactSensitiveLine(raw: string): string {
  const withoutQuery = raw.replace(URL_QUERY_RE, (_full, base: string, query: string) => {
    if (SCRIPT_EXT_RE.test(base)) {
      const lineCol = TRAILING_LINE_COL_RE.exec(query);
      if (lineCol) return `${base}${lineCol[1]}`;
    }
    return base;
  });
  return withoutQuery
    .replace(BEARER_RE, 'Bearer <redacted>')
    .replace(CN_ID_CARD_RE, '<id_masked>')
    .replace(CN_MOBILE_RE, '$1****$2');
}

export function redactErrorText(raw: string, maxLen: number): string {
  if (!raw || maxLen <= 0) return '';
  return redactSensitiveLine(raw).replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function isStackFrameLine(line: string): boolean {
  return V8_FRAME_RE.test(line) || FIREFOX_FRAME_RE.test(line);
}

export function sanitizeErrorStack(raw: string, maxLen = 2048): string {
  if (!raw || maxLen <= 0) return '';
  const rawLines = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => redactSensitiveLine(line).trimEnd())
    .filter((line) => line.trim().length > 0);

  if (rawLines.length === 0) return '';

  const firstIsFrame = isStackFrameLine(rawLines[0]!);
  const headerLine = firstIsFrame ? null : rawLines[0]!;
  const frameLines = firstIsFrame ? rawLines : rawLines.slice(1);
  const appFrames = frameLines.filter((line) => !NOISY_FRAME_RE.test(line));

  const selected =
    appFrames.length > 0
      ? [...(headerLine ? [headerLine] : []), ...appFrames.slice(0, 24)]
      : rawLines.slice(0, 12);

  return selected.join('\n').slice(0, maxLen);
}

export function normalizeErrorRoute(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '/';

  let pathname = trimmed;
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      pathname = pathname.replace(/^https?:\/\/[^/?#]*/i, '');
    }
  }
  pathname = (pathname.split(/[?#]/, 1)[0] ?? '').replace(/\/{2,}/g, '/');
  if (!pathname) return '/';
  if (!pathname.startsWith('/')) pathname = `/${pathname}`;
  if (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1);
  }

  const segments = pathname.split('/').map((seg) => {
    if (!seg) return '';
    if (
      UUID_SEG_RE.test(seg)
      || NUMERIC_SEG_RE.test(seg)
      || ORDER_CODE_SEG_RE.test(seg)
      || HEX_SEG_RE.test(seg)
    ) {
      return ':id';
    }
    return seg;
  });

  const normalized = segments.join('/') || '/';
  return normalized.slice(0, 200);
}

export function normalizeMessageTemplate(raw: string): string {
  const redacted = redactErrorText(raw, 1000);
  if (!redacted) return '';
  return redacted
    .replace(UUID_INLINE_RE, '<uuid>')
    .replace(MASKED_PHONE_RE, '<id>')
    .replace(QUOTED_ORDER_ID_RE, '<id>')
    .replace(ORDER_CODE_INLINE_RE, '<id>')
    .replace(LONG_HEX_INLINE_RE, '<id>')
    .replace(NUMBER_INLINE_RE, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function normalizeFrameLocation(rawLoc: string): string {
  let loc = rawLoc.trim();
  if (/^https?:\/\//i.test(loc)) {
    loc = loc.replace(/^https?:\/\/[^/]+/i, '');
  } else if (/^file:\/\//i.test(loc)) {
    loc = loc.replace(/^file:\/\//i, '');
  }
  return loc;
}

export function extractTopFrame(stack: string | null): string | null {
  if (!stack || !stack.trim()) return null;
  const cleaned = sanitizeErrorStack(stack, 2048);
  for (const line of cleaned.split('\n')) {
    const v8 = V8_FRAME_RE.exec(line);
    if (v8) {
      const fn = v8[1]?.trim() ?? '';
      const loc = normalizeFrameLocation(v8[2] ?? v8[3] ?? '');
      if (!loc) continue;
      const frame = fn && fn !== '<anonymous>' && fn !== 'anonymous' ? `${fn} (${loc})` : loc;
      return frame.slice(0, 180);
    }
    const ff = FIREFOX_FRAME_RE.exec(line);
    if (ff) {
      const fn = ff[1]?.trim() ?? '';
      const loc = normalizeFrameLocation(ff[2] ?? '');
      if (!loc) continue;
      const frame = fn ? `${fn} (${loc})` : loc;
      return frame.slice(0, 180);
    }
  }
  return null;
}

export interface ErrorFingerprintParts {
  readonly appId: string;
  readonly source: ErrorSource;
  readonly kind: ErrorKind;
  readonly normalizedRoute: string;
  readonly errorName: string;
  readonly topFrame?: string | null;
  readonly messageTemplate: string;
}

export function computeErrorFingerprint(parts: ErrorFingerprintParts): string {
  const payload = [
    parts.appId,
    parts.source,
    parts.kind,
    parts.normalizedRoute,
    parts.errorName,
    parts.topFrame ?? '',
    parts.messageTemplate,
  ].join('|');
  return sha256Hex(payload).slice(0, 16);
}

export function parseErrorSource(raw: unknown): ErrorSource {
  if (typeof raw === 'string' && (ERROR_SOURCES as readonly string[]).includes(raw)) {
    return raw as ErrorSource;
  }
  throw new BoundaryValidationError(
    'invalid_error_source',
    `source must be one of ${ERROR_SOURCES.join(', ')}`,
  );
}

export function parseErrorKind(raw: unknown): ErrorKind {
  if (typeof raw === 'string' && (ERROR_KINDS as readonly string[]).includes(raw)) {
    return raw as ErrorKind;
  }
  throw new BoundaryValidationError(
    'invalid_error_kind',
    `kind must be one of ${ERROR_KINDS.join(', ')}`,
  );
}

export function parseErrorGroupStatus(raw: unknown): ErrorGroupStatus {
  if (typeof raw === 'string' && (ERROR_GROUP_STATUSES as readonly string[]).includes(raw)) {
    return raw as ErrorGroupStatus;
  }
  throw new BoundaryValidationError(
    'invalid_status',
    `status must be one of ${ERROR_GROUP_STATUSES.join(', ')}`,
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseOptionalStringField(
  raw: unknown,
  field: string,
  maxLen: number,
): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new BoundaryValidationError(`invalid_${field}`, `${field} must be a string`);
  }
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen);
  return clean || null;
}

function parseOptionalHttpStatus(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 599) {
    throw new BoundaryValidationError('invalid_http_status', 'status must be an integer between 0 and 599');
  }
  return raw;
}

function parseTimestampIso(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '') {
    return new Date().toISOString();
  }
  if (typeof raw !== 'string') {
    throw new BoundaryValidationError('invalid_ts', 'ts must be a valid ISO timestamp string');
  }
  const parsedMs = Date.parse(raw.trim());
  if (!Number.isFinite(parsedMs)) {
    throw new BoundaryValidationError('invalid_ts', 'ts must be a valid ISO timestamp string');
  }
  return new Date(parsedMs).toISOString();
}

export function parseErrorEventIngest(raw: unknown): ParsedErrorEvent {
  if (!isRecord(raw)) {
    throw new BoundaryValidationError('invalid_body', 'request body must be a JSON object');
  }
  const appId = parseAppId(raw.appId);
  const source = parseErrorSource(raw.source);
  const kind = parseErrorKind(raw.kind);
  const release = parseOptionalStringField(raw.release, 'release', 80) ?? 'unknown';
  const requestId = parseOptionalStringField(raw.requestId, 'request_id', 120);

  if (typeof raw.route !== 'string' || !raw.route.trim()) {
    throw new BoundaryValidationError('invalid_route', 'route must be a non-empty string');
  }
  const route = normalizeErrorRoute(raw.route);

  const rawMethod = parseOptionalStringField(raw.method, 'method', 12);
  const method = rawMethod ? rawMethod.toUpperCase() : null;
  const status = parseOptionalHttpStatus(raw.status);

  if (typeof raw.errorName !== 'string') {
    throw new BoundaryValidationError('invalid_error_name', 'errorName must be a non-empty string');
  }
  const errorName = raw.errorName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
  if (!errorName) {
    throw new BoundaryValidationError('invalid_error_name', 'errorName must be a non-empty string');
  }

  if (typeof raw.message !== 'string') {
    throw new BoundaryValidationError('empty_error_message', 'message must be a non-empty string');
  }
  const rawMessage = raw.message.trim();
  const message = redactErrorText(rawMessage, 500);
  if (!message) {
    throw new BoundaryValidationError('empty_error_message', 'message must be a non-empty string');
  }

  let stack: string | null = null;
  if (raw.stack !== undefined && raw.stack !== null) {
    if (typeof raw.stack !== 'string') {
      throw new BoundaryValidationError('invalid_stack', 'stack must be a string');
    }
    stack = sanitizeErrorStack(raw.stack, 2048) || null;
  }

  let topFrame: string | null = null;
  if (raw.topFrame !== undefined && raw.topFrame !== null) {
    if (typeof raw.topFrame !== 'string') {
      throw new BoundaryValidationError('invalid_top_frame', 'topFrame must be a string');
    }
    const cleanTop = redactErrorText(raw.topFrame, 180);
    topFrame = cleanTop || null;
  }
  if (!topFrame) {
    topFrame = extractTopFrame(stack);
  }

  const sessionHash = parseOptionalStringField(raw.sessionHash, 'session_hash', 80);
  const actorRole = parseOptionalStringField(raw.actorRole, 'actor_role', 64);
  const ts = parseTimestampIso(raw.ts);
  const messageTemplate = normalizeMessageTemplate(rawMessage);
  const fingerprint = computeErrorFingerprint({
    appId,
    source,
    kind,
    normalizedRoute: route,
    errorName,
    topFrame,
    messageTemplate,
  });

  return {
    appId,
    source,
    kind,
    release,
    requestId,
    route,
    method,
    status,
    errorName,
    message,
    messageTemplate,
    topFrame,
    stack,
    sessionHash,
    actorRole,
    ts,
    fingerprint,
  };
}
