import { defaultAuthors } from './reporter-notes';
import { parseAppPlan } from './delivery';
import { BoundaryValidationError, parseAppId } from './boundary-error';
import { isPlaceholderFeedbackText } from './placeholder';
import {
  type AllowedAssetExt,
  type AssetKind,
  type ConsoleErrorEntry,
  type ElementAnchor,
  type EvidenceKind,
  type FailedRequestEntry,
  FEEDBACK_KINDS,
  FEEDBACK_STATUSES,
  type FeedbackAnnotation,
  type FeedbackContext,
  type FeedbackDiagnostics,
  type FeedbackEvidenceInput,
  type FeedbackKind,
  type FeedbackStatus,
  type FeedbackSubmissionInput,
  type FeedbackViewport,
  type MessageRole,
  REQUIREMENT_PRIORITIES,
  type RequirementPriority,
} from './types';

export { BoundaryValidationError, parseAppId } from './boundary-error';
export { isPlaceholderFeedbackLine, isPlaceholderFeedbackText } from './placeholder';
export * from './error-validation';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const MAX_MESSAGE_LEN = 4000;
export const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
export const MAX_ASSET_BYTES = 5 * 1024 * 1024;
const DATA_URL_RE = /^data:image\/(webp|png|jpeg);base64,([A-Za-z0-9+/=\s]+)$/;

export const ALLOWED_ASSET_EXTS: readonly AllowedAssetExt[] = [
  'webp', 'png', 'jpeg', 'pdf', 'xlsx', 'xls', 'csv', 'txt', 'log', 'md', 'docx', 'pptx',
] as const;

