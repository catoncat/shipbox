import type { Database } from 'bun:sqlite';
import {
  canTransitionErrorGroup,
  type CorrelatedErrorSummary,
  type ErrorEventIngest,
  type ErrorGroupDetail,
  type ErrorGroupStatus,
  type ErrorGroupSummary,
  type ErrorSampleRecord,
  type ErrorSource,
  type ParsedErrorEvent,
} from '../../core/src/error-types';
import {
  normalizeErrorRoute,
  parseErrorEventIngest,
  parseErrorGroupStatus,
  parseErrorKind,
  parseErrorSource,
} from '../../core/src/error-validation';
import { BoundaryValidationError } from '../../core/src/boundary-error';

export interface IngestErrorResult {
  readonly created: boolean;
  readonly regressed: boolean;
  readonly group: ErrorGroupDetail;
}

export interface ListErrorGroupsFilter {
  readonly appId?: string;
  readonly status?: ErrorGroupStatus;
  readonly source?: ErrorSource;
  readonly sinceIso?: string;
  readonly limit?: number;
}

export interface UpdateErrorGroupPatch {
  readonly status?: ErrorGroupStatus;
  readonly resolvedInRelease?: string | null;
  readonly workOrderId?: string | null;
}

export interface CorrelatedErrorsResult {
  readonly items: readonly CorrelatedErrorSummary[];
  readonly matchedByRequestIdFingerprints: readonly string[];
}

interface ErrorGroupRow {
  fingerprint: string;
  app_id: string;
  source: string;
  kind: string;
  status: string;
  route: string;
  error_name: string;
  message_template: string;
  top_frame: string | null;
  first_release: string;
  last_release: string;
  resolved_in_release: string | null;
  count_total: number;
  work_order_id: string | null;
  linked_thread_ids_json: string;
  latest_samples_json: string;
  recent_hits_json: string;
  first_seen_at: string;
  last_seen_at: string;
}

interface RequestIndexRow {
  id: number;
  app_id: string;
  request_id: string;
  fingerprint: string;
  sample_json: string;
  created_at: string;
}

interface RecentHit {
  readonly ts: number;
  readonly s: string | null;
}

const RECENT_WINDOW_MS = 15 * 60 * 1000;
const MAX_RECENT_HITS = 500;
const MAX_SAMPLES = 3;
const MAX_LINKED_THREADS = 50;
const REQUEST_INDEX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const REQUEST_INDEX_MAX_ROWS = 2000;
const CORRELATION_WINDOW_MS = 2 * 60 * 1000;
const MAX_CORRELATED_ERRORS = 3;

function parseJsonArray<T>(raw: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseJsonObject<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as T)
      : null;
  } catch {
    return null;
  }
}

function isParsedErrorEvent(input: ErrorEventIngest | ParsedErrorEvent): input is ParsedErrorEvent {
  return (
    'fingerprint' in input
    && typeof input.fingerprint === 'string'
    && 'messageTemplate' in input
    && typeof input.messageTemplate === 'string'
  );
}

function pruneRecentHits(hits: readonly RecentHit[], cutoffMs: number): RecentHit[] {
  const kept = hits.filter((h) => typeof h.ts === 'number' && Number.isFinite(h.ts) && h.ts >= cutoffMs);
  return kept.length > MAX_RECENT_HITS ? kept.slice(-MAX_RECENT_HITS) : kept;
}

function computeRecentMetrics(
  hits: readonly RecentHit[],
  nowMs: number,
): { readonly count15m: number; readonly uniqueSessions15m: number } {
  const cutoffMs = nowMs - RECENT_WINDOW_MS;
  const active = hits.filter((h) => typeof h.ts === 'number' && Number.isFinite(h.ts) && h.ts >= cutoffMs);
  const sessions = new Set<string>();
  for (const hit of active) {
    if (hit.s) sessions.add(hit.s);
  }
  return { count15m: active.length, uniqueSessions15m: sessions.size };
}

