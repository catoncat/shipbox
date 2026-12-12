import type { FeedbackKind, RequirementPriority } from '@shipbox/core';
import type { Context, MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  WORK_ORDER_STATUSES,
  type CloudOutboxRecord, type DaemonLogger, type DaemonStoreApi, type ProcessedEventRecord,
  type WorkOrderEventRecord, type WorkOrderMetrics, type WorkOrderRecord, type WorkOrderRound, type WorkOrderStatus,
} from './types';
import type { CloudFeedbackDetailLite, CloudFeedbackSummaryLite, WorkerLiveProgress } from './http-api';
import { buildWorkOrderHistory } from './work-order-history';

const MAX_JSON_BODY_BYTES = 256 * 1024;
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export const WORK_ORDER_STATUS_SET = new Set<string>(WORK_ORDER_STATUSES);
export const CLOUD_STATUS_SET = new Set<string>(['open', 'needs_info', 'in_progress', 'resolved', 'wontfix']);

export const REPLY_STATUS_MAP: Readonly<Record<string, { readonly cloud: string; readonly local: WorkOrderStatus }>> = {
  open: { cloud: 'open', local: 'needs_human' },
  needs_info: { cloud: 'needs_info', local: 'needs_info' },
  in_progress: { cloud: 'in_progress', local: 'in_progress' },
  resolved: { cloud: 'resolved', local: 'shipped' },
  shipped: { cloud: 'resolved', local: 'shipped' },
  wontfix: { cloud: 'wontfix', local: 'dropped' },
  dropped: { cloud: 'wontfix', local: 'dropped' },
};

export type InboxBucketKey = 'actionable' | 'active' | 'waiting' | 'requirements' | 'archived' | 'all';

export function parseBucketKey(raw: string | undefined): InboxBucketKey {
  const v = raw?.trim().toLowerCase();
  if (v === 'actionable' || v === 'active' || v === 'waiting' || v === 'requirements' || v === 'archived') return v;
  return 'all';
}

export const BUCKET_STATUSES = {
  actionable: new Set<WorkOrderStatus>(['needs_human', 'ready_review', 'triaging']),
  active: new Set<WorkOrderStatus>(['queued', 'in_progress', 'verifying']),
  waiting: new Set<WorkOrderStatus>(['needs_info']),
  archived: new Set<WorkOrderStatus>(['shipped', 'dropped']),
} as const;

const COUNT_KEY = {
  triaging: 'triaging', needs_human: 'needsHuman', ready_review: 'readyReview',
  in_progress: 'inProgress', verifying: 'inProgress',
  needs_info: 'needsInfo', collected: 'collected', queued: 'queued', dropped: 'dropped', shipped: 'shipped',
} as const;

const STATUS_TIE_RANK: Readonly<Record<WorkOrderStatus, number>> = {
  ready_review: 0, needs_human: 1, triaging: 2, in_progress: 3, verifying: 4,
  queued: 5, needs_info: 6, collected: 7, shipped: 8, dropped: 9,
};

const PRIORITY_RANK: Readonly<Record<string, number>> = { high: 0, medium: 1, low: 2 };
const priorityRank = (priority: string | null | undefined): number =>
  priority && priority in PRIORITY_RANK ? PRIORITY_RANK[priority]! : 3;

export class HttpApiError extends Error {
  constructor(readonly status: ContentfulStatusCode, readonly code: string, message: string) {
    super(message);
    this.name = 'HttpApiError';
  }
}

export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
export const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const nonEmpty = (v: string | null | undefined): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null;
const parseIsoMs = (iso: string): number => { const ms = Date.parse(iso); return Number.isFinite(ms) ? ms : 0; };

export function isJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  return contentType.split(';')[0]!.trim().toLowerCase() === 'application/json';
}

export function isAllowedLoopbackOrigin(rawOrigin: string): boolean {
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  return parsed.pathname === '/' || parsed.pathname === '';
}