const ASSET_MIME_MAP: Readonly<Record<AllowedAssetExt, string>> = {
  webp: 'image/webp',
  png: 'image/png',
  jpeg: 'image/jpeg',
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  log: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function mimeForAssetExt(ext: AllowedAssetExt): string {
  return ASSET_MIME_MAP[ext];
}

export function isImageAssetExt(ext: AllowedAssetExt): ext is 'webp' | 'png' | 'jpeg' {
  return ext === 'webp' || ext === 'png' || ext === 'jpeg';
}

export function normalizeAssetExt(raw: string): AllowedAssetExt | null {
  const clean = raw.trim().toLowerCase().replace(/^\./, '');
  if (clean === 'jpg') return 'jpeg';
  if (clean === 'markdown') return 'md';
  return (ALLOWED_ASSET_EXTS as readonly string[]).includes(clean) ? (clean as AllowedAssetExt) : null;
}

export function sanitizeOriginalFilename(raw: string, fallbackExt: AllowedAssetExt): string {
  const base = raw.replace(/[\\/]/g, '_').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
  return base || `file.${fallbackExt}`;
}

export function verifyAssetBytes(bytes: Uint8Array, ext: AllowedAssetExt, kind: AssetKind): void {
  const maxBytes = kind === 'screenshot' ? MAX_SCREENSHOT_BYTES : MAX_ASSET_BYTES;
  if (bytes.byteLength < 1 || bytes.byteLength > maxBytes) {
    throw new BoundaryValidationError(
      kind === 'screenshot' ? 'screenshot_size_invalid' : 'asset_size_invalid',
      `${kind} must be between 1 byte and ${maxBytes} bytes`,
      bytes.byteLength > maxBytes ? 413 : 400,
    );
  }
  if (kind === 'screenshot' && !isImageAssetExt(ext)) {
    throw new BoundaryValidationError('invalid_asset_kind', 'screenshot assets must be webp, png, or jpeg');
  }
  if (isImageAssetExt(ext)) {
    if (kind === 'screenshot') {
      verifyScreenshotBytes(bytes, ext);
    } else {
      verifyImageMagicBytes(bytes, ext, 'invalid_asset_magic');
    }
    return;
  }
  if (ext === 'pdf') {
    const ok = bytes.byteLength >= 4 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
    if (!ok) throw new BoundaryValidationError('invalid_asset_magic', 'PDF file header is invalid');
    return;
  }
  if (ext === 'xlsx' || ext === 'docx' || ext === 'pptx') {
    const ok = bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05);
    if (!ok) throw new BoundaryValidationError('invalid_asset_magic', `${ext.toUpperCase()} archive header is invalid`);
    return;
  }
  if (ext === 'xls') {
    const ok = bytes.byteLength >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
    if (!ok) throw new BoundaryValidationError('invalid_asset_magic', 'XLS binary header is invalid');
    return;
  }
  if (bytes.indexOf(0) !== -1) {
    throw new BoundaryValidationError('invalid_asset_magic', 'Text attachment contains binary NUL bytes');
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function assertJsonObject(v: unknown): Record<string, unknown> {
  if (!isRecord(v)) throw new BoundaryValidationError('invalid_body', 'request body must be a JSON object');
  return v;
}

function clampString(v: unknown, maxLen: number): string {
  if (typeof v !== 'string') return '';
  return v.trim().slice(0, maxLen);
}

function finiteNumber(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function parseFeedbackStatus(raw: unknown): FeedbackStatus {
  if (typeof raw === 'string' && (FEEDBACK_STATUSES as readonly string[]).includes(raw)) {
    return raw as FeedbackStatus;
  }
  throw new BoundaryValidationError('invalid_status', `status must be one of ${FEEDBACK_STATUSES.join(', ')}`);
}

export function parseFeedbackKind(raw: unknown): FeedbackKind {
  if (typeof raw === 'string' && (FEEDBACK_KINDS as readonly string[]).includes(raw)) {
    return raw as FeedbackKind;
  }
  throw new BoundaryValidationError('invalid_kind', `kind must be one of ${FEEDBACK_KINDS.join(', ')}`);
}

export function parseRequirementPriority(raw: unknown): RequirementPriority {
  if (typeof raw === 'string' && (REQUIREMENT_PRIORITIES as readonly string[]).includes(raw)) {
    return raw as RequirementPriority;
  }
  throw new BoundaryValidationError('invalid_priority', `priority must be one of ${REQUIREMENT_PRIORITIES.join(', ')}`);
}

const MAX_RELATED_IDS = 20;

export function parseRelatedIds(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > MAX_RELATED_IDS) {
    throw new BoundaryValidationError('invalid_related_ids', `relatedIds must be an array of at most ${MAX_RELATED_IDS} ids`);
  }
  const out = new Set<string>();
  for (const entry of raw) {
    const id = typeof entry === 'string' ? entry.trim() : '';
    if (!SAFE_ID_RE.test(id)) {
      throw new BoundaryValidationError('invalid_related_ids', 'relatedIds entries must match /^[a-zA-Z0-9_-]{4,80}$/');
    }
    out.add(id);
  }
  return [...out];
}

function parseViewport(raw: unknown): FeedbackViewport {
  if (!isRecord(raw)) return { width: 0, height: 0, dpr: 1 };
  return {
    width: Math.round(finiteNumber(raw.width, 0, 0, 16384)),
    height: Math.round(finiteNumber(raw.height, 0, 0, 16384)),
    dpr: Math.round(finiteNumber(raw.dpr, 1, 0.5, 6) * 100) / 100,
  };
}

function parseAnnotation(raw: unknown): FeedbackAnnotation | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) throw new BoundaryValidationError('invalid_annotation', 'annotation must be an object');
  if (raw.kind === 'pin') {
    return { kind: 'pin', x: finiteNumber(raw.x, 0.5, 0, 1), y: finiteNumber(raw.y, 0.5, 0, 1) };
  }
  if (raw.kind === 'box') {
    const x = finiteNumber(raw.x, 0, 0, 1);
    const y = finiteNumber(raw.y, 0, 0, 1);
    return { kind: 'box', x, y, w: finiteNumber(raw.w, 0, 0, 1 - x), h: finiteNumber(raw.h, 0, 0, 1 - y) };
  }
  throw new BoundaryValidationError('invalid_annotation', 'annotation.kind must be box or pin');
}

