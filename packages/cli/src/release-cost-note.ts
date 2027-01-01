import { existsSync } from 'node:fs';
import type { Database } from 'bun:sqlite';
import type { AggregateCostsOptions, CostOwner, ReleaseNoteCostDetail } from '@shipbox/core';
import { resolveDaemonLedgerDbPath } from '@shipbox/daemon';
import { readCostLedger } from './cost-ledger';

interface OwnerWindow {
  sessionId: string;
  workOrderId: string;
  appId: string;
  start: number;
  end: number | null;
  takeover: number;
}

function executionWindows(db: Database) {
  return db.query<OwnerWindow, []>(`
        SELECT p.session_id AS sessionId, p.order_id AS workOrderId, w.app_id AS appId,
          p.start_ms AS start, COALESCE(p.end_ms, unixepoch(r.ended_at,'subsec')*1000) AS end, p.phase='rex' AS takeover
        FROM worker_prompts p JOIN work_orders w ON w.id=p.order_id LEFT JOIN work_order_runs r ON r.run_id=p.run_id
        UNION ALL
        SELECT r.acp_session_id, r.work_order_id, w.app_id, unixepoch(r.started_at,'subsec')*1000,
          unixepoch(r.ended_at,'subsec')*1000-1, r.owner_kind IN ('rex','manual')
        FROM work_order_runs r JOIN work_orders w ON w.id=r.work_order_id
        WHERE r.acp_session_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM worker_prompts p WHERE p.order_id=r.work_order_id AND p.run_id=r.run_id)
      `).all();
}

export function projectExecutions() {
  const path = resolveDaemonLedgerDbPath();
  if (!existsSync(path)) return [];
  return readCostLedger(path, db => {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_prompts'").get()) return [];
    return executionWindows(db).map(row => ({ sessionId: row.sessionId, project: row.appId,
      sinceIso: new Date(row.start).toISOString(), untilIso: new Date(row.end ?? Date.now()).toISOString() }));
  });
}

export function releaseClaimOwner(appId?: string, current?: CostOwner): NonNullable<AggregateCostsOptions['claimOwner']> {
  const windows = new Map<string, OwnerWindow[]>();
  const dbPath = resolveDaemonLedgerDbPath();
  const unknown = { kind: 'unassigned' } as const;
  if (!existsSync(dbPath)) return () => current ?? unknown;
  try {
    readCostLedger(dbPath, db => {
      // Prefer the actual prompt windows, including reviews. CLI runs without prompts have only a receipt.
      const rows = executionWindows(db);
      for (const row of rows) {
        const list = windows.get(row.sessionId) ?? [];
        list.push(row);
        windows.set(row.sessionId, list);
      }
      for (const { sid } of db.query<{ sid: string }, []>('SELECT acp_session_id AS sid FROM work_orders WHERE acp_session_id IS NOT NULL').all()) {
        if (!windows.has(sid)) windows.set(sid, []);
      }
    });
  } catch {
    // An unreadable or pre-ledger daemon database is not evidence of independent work.
    return () => unknown;
  }

  return (sessionId, ms, parents): CostOwner => {
    const seen = new Set<string>();
    for (let sid: string | undefined = sessionId; sid; sid = parents.get(sid)) {
      if (seen.has(sid)) return unknown;
      seen.add(sid);
      const list = windows.get(sid);
      if (!list) continue;
      const hits = list.filter(w => w.start <= ms && (w.end === null || ms <= w.end));
      const match = hits[0];
      if (!match || (appId && match.appId !== appId)
        || hits.some(w => w.workOrderId !== match.workOrderId || w.takeover !== match.takeover)) return unknown;
      return { kind: match.takeover ? 'takeover' : 'automatic', workOrderId: match.workOrderId };
    }
    return current ?? { kind: 'independent' };
  };
}

export interface WorkOrderCostProvenance {
  readonly workOrderId: string;
  readonly manualTakeover: boolean;
  readonly reopenCount: number;
  readonly workerRuns: number;
  readonly hasReview: boolean;
  readonly hasRepair: boolean;
  readonly mergedThreads: number;
  readonly workerTier: string | null;
}

export interface BuildReleaseCostNoteOptions {
  readonly costDetail?: ReleaseNoteCostDetail;
  readonly costCny?: number;
  readonly itemsCount: number;
  readonly workOrderId?: string;
  readonly explicitNote?: string;
  readonly dbPath?: string;
}

