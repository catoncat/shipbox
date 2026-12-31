import { OBSERVATION_SQL } from './db-observations';
import { deliveryFor } from './delivery';
import type { Database } from 'bun:sqlite';
import {
  canTransitionFeedback, isClosedFeedbackStatus,
  type ElementAnchor,
  type FeedbackAnnotation,
  type FeedbackContext,
  type FeedbackDetailRecord,
  type FeedbackDiagnostics,
  type FeedbackEvidenceRecord,
  type FeedbackKind,
  type FeedbackMessageRecord,
  type FeedbackStatus,
  type FeedbackSubmissionInput,
  type FeedbackSummaryItem,
  type FeedbackViewport,
  type MessageRole,
  type ReporterMessageView,
  type ReporterThreadDetail,
  type ReporterThreadSummary,
  type RequirementPriority,
  type ThreadAudience,
} from '../../core/src/types';
import { BoundaryValidationError, isImageAssetExt, normalizeAssetExt, parseFeedbackStatus } from '../../core/src/validation';
import { type AssetRepo, assetRowToSummary } from './db-assets';

export interface FeedbackRow {
  id: string;
  app_id: string;
  status: string;
  title: string;
  message: string;
  route: string;
  page_title: string;
  viewport_json: string;
  annotation_json: string | null;
  anchors_json: string;
  context_json: string | null;
  confirmed_at: string | null;
  source: string;
  diagnostics_json: string;
  screenshot_ext: string | null;
  resolution_note: string | null;
  resolved_commit: string | null;
  release_note_id: string | null;
  reporter_key: string | null;
  reporter_name: string | null;
  unread_by_reporter: number;
  progress_note: string | null;
  primary_asset_id: string | null;
  client_message_id: string | null;
  kind: string | null;
  topic: string | null;
  priority: string | null;
  ai_summary: string | null;
  related_ids_json: string | null;
  digest_updated_at: string | null;
  inquiry_key?: string | null;
  audience_groups_json?: string | null;
  created_at: string;
  updated_at: string;
}

export interface MessageRow {
  id: string;
  thread_id: string;
  role: string;
  author: string;
  body: string;
  quick_replies_json: string | null;
  reply_action: FeedbackMessageRecord['replyAction'] | null;
  client_message_id: string | null;
  created_at: string;
}

export interface EvidenceRow {
  id: string;
  thread_id: string;
  message_id: string;
  kind: string;
  route: string;
  page_title: string;
  anchor_label: string;
  note: string;
  viewport_json: string | null;
  annotation_json: string | null;
  anchors_json: string | null;
  diagnostics_json: string | null;
  asset_id: string | null;
  created_at: string;
}

export interface CountFeedbackFilter {
  readonly source?: string;
  readonly appId?: string;
  readonly status?: FeedbackStatus;
  readonly kind?: FeedbackKind;
  readonly q?: string;
}

export interface ListFeedbackFilter extends CountFeedbackFilter {
  readonly limit?: number;
}

export interface UpdateFeedbackPatch {
  readonly expectedMessageId?: string;
  readonly reopen?: boolean;
  readonly followUp?: import('@shipbox/core').AppPlan;
  readonly status?: FeedbackStatus;
  readonly resolutionNote?: string | null;
  readonly resolvedCommit?: string | null;
  readonly releaseNoteId?: string | null;
  readonly progressNote?: string | null;
  readonly kind?: FeedbackKind;
  readonly topic?: string | null;
  readonly priority?: RequirementPriority | null;
  readonly aiSummary?: string | null;
  readonly relatedIds?: readonly string[] | null;
  readonly digestUpdatedAt?: string | null;
}

export interface EvidenceDraft {
  readonly kind: string;
  readonly route?: string;
  readonly pageTitle?: string;
  readonly anchorLabel?: string;
  readonly note?: string;
  readonly viewport?: unknown;
  readonly annotation?: unknown;
  readonly anchors?: unknown;
  readonly diagnostics?: unknown;
  readonly assetId?: string;
}

const ALLOWED_SCREENSHOT_EXTS = new Set<string>(['webp', 'png', 'jpeg']);

export function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

export function summarizeText(text: string, maxLen = 140): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized;
}