function parseAnchors(raw: unknown): ElementAnchor[] {
  if (!Array.isArray(raw)) return [];
  const out: ElementAnchor[] = [];
  for (const item of raw.slice(0, 12)) {
    if (!isRecord(item)) continue;
    const tag = clampString(item.tag, 32).toLowerCase();
    const selector = clampString(item.selector, 240);
    const text = clampString(item.text, 240);
    const ariaLabel = clampString(item.ariaLabel, 160) || undefined;
    const heading = clampString(item.heading, 160) || undefined;
    if (!tag && !text && !selector) continue;
    out.push({ tag: tag || 'unknown', text, selector, ...(ariaLabel ? { ariaLabel } : {}), ...(heading ? { heading } : {}) });
  }
  return out;
}

function parseContext(raw: unknown): FeedbackContext | undefined {
  if (!isRecord(raw)) return undefined;
  const user = clampString(raw.user, 80) || undefined;
  const role = clampString(raw.role, 80) || undefined;
  const group = clampString(raw.group, 80) || undefined;
  const shop = clampString(raw.shop, 80) || undefined;
  let extra: Record<string, string> | undefined;
  if (isRecord(raw.extra)) {
    const entries = Object.entries(raw.extra).slice(0, 12);
    const clean: Record<string, string> = {};
    for (const [k, v] of entries) {
      const ck = clampString(k, 40);
      const cv = clampString(typeof v === 'string' ? v : String(v ?? ''), 120);
      if (ck && cv) clean[ck] = cv;
    }
    if (Object.keys(clean).length > 0) extra = clean;
  }
  if (!user && !role && !group && !shop && !extra) return undefined;
  return {
    ...(user ? { user } : {}),
    ...(role ? { role } : {}),
    ...(group ? { group } : {}),
    ...(shop ? { shop } : {}),
    ...(extra ? { extra } : {}),
  };
}

function parseDiagnostics(raw: unknown): FeedbackDiagnostics {
  if (!isRecord(raw)) return { consoleErrors: [], failedRequests: [] };
  const consoleErrors: ConsoleErrorEntry[] = [];
  if (Array.isArray(raw.consoleErrors)) {
    for (const item of raw.consoleErrors.slice(-20)) {
      if (!isRecord(item)) continue;
      const message = clampString(item.message, 500);
      if (!message) continue;
      consoleErrors.push({
        ts: clampString(item.ts, 40) || new Date().toISOString(),
        level: item.level === 'warn' ? 'warn' : 'error',
        message,
      });
    }
  }
  const failedRequests: FailedRequestEntry[] = [];
  if (Array.isArray(raw.failedRequests)) {
    for (const item of raw.failedRequests.slice(-10)) {
      if (!isRecord(item)) continue;
      const path = clampString(item.path, 240).split('?')[0] ?? '';
      if (!path) continue;
      const requestId = clampString(item.requestId, 120) || undefined;
      failedRequests.push({
        ts: clampString(item.ts, 40) || new Date().toISOString(),
        method: clampString(item.method, 12).toUpperCase() || 'GET',
        path,
        status: Math.round(finiteNumber(item.status, 0, 0, 599)),
        ...(item.durationMs !== undefined ? { durationMs: Math.round(finiteNumber(item.durationMs, 0, 0, 600_000)) } : {}),
        ...(requestId ? { requestId } : {}),
      });
    }
  }
  const captureWarning = clampString(raw.captureWarning, 240) || undefined;
  return {
    consoleErrors,
    failedRequests,
    ...(captureWarning ? { captureWarning } : {}),
  };
}

