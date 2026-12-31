import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import {
  generateReporterToken,
  isValidReporterToken,
  signedReporterKey,
  verifyReporterAssertion,
  verifyServerErrorAuth,
} from '../../core/src/reporter-auth';
import { BoundaryValidationError, isImageAssetExt, parseAppId } from '../../core/src/validation';
import type { AppRecord, InboxStore, StoredAssetBinary } from './db';

export const MAX_FEEDBACK_BODY_BYTES = 6 * 1024 * 1024;
export const MAX_ASSET_UPLOAD_BYTES = 6 * 1024 * 1024;
export const MAX_ADMIN_BODY_BYTES = 256 * 1024;
export const MAX_ERROR_BODY_BYTES = 32 * 1024;
const LOCALHOST_WILDCARD_RE = /^(https?):\/\/(localhost|127\.0\.0\.1|\[::1\]):\*$/;
const LOOPBACK_PEER_RE = /^(::1|(::ffff:)?127\.\d+\.\d+\.\d+)$/;
const REQUEST_ID_RE = /^[a-zA-Z0-9._:-]{1,120}$/;
const requestIdMap = new WeakMap<Request, string>();

export function assignRequestId(c: Context): string {
  const existing = requestIdMap.get(c.req.raw);
  if (existing) return existing;
  const incoming = c.req.header('x-request-id')?.trim();
  const reqId = incoming && REQUEST_ID_RE.test(incoming)
    ? incoming
    : `req_${randomBytes(6).toString('hex')}`;
  requestIdMap.set(c.req.raw, reqId);
  return reqId;
}

export function getRequestId(c: Context): string {
  return requestIdMap.get(c.req.raw) ?? assignRequestId(c);
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function safeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

export function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.origin !== trimmed) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isValidOriginPattern(raw: string): boolean {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  if (LOCALHOST_WILDCARD_RE.test(trimmed)) return true;
  return normalizeOrigin(trimmed) !== null;
}

export function isOriginAllowed(origin: string, allowedOrigins: readonly string[]): boolean {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  const parsed = new URL(normalized);

  for (const rawPattern of allowedOrigins) {
    const pattern = rawPattern.trim().replace(/\/+$/, '');
    if (pattern === '*') return true;
    if (pattern === normalized) return true;
    const wildcard = LOCALHOST_WILDCARD_RE.exec(pattern);
    if (wildcard && parsed.protocol === `${wildcard[1]}:` && parsed.hostname === wildcard[2]) {
      return true;
    }
  }
  return false;
}

export function parseAllowedOrigins(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 32) {
    throw new BoundaryValidationError('invalid_allowed_origins', 'allowedOrigins must be an array of origin strings');
  }
  const origins: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !isValidOriginPattern(item)) {
      throw new BoundaryValidationError('invalid_allowed_origins', `Invalid origin pattern: ${String(item)}`);
    }
    origins.push(item.trim().replace(/\/+$/, ''));
  }
  return origins;
}

export function parseOptionalNullableString(raw: unknown, field: string, maxLen: number): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new BoundaryValidationError(`invalid_${field}`, `${field} must be a string or null`);
  }
  return raw.trim().slice(0, maxLen);
}

/**
 * Clients can send any forwarding header, so only a proxy on this host is believed,
 * and only for the last X-Forwarded-For entry, which is the one the proxy added.
 * In a container that proxy has another address, so the operator says that nothing else can connect.
 */
export function extractClientIp(c: Context): string {
  const server = c.env as { requestIP?: (request: Request) => { address: string } | null } | undefined;
  const peer = server?.requestIP?.(c.req.raw)?.address;
  if (!peer) return 'local';
  if (!LOOPBACK_PEER_RE.test(peer) && process.env.SHIPBOX_TRUST_PROXY !== '1') return peer;
  return c.req.header('x-forwarded-for')?.split(',').pop()?.trim() || peer;
}

export function isPublicCorsPath(pathname: string): boolean {
  return pathname === '/v1/feedback'
    || pathname === '/v1/errors'
    || pathname === '/v1/assets'
    || pathname === '/v1/me/feedback'
    || pathname.startsWith('/v1/me/');
}

function isOriginAllowedForRequest(origin: string, store: InboxStore, rawAppId?: unknown): boolean {
  const appIdStr = typeof rawAppId === 'string' ? rawAppId.trim() : '';
  let candidates: readonly AppRecord[];
  if (appIdStr) {
    try {
      const found = store.getApp(parseAppId(appIdStr));
      candidates = found ? [found] : [];
    } catch {
      return false;
    }
  } else {
    candidates = store.listApps();
  }
  return candidates.some((registered) => isOriginAllowed(origin, registered.allowedOrigins));
}