export function extractReporterSub(reporterKey: string | null | undefined): string | undefined {
  if (!reporterKey) return undefined;
  if (reporterKey.startsWith('sub:')) {
    const parts = reporterKey.split(':');
    const sub = parts.length >= 3 ? parts.slice(2).join(':').trim() : '';
    return sub || undefined;
  }
  if (reporterKey.startsWith('u:')) {
    const sub = reporterKey.slice(2).trim();
    return sub || undefined;
  }
  return undefined;
}

export const deriveAuthor = (
  context: FeedbackContext | null,
  fallbackName?: string | null,
  reporterKey?: string | null,
): string =>
  context?.user || fallbackName?.trim() || extractReporterSub(reporterKey) || context?.role || context?.shop || 'anonymous';

export const toScreenshotExt = (raw: string | null): 'webp' | 'png' | 'jpeg' | null =>
  raw && ALLOWED_SCREENSHOT_EXTS.has(raw) ? (raw as 'webp' | 'png' | 'jpeg') : null;

// Explicit rework is the same transition via open, committed as one change.
export function assertTransition(from: FeedbackStatus, to: FeedbackStatus, reopen = false): void {
  const source = reopen && isClosedFeedbackStatus(from) ? 'open' : from;
  if (!canTransitionFeedback(source, to)) {
    throw new BoundaryValidationError('invalid_transition', `Cannot transition feedback from '${from}' to '${to}'`, 409);
  }
}

export function deriveTitle(submission: FeedbackSubmissionInput): string {
  if (submission.title?.trim()) return summarizeText(submission.title, 72);
  const firstNote = submission.items?.find(it => it.note?.trim())?.note?.trim();
  return summarizeText(firstNote || submission.message, 72);
}

export const rowKind = (row: Pick<FeedbackRow, 'kind'>): FeedbackKind =>
  row.kind === 'requirement' ? 'requirement' : 'feedback';

const rowPriority = (raw: string | null): RequirementPriority | null =>
  raw === 'high' || raw === 'medium' || raw === 'low' ? raw : null;

const Q_SEARCH_COLUMNS = ['title', 'message', 'topic', 'ai_summary', 'reporter_name'] as const;

export function buildFeedbackWhere(filter: CountFeedbackFilter): { where: string; params: string[] } {
  const conditions: string[] = ['inquiry_key IS NULL'];
  const params: string[] = [];
  if (filter.appId) {
    conditions.push('app_id = ?');
    params.push(filter.appId);
  }
  if (filter.status) {
    conditions.push('status = ?');
    params.push(filter.status);
  }
  if (filter.kind) {
    conditions.push('kind = ?');
    params.push(filter.kind);
  }
  if (filter.source === 'observations') {
    conditions.push(OBSERVATION_SQL, "status NOT IN ('resolved', 'wontfix')");
  } else if (!filter.source) {
    conditions.push('NOT ' + OBSERVATION_SQL);
  } else if (filter.source !== 'all') {
    conditions.push('source = ?');
    params.push(filter.source);
  }
  const q = filter.q?.trim().toLowerCase();
  if (q) {
    const pattern = `%${q.replace(/[\\%_]/g, ch => `\\${ch}`)}%`;
    conditions.push(`(${Q_SEARCH_COLUMNS.map(col => `LOWER(COALESCE(${col}, '')) LIKE ? ESCAPE '\\'`).join(' OR ')})`);
    params.push(...Q_SEARCH_COLUMNS.map(() => pattern));
  }
  return { where: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '', params };
}

export function getThreadCounts(db: Database, threadId: string): { messageCount: number; evidenceCount: number } {
  const mc = db.query<{ c: number }, [string]>(
    'SELECT COUNT(*) AS c FROM feedback_messages WHERE thread_id = ?',
  ).get(threadId)?.c ?? 0;
  const ec = db.query<{ c: number }, [string]>(
    'SELECT COUNT(*) AS c FROM feedback_evidences WHERE thread_id = ?',
  ).get(threadId)?.c ?? 0;
  return { messageCount: mc, evidenceCount: ec };
}