export interface DecodedScreenshot {
  readonly ext: 'webp' | 'png' | 'jpeg';
  readonly mime: string;
  readonly bytes: Uint8Array;
}

function verifyImageMagicBytes(bytes: Uint8Array, ext: 'webp' | 'png' | 'jpeg', code: string): void {
  const validMagic =
    bytes.byteLength >= 16
    && (
      (ext === 'png' && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
      || (ext === 'jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
      || (ext === 'webp' && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50)
    );
  if (!validMagic) {
    throw new BoundaryValidationError(code, `image bytes do not match declared image/${ext}`);
  }
}

export function verifyScreenshotBytes(
  bytes: Uint8Array,
  ext: 'webp' | 'png' | 'jpeg',
): void {
  if (bytes.byteLength < 16 || bytes.byteLength > MAX_SCREENSHOT_BYTES) {
    throw new BoundaryValidationError(
      'screenshot_size_invalid',
      `screenshot must be between 16 bytes and ${MAX_SCREENSHOT_BYTES} bytes`,
      bytes.byteLength > MAX_SCREENSHOT_BYTES ? 413 : 400,
    );
  }
  verifyImageMagicBytes(bytes, ext, 'invalid_screenshot_magic');
}

export function decodeAndVerifyScreenshot(dataUrl: string, kind: AssetKind = 'screenshot'): DecodedScreenshot {
  const m = DATA_URL_RE.exec(dataUrl.trim());
  if (!m) {
    throw new BoundaryValidationError('invalid_screenshot', 'screenshotDataUrl must be a base64 webp, png, or jpeg data URL');
  }
  const ext = m[1] as 'webp' | 'png' | 'jpeg';
  const raw = new Uint8Array(Buffer.from(m[2]!.replace(/\s+/g, ''), 'base64'));
  if (kind === 'screenshot') {
    verifyScreenshotBytes(raw, ext);
  } else {
    verifyAssetBytes(raw, ext, kind);
  }
  return { ext, mime: `image/${ext}`, bytes: raw };
}

export function parseEvidenceItems(raw: unknown): FeedbackEvidenceInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new BoundaryValidationError('invalid_items', 'items must be an array');
  }
  if (raw.length > 20) {
    throw new BoundaryValidationError('too_many_items', 'At most 20 evidence items are allowed per message');
  }
  const out: FeedbackEvidenceInput[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const rawKind = clampString(entry.kind, 16).toLowerCase();
    const kind: EvidenceKind =
      rawKind === 'frame' || rawKind === 'file' || rawKind === 'text' ? rawKind : 'text';
    const route = clampString(entry.route, 500) || undefined;
    const pageTitle = clampString(entry.pageTitle, 200) || undefined;
    const anchorLabel = clampString(entry.anchorLabel, 160) || undefined;
    const note = clampString(entry.note, 2000) || undefined;
    const viewport = entry.viewport !== undefined ? parseViewport(entry.viewport) : undefined;
    const annotation = parseAnnotation(entry.annotation);
    const anchors = entry.anchors !== undefined ? parseAnchors(entry.anchors) : undefined;
    const diagnostics = entry.diagnostics !== undefined ? parseDiagnostics(entry.diagnostics) : undefined;
    const rawAssetId = clampString(entry.assetId, 80);
    if (rawAssetId && !SAFE_ID_RE.test(rawAssetId)) {
      throw new BoundaryValidationError('invalid_asset_id', 'assetId format is invalid');
    }
    const assetId = rawAssetId || undefined;
    if (!note && !assetId && !annotation && !anchorLabel) continue;
    out.push({
      kind,
      ...(route ? { route } : {}),
      ...(pageTitle ? { pageTitle } : {}),
      ...(anchorLabel ? { anchorLabel } : {}),
      ...(note ? { note } : {}),
      ...(viewport ? { viewport } : {}),
      ...(annotation ? { annotation } : {}),
      ...(anchors ? { anchors } : {}),
      ...(diagnostics ? { diagnostics } : {}),
      ...(assetId ? { assetId } : {}),
    });
  }
  return out;
}