export function applyPublicCors(c: Context, origin: string): void {
  c.header('Access-Control-Allow-Origin', origin);
  c.header('Vary', 'Origin');
  c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  c.header('Access-Control-Allow-Headers', 'Content-Type, X-Shipbox-Key, X-Shipbox-Assertion, X-Shipbox-Reporter-Token');
  c.header('Access-Control-Expose-Headers', 'X-Request-Id');
}

export function applyPublicCorsIfAllowed(c: Context, store: InboxStore, rawAppId?: unknown): boolean {
  const origin = c.req.header('origin')?.trim();
  if (!origin) return false;
  if (!isOriginAllowedForRequest(origin, store, rawAppId ?? c.req.query('appId'))) return false;
  applyPublicCors(c, origin);
  return true;
}

export function handlePublicPreflight(c: Context, store: InboxStore): Response {
  const origin = c.req.header('origin')?.trim();
  if (!origin) {
    c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type, X-Shipbox-Key, X-Shipbox-Assertion, X-Shipbox-Reporter-Token');
    return c.body(null, 204);
  }
  const appIdParam = c.req.query('appId')?.trim();
  if (appIdParam) parseAppId(appIdParam);
  if (!isOriginAllowedForRequest(origin, store, appIdParam)) {
    return c.json({ ok: false, code: 'origin_not_allowed', error: 'Origin is not allowed' }, 403);
  }

  applyPublicCors(c, origin);
  c.header('Access-Control-Max-Age', '600');
  return c.body(null, 204);
}