export function createLoopbackMutationGuard(): MiddlewareHandler {
  return async (c, next) => {
    if (SAFE_HTTP_METHODS.has(c.req.method.toUpperCase())) return next();

    const rawSecFetchSite = c.req.header('sec-fetch-site');
    if (rawSecFetchSite !== undefined) {
      const site = rawSecFetchSite.trim().toLowerCase();
      if (site !== 'same-origin' && site !== 'none') {
        throw new HttpApiError(403, 'forbidden_origin', `Cross-site mutation rejected (Sec-Fetch-Site: ${site || 'empty'})`);
      }
    }

    const rawOrigin = c.req.header('origin');
    if (rawOrigin !== undefined && !isAllowedLoopbackOrigin(rawOrigin)) {
      throw new HttpApiError(403, 'forbidden_origin', 'Forbidden Origin for loopback mutation');
    }

    const rawContentLength = c.req.header('content-length');
    if (rawContentLength !== undefined) {
      const cl = Number(rawContentLength.trim());
      if (Number.isFinite(cl) && cl > 0 && !isJsonContentType(c.req.header('content-type'))) {
        throw new HttpApiError(415, 'unsupported_media_type', 'Mutation requests with a body must use Content-Type: application/json');
      }
    }

    return next();
  };
}

export async function readJsonObject(c: Context, allowEmpty: boolean): Promise<Record<string, unknown>> {
  const cl = Number(c.req.header('content-length'));
  if (Number.isFinite(cl) && cl > MAX_JSON_BODY_BYTES) {
    throw new HttpApiError(413, 'payload_too_large', 'Request body exceeds 256 KiB limit');
  }
  const hasJsonCt = isJsonContentType(c.req.header('content-type'));
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (c.req.raw.body) {
    const reader = c.req.raw.body.getReader();
    try {
      for (let step = await reader.read(); !step.done; step = await reader.read()) {
        if (!step.value?.byteLength) continue;
        if (!hasJsonCt) {
          await reader.cancel().catch(() => {});
          throw new HttpApiError(415, 'unsupported_media_type', 'Mutation requests with a body must use Content-Type: application/json');
        }
        if ((total += step.value.byteLength) > MAX_JSON_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          throw new HttpApiError(413, 'payload_too_large', 'Request body exceeds 256 KiB limit');
        }
        chunks.push(step.value);
      }
    } finally { reader.releaseLock(); }
  }
  const combined = new Uint8Array(total);
  for (let i = 0, off = 0; i < chunks.length; off += chunks[i++]!.byteLength) combined.set(chunks[i]!, off);
  const text = new TextDecoder().decode(combined).trim();
  if (!text) {
    if (allowEmpty) return {};
    throw new HttpApiError(400, 'invalid_json', 'Request body must be valid JSON');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new HttpApiError(400, 'invalid_json', 'Request body must be valid JSON'); }
  if (!isPlainObject(parsed)) throw new HttpApiError(400, 'invalid_body', 'Request body must be a JSON object');
  return parsed;
}

export const optString = (raw: unknown, field: string): string | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') throw new HttpApiError(400, `invalid_${field}`, `${field} must be a string`);
  return raw.trim() || undefined;
};

export const optBool = (raw: unknown, field: string): boolean | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') throw new HttpApiError(400, `invalid_${field}`, `${field} must be a boolean`);
  return raw;
};