export function parseQuickReplies(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new BoundaryValidationError('invalid_quick_replies', 'quickReplies must be an array of strings');
  }
  const out: string[] = [];
  for (const entry of raw.slice(0, 6)) {
    const clean = clampString(entry, 120);
    if (clean) out.push(clean);
  }
  return out;
}

export function parseClientMessageId(raw: unknown): string | undefined {
  const s = clampString(raw, 80);
  if (!s) return undefined;
  if (!SAFE_ID_RE.test(s)) {
    throw new BoundaryValidationError('invalid_client_message_id', 'clientMessageId must match /^[a-zA-Z0-9_-]{4,80}$/');
  }
  return s;
}

export interface ParsedReporterReplyInput {
  readonly actionFor?: string;
  readonly body: string;
  readonly items: readonly FeedbackEvidenceInput[];
  readonly clientMessageId?: string;
}

export function parseReporterReplyInput(rawBody: unknown): ParsedReporterReplyInput {
  const body = assertJsonObject(rawBody);
  const text = clampString(body.body ?? body.message, MAX_MESSAGE_LEN);
  const items = parseEvidenceItems(body.items);
  const hasMeaningfulText = Boolean(text && !isPlaceholderFeedbackText(text));
  if (!hasMeaningfulText && items.length === 0) {
    throw new BoundaryValidationError(
      text ? 'placeholder_message' : 'empty_reply',
      text ? '请写下补充说明后再提交' : 'Reply text or at least one evidence item is required',
    );
  }
  const clientMessageId = parseClientMessageId(body.clientMessageId);
  const actionFor = parseClientMessageId(body.actionFor);
  return {
    ...(actionFor ? { actionFor } : {}),
    body: (hasMeaningfulText ? text : '') || items.map((x, i) => `${i + 1}. ${x.note || x.anchorLabel || '补充截图或附件'}`).join('\n').slice(0, MAX_MESSAGE_LEN),
    items,
    ...(clientMessageId ? { clientMessageId } : {}),
  };
}

export interface ParsedAdminReplyInput {
  readonly confirmResolution?: boolean;
  readonly plan?: import('./delivery').AppPlan;
  readonly body: string;
  readonly items?: readonly FeedbackEvidenceInput[];
  readonly role: Exclude<MessageRole, 'reporter'>;
  readonly author: string;
  readonly status?: FeedbackStatus;
  readonly progressNote?: string | null;
  readonly quickReplies: readonly string[];
  readonly resolvedCommit?: string | null;
  readonly releaseNoteId?: string | null;
}

function parseOptionalNullableText(raw: unknown, maxLen: number): string | null | undefined {
  return raw === undefined ? undefined : raw === null ? null : clampString(raw, maxLen);
}

