import { errMsg, isPlainObject, resolveHomeDir } from './env';
import { terminalTakeover } from './handoff-terminal';
import { MAX_ASSET_BYTES, REQUIREMENT_PRIORITIES, type FeedbackKind } from '@shipbox/core';
import type { Context, MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import {
  type DaemonLocalConfig, type DaemonLogger, type DaemonStoreApi,
  type WorkOrderDelivery, type WorkOrderEventRecord, type WorkOrderMetrics, type WorkOrderRecord, type WorkOrderRun, type WorkOrderStatus,
} from './types';
import type { CloudFeedbackDetailLite, CloudFeedbackSummaryLite, DaemonHttpServerDeps, WorkerLiveProgress } from './http-api';
import { noteFileUrl } from './operator-notes';
import { buildWorkOrderHistory } from './work-order-history';
import { cleanDeliverySummary, extractConciseResolution } from './work-order-overview';
import { type ActionContext, workOrderActions, workOrderTakeover } from './work-order-eligibility';
import type { OrderReview } from './order-review';
import { deliveryIssue, workOrderStage } from './work-order-stage';
import { isErrorOrder } from './intake-sources';
import type { OrderUndo, WorkOrderRecovery } from './client';
import { collectWorkOrderThreadIds, resolvePrimaryThreadId } from './work-order-state';

const MAX_JSON_BODY_BYTES = 256 * 1024;
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ALLOWED_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const BUCKET_STATUSES = {
  actionable: new Set<WorkOrderStatus>(['needs_human', 'ready_review', 'triaging']),
  active: new Set<WorkOrderStatus>(['queued', 'in_progress', 'coordinating', 'verifying']),
  waiting: new Set<WorkOrderStatus>(['needs_info']),
  archived: new Set<WorkOrderStatus>(['shipped', 'dropped']),
};

const COUNT_KEY = {
  triaging: 'triaging', needs_human: 'needsHuman', ready_review: 'readyReview',
  in_progress: 'inProgress', coordinating: 'inProgress', verifying: 'inProgress',
  needs_info: 'needsInfo', collected: 'collected', queued: 'queued', dropped: 'dropped', shipped: 'shipped',
} as const;

const STATUS_TIE_RANK: Readonly<Record<WorkOrderStatus, number>> = {
  ready_review: 0, needs_human: 1, triaging: 2, in_progress: 3, coordinating: 4, verifying: 5,
  queued: 6, needs_info: 7, collected: 8, shipped: 9, dropped: 10,
};

export class HttpApiError extends Error {
  constructor(readonly status: ContentfulStatusCode, readonly code: string, message: string) {
    super(message);
    this.name = 'HttpApiError';
  }
}

export function assertUnblocked(blocker: { code: string; message: string } | null) {
  if (blocker) throw new HttpApiError(409, blocker.code, blocker.message);
}

const nonEmpty = (s?: string | null) => s?.trim() || null;
const parseIsoMs = (iso: string): number => { const ms = Date.parse(iso); return Number.isFinite(ms) ? ms : 0; };

function isAllowedLoopbackOrigin(origin: string) {
  const url = URL.parse(origin);
  return url?.protocol === 'http:' && ALLOWED_LOOPBACK_HOSTS.has(url.hostname)
    && !url.username && !url.password && !url.search && !url.hash && url.pathname === '/';
}

function requireJson(c: Context) {
  if (c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    throw new HttpApiError(415, 'unsupported_media_type', 'Mutation requests with a body must use Content-Type: application/json');
  }
}

/** Anything that did not come straight from this computer. Tailscale sets these headers itself and drops copies sent by the visitor. */
export function isRemoteRequest(c: Context) {
  return !ALLOWED_LOOPBACK_HOSTS.has(new URL(c.req.url).hostname)
    || ['tailscale-user-login', 'x-forwarded-for', 'x-forwarded-host'].some(name => c.req.header(name) !== undefined);
}

/** Paths and commands decide what runs on this computer, so only this computer may change them. */
export function assertRemotePolicyPatch(patch: DaemonLocalConfig) {
  JSON.stringify(patch, (key, value: unknown) => {
    if (/Command$|^(hooksModule|repoPaths|sourceArchives|agentFind|shipboxRepoPath|httpPort|remoteUsers|remoteDevices|consoleFeedback)$/.test(key)) {
      throw new HttpApiError(403, 'local_only_setting', '命令和路径只能在运行 Shipbox 的电脑上改。');
    }
    return value;
  });
}

export const accessGuard = (access: () => Pick<DaemonLocalConfig, 'remoteUsers' | 'remoteDevices'>): MiddlewareHandler => async (c, next) => {
  const remote = isRemoteRequest(c);
  if (remote) {
    const login = c.req.header('tailscale-user-login')?.trim().toLowerCase();
    const { remoteUsers, remoteDevices } = access();
    if (!login || !remoteUsers?.some(user => user.toLowerCase() === login)) {
      throw new HttpApiError(403, 'forbidden_user', '这个账号不能打开这里的 Shipbox。');
    }
    if (remoteDevices && !remoteDevices.includes(c.req.header('x-forwarded-for')?.trim() ?? '')) {
      throw new HttpApiError(403, 'forbidden_device', '这台设备不能打开这里的 Shipbox。');
    }
  }
  if (SAFE_HTTP_METHODS.has(c.req.method)) return next();
  const site = c.req.header('sec-fetch-site')?.trim().toLowerCase();
  if (site !== undefined && site !== 'same-origin' && site !== 'none') {
    throw new HttpApiError(403, 'forbidden_origin', `Cross-site mutation rejected (Sec-Fetch-Site: ${site || 'empty'})`);
  }
  const origin = c.req.header('origin');
  if (remote ? origin !== `https://${c.req.header('host')}` : origin !== undefined && !isAllowedLoopbackOrigin(origin)) {
    throw new HttpApiError(403, 'forbidden_origin', 'Forbidden Origin for mutation');
  }
  if (Number(c.req.header('content-length')) > 0) requireJson(c);
  return next();
};

function checkSize(bytes: number, max: number) {
  if (bytes > max) throw new HttpApiError(413, 'payload_too_large', `Request body exceeds ${max / 1024} KiB limit`);
}

export async function readJsonObject(c: Context, allowEmpty = true, maxBytes = MAX_JSON_BODY_BYTES): Promise<Record<string, unknown>> {
  checkSize(Number(c.req.header('content-length')), maxBytes);
  const chunks: Uint8Array[] = [];
  let total = 0;
  await c.req.raw.body?.pipeTo(new WritableStream({
    write(chunk) {
      if (!chunk.byteLength) return;
      if (!total) requireJson(c);
      total += chunk.byteLength;
      checkSize(total, maxBytes);
      chunks.push(chunk);
    },
  }));
  const text = Buffer.concat(chunks, total).toString('utf8').trim();
  if (!text && allowEmpty) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new HttpApiError(400, 'invalid_json', 'Request body must be valid JSON'); }
  if (!isPlainObject(parsed)) throw new HttpApiError(400, 'invalid_body', 'Request body must be a JSON object');
  return parsed;
}