function rowToSummary(row: ErrorGroupRow, nowMs: number): ErrorGroupSummary {
  const hits = parseJsonArray<RecentHit>(row.recent_hits_json);
  const { count15m, uniqueSessions15m } = computeRecentMetrics(hits, nowMs);
  return {
    fingerprint: row.fingerprint,
    appId: row.app_id,
    source: parseErrorSource(row.source),
    kind: parseErrorKind(row.kind),
    status: parseErrorGroupStatus(row.status),
    route: row.route,
    errorName: row.error_name,
    messageTemplate: row.message_template,
    topFrame: row.top_frame,
    firstRelease: row.first_release,
    lastRelease: row.last_release,
    resolvedInRelease: row.resolved_in_release,
    countTotal: row.count_total,
    count15m,
    uniqueSessions15m,
    workOrderId: row.work_order_id,
    linkedThreadIds: parseJsonArray<string>(row.linked_thread_ids_json),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

function rowToDetail(row: ErrorGroupRow, nowMs: number): ErrorGroupDetail {
  return {
    ...rowToSummary(row, nowMs),
    samples: parseJsonArray<ErrorSampleRecord>(row.latest_samples_json),
  };
}

function isIsoWithinWindow(iso: string, minMs: number, maxMs: number): boolean {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= minMs && ms <= maxMs;
}

function toCorrelatedSummary(
  group: ErrorGroupRow,
  sample: ErrorSampleRecord | null,
  requestId: string | null,
): CorrelatedErrorSummary {
  return {
    fingerprint: group.fingerprint,
    source: parseErrorSource(group.source),
    kind: parseErrorKind(group.kind),
    route: group.route,
    errorName: group.error_name,
    messageTemplate: group.message_template,
    topFrame: sample?.topFrame ?? group.top_frame,
    stack: sample?.stack ?? null,
    release: sample?.release || group.last_release,
    requestId,
    countTotal: group.count_total,
    lastSeenAt: group.last_seen_at,
  };
}

export class ErrorRepo {
  constructor(private readonly db: Database) {}

  initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS error_groups (
        fingerprint TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        source TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        route TEXT NOT NULL,
        error_name TEXT NOT NULL,
        message_template TEXT NOT NULL,
        top_frame TEXT,
        first_release TEXT NOT NULL,
        last_release TEXT NOT NULL,
        resolved_in_release TEXT,
        count_total INTEGER NOT NULL DEFAULT 1,
        work_order_id TEXT,
        linked_thread_ids_json TEXT NOT NULL DEFAULT '[]',
        latest_samples_json TEXT NOT NULL DEFAULT '[]',
        recent_hits_json TEXT NOT NULL DEFAULT '[]',
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_error_groups_app_status_last_seen
        ON error_groups (app_id, status, last_seen_at DESC);

      CREATE TABLE IF NOT EXISTS error_request_index (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        app_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        sample_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_error_request_index_app_req
        ON error_request_index (app_id, request_id);
      CREATE INDEX IF NOT EXISTS idx_error_request_index_req
        ON error_request_index (request_id);
      CREATE INDEX IF NOT EXISTS idx_error_request_index_created
        ON error_request_index (created_at);
    `);
  }

  ingestErrorEvent(input: ErrorEventIngest | ParsedErrorEvent): IngestErrorResult {
    const parsed = isParsedErrorEvent(input) ? input : parseErrorEventIngest(input);
    const nowMs = Date.now();
    const eventMs = Date.parse(parsed.ts);
    const cutoffMs = Math.max(nowMs, eventMs) - RECENT_WINDOW_MS;

    const sample: ErrorSampleRecord = {
      ts: parsed.ts,
      release: parsed.release,
      requestId: parsed.requestId,
      route: parsed.route,
      method: parsed.method,
      status: parsed.status,
      message: parsed.message,
      topFrame: parsed.topFrame,
      stack: parsed.stack,
      sessionHash: parsed.sessionHash,
      actorRole: parsed.actorRole,
    };

    return this.db.transaction((): IngestErrorResult => {
      const existing = this.db.query<ErrorGroupRow, [string]>(
        'SELECT * FROM error_groups WHERE fingerprint = ?',
      ).get(parsed.fingerprint);

      let created = false;
      let regressed = false;

      if (!existing) {
        created = true;
        const hits = pruneRecentHits([{ ts: eventMs, s: parsed.sessionHash }], cutoffMs);
        this.db.run(
          `INSERT INTO error_groups (
             fingerprint, app_id, source, kind, status, route, error_name, message_template,
             top_frame, first_release, last_release, resolved_in_release, count_total,
             work_order_id, linked_thread_ids_json, latest_samples_json, recent_hits_json,
             first_seen_at, last_seen_at
           ) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, NULL, 1, NULL, '[]', ?, ?, ?, ?)`,
          [
            parsed.fingerprint,
            parsed.appId,
            parsed.source,
            parsed.kind,
            parsed.route,
            parsed.errorName,
            parsed.messageTemplate,
            parsed.topFrame,
            parsed.release,
            parsed.release,
            JSON.stringify([sample]),
            JSON.stringify(hits),
            parsed.ts,
            parsed.ts,
          ],
        );
      } else {
        const currentStatus = parseErrorGroupStatus(existing.status);
        const hasKnownRelease = parsed.release !== '' && parsed.release !== 'unknown';
        regressed =
          currentStatus === 'resolved'
          && hasKnownRelease
          && parsed.release !== existing.resolved_in_release;
        const nextStatus: ErrorGroupStatus = regressed ? 'open' : currentStatus;
        const nextLastRelease = hasKnownRelease ? parsed.release : existing.last_release;
        const nextFirstSeen = parsed.ts < existing.first_seen_at ? parsed.ts : existing.first_seen_at;
        const nextLastSeen = parsed.ts > existing.last_seen_at ? parsed.ts : existing.last_seen_at;
        const existingSamples = parseJsonArray<ErrorSampleRecord>(existing.latest_samples_json);
        const nextSamples = [sample, ...existingSamples].slice(0, MAX_SAMPLES);
        const existingHits = parseJsonArray<RecentHit>(existing.recent_hits_json);
        const nextHits = pruneRecentHits([...existingHits, { ts: eventMs, s: parsed.sessionHash }], cutoffMs);

        this.db.run(
          `UPDATE error_groups
           SET status = ?,
               last_release = ?,
               count_total = count_total + 1,
               latest_samples_json = ?,
               recent_hits_json = ?,
               first_seen_at = ?,
               last_seen_at = ?
           WHERE fingerprint = ?`,
          [
            nextStatus,
            nextLastRelease,
            JSON.stringify(nextSamples),
            JSON.stringify(nextHits),
            nextFirstSeen,
            nextLastSeen,
            parsed.fingerprint,
          ],
        );
      }

      if (parsed.requestId) {
        this.db.run(
          `INSERT INTO error_request_index (app_id, request_id, fingerprint, sample_json, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          [parsed.appId, parsed.requestId, parsed.fingerprint, JSON.stringify(sample), parsed.ts],
        );
        const expireIso = new Date(Math.max(nowMs, eventMs) - REQUEST_INDEX_MAX_AGE_MS).toISOString();
        this.db.run('DELETE FROM error_request_index WHERE created_at < ?', [expireIso]);
        this.db.run(
          `DELETE FROM error_request_index
           WHERE id <= (
             SELECT id FROM error_request_index ORDER BY id DESC LIMIT 1 OFFSET ?
           )`,
          [REQUEST_INDEX_MAX_ROWS],
        );
      }

      const saved = this.db.query<ErrorGroupRow, [string]>(
        'SELECT * FROM error_groups WHERE fingerprint = ?',
      ).get(parsed.fingerprint);
      if (!saved) {
        throw new Error(`Failed to read back error group ${parsed.fingerprint}`);
      }
      return { created, regressed, group: rowToDetail(saved, nowMs) };
    })();
  }

  listErrorGroups(filter: ListErrorGroupsFilter = {}): ErrorGroupSummary[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];
    if (filter.appId) {
      conditions.push('app_id = ?');
      params.push(filter.appId);
    }
    if (filter.status) {
      conditions.push('status = ?');
      params.push(filter.status);
    }
    if (filter.source) {
      conditions.push('source = ?');
      params.push(filter.source);
    }
    if (filter.sinceIso) {
      conditions.push('last_seen_at >= ?');
      params.push(filter.sinceIso);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(200, Math.max(1, Math.trunc(filter.limit ?? 50)));
    const rows = this.db.query<ErrorGroupRow, (string | number)[]>(
      `SELECT * FROM error_groups ${where} ORDER BY last_seen_at DESC, fingerprint ASC LIMIT ?`,
    ).all(...params, limit);
    const nowMs = Date.now();
    return rows.map((row) => rowToSummary(row, nowMs));
  }

  getErrorGroupByKey(key: string, appId?: string): ErrorGroupDetail | null {
    const clean = key.trim();
    if (!clean || clean.length > 120) return null;
    const cleanAppId = appId?.trim() || undefined;
    const direct = cleanAppId
      ? this.db.query<ErrorGroupRow, [string, string]>(
          'SELECT * FROM error_groups WHERE fingerprint = ? AND app_id = ?',
        ).get(clean, cleanAppId)
      : this.db.query<ErrorGroupRow, [string]>(
          'SELECT * FROM error_groups WHERE fingerprint = ?',
        ).get(clean);
    if (direct) return rowToDetail(direct, Date.now());

    let indexed: { fingerprint: string } | null = null;
    if (cleanAppId) {
      indexed = this.db.query<{ fingerprint: string }, [string, string]>(
        'SELECT fingerprint FROM error_request_index WHERE request_id = ? AND app_id = ? ORDER BY id DESC LIMIT 1',
      ).get(clean, cleanAppId) ?? null;
    } else {
      const distinctApps = this.db.query<{ app_id: string }, [string]>(
        'SELECT DISTINCT app_id FROM error_request_index WHERE request_id = ? LIMIT 2',
      ).all(clean);
      if (distinctApps.length > 1) {
        throw new BoundaryValidationError(
          'ambiguous_app_id',
          'Multiple apps matched this request_id; specify appId to disambiguate',
          409,
        );
      }
      indexed = this.db.query<{ fingerprint: string }, [string]>(
        'SELECT fingerprint FROM error_request_index WHERE request_id = ? ORDER BY id DESC LIMIT 1',
      ).get(clean) ?? null;
    }
    if (!indexed) return null;

    const viaReq = this.db.query<ErrorGroupRow, [string]>(
      'SELECT * FROM error_groups WHERE fingerprint = ?',
    ).get(indexed.fingerprint);
    return viaReq ? rowToDetail(viaReq, Date.now()) : null;
  }

  updateErrorGroup(fingerprint: string, patch: UpdateErrorGroupPatch): ErrorGroupDetail | null {
    const clean = fingerprint.trim();
    if (!clean || clean.length > 64) return null;
    const existing = this.db.query<ErrorGroupRow, [string]>(
      'SELECT * FROM error_groups WHERE fingerprint = ?',
    ).get(clean);
    if (!existing) return null;

    const currentStatus = parseErrorGroupStatus(existing.status);
    const nextStatus = patch.status ?? currentStatus;
    if (!canTransitionErrorGroup(currentStatus, nextStatus)) {
      throw new BoundaryValidationError(
        'invalid_transition',
        `Cannot transition error group from '${currentStatus}' to '${nextStatus}'`,
        409,
      );
    }

    const nextResolvedInRelease =
      patch.resolvedInRelease !== undefined ? patch.resolvedInRelease : existing.resolved_in_release;
    const nextWorkOrderId =
      patch.workOrderId !== undefined ? patch.workOrderId : existing.work_order_id;

    this.db.run(
      `UPDATE error_groups
       SET status = ?, resolved_in_release = ?, work_order_id = ?
       WHERE fingerprint = ?`,
      [nextStatus, nextResolvedInRelease, nextWorkOrderId, clean],
    );

    const updated = this.db.query<ErrorGroupRow, [string]>(
      'SELECT * FROM error_groups WHERE fingerprint = ?',
    ).get(clean);
    return updated ? rowToDetail(updated, Date.now()) : null;
  }

  linkThreadToErrorGroup(fingerprint: string, threadId: string): void {
    const cleanFp = fingerprint.trim();
    const cleanThread = threadId.trim();
    if (!cleanFp || !cleanThread) return;
    const existing = this.db.query<{ linked_thread_ids_json: string }, [string]>(
      'SELECT linked_thread_ids_json FROM error_groups WHERE fingerprint = ?',
    ).get(cleanFp);
    if (!existing) return;
    const current = parseJsonArray<string>(existing.linked_thread_ids_json);
    if (current.includes(cleanThread)) return;
    const next = [...current, cleanThread].slice(-MAX_LINKED_THREADS);
    this.db.run(
      'UPDATE error_groups SET linked_thread_ids_json = ? WHERE fingerprint = ?',
      [JSON.stringify(next), cleanFp],
    );
  }

  findCorrelatedErrorsDetailed(
    appId: string,
    requestIds: readonly string[],
    route: string,
    createdAtIso: string,
  ): CorrelatedErrorsResult {
    const items: CorrelatedErrorSummary[] = [];
    const seen = new Set<string>();
    const matchedByRequestIdFingerprints: string[] = [];

    const uniqueReqIds = [...new Set(requestIds.map((r) => r.trim()).filter(Boolean))].slice(0, 20);
    if (uniqueReqIds.length > 0) {
      const placeholders = uniqueReqIds.map(() => '?').join(', ');
      const indexRows = this.db.query<RequestIndexRow, string[]>(
        `SELECT * FROM error_request_index
         WHERE app_id = ? AND request_id IN (${placeholders})
         ORDER BY id DESC`,
      ).all(appId, ...uniqueReqIds);

      for (const idxRow of indexRows) {
        if (items.length >= MAX_CORRELATED_ERRORS) break;
        if (seen.has(idxRow.fingerprint)) continue;
        const group = this.db.query<ErrorGroupRow, [string, string]>(
          'SELECT * FROM error_groups WHERE fingerprint = ? AND app_id = ?',
        ).get(idxRow.fingerprint, appId);
        if (!group) continue;
        const sample = parseJsonObject<ErrorSampleRecord>(idxRow.sample_json);
        seen.add(group.fingerprint);
        matchedByRequestIdFingerprints.push(group.fingerprint);
        items.push(toCorrelatedSummary(group, sample, idxRow.request_id));
      }
    }

    const centerMs = Date.parse(createdAtIso);
    if (items.length < MAX_CORRELATED_ERRORS && route.trim() && Number.isFinite(centerMs)) {
      const normalizedRoute = normalizeErrorRoute(route);
      const minMs = centerMs - CORRELATION_WINDOW_MS;
      const maxMs = centerMs + CORRELATION_WINDOW_MS;
      const minIso = new Date(minMs).toISOString();
      const maxIso = new Date(maxMs).toISOString();

      const candidates = this.db.query<ErrorGroupRow, [string, string, string, string]>(
        `SELECT * FROM error_groups
         WHERE app_id = ?
           AND source = 'backend'
           AND kind = 'http_5xx'
           AND route = ?
           AND last_seen_at >= ?
           AND first_seen_at <= ?
         ORDER BY last_seen_at DESC
         LIMIT 10`,
      ).all(appId, normalizedRoute, minIso, maxIso);

      for (const group of candidates) {
        if (items.length >= MAX_CORRELATED_ERRORS) break;
        if (seen.has(group.fingerprint)) continue;

        const samples = parseJsonArray<ErrorSampleRecord>(group.latest_samples_json);
        const hits = parseJsonArray<RecentHit>(group.recent_hits_json);
        const matchingSample = samples.find((s) => isIsoWithinWindow(s.ts, minMs, maxMs));
        const hasHitInWindow =
          Boolean(matchingSample)
          || isIsoWithinWindow(group.last_seen_at, minMs, maxMs)
          || isIsoWithinWindow(group.first_seen_at, minMs, maxMs)
          || hits.some((h) => typeof h.ts === 'number' && h.ts >= minMs && h.ts <= maxMs);

        if (!hasHitInWindow) continue;
        const chosenSample = matchingSample ?? samples[0] ?? null;
        seen.add(group.fingerprint);
        items.push(toCorrelatedSummary(group, chosenSample, chosenSample?.requestId ?? null));
      }
    }

    return { items, matchedByRequestIdFingerprints };
  }

  findCorrelatedErrorsForFeedback(
    appId: string,
    requestIds: readonly string[],
    route: string,
    createdAtIso: string,
  ): CorrelatedErrorSummary[] {
    return [...this.findCorrelatedErrorsDetailed(appId, requestIds, route, createdAtIso).items];
  }
}