export function parseAdminReplyInput(rawBody: unknown): ParsedAdminReplyInput {
  const body = assertJsonObject(rawBody);
  const text = clampString(body.body ?? body.message, MAX_MESSAGE_LEN);
  if (!text) throw new BoundaryValidationError('empty_message', 'reply body is required');
  const role: Exclude<MessageRole, 'reporter'> = body.role === 'system' ? 'system' : 'agent';
  const author = clampString(body.author, 80) || (role === 'system' ? defaultAuthors.notice : defaultAuthors.agent);
  const status = body.status !== undefined ? parseFeedbackStatus(body.status) : undefined;
  const progressNote = parseOptionalNullableText(body.progressNote, 300);
  const quickReplies = parseQuickReplies(body.quickReplies);
  const resolvedCommit = parseOptionalNullableText(body.resolvedCommit, 80);
  const releaseNoteId = parseOptionalNullableText(body.releaseNoteId, 120);
  return {
    items: parseEvidenceItems(body.items), body: text, role, author, quickReplies,
    ...(role === 'agent' && status === 'needs_info' && body.confirmResolution === true ? { confirmResolution: true } : {}),
    ...(role === 'agent' && status === 'needs_info' && body.plan ? { plan: parseAppPlan(body.plan) } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(progressNote !== undefined ? { progressNote } : {}),
    ...(resolvedCommit !== undefined ? { resolvedCommit } : {}),
    ...(releaseNoteId !== undefined ? { releaseNoteId } : {}),
  };
}

export function parseFeedbackSubmission(rawBody: unknown): FeedbackSubmissionInput {
  const body = assertJsonObject(rawBody);
  const appId = parseAppId(body.appId);
  const items = parseEvidenceItems(body.items);
  const rawMessage = clampString(body.message, MAX_MESSAGE_LEN);
  const rawTitle = clampString(body.title, 120) || undefined;
  const firstItem = items[0];
  const route = clampString(body.route, 500) || firstItem?.route || '/';
  const pageTitle = clampString(body.pageTitle, 200) || firstItem?.pageTitle || undefined;
  const viewport = body.viewport !== undefined ? parseViewport(body.viewport) : (firstItem?.viewport ?? { width: 0, height: 0, dpr: 1 });
  const annotation = parseAnnotation(body.annotation) ?? firstItem?.annotation;
  const anchors = body.anchors !== undefined ? parseAnchors(body.anchors) : (firstItem?.anchors ?? []);
  const context = parseContext(body.context);
  const diagnostics = body.diagnostics !== undefined ? parseDiagnostics(body.diagnostics) : (firstItem?.diagnostics ?? { consoleErrors: [], failedRequests: [] });
  const screenshotDataUrl = typeof body.screenshotDataUrl === 'string' && body.screenshotDataUrl.trim() ? body.screenshotDataUrl.trim() : undefined;
  const clientMessageId = parseClientMessageId(body.clientMessageId);
  const kind = body.kind !== undefined && body.kind !== null && body.kind !== '' ? parseFeedbackKind(body.kind) : undefined;
  const hasMeaningfulMessage = Boolean(rawMessage && !isPlaceholderFeedbackText(rawMessage, pageTitle ?? ''));
  const hasMeaningfulItemNote = items.some(it => Boolean(it.note && !isPlaceholderFeedbackText(it.note, it.pageTitle ?? pageTitle ?? '')));
  const hasVisualOrFile = Boolean(screenshotDataUrl || annotation || items.some(it => Boolean(it.assetId || it.annotation)));
  if (!hasMeaningfulMessage && !hasMeaningfulItemNote && (rawMessage.length > 0 || !hasVisualOrFile)) {
    throw new BoundaryValidationError(
      rawMessage.length > 0 || items.length > 0 ? 'placeholder_message' : 'empty_message',
      rawMessage.length > 0 || items.length > 0 ? '请写下具体问题或想法再提交' : 'message is required',
    );
  }
  const derivedMessage = rawMessage
    || items.map((x, i) => `${i + 1}. ${x.note || x.anchorLabel || x.pageTitle || '页面反馈'}`).join('\n').slice(0, MAX_MESSAGE_LEN);
  if (!derivedMessage) throw new BoundaryValidationError('empty_message', 'message is required');
  return {
    appId, message: derivedMessage, route, viewport, anchors, diagnostics,
    ...(rawTitle ? { title: rawTitle } : {}),
    ...(pageTitle ? { pageTitle } : {}),
    ...(annotation ? { annotation } : {}),
    ...(context ? { context } : {}),
    ...(screenshotDataUrl ? { screenshotDataUrl } : {}),
    ...(items.length > 0 ? { items } : {}),
    ...(clientMessageId ? { clientMessageId } : {}),
    ...(kind ? { kind } : {}),
    ...(body.adminsOnly === true ? { adminsOnly: true } : {}),
  };
}