export function optStringList(raw: unknown, field: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new HttpApiError(400, `invalid_${field}`, `${field} must be an array of strings`);
  const seen = new Set<string>(), out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new HttpApiError(400, `invalid_${field}`, `${field} entries must be strings`);
    const s = item.trim();
    if (s && !seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out;
}

type WorkOrderProvenanceExt = WorkOrderRecord & { readonly accountSlot?: number | null; readonly workerModel?: string | null };

export function sortWorkOrders(orders: readonly WorkOrderRecord[]): WorkOrderRecord[] {
  return [...orders].sort((a, b) =>
    (parseIsoMs(b.updatedAt) - parseIsoMs(a.updatedAt))
    || ((STATUS_TIE_RANK[a.status] ?? 99) - (STATUS_TIE_RANK[b.status] ?? 99))
    || (parseIsoMs(b.createdAt) - parseIsoMs(a.createdAt))
    || a.id.localeCompare(b.id));
}

function readProvenance(wo: WorkOrderRecord): { readonly accountSlot: number | null; readonly workerModel: string | null } {
  const ext = wo as WorkOrderProvenanceExt;
  const accountSlot = typeof ext.accountSlot === 'number' && Number.isInteger(ext.accountSlot) && ext.accountSlot >= 0 ? ext.accountSlot : null;
  return { accountSlot, workerModel: nonEmpty(ext.workerModel) };
}

export function matchCloudSummary(wo: WorkOrderRecord, cloudById: ReadonlyMap<string, CloudFeedbackSummaryLite>): CloudFeedbackSummaryLite | null {
  const primaryTid = wo.primaryThreadId ?? wo.threadIds[0] ?? null;
  return (primaryTid ? cloudById.get(primaryTid) : undefined)
    ?? wo.threadIds.map(id => cloudById.get(id)).find((v): v is CloudFeedbackSummaryLite => v !== undefined) ?? null;
}

const readCloudMeta = (cloud: Pick<CloudFeedbackSummaryLite, 'status' | 'progressNote'> | null | undefined) => ({
  cloudStatus: nonEmpty(cloud?.status), cloudProgressNote: nonEmpty(cloud?.progressNote),
});

export function resolveEffectiveKind(
  wo: WorkOrderRecord,
  cloud: Pick<CloudFeedbackSummaryLite, 'kind'> | null | undefined,
): FeedbackKind {
  if (wo.kind === 'requirement' || wo.status === 'collected') return 'requirement';
  if (wo.kind === undefined && cloud?.kind === 'requirement') return 'requirement';
  return 'feedback';
}

export function computeNeedsDigest(
  kind: FeedbackKind,
  updatedAt: string,
  digestUpdatedAt: string | null | undefined,
): boolean {
  if (kind !== 'requirement') return false;
  if (!digestUpdatedAt) return true;
  const digMs = Date.parse(digestUpdatedAt);
  if (!Number.isFinite(digMs)) return true;
  const updMs = Date.parse(updatedAt);
  return Number.isFinite(updMs) && updMs > digMs;
}

export function readRequirementMeta(
  wo: WorkOrderRecord,
  cloud: CloudFeedbackSummaryLite | null | undefined,
) {
  const kind = resolveEffectiveKind(wo, cloud);
  const topic = nonEmpty(cloud?.topic);
  const priority: RequirementPriority | null =
    cloud?.priority === 'high' || cloud?.priority === 'medium' || cloud?.priority === 'low' ? cloud.priority : null;
  const aiSummary = nonEmpty(cloud?.aiSummary);
  const relatedIds = Array.isArray(cloud?.relatedIds)
    ? cloud.relatedIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
  const digestUpdatedAt = nonEmpty(cloud?.digestUpdatedAt);
  const contributors = Array.isArray(cloud?.contributors)
    ? cloud.contributors.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
  const messageCount = typeof cloud?.messageCount === 'number' && Number.isFinite(cloud.messageCount) ? cloud.messageCount : undefined;
  const evidenceCount = typeof cloud?.evidenceCount === 'number' && Number.isFinite(cloud.evidenceCount) ? cloud.evidenceCount : undefined;
  const effectiveUpdatedAt = nonEmpty(cloud?.updatedAt) ?? wo.updatedAt;
  const needsDigest = computeNeedsDigest(kind, effectiveUpdatedAt, digestUpdatedAt);
  return {
    kind, topic, priority, aiSummary, relatedIds, digestUpdatedAt, contributors,
    ...(messageCount !== undefined ? { messageCount } : {}),
    ...(evidenceCount !== undefined ? { evidenceCount } : {}),
    needsDigest,
  };
}

export function filterAndSortByBucket(
  orders: readonly WorkOrderRecord[],
  bucket: InboxBucketKey,
  cloudById: ReadonlyMap<string, CloudFeedbackSummaryLite>,
): WorkOrderRecord[] {
  if (bucket === 'all') return [...orders];
  if (bucket === 'requirements') {
    return orders
      .filter(wo => wo.status !== 'shipped' && wo.status !== 'dropped' && resolveEffectiveKind(wo, matchCloudSummary(wo, cloudById)) === 'requirement')
      .sort((a, b) =>
        (priorityRank(matchCloudSummary(a, cloudById)?.priority) - priorityRank(matchCloudSummary(b, cloudById)?.priority))
        || (parseIsoMs(b.updatedAt) - parseIsoMs(a.updatedAt))
        || (parseIsoMs(b.createdAt) - parseIsoMs(a.createdAt))
        || a.id.localeCompare(b.id));
  }
  return orders.filter(wo => BUCKET_STATUSES[bucket].has(wo.status));
}

export const serializeWorkOrder = (
  wo: WorkOrderRecord,
  cloud: CloudFeedbackSummaryLite | null | undefined,
  liveProgress: WorkerLiveProgress | null,
  metrics?: WorkOrderMetrics,
) => ({
  ...wo, ...readProvenance(wo), ...readCloudMeta(cloud), ...readRequirementMeta(wo, cloud),
  liveProgress, ...(metrics ? { metrics } : {}),
});

export interface BatchHistorySources {
  readonly eventsByWo: ReadonlyMap<string, WorkOrderEventRecord[]>;
  readonly processedByThread: ReadonlyMap<string, ProcessedEventRecord[]>;
  readonly outboxByWo: ReadonlyMap<string, CloudOutboxRecord[]>;
  readonly outboxByThread: ReadonlyMap<string, CloudOutboxRecord[]>;
}

export function loadBatchHistorySources(store: DaemonStoreApi): BatchHistorySources {
  const eventsByWo = new Map<string, WorkOrderEventRecord[]>();
  for (const ev of store.listWorkOrderEvents?.() ?? []) {
    const list = eventsByWo.get(ev.workOrderId);
    if (list) list.push(ev);
    else eventsByWo.set(ev.workOrderId, [ev]);
  }
  const processedByThread = new Map<string, ProcessedEventRecord[]>();
  for (const pe of store.listProcessedEventsForThreads?.() ?? []) {
    const list = processedByThread.get(pe.threadId);
    if (list) list.push(pe);
    else processedByThread.set(pe.threadId, [pe]);
  }
  const outboxByWo = new Map<string, CloudOutboxRecord[]>();
  const outboxByThread = new Map<string, CloudOutboxRecord[]>();
  for (const ob of store.listOutbox?.() ?? []) {
    const byWo = outboxByWo.get(ob.workOrderId);
    if (byWo) byWo.push(ob);
    else outboxByWo.set(ob.workOrderId, [ob]);
    const byTid = outboxByThread.get(ob.threadId);
    if (byTid) byTid.push(ob);
    else outboxByThread.set(ob.threadId, [ob]);
  }
  return { eventsByWo, processedByThread, outboxByWo, outboxByThread };
}

function collectThreadIds(wo: WorkOrderRecord): string[] {
  const ids = new Set<string>();
  if (wo.primaryThreadId) ids.add(wo.primaryThreadId);
  for (const tid of wo.threadIds) if (tid) ids.add(tid);
  return [...ids];
}

export function computeMetricsFromBatch(
  wo: WorkOrderRecord,
  cloud: Pick<CloudFeedbackSummaryLite, 'createdAt'> | null | undefined,
  sources: BatchHistorySources,
): WorkOrderMetrics {
  const tids = collectThreadIds(wo);
  const processedEvents: ProcessedEventRecord[] = [];
  const outboxSeen = new Set<number>();
  const outbox: CloudOutboxRecord[] = [];
  for (const ob of sources.outboxByWo.get(wo.id) ?? []) {
    if (!outboxSeen.has(ob.id)) { outboxSeen.add(ob.id); outbox.push(ob); }
  }
  for (const tid of tids) {
    for (const pe of sources.processedByThread.get(tid) ?? []) processedEvents.push(pe);
    for (const ob of sources.outboxByThread.get(tid) ?? []) {
      if (!outboxSeen.has(ob.id)) { outboxSeen.add(ob.id); outbox.push(ob); }
    }
  }
  return buildWorkOrderHistory({
    workOrder: wo,
    cloudCreatedAt: cloud?.createdAt ?? null,
    events: sources.eventsByWo.get(wo.id) ?? [],
    processedEvents,
    outbox,
  }).metrics;
}

export function computeSingleWorkOrderHistory(
  store: DaemonStoreApi,
  wo: WorkOrderRecord,
  thread: CloudFeedbackDetailLite | null,
): { readonly metrics: WorkOrderMetrics; readonly rounds: readonly WorkOrderRound[] } {
  const tids = collectThreadIds(wo);
  const events = store.listWorkOrderEvents?.(wo.id) ?? [];
  const processedEvents = store.listProcessedEventsForThreads?.(tids) ?? [];
  const outbox = store.listOutbox?.({ workOrderId: wo.id }) ?? [];
  return buildWorkOrderHistory({
    workOrder: wo,
    cloudCreatedAt: thread?.createdAt ?? null,
    cloudResolutionNote: thread?.resolutionNote ?? null,
    messages: thread?.messages ?? [],
    events,
    processedEvents,
    outbox,
  });
}

export function computeCounts(orders: readonly WorkOrderRecord[]) {
  const c = { triaging: 0, needsHuman: 0, readyReview: 0, inProgress: 0, needsInfo: 0, collected: 0, queued: 0, dropped: 0, shipped: 0, totalOpen: 0 };
  for (const wo of orders) {
    const k = COUNT_KEY[wo.status as keyof typeof COUNT_KEY];
    if (k) c[k] += 1;
    if (wo.status !== 'shipped' && wo.status !== 'dropped' && wo.status !== 'collected') c.totalOpen += 1;
  }
  return c;
}

function buildShotUrl(baseUrl: string, assetId: string | null | undefined, hasShot: boolean, tid: string | null): string | null {
  if (assetId) return `${baseUrl}/api/assets/${encodeURIComponent(assetId)}`;
  return hasShot && tid ? `${baseUrl}/api/feedback/${encodeURIComponent(tid)}/screenshot` : null;
}

const IMAGE_SHOT_EXTS = new Set(['png', 'jpeg', 'jpg', 'webp']);

export function buildDetailShots(baseUrl: string, thread: CloudFeedbackDetailLite | null, tid: string | null) {
  if (!thread) return [];
  const seen = new Set<string>();
  const out: Array<{ readonly label: string; readonly url: string; readonly note: string | null; readonly route: string | null }> = [];
  for (const msg of thread.messages ?? []) {
    for (const ev of msg.evidences ?? []) {
      const assetId = ev.assetId?.trim();
      if (!assetId || seen.has(assetId)) continue;
      const ext = ev.ext?.trim().toLowerCase();
      if (ext && !IMAGE_SHOT_EXTS.has(ext)) continue;
      seen.add(assetId);
      const kind = ev.kind?.trim();
      const idx = out.length + 1;
      const label = kind === 'file'
        ? `上传图片 #${idx}`
        : kind === 'frame' || !kind
          ? `反馈截图 #${idx}`
          : `${kind} #${idx}`;
      out.push({
        label,
        url: `${baseUrl}/api/assets/${encodeURIComponent(assetId)}`,
        note: ev.note ?? null, route: ev.route ?? thread.route ?? null,
      });
    }
  }
  if (out.length === 0) {
    const fallbackUrl = buildShotUrl(baseUrl, thread.primaryAssetId, thread.hasScreenshot, tid);
    if (fallbackUrl) out.push({ label: 'Primary screenshot', url: fallbackUrl, note: null, route: thread.route ?? null });
  }
  return out;
}

export function toInboxItem(
  wo: WorkOrderRecord,
  cloudById: ReadonlyMap<string, CloudFeedbackSummaryLite>,
  baseUrl: string,
  liveProgress: WorkerLiveProgress | null,
  metrics?: WorkOrderMetrics,
) {
  const primaryTid = wo.primaryThreadId ?? wo.threadIds[0] ?? null;
  const cloud = matchCloudSummary(wo, cloudById);
  const hasScreenshot = cloud?.hasScreenshot ?? false;
  return {
    workOrderId: wo.id, appId: wo.appId, title: wo.title, status: wo.status, track: wo.track,
    triageRoute: wo.triageRoute, triageReason: wo.triageReason, triageModel: wo.triageModel,
    triageCostCny: wo.triageCostCny, triageSummary: wo.triageSummary, acpSessionId: wo.acpSessionId,
    sessionRef: wo.sessionRef, manualControl: wo.manualControl, worktreePath: wo.worktreePath, injectedSkills: wo.injectedSkills,
    workerCostCny: wo.workerCostCny ?? null, workerSummary: wo.workerSummary, workerError: wo.workerError, ...readProvenance(wo),
    primaryThreadId: primaryTid, threadIds: wo.threadIds, route: cloud?.route ?? null, author: cloud?.author ?? null,
    ...readCloudMeta(cloud), ...readRequirementMeta(wo, cloud), hasScreenshot, screenshotUrl: buildShotUrl(baseUrl, cloud?.primaryAssetId, hasScreenshot, primaryTid),
    liveProgress, consoleErrorCount: 0, createdAt: wo.createdAt, updatedAt: wo.updatedAt,
    ...(metrics ? { metrics } : {}),
  };
}

export async function proxyBinary(
  c: Context,
  fetcher: (() => Promise<{ readonly bytes: Uint8Array; readonly mime: string } | null>) | undefined,
  label: string,
  logger?: DaemonLogger,
): Promise<Response> {
  if (!fetcher) return c.json({ ok: false, code: 'not_found', error: `${label} not found` }, 404);
  try {
    const fetched = await fetcher();
    if (!fetched) return c.json({ ok: false, code: 'not_found', error: `${label} not found` }, 404);
    return new Response(new Uint8Array(fetched.bytes), {
      status: 200,
      headers: { 'Content-Type': fetched.mime, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff' },
    });
  } catch (err) {
    logger?.warn(`failed to fetch ${label}`, { error: errMsg(err) });
    return c.json({ ok: false, code: 'upstream_error', error: `Failed to fetch ${label}` }, 502);
  }
}