/** Base64 in JSON, so the check that keeps other sites from posting here covers files too. */
export async function readAsset(c: Context) {
  const body = await readJsonObject(c, false, MAX_ASSET_BYTES * 1.4);
  const name = optString(body.name, 'name'), data = optString(body.data, 'data');
  if (!name || !data) throw new HttpApiError(400, 'invalid_asset', 'name and data are required');
  return { appId: optString(body.appId, 'appId'), name, bytes: new Uint8Array(Buffer.from(data, 'base64')) };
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
  if (raw.some(item => typeof item !== 'string')) {
    throw new HttpApiError(400, `invalid_${field}`, `${field} entries must be strings`);
  }
  return [...new Set(raw.map(s => s.trim()).filter(Boolean))];
}

export function computeOwnCostCny(wo: WorkOrderRecord, runs?: readonly WorkOrderRun[]): number {
  const worker = Math.max(0, wo.workerCostCny ?? 0);
  const triage = Math.max(0, wo.triageCostCny ?? 0);
  const deepWorker = (runs ?? [])
    .filter(r => (r.model ?? '').toLowerCase().includes('deepseek') && typeof r.costCny === 'number' && Number.isFinite(r.costCny))
    .reduce((sum, r) => sum + Math.max(0, r.costCny ?? 0), 0);
  const deepTriage = (wo.triageModel ?? '').toLowerCase().includes('deepseek') ? triage : 0;
  const own = worker + triage - (deepWorker + deepTriage) * 0.8;
  return Math.round(Math.max(0, own) * 100) / 100;
}