export function getThreadContributors(db: Database, threadId: string, fallbackAuthor: string): string[] {
  const rows = db.query<Pick<MessageRow, 'author'>, [string]>(
    "SELECT author FROM feedback_messages WHERE thread_id = ? AND role = 'reporter' ORDER BY created_at ASC, rowid ASC",
  ).all(threadId);
  const names = [...new Set(rows.map(r => r.author.trim()).filter(Boolean))];
  return names.length > 0 ? names : [fallbackAuthor];
}

function lastAgentMessageBody(db: Database, threadId: string): string | undefined {
  return db.query<Pick<MessageRow, 'body'>, [string]>(
    "SELECT body FROM feedback_messages WHERE thread_id = ? AND role IN ('agent', 'system') ORDER BY created_at DESC, rowid DESC LIMIT 1",
  ).get(threadId)?.body;
}

export function loadThreadMessages(
  db: Database,
  assets: AssetRepo,
  threadId: string,
): FeedbackMessageRecord[] {
  const msgRows = db.query<MessageRow, [string]>(
    'SELECT * FROM feedback_messages WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC',
  ).all(threadId);
  const evRows = db.query<EvidenceRow, [string]>(
    'SELECT * FROM feedback_evidences WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC',
  ).all(threadId);

  const assetIds = [...new Set(evRows.map(e => e.asset_id).filter((x): x is string => Boolean(x)))];
  const assetSummaryMap = new Map<string, ReturnType<typeof assetRowToSummary>>();
  for (const aid of assetIds) {
    const row = assets.getAssetRow(aid);
    if (row) assetSummaryMap.set(aid, assetRowToSummary(row));
  }

  const evByMsg = new Map<string, FeedbackEvidenceRecord[]>();
  for (const e of evRows) {
    const rec: FeedbackEvidenceRecord = {
      id: e.id,
      kind: e.kind === 'frame' || e.kind === 'file' ? e.kind : 'text',
      route: e.route,
      pageTitle: e.page_title,
      anchorLabel: e.anchor_label,
      note: e.note,
      viewport: parseJson<FeedbackViewport | null>(e.viewport_json, null),
      annotation: parseJson<FeedbackAnnotation | null>(e.annotation_json, null),
      anchors: parseJson<ElementAnchor[]>(e.anchors_json, []),
      diagnostics: parseJson<FeedbackDiagnostics | null>(e.diagnostics_json, null),
      asset: e.asset_id ? (assetSummaryMap.get(e.asset_id) ?? null) : null,
      createdAt: e.created_at,
    };
    const list = evByMsg.get(e.message_id) ?? [];
    list.push(rec);
    evByMsg.set(e.message_id, list);
  }

  return msgRows.map(m => ({
    id: m.id,
    role: (m.role === 'agent' || m.role === 'system' ? m.role : 'reporter') as MessageRole,
    author: m.author,
    body: m.body,
    replyAction: m.reply_action ?? undefined,
    quickReplies: parseJson<string[]>(m.quick_replies_json, []),
    evidences: evByMsg.get(m.id) ?? [],
    createdAt: m.created_at,
  }));
}

export function mapRowToSummary(db: Database, row: FeedbackRow): FeedbackSummaryItem {
  const annotation = parseJson<FeedbackAnnotation | null>(row.annotation_json, null);
  const context = parseJson<FeedbackContext | null>(row.context_json, null);
  const screenshotExt = toScreenshotExt(row.screenshot_ext);
  const counts = getThreadCounts(db, row.id);
  const status = parseFeedbackStatus(row.status);
  const author = deriveAuthor(context, row.reporter_name, row.reporter_key);
  const terminal = isClosedFeedbackStatus(status);
  const resolutionSource = terminal ? (row.resolution_note?.trim() || lastAgentMessageBody(db, row.id)) : undefined;
  return {
    id: row.id,
    appId: row.app_id,
    status,
    title: row.title?.trim() || summarizeText(row.message, 72),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    source: row.source,
    ...(row.confirmed_at ? { confirmedAt: row.confirmed_at } : {}),
    route: row.route,
    pageTitle: row.page_title,
    delivery: deliveryFor(db, row.id),
    messagePreview: summarizeText(row.message),
    author,
    hasScreenshot: screenshotExt !== null || Boolean(row.primary_asset_id),
    annotationKind: annotation ? annotation.kind : 'none',
    messageCount: counts.messageCount,
    evidenceCount: counts.evidenceCount,
    unreadByReporter: row.unread_by_reporter === 1,
    progressNote: row.progress_note,
    primaryAssetId: row.primary_asset_id,
    kind: rowKind(row),
    topic: row.topic,
    priority: rowPriority(row.priority),
    aiSummary: row.ai_summary,
    relatedIds: parseJson<string[]>(row.related_ids_json, []),
    digestUpdatedAt: row.digest_updated_at,
    contributors: getThreadContributors(db, row.id, author),
    resolutionNotePreview: resolutionSource ? summarizeText(resolutionSource, 200) : null,
    resolvedCommit: row.resolved_commit,
  };
}

