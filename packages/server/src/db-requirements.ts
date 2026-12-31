import { OBSERVATION_SQL } from './db-observations';
import { discoverDemand } from './demand-discovery';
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
    `SELECT * FROM feedback WHERE inquiry_key IS NULL AND NOT ${OBSERVATION_SQL} AND ${where} ${appSql} ORDER BY ${orderBy}, created_at DESC, rowid DESC LIMIT ?`,
  ).all(...params).map(row => mapRowToSummary(db, row));
}

export function getRequirementsDigest(db: Database, opts: RequirementsDigestOptions = {}): RequirementsDigestResponse {
  const limit = clampLimit(opts.limit, 100, 200);
  const historyLimit = clampLimit(opts.historyLimit, 30, 100);
  return {
    appId: opts.appId ?? null,
    generatedAt: new Date().toISOString(),
    demandTopics: discoverDemand(db, opts.appId, limit),
    appTopics: db.query<NonNullable<RequirementsDigestResponse['appTopics']>[number], (string|number)[]>(`
      SELECT f.app_id AS appId, json_extract(d.data,'$.topic') AS topic,
        COUNT(DISTINCT f.reporter_key) AS people, COUNT(DISTINCT NULLIF(json_extract(f.context_json,'$.extra.businessShop'),'all')) AS shops,
        SUM(json_extract(d.data,'$.state')='offered') AS offered, SUM(json_extract(d.data,'$.state')='running') AS running,
        SUM(json_extract(d.data,'$.state')='created') AS created, SUM(json_extract(d.data,'$.state')='failed') AS failed
      FROM app_deliveries d JOIN feedback f ON f.id=d.thread_id
      ${opts.appId ? 'WHERE f.app_id=?' : ''} GROUP BY f.app_id, json_extract(d.data,'$.topic')
      ORDER BY people DESC, shops DESC, created DESC, topic LIMIT ?
    `).all(...(opts.appId ? [opts.appId, limit] : [limit])),
    requirements: querySummaries(
      db, `kind = 'requirement' AND ${ACTIVE_STATUSES_SQL}`, `${PRIORITY_RANK_SQL} ASC, updated_at DESC`, opts.appId, limit,
    ),
    inFlight: querySummaries(db, `kind = 'feedback' AND ${ACTIVE_STATUSES_SQL}`, 'updated_at DESC', opts.appId, limit),
    recentHistory: querySummaries(db, "status IN ('resolved', 'wontfix')", 'updated_at DESC', opts.appId, historyLimit),
  };
}