export function serializeWorkOrder(
  wo: WorkOrderRecord, cloud: CloudFeedbackSummaryLite | null, liveProgress: WorkerLiveProgress | null, metrics: WorkOrderMetrics,
  review: OrderReview | null, runs: readonly WorkOrderRun[] = [], deliveries: readonly WorkOrderDelivery[] = [], context: ActionContext,
  recovery: WorkOrderRecovery | null = null, homeDir = resolveHomeDir(), events: readonly WorkOrderEventRecord[] = [], undo: OrderUndo | null = null,
) {
  const kind: FeedbackKind = wo.status === 'collected' ? 'requirement' : wo.kind ?? cloud?.kind ?? 'feedback';
  const digestUpdatedAt = nonEmpty(cloud?.digestUpdatedAt);
  const digestTime = Date.parse(digestUpdatedAt ?? '');
  const updatedAt = nonEmpty(cloud?.updatedAt) ?? wo.updatedAt;
  // An order for a captured error has no feedback thread to name its source.
  const source = nonEmpty(cloud?.source) ?? (isErrorOrder(wo) ? 'error' : null);
  const issue = review?.kind === 'verify' ? null : deliveryIssue(wo, runs.at(-1), deliveries, events);
  const actions = workOrderActions(context, wo, issue?.deliveryAction);
  const phase = liveProgress && liveProgress.phase !== 'queued' ? liveProgress.phase : null;
  const workOrder = {
    ...wo, kind, liveProgress, metrics, review, stage: review?.kind === 'verify' ? 'deploy' as const : recovery?.action === 'check' ? 'verify' as const : workOrderStage(wo, phase, issue?.code ?? null, runs, deliveries),
    workerSummary: wo.status === 'shipped' ? cleanDeliverySummary(wo.workerSummary) : wo.workerSummary,
    verified: events.some(e => e.kind === 'check_completed'), undo,
    availableActions: actions.filter(a => !a.blocked).map(a => a.action), issue, takeover: workOrderTakeover(wo), terminal: terminalTakeover(homeDir, wo.sessionRef), recovery,
    ownCostCny: computeOwnCostCny(wo, runs),
    accountSlot: wo.accountSlot !== null && Number.isInteger(wo.accountSlot) && wo.accountSlot >= 0 ? wo.accountSlot : null,
    workerModel: nonEmpty(wo.workerModel),
    cloudStatus: nonEmpty(cloud?.status), cloudProgressNote: nonEmpty(cloud?.progressNote), source: source ?? undefined,
    resolvedCommit: nonEmpty(cloud?.resolvedCommit) ?? nonEmpty(wo.summaryCommitSha),
    cloudResolutionNote: nonEmpty(cloud?.resolutionNotePreview),
    topic: nonEmpty(cloud?.topic), priority: cloud?.priority ?? null, aiSummary: nonEmpty(cloud?.aiSummary),
    relatedIds: cloud?.relatedIds ?? [], contributors: cloud?.contributors ?? [],
    messageCount: cloud?.messageCount, evidenceCount: cloud?.evidenceCount, digestUpdatedAt,
    needsDigest: kind === 'requirement' && (!Number.isFinite(digestTime) || Date.parse(updatedAt) > digestTime),
  };
  return { workOrder, actions };
}

type ProjectedOrder = ReturnType<typeof serializeWorkOrder>['workOrder'];

function priorityRank(order: ProjectedOrder) {
  return order.priority ? REQUIREMENT_PRIORITIES.indexOf(order.priority) : REQUIREMENT_PRIORITIES.length;
}

interface ListEntry {
  workOrder: ProjectedOrder;
  cloud: CloudFeedbackSummaryLite | null;
}

const BUCKETS = [...Object.keys(BUCKET_STATUSES), 'requirements', 'all'];

export function parseBucket(raw = '') {
  const bucket = raw.trim().toLowerCase() || 'all';
  if (!BUCKETS.includes(bucket)) throw new HttpApiError(400, 'invalid_bucket', `bucket must be one of: ${BUCKETS.join(', ')}`);
  return bucket;
}

