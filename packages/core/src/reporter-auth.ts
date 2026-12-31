import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { BoundaryValidationError, parseAppId } from './validation';

const ASSERTION_PREFIX = 'sba1';
const RECIPIENT_PREFIX = 'sbi1';
const SERVER_AUTH_PREFIX = 'sbs1';
const SERVER_AUTH_SKEW_SECONDS = 300;
const MAX_ASSERTION_LEN = 2048;
const MAX_SUB_LEN = 128;
const MAX_NAME_LEN = 80;
const MAX_GROUP_LEN = 64;
const MAX_GROUPS_COUNT = 20;
const CLOCK_SKEW_SECONDS = 60;

export type ReporterViewScope = 'self' | 'group' | 'shop' | 'all';

const VALID_VIEW_SCOPES = new Set<string>(['self', 'group', 'shop', 'all']);
const WILDCARD_GROUP_NAMES = new Set<string>(['all', '全部', '全部门店', '*']);

export function normalizeReporterGroups(raw: unknown): string[] {
  const candidates = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : []);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of candidates) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().slice(0, MAX_GROUP_LEN);
    const key = cleaned.toLowerCase();
    if (!cleaned || WILDCARD_GROUP_NAMES.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_GROUPS_COUNT) break;
  }
  return out;
}

/** @deprecated Use normalizeReporterGroups. */
export { normalizeReporterGroups as normalizeReporterShops };

export interface ReporterAssertionPayload {
  readonly appId: string;
  readonly sub: string;
  readonly name?: string;
  readonly viewScope?: ReporterViewScope;
  readonly groups?: readonly string[];
  /** @deprecated Use groups. */
  readonly shops?: readonly string[];
  /**
   * Groups the reporter belongs to (e.g. their home store). Submissions carry these so
   * group-scoped viewers see them. Independent of `viewScope`/`groups`, which describe
   * what this reporter may see. `[]` = belongs to no group (only the reporter and `all` viewers see
   * their submissions). Omitted = legacy behaviour: the submission's `context.group` decides.
   */
  readonly memberOf?: readonly string[];
  readonly exp: number;
}

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(encoded: string): Buffer | null {
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const padLen = (4 - (encoded.length % 4)) % 4;
  const normalized = `${encoded.replace(/-/g, '+').replace(/_/g, '/')}${'='.repeat(padLen)}`;
  try {
    return Buffer.from(normalized, 'base64');
  } catch {
    return null;
  }
}

export function generateReporterSecret(): string {
  return `sbs_${randomBytes(24).toString('hex')}`;
}

export function generateReporterToken(): string {
  return `sbr_${randomBytes(24).toString('hex')}`;
}

export function isValidReporterToken(raw: string): boolean {
  return /^sbr_[a-f0-9]{32,96}$/.test(raw.trim());
}

export function signReporterAssertion(
  secret: string,
  input: {
    readonly appId: string;
    readonly sub: string;
    readonly name?: string;
    readonly viewScope?: ReporterViewScope;
    readonly groups?: readonly string[];
    /** @deprecated Use groups. */
    readonly shops?: readonly string[];
    readonly memberOf?: readonly string[];
    readonly ttlSeconds?: number;
  },
  nowMs = Date.now(),
): string {
  const cleanSecret = secret.trim();
  if (!cleanSecret) {
    throw new BoundaryValidationError('missing_reporter_secret', 'reporterSecret is required to sign assertion');
  }
  const appId = parseAppId(input.appId);
  const sub = input.sub.trim().slice(0, MAX_SUB_LEN);
  if (!sub) {
    throw new BoundaryValidationError('invalid_reporter_sub', 'reporter sub is required');
  }
  const name = input.name?.trim().slice(0, MAX_NAME_LEN) || undefined;
  const isScopedGroup = input.viewScope === 'group' || input.viewScope === 'shop';
  const normalizedGroups = isScopedGroup ? normalizeReporterGroups(input.groups ?? input.shops) : [];
  const viewScope: ReporterViewScope | undefined =
    input.viewScope === 'all'
      ? 'all'
      : isScopedGroup && normalizedGroups.length > 0
        ? input.viewScope
        : undefined;
  const memberOf = input.memberOf === undefined ? undefined : normalizeReporterGroups(input.memberOf);
  const ttl = Math.max(60, Math.min(7 * 86400, Math.trunc(input.ttlSeconds ?? 86400)));
  const exp = Math.floor(nowMs / 1000) + ttl;

  const payload: ReporterAssertionPayload = {
    appId,
    sub,
    ...(name ? { name } : {}),
    ...(viewScope ? { viewScope } : {}),
    ...(viewScope === 'group' ? { groups: normalizedGroups } : {}),
    ...(viewScope === 'shop' ? { shops: normalizedGroups } : {}),
    ...(memberOf ? { memberOf } : {}),
    exp,
  };
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const signingInput = `${ASSERTION_PREFIX}.${payloadB64}`;
  const sig = toBase64Url(createHmac('sha256', cleanSecret).update(signingInput, 'utf8').digest());
  return `${signingInput}.${sig}`;
}

export function signedReporterKey(appId: string, sub: string): string {
  return `sub:${appId}:${sub}`;
}