export async function readBoundedBody(c: Context, maxBytes: number): Promise<Uint8Array> {
  const body = c.req.raw.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new BoundaryValidationError('payload_too_large', 'Request body exceeds maximum allowed size', 413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function parseJsonObjectWithRaw(
  c: Context,
  maxBytes: number,
): Promise<{ readonly body: Record<string, unknown>; readonly rawBytes: Uint8Array }> {
  const contentLength = c.req.header('content-length');
  if (contentLength !== undefined) {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new BoundaryValidationError('payload_too_large', 'Request body exceeds maximum allowed size', 413);
    }
  }
  const rawBytes = await readBoundedBody(c, maxBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    throw new BoundaryValidationError('invalid_json', 'Request body must be valid JSON');
  }
  if (!isRecord(parsed)) {
    throw new BoundaryValidationError('invalid_body', 'Request body must be a JSON object');
  }
  return { body: parsed, rawBytes };
}

export async function parseJsonObject(c: Context, maxBytes: number): Promise<Record<string, unknown>> {
  return (await parseJsonObjectWithRaw(c, maxBytes)).body;
}

export async function parseBeaconOrJsonWithRaw(
  c: Context,
  maxBytes: number,
): Promise<{ readonly body: Record<string, unknown>; readonly rawBytes: Uint8Array }> {
  const rawCt = c.req.header('content-type')?.trim() ?? '';
  if (rawCt) {
    const mediaType = rawCt.split(';')[0]?.trim().toLowerCase() ?? '';
    const allowed =
      mediaType === 'application/json'
      || mediaType === 'text/plain'
      || mediaType.endsWith('+json');
    if (!allowed) {
      throw new BoundaryValidationError(
        'unsupported_media_type',
        'Content-Type must be application/json or text/plain',
        415,
      );
    }
  }
  return parseJsonObjectWithRaw(c, maxBytes);
}

export async function parseBeaconOrJsonObject(c: Context, maxBytes: number): Promise<Record<string, unknown>> {
  return (await parseBeaconOrJsonWithRaw(c, maxBytes)).body;
}

export function verifyServerErrorRequest(
  c: Context,
  store: InboxStore,
  rawAppId: unknown,
  rawBytes: Uint8Array,
): { readonly app?: AppRecord; readonly error?: Response } {
  const appId = parseAppId(rawAppId);
  const registered = store.getApp(appId);
  if (!registered || !registered.reporterSecret) {
    return { error: c.json({ ok: false, code: 'unauthorized', error: 'Invalid appId or server signature' }, 401) };
  }
  const authHeader = c.req.header('x-shipbox-server-auth')?.trim() ?? '';
  if (!verifyServerErrorAuth(authHeader, registered.reporterSecret, registered.appId, rawBytes)) {
    return { error: c.json({ ok: false, code: 'unauthorized', error: 'Invalid or expired server error signature' }, 401) };
  }
  return { app: registered };
}

export interface VerifiedAppAccess {
  readonly app: AppRecord;
}

export function verifyAppAndOrigin(
  c: Context,
  store: InboxStore,
  rawAppId: unknown,
  bodyIngestKey?: unknown,
): { readonly app?: AppRecord; readonly error?: Response } {
  const appId = parseAppId(rawAppId);
  const registered = store.getApp(appId);
  if (!registered) {
    return { error: c.json({ ok: false, code: 'unauthorized', error: 'Invalid appId or ingest key' }, 401) };
  }

  const origin = c.req.header('origin')?.trim();
  if (origin) {
    if (!isOriginAllowed(origin, registered.allowedOrigins)) {
      return { error: c.json({ ok: false, code: 'origin_not_allowed', error: 'Origin is not allowed for this app' }, 403) };
    }
    applyPublicCors(c, origin);
  } else if (!registered.allowedOrigins.includes('*')) {
    let allowedSameOriginGet = false;
    if (c.req.method === 'GET') {
      const referer = c.req.header('referer')?.trim();
      if (referer) {
        try {
          const refOrigin = new URL(referer).origin;
          if (isOriginAllowed(refOrigin, registered.allowedOrigins)) {
            allowedSameOriginGet = true;
          }
        } catch {
        }
      } else if (c.req.header('sec-fetch-site')?.trim().toLowerCase() === 'same-origin') {
        allowedSameOriginGet = true;
      }
    }
    if (!allowedSameOriginGet) {
      return { error: c.json({ ok: false, code: 'origin_not_allowed', error: 'Origin header is required for this app' }, 403) };
    }
  }

  const headerKey = c.req.header('x-shipbox-key')?.trim() ?? '';
  const bodyKey = typeof bodyIngestKey === 'string' ? bodyIngestKey.trim() : '';
  const suppliedKey = headerKey || bodyKey;
  if (!safeEqual(suppliedKey, registered.ingestKey)) {
    return { error: c.json({ ok: false, code: 'unauthorized', error: 'Invalid ingest key' }, 401) };
  }
  return { app: registered };
}

export interface ResolvedReporter {
  readonly reporterKey: string | null;
  readonly reporterName?: string;
  readonly viewScope: 'self' | 'group' | 'shop' | 'all';
  readonly allowedShops?: readonly string[];
  /** Groups the reporter belongs to, from a signed assertion; undefined when the host did not say. */
  readonly memberOf?: readonly string[];
  readonly issuedToken?: string;
  readonly tier: 'assertion' | 'token' | 'none';
}

export function resolveReporterIdentity(
  c: Context,
  app: AppRecord,
  options: { readonly issueTokenIfMissing?: boolean } = {},
): ResolvedReporter {
  const assertion = c.req.header('x-shipbox-assertion')?.trim() ?? '';
  if (assertion) {
    const verified = verifyReporterAssertion(assertion, app.reporterSecret, app.appId);
    if (!verified) {
      throw new BoundaryValidationError('invalid_reporter_assertion', 'Reporter assertion is invalid or expired', 401);
    }
    const isScopedGroup = verified.viewScope === 'group' || verified.viewScope === 'shop';
    const rawAllowed = verified.groups ?? verified.shops;
    const allowedShops = isScopedGroup && rawAllowed?.length
      ? rawAllowed.map(s => s.trim().toLowerCase()).filter(Boolean)
      : undefined;
    const viewScope = verified.viewScope === 'all'
      ? 'all'
      : isScopedGroup && allowedShops?.length
        ? verified.viewScope!
        : 'self';
    return {
      reporterKey: signedReporterKey(app.appId, verified.sub),
      reporterName: verified.name || verified.sub,
      viewScope,
      ...(allowedShops?.length ? { allowedShops } : {}),
      ...(verified.memberOf ? { memberOf: verified.memberOf } : {}),
      tier: 'assertion',
    };
  }

  if (app.requireAssertion) {
    throw new BoundaryValidationError(
      'reporter_assertion_required',
      'Signed reporter assertion is required for this app',
      401,
    );
  }

  const token = c.req.header('x-shipbox-reporter-token')?.trim() ?? '';
  if (token) {
    if (!isValidReporterToken(token)) {
      throw new BoundaryValidationError('invalid_reporter_token', 'Reporter token format is invalid', 401);
    }
    return {
      reporterKey: `tok:${sha256Hex(token)}`,
      viewScope: 'self',
      tier: 'token',
    };
  }

  if (options.issueTokenIfMissing) {
    const issued = generateReporterToken();
    return {
      reporterKey: `tok:${sha256Hex(issued)}`,
      viewScope: 'self',
      issuedToken: issued,
      tier: 'token',
    };
  }

  return { reporterKey: null, viewScope: 'self', tier: 'none' };
}

export function buildAssetDownloadResponse(asset: StoredAssetBinary): Response {
  const isImage = isImageAssetExt(asset.summary.ext);
  const encodedName = encodeURIComponent(asset.summary.originalName);
  const headers: Record<string, string> = {
    'Content-Type': asset.summary.mime,
    'Cache-Control': 'private, no-store',
    Vary: 'Origin, X-Shipbox-Assertion, X-Shipbox-Reporter-Token',
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': isImage
      ? `inline; filename*=UTF-8''${encodedName}`
      : `attachment; filename*=UTF-8''${encodedName}`,
  };
  if (!isImage) {
    headers['Content-Security-Policy'] = 'sandbox';
  }
  return new Response(new Uint8Array(asset.bytes), { status: 200, headers });
}