export function filterAndSortByBucket(orders: ListEntry[], key: string) {
  const requirements = key === 'requirements';
  if (requirements) orders = orders.filter(({ workOrder: wo }) => wo.kind === 'requirement' && !BUCKET_STATUSES.archived.has(wo.status));
  else if (Object.hasOwn(BUCKET_STATUSES, key)) {
    const statuses = BUCKET_STATUSES[key as keyof typeof BUCKET_STATUSES];
    orders = orders.filter(({ workOrder }) => statuses.has(workOrder.status)
      || (key === 'actionable' && needsDecisionFromPool(workOrder)));
  }
  return orders.sort(({ workOrder: a }, { workOrder: b }) =>
    (requirements ? priorityRank(a) - priorityRank(b) : 0)
    || parseIsoMs(b.updatedAt) - parseIsoMs(a.updatedAt)
    || (requirements ? 0 : STATUS_TIE_RANK[a.status] - STATUS_TIE_RANK[b.status])
    || parseIsoMs(b.createdAt) - parseIsoMs(a.createdAt)
    || a.id.localeCompare(b.id));
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

export function loadBatchHistorySources(store: DaemonStoreApi) {
  return {
    runs: groupBy(store.runs.list(), r => r.workOrderId),
    deliveries: groupBy(store.deliveries.list(), d => d.workOrderId),
    events: groupBy(store.listWorkOrderEvents(), e => e.workOrderId),
    outbox: groupBy(store.listOutbox(), o => o.workOrderId),
    processedByThread: groupBy(store.listProcessedEventsForThreads(), e => e.threadId),
  };
}

export type BatchHistorySources = ReturnType<typeof loadBatchHistorySources>;

export function computeMetricsFromBatch(
  wo: WorkOrderRecord,
  cloud: Pick<CloudFeedbackSummaryLite, 'createdAt'> | null | undefined,
  sources: BatchHistorySources,
): WorkOrderMetrics {
  return buildWorkOrderHistory({
    workOrder: wo,
    cloudCreatedAt: cloud?.createdAt,
    runs: sources.runs.get(wo.id),
    deliveries: sources.deliveries.get(wo.id),
    events: sources.events.get(wo.id),
    outbox: sources.outbox.get(wo.id),
    processedEvents: collectWorkOrderThreadIds(wo).flatMap(tid => sources.processedByThread.get(tid) ?? []),
  }).metrics;
}

export function computeSingleWorkOrderHistory(
  store: DaemonStoreApi,
  wo: WorkOrderRecord,
  thread: CloudFeedbackDetailLite | null,
) {
  return buildWorkOrderHistory({
    workOrder: wo,
    cloudCreatedAt: thread?.createdAt,
    cloudResolutionNote: thread?.resolutionNote,
    messages: thread?.messages,
    runs: store.runs.list(wo.id),
    deliveries: store.deliveries.list(wo.id),
    events: store.listWorkOrderEvents(wo.id),
    outbox: store.listOutbox({ workOrderId: wo.id }),
    processedEvents: store.listProcessedEventsForThreads(collectWorkOrderThreadIds(wo)),
  });
}

function needsDecisionFromPool(wo: Pick<WorkOrderRecord, 'status' | 'nextStep'>) {
  return wo.status === 'collected' && ['owner','review','retry'].includes(wo.nextStep?.kind ?? '');
}

function emptyCounts() {
  return { decisions: 0, checking: 0, technical: 0, triaging: 0, needsHuman: 0, readyReview: 0, inProgress: 0, needsInfo: 0, collected: 0, queued: 0, dropped: 0, shipped: 0, totalOpen: 0 };
}

export function countOrders(
  orders: Pick<WorkOrderRecord, 'id' | 'appId' | 'status' | 'manualControl' | 'nextStep' | 'workerError'>[],
  configuredApps: string[], appId?: string, progress?: Readonly<Record<string, WorkerLiveProgress>>,
) {
  const total = emptyCounts();
  const byApp = new Map(configuredApps.map(app => [app, emptyCounts()]));
  for (const wo of orders) {
    const app = byApp.get(wo.appId) ?? emptyCounts();
    byApp.set(wo.appId, app);
    const phase = progress?.[wo.id]?.phase;
    const status = wo.status === 'queued' && !wo.manualControl && phase && phase !== 'queued' ? 'in_progress' : wo.status;
    for (const counts of [app, total]) {
      counts[COUNT_KEY[status]]++;
      if (needsDecisionFromPool(wo)) counts.needsHuman++;
      if ((status === 'needs_human' || status === 'collected') && !wo.manualControl) {
        if (wo.nextStep?.kind === 'owner') counts.decisions++;
        else if (wo.nextStep?.kind === 'verify') counts.checking++;
        else if (wo.nextStep?.kind === 'retry' || wo.workerError) counts.technical++;
      }
      if (!BUCKET_STATUSES.archived.has(wo.status) && wo.status !== 'collected') counts.totalOpen++;
    }
  }
  const counts = appId ? byApp.get(appId) ?? emptyCounts() : total;
  return { counts, countsByApp: Object.fromEntries(byApp), apps: [...byApp.keys()].sort() };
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

export const buildNoteShots = (baseUrl: string, workOrderId: string, label: string, notes: readonly { readonly files?: readonly string[] }[]) => notes.flatMap(note => note.files ?? [])
  .filter(file => IMAGE_SHOT_EXTS.has(file.split('.').at(-1)!.toLowerCase()))
  .map((file, i) => ({
    label: `${label} #${i + 1}`, note: null, route: null,
    url: baseUrl + noteFileUrl(workOrderId, file),
  }));

export function buildProofShots(baseUrl: string, wo: WorkOrderRecord) {
  const proof = wo.proof;
  if (!proof || !proof.screenshots.length) return [];
  return proof.screenshots.map(s => ({
    label: s.label,
    url: `${baseUrl}/api/work-orders/${encodeURIComponent(wo.id)}/proof/${encodeURIComponent(s.file)}`,
    note: proof.reason ?? `${proof.tier} 验收实拍 (${proof.role} · ${s.viewport})`,
    route: proof.route,
    kind: 'proof' as const,
  }));
}

const USER_SUMMARY_HINT_RE = /USER_SUMMARY|更新说明|用户说明/;

function compactArchivedWorkerSummary(raw: string | null | undefined): string | null {
  if (!raw || !USER_SUMMARY_HINT_RE.test(raw)) return null;
  const concise = extractConciseResolution(raw);
  return concise ? `USER_SUMMARY: ${concise}` : null;
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const target = etag.replace(/^W\//, '');
  return header.split(',').some(part => {
    const tag = part.trim();
    return tag === '*' || tag.replace(/^W\//, '') === target;
  });
}

/** Conditional JSON response with weak ETag. Uses `no-store` so browsers never persist order data on disk. */
export function jsonWithEtag(c: Context, payload: unknown): Response {
  const body = JSON.stringify(payload);
  const etag = `W/"${Bun.hash(body).toString(36)}"`;
  const headers: Record<string, string> = { ETag: etag, 'Cache-Control': 'no-store' };
  if (matchesIfNoneMatch(c.req.header('if-none-match'), etag)) return new Response(null, { status: 304, headers });
  return new Response(body, { status: 200, headers: { ...headers, 'Content-Type': 'application/json; charset=UTF-8' } });
}

export function toInboxItem(wo: ProjectedOrder, cloud: CloudFeedbackSummaryLite | null, baseUrl: string, pendingNotes = 0, startsAfterRestart = false) {
  const {
    id, proof, executionEpoch: _epoch, activeRunId: _run, summaryCommitSha: _sha, workerTier: _tier, ...item
  } = wo;
  const primaryThreadId = resolvePrimaryThreadId(wo);
  const hasScreenshot = cloud?.hasScreenshot ?? false;
  const archived = wo.status === 'shipped' || wo.status === 'dropped';
  return {
    ...item,
    ...(archived ? {
      triageSummary: null,
      acceptance: null,
      ...(wo.status === 'shipped' ? { triageReason: null, workerSummary: compactArchivedWorkerSummary(wo.workerSummary) } : {}),
    } : {}),
    workOrderId: id, primaryThreadId, pendingNotes, startsAfterRestart, proofCount: proof?.screenshots.length ?? 0, workerCostCny: wo.workerCostCny ?? null,
    route: cloud?.route ?? null, author: cloud?.author ?? null, hasScreenshot,
    screenshotUrl: buildShotUrl(baseUrl, cloud?.primaryAssetId, hasScreenshot, primaryThreadId), consoleErrorCount: 0,
  };
}

export type InboxItem = ReturnType<typeof toInboxItem>;

export async function proxyBinary(
  c: Context,
  fetcher: DaemonHttpServerDeps['fetchCloudAsset'],
  id: string,
  label: string,
  logger?: DaemonLogger,
): Promise<Response> {
  try {
    const fetched = await fetcher?.(id);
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
