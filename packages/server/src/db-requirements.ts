import type { Database } from 'bun:sqlite';
import type { FeedbackSummaryItem, RequirementsDigestResponse } from '../../core/src/types';
import { type FeedbackRow, mapRowToSummary } from './db-thread-mappers';

export interface RequirementsDigestOptions {
  readonly appId?: string;
  readonly limit?: number;
  readonly historyLimit?: number;
}

const ACTIVE_STATUSES_SQL = "status IN ('open', 'needs_info', 'in_progress')";
const PRIORITY_RANK_SQL = "CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 WHEN 'low' THEN 2 ELSE 3 END";

function clampLimit(raw: number | undefined, fallback: number, max: number): number {
  return Math.min(max, Math.max(1, Math.trunc(raw ?? fallback)));
}

function querySummaries(db: Database, where: string, orderBy: string, appId: string | undefined, limit: number): FeedbackSummaryItem[] {
  const appSql = appId ? 'AND app_id = ?' : '';
  const params: (string | number)[] = appId ? [appId, limit] : [limit];
  return db.query<FeedbackRow, (string | number)[]>(
    `SELECT * FROM feedback WHERE ${where} ${appSql} ORDER BY ${orderBy}, created_at DESC, rowid DESC LIMIT ?`,
  ).all(...params).map(row => mapRowToSummary(db, row));
}

export function getRequirementsDigest(db: Database, opts: RequirementsDigestOptions = {}): RequirementsDigestResponse {
  const limit = clampLimit(opts.limit, 100, 200);
  const historyLimit = clampLimit(opts.historyLimit, 30, 100);
  return {
    appId: opts.appId ?? null,
    generatedAt: new Date().toISOString(),
    requirements: querySummaries(
      db, `kind = 'requirement' AND ${ACTIVE_STATUSES_SQL}`, `${PRIORITY_RANK_SQL} ASC, updated_at DESC`, opts.appId, limit,
    ),
    inFlight: querySummaries(db, `kind = 'feedback' AND ${ACTIVE_STATUSES_SQL}`, 'updated_at DESC', opts.appId, limit),
    recentHistory: querySummaries(db, "status IN ('resolved', 'wontfix')", 'updated_at DESC', opts.appId, historyLimit),
  };
}