export function mapRowToDetail(db: Database, assets: AssetRepo, row: FeedbackRow): FeedbackDetailRecord {
  const summary = mapRowToSummary(db, row);
  const annotation = parseJson<FeedbackAnnotation | null>(row.annotation_json, null);
  const context = parseJson<FeedbackContext | null>(row.context_json, null);
  let screenshotExt = toScreenshotExt(row.screenshot_ext);
  if (!screenshotExt && row.primary_asset_id) {
    const a = assets.getAssetRow(row.primary_asset_id);
    const ext = a ? normalizeAssetExt(a.ext) : null;
    if (ext && isImageAssetExt(ext)) screenshotExt = ext;
  }
  return {
    ...summary,
    message: row.message,
    viewport: parseJson<FeedbackViewport>(row.viewport_json, { width: 0, height: 0, dpr: 1 }),
    annotation,
    anchors: parseJson<ElementAnchor[]>(row.anchors_json, []),
    context,
    diagnostics: parseJson<FeedbackDiagnostics>(row.diagnostics_json, { consoleErrors: [], failedRequests: [] }),
    screenshotExt,
    resolutionNote: row.resolution_note,
    resolvedCommit: row.resolved_commit,
    releaseNoteId: row.release_note_id,
    messages: loadThreadMessages(db, assets, row.id),
  };
}

export interface ReporterAccessScope {
  readonly reporterKey: string;
  readonly viewScope?: 'self' | 'group' | 'shop' | 'all';
  readonly allowedShops?: readonly string[];
}

export type ReporterAccessRow = Pick<FeedbackRow, 'reporter_key' | 'inquiry_key' | 'audience_groups_json' | 'context_json'>;

const WILDCARD_GROUPS = new Set(['all', '全部', '全部门店', '*']);

/**
 * Groups whose viewers may see this thread (lowercased). Rows created with a signed `memberOf`
 * store them explicitly; legacy rows fall back to the page context group at submission time.
 */
export function resolveRowAudienceGroups(row: ReporterAccessRow): string[] {
  if (row.audience_groups_json !== null && row.audience_groups_json !== undefined) {
    const stored = parseJson<unknown>(row.audience_groups_json, []);
    return Array.isArray(stored)
      ? stored.filter((g): g is string => typeof g === 'string').map(g => g.trim().toLowerCase()).filter(g => g && !WILDCARD_GROUPS.has(g))
      : [];
  }
  const ctx = parseJson<FeedbackContext | null>(row.context_json, null);
  const groupVal = (typeof ctx?.group === 'string' && ctx.group.trim() ? ctx.group : ctx?.shop)?.trim().toLowerCase() ?? '';
  return groupVal && !WILDCARD_GROUPS.has(groupVal) ? [groupVal] : [];
}

export function resolveRowAudience(row: FeedbackRow): ThreadAudience {
  return resolveRowAudienceGroups(row).length > 0 ? 'group' : 'admins';
}

export function canReporterAccessRow(row: ReporterAccessRow, access: ReporterAccessScope): boolean {
  if (row.reporter_key === access.reporterKey) return true;
  if (row.inquiry_key) return false;
  if (access.viewScope === 'all') return true;
  if ((access.viewScope === 'group' || access.viewScope === 'shop') && access.allowedShops && access.allowedShops.length > 0) {
    const audience = resolveRowAudienceGroups(row);
    if (!audience.length) return false;
    return access.allowedShops.some(s => audience.includes(s.trim().toLowerCase()));
  }
  return false;
}