function readSignedPayload(token: string, secret: string, prefix: string): Record<string, unknown> | null {
  const trimmed = token.trim();
  const cleanSecret = secret.trim();
  if (!trimmed || !cleanSecret || trimmed.length > MAX_ASSERTION_LEN) return null;

  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts[0] !== prefix) return null;
  const payloadB64 = parts[1] ?? '';
  const sigB64 = parts[2] ?? '';
  if (!payloadB64 || !sigB64) return null;

  const signingInput = `${prefix}.${payloadB64}`;
  const expectedSig = createHmac('sha256', cleanSecret).update(signingInput, 'utf8').digest();
  const providedSig = fromBase64Url(sigB64);
  if (!providedSig || providedSig.length !== expectedSig.length) return null;
  if (!timingSafeEqual(providedSig, expectedSig)) return null;

  const payloadBuf = fromBase64Url(payloadB64);
  if (!payloadBuf) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadBuf.toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

/** An address authorizes delivery only. It cannot establish a widget session. */
export function verifyInquiryRecipient(
  token: string,
  secret: string,
  target: { appId: string; sub: string; name: string },
  nowMs = Date.now(),
): boolean {
  const rec = readSignedPayload(token, secret, RECIPIENT_PREFIX);
  const now = Math.floor(nowMs / 1000);
  return !!rec && rec.appId === target.appId && rec.sub === target.sub && rec.name === target.name
    && typeof rec.exp === 'number' && Number.isSafeInteger(rec.exp) && rec.exp > now && rec.exp <= now + 300;
}

export function verifyReporterAssertion(
  token: string,
  secret: string,
  expectedAppId: string,
  nowMs = Date.now(),
): ReporterAssertionPayload | null {
  const rec = readSignedPayload(token, secret, ASSERTION_PREFIX);
  if (!rec) return null;
  const appId = typeof rec.appId === 'string' ? rec.appId.trim().toLowerCase() : '';
  const sub = typeof rec.sub === 'string' ? rec.sub.trim() : '';
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim().slice(0, MAX_NAME_LEN) : undefined;
  const exp = typeof rec.exp === 'number' ? rec.exp : Number.NaN;

  if (!appId || appId !== expectedAppId.toLowerCase()) return null;
  if (!sub || sub.length > MAX_SUB_LEN) return null;
  if (!Number.isFinite(exp)) return null;

  const nowSec = Math.floor(nowMs / 1000);
  if (exp + CLOCK_SKEW_SECONDS < nowSec) return null;

  const rawScope = typeof rec.viewScope === 'string' && VALID_VIEW_SCOPES.has(rec.viewScope)
    ? (rec.viewScope as ReporterViewScope)
    : undefined;
  const isScopedGroup = rawScope === 'group' || rawScope === 'shop';
  const normalizedGroups = isScopedGroup
    ? normalizeReporterGroups(rec.groups ?? rec.group ?? rec.shops ?? rec.shop)
    : [];
  const viewScope: ReporterViewScope | undefined =
    rawScope === 'all'
      ? 'all'
      : isScopedGroup && normalizedGroups.length > 0
        ? rawScope
        : undefined;
  const memberOf = Array.isArray(rec.memberOf) ? normalizeReporterGroups(rec.memberOf) : undefined;

  return {
    appId,
    sub,
    ...(name ? { name } : {}),
    ...(viewScope ? { viewScope } : {}),
    ...(viewScope === 'group' ? { groups: normalizedGroups } : {}),
    ...(viewScope === 'shop' ? { groups: normalizedGroups, shops: normalizedGroups } : {}),
    ...(memberOf ? { memberOf } : {}),
    exp,
  };
}

function sha256HexBytes(rawBody: Uint8Array | string): string {
  return createHash('sha256').update(rawBody).digest('hex');
}

export function signServerErrorAuth(
  secret: string,
  appId: string,
  rawBody: Uint8Array | string,
  nowMs = Date.now(),
): string {
  const cleanSecret = secret.trim();
  if (!cleanSecret) {
    throw new BoundaryValidationError('missing_reporter_secret', 'reporterSecret is required to sign server auth');
  }
  const cleanAppId = parseAppId(appId);
  const unixSec = Math.floor(nowMs / 1000);
  const bodyHash = sha256HexBytes(rawBody);
  const signingInput = `${SERVER_AUTH_PREFIX}.${cleanAppId}.${unixSec}.${bodyHash}`;
  const sig = toBase64Url(createHmac('sha256', cleanSecret).update(signingInput, 'utf8').digest());
  return `${SERVER_AUTH_PREFIX}.${unixSec}.${sig}`;
}

export function verifyServerErrorAuth(
  headerValue: string,
  secret: string,
  expectedAppId: string,
  rawBody: Uint8Array | string,
  nowMs = Date.now(),
): boolean {
  const trimmed = headerValue.trim();
  const cleanSecret = secret.trim();
  if (!trimmed || !cleanSecret || trimmed.length > 256) return false;

  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts[0] !== SERVER_AUTH_PREFIX) return false;
  const tsRaw = parts[1] ?? '';
  const sigB64 = parts[2] ?? '';
  if (!/^\d{9,12}$/.test(tsRaw) || !sigB64) return false;

  const unixSec = Number(tsRaw);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(unixSec) || Math.abs(nowSec - unixSec) > SERVER_AUTH_SKEW_SECONDS) {
    return false;
  }

  let cleanAppId: string;
  try {
    cleanAppId = parseAppId(expectedAppId);
  } catch {
    return false;
  }

  const bodyHash = sha256HexBytes(rawBody);
  const signingInput = `${SERVER_AUTH_PREFIX}.${cleanAppId}.${unixSec}.${bodyHash}`;
  const expectedSig = createHmac('sha256', cleanSecret).update(signingInput, 'utf8').digest();
  const providedSig = fromBase64Url(sigB64);
  if (!providedSig || providedSig.length !== expectedSig.length) return false;
  return timingSafeEqual(providedSig, expectedSig);
}