function formatDurationSpan(sinceIso?: string, untilIso?: string): string | null {
  if (!sinceIso || !untilIso) return null;
  const start = Date.parse(sinceIso);
  const end = Date.parse(untilIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const mins = Math.round((end - start) / 60_000);
  if (mins < 1) return null;
  if (mins < 60) return `历时 ${mins} 分钟`;
  const hours = mins / 60;
  if (hours < 10) {
    const rounded = Math.round(hours * 10) / 10;
    return `跨 ${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} 小时`;
  }
  return `跨 ${Math.round(hours)} 小时`;
}

function lookupWorkOrderProvenance(opts: BuildReleaseCostNoteOptions): WorkOrderCostProvenance | null {
  const dbPath = opts.dbPath ?? resolveDaemonLedgerDbPath();
  const { workOrderId } = opts;
  if (!workOrderId || !existsSync(dbPath)) return null;

  const lookup = (db: Database) => {
    const woRow = db.query<{ id: string; manual_control: number; worker_tier: string | null }, [string]>(
      'SELECT id, manual_control, worker_tier FROM work_orders WHERE id = ?',
    ).get(workOrderId);
    if (!woRow) return null;

    const evCounts = db.query<{
      rex_cnt: number;
      reopen_cnt: number;
      run_cnt: number;
    }, [string]>(
      `SELECT
         SUM(CASE WHEN kind = 'rex_attached' THEN 1 ELSE 0 END) AS rex_cnt,
         SUM(CASE WHEN kind = 'reopened' THEN 1 ELSE 0 END) AS reopen_cnt,
         SUM(CASE WHEN kind IN ('run_started', 'followup_started') THEN 1 ELSE 0 END) AS run_cnt
       FROM work_order_events
       WHERE work_order_id = ?`,
    ).get(woRow.id);

    const promptCounts = db.query<{
      worker_cnt: number;
      review_cnt: number;
      repair_cnt: number;
    }, [string]>(
      `SELECT
         SUM(CASE WHEN phase = 'worker' THEN 1 ELSE 0 END) AS worker_cnt,
         SUM(CASE WHEN phase = 'review' THEN 1 ELSE 0 END) AS review_cnt,
         SUM(CASE WHEN phase = 'repair' THEN 1 ELSE 0 END) AS repair_cnt
       FROM worker_prompts
       WHERE order_id = ?`,
    ).get(woRow.id);

    const threadRow = db.query<{ cnt: number }, [string]>(
      'SELECT COUNT(*) AS cnt FROM work_order_threads WHERE work_order_id = ?',
    ).get(woRow.id);

    return {
      workOrderId: woRow.id,
      manualTakeover: woRow.manual_control === 1 || (evCounts?.rex_cnt ?? 0) > 0,
      reopenCount: evCounts?.reopen_cnt ?? 0,
      workerRuns: Math.max(promptCounts?.worker_cnt ?? 0, evCounts?.run_cnt ?? 0),
      hasReview: (promptCounts?.review_cnt ?? 0) > 0,
      hasRepair: (promptCounts?.repair_cnt ?? 0) > 0,
      mergedThreads: threadRow?.cnt ?? 1,
      workerTier: woRow.worker_tier ?? null,
    };
  };
  try {
    return readCostLedger(dbPath, lookup);
  } catch {
    return null;
  }
}

export function buildReleaseCostNote(opts: BuildReleaseCostNoteOptions): string | undefined {
  const manual = opts.explicitNote?.trim();
  if (manual) return manual.slice(0, 140);

  const detail = opts.costDetail;
  if (!detail && (opts.costCny === undefined || opts.costCny <= 0)) return undefined;

  const sessionIds = [...new Set((detail?.claimedSessions ?? []).map(s => s.sessionId.trim()).filter(Boolean))];
  const kinds = new Set(detail?.claimedSessions?.flatMap(c => c.attribution ? [c.attribution.kind] : []));
  const prov = lookupWorkOrderProvenance(opts);
  const parts: string[] = [];
  if (kinds.size > 1 || kinds.has('unassigned') || (!prov && kinds.size)) {
    const labels = { automatic: '自动反馈', takeover: '人工接管处理', independent: '主动开发', unassigned: '未归属' };
    parts.push([...kinds].map(k => labels[k]).join('、'));
  } else if (prov) {
    if (kinds.has('takeover') || (!kinds.size && prov.manualTakeover)) {
      parts.push('人工接管处理');
    } else if (prov.reopenCount >= 1) {
      parts.push(`自动反馈（第 ${Math.max(prov.workerRuns, prov.reopenCount + 1)} 轮追补）`);
    } else if (prov.workerRuns >= 2) {
      parts.push(`自动反馈（${prov.workerRuns} 轮迭代）`);
    } else if (prov.workerTier === 'economy') {
      parts.push('自动反馈（经济档）');
    } else if (prov.workerTier === 'heavy') {
      parts.push('自动反馈（复杂高配）');
    } else {
      parts.push('自动反馈');
    }
    if (prov.mergedThreads >= 2) parts.push(`合并 ${prov.mergedThreads} 条反馈`);
    if (prov.hasReview && prov.hasRepair) parts.push('含复审与自修');
    else if (prov.hasReview) parts.push('含高风险复审');
    else if (prov.hasRepair) parts.push('含构建自修');
  } else {
    const isHeavyManual = sessionIds.length >= 2 || (opts.costCny ?? 0) >= 80 || (detail?.turns ?? 0) >= 80;
    parts.push(isHeavyManual ? '人工深度开发' : '人工开发');
  }

  if (sessionIds.length >= 2) parts.push(`${sessionIds.length} 个会话`);
  const span = formatDurationSpan(detail?.sinceIso, detail?.untilIso);
  if (span) parts.push(span);
  if (opts.itemsCount >= 2) parts.push(`打包 ${opts.itemsCount} 项更新`);

  const joined = parts.join(' · ').trim();
  return joined ? joined.slice(0, 140) : undefined;
}