export function mapRowToReporterSummary(db: Database, row: FeedbackRow, viewerKey?: string): ReporterThreadSummary {
  const counts = getThreadCounts(db, row.id);
  const context = parseJson<FeedbackContext | null>(row.context_json, null);
  const lastMsg = db.query<Pick<MessageRow, 'body' | 'role'>, [string]>(
    'SELECT body, role FROM feedback_messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
  ).get(row.id);
  const status = parseFeedbackStatus(row.status);
  const excerptSource =
    status === 'needs_info'
      ? (lastMsg?.body || row.message)
      : isClosedFeedbackStatus(status)
        ? (lastAgentMessageBody(db, row.id) || row.resolution_note || lastMsg?.body || row.message)
        : (row.progress_note || lastMsg?.body || row.message);
  const isMine = viewerKey ? row.reporter_key === viewerKey : true;
  const author = deriveAuthor(context, row.reporter_name, row.reporter_key);
  const group = typeof context?.group === 'string' && context.group.trim()
    ? context.group.trim()
    : (typeof context?.shop === 'string' && context.shop.trim() ? context.shop.trim() : undefined);
  const shop = typeof context?.shop === 'string' && context.shop.trim() ? context.shop.trim() : undefined;
  return {
    id: row.id,
    status,
    title: row.title?.trim() || summarizeText(row.message, 72),
    source: row.source,
    route: row.route,
    pageTitle: row.page_title,
    excerpt: summarizeText(excerptSource, 140),
    progressNote: row.progress_note,
    releaseNoteId: row.release_note_id,
    ...(isMine && row.inquiry_key ? { isInquiry: true as const } : {}),
    unread: isMine && row.unread_by_reporter === 1,
    messageCount: counts.messageCount,
    evidenceCount: counts.evidenceCount,
    thumbAssetId: row.primary_asset_id,
    thumbAnnotation: parseJson<FeedbackAnnotation | null>(row.annotation_json, null),
    ...(author ? { author } : {}),
    ...(group ? { group } : {}),
    ...(shop ? { shop } : {}),
    isMine,
    audience: resolveRowAudience(row),
    kind: rowKind(row),
    contributors: getThreadContributors(db, row.id, author),
    updatedAt: row.updated_at,
    createdAt: row.created_at,
  };
}

export function mapRowToReporterDetail(
  db: Database,
  assets: AssetRepo,
  row: FeedbackRow,
  viewerKey?: string,
): ReporterThreadDetail {
  const context = parseJson<FeedbackContext | null>(row.context_json, null);
  const isMine = viewerKey ? row.reporter_key === viewerKey : true;
  const author = deriveAuthor(context, row.reporter_name, row.reporter_key);
  const group = typeof context?.group === 'string' && context.group.trim()
    ? context.group.trim()
    : (typeof context?.shop === 'string' && context.shop.trim() ? context.shop.trim() : undefined);
  const shop = typeof context?.shop === 'string' && context.shop.trim() ? context.shop.trim() : undefined;
  const messages: ReporterMessageView[] = loadThreadMessages(db, assets, row.id).map(m => ({
    id: m.id,
    role: m.role,
    author: m.author,
    body: m.body,
    replyAction: m.replyAction,
    quickReplies: m.quickReplies,
    evidences: m.evidences.map(e => ({
      id: e.id,
      kind: e.kind,
      route: e.route,
      pageTitle: e.pageTitle,
      anchorLabel: e.anchorLabel,
      note: e.note,
      annotation: e.annotation,
      asset: e.asset,
    })),
    createdAt: m.createdAt,
  }));
  return {
    id: row.id,
    status: parseFeedbackStatus(row.status),
    title: row.title?.trim() || summarizeText(row.message, 72),
    source: row.source,
    route: row.route,
    pageTitle: row.page_title,
    progressNote: row.progress_note,
    resolutionNote: row.resolution_note,
    delivery: isMine ? deliveryFor(db, row.id) : undefined,
    releaseNoteId: row.release_note_id,
    ...(author ? { author } : {}),
    ...(group ? { group } : {}),
    ...(shop ? { shop } : {}),
    isMine,
    audience: resolveRowAudience(row),
    kind: rowKind(row),
    updatedAt: row.updated_at,
    createdAt: row.created_at,
    messages,
  };
}
