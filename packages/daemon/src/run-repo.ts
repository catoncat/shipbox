import type { WorkerCursor } from './worker-handback';
import { upsertRow } from './store-schema';
import type { Database } from 'bun:sqlite';
import type { WorkOrderRun } from './types';

const selectRun = `SELECT run_id AS runId, work_order_id AS workOrderId, epoch,
  owner_kind AS ownerKind, owner_ref AS ownerRef, trigger, status, model,
  account_slot AS accountSlot, acp_session_id AS acpSessionId, cost_cny AS costCny,
  (SELECT SUM(p.billed_usd) FROM worker_prompts p WHERE p.run_id=work_order_runs.run_id) AS billedUsd,
  error, started_at AS startedAt, ended_at AS endedAt FROM work_order_runs`;

/** The owner's first note after a question answers it. */
const firstAnswer = `(SELECT n.body FROM operator_notes n WHERE n.work_order_id = e.work_order_id
  AND n.source_thread_id IS NULL AND n.origin IS NULL AND n.created_at >= e.created_at ORDER BY n.id LIMIT 1)`;

export interface WorkerExecution {
  runner: string;
  transport: 'cli' | 'acp';
  mode: string;
  model: string;
  requested: string;
  accountRef: string | null;
  cwd: string;
  customerWorkspace?: string;
  inputHash: string;
  inputKind?: 'full' | 'delta';
  cursor?: WorkerCursor;
  continuity: 'new' | 'resumed' | 'rebuilt' | 'resume-requested';
}

export class RunRepo {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS work_order_runs (
        run_id TEXT PRIMARY KEY NOT NULL,
        work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
        epoch INTEGER NOT NULL,
        owner_kind TEXT NOT NULL,
        owner_ref TEXT,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        model TEXT,
        account_slot INTEGER,
        acp_session_id TEXT,
        cost_cny REAL,
        error TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        UNIQUE (work_order_id, epoch),
        UNIQUE (work_order_id, run_id)
      );
      CREATE INDEX IF NOT EXISTS idx_wo_runs_started ON work_order_runs (work_order_id, started_at);
    `);
    if (!db.query("SELECT 1 FROM pragma_table_info('work_order_runs') WHERE name='execution_json'").get()) {
      db.exec('ALTER TABLE work_order_runs ADD COLUMN execution_json TEXT');
    }
  }

  recordExecution(runId: string, details: WorkerExecution) {
    this.db.run('UPDATE work_order_runs SET execution_json = ? WHERE run_id = ? AND ended_at IS NULL',
      [JSON.stringify(details), runId]);
  }

  executionForSession(orderId: string, sessionId: string): WorkerExecution | null {
    const row = this.db.query<{ details: string }, [string, string]>(
      'SELECT execution_json AS details FROM work_order_runs WHERE work_order_id = ? AND acp_session_id = ? AND execution_json IS NOT NULL ORDER BY epoch DESC LIMIT 1',
    ).get(orderId, sessionId);
    return row ? JSON.parse(row.details) : null;
  }

  get(runId: string): WorkOrderRun | null {
    return this.db.query<WorkOrderRun, [string]>(`${selectRun} WHERE run_id = ?`).get(runId);
  }

  list(workOrderId?: string): WorkOrderRun[] {
    return workOrderId === undefined
      ? this.db.query<WorkOrderRun, []>(`${selectRun} ORDER BY started_at, rowid`).all()
      : this.db.query<WorkOrderRun, [string]>(`${selectRun} WHERE work_order_id = ? ORDER BY started_at, rowid`).all(workOrderId);
  }

  /** Recovery, checks, Error Desk, and the first runs that checks started. */
  automaticCostSince(startedAt: string): number {
    return this.db.query<{ total: number }, [string]>(
      `SELECT (SELECT COALESCE(SUM(cost_cny), 0) FROM work_order_runs WHERE trigger IN ('recover', 'rebuild', 'check') AND started_at >= ?1)
        + (SELECT COALESCE(SUM(cost_cny), 0) FROM work_order_events WHERE kind IN ('check_completed', 'check_failed') AND created_at >= ?1)
        + (SELECT COALESCE(SUM(cost_cny), 0) FROM error_desk_runs WHERE created_at >= ?1) AS total`,
    ).get(startedAt)!.total;
  }

  /** The orders of an app whose check started since then, once per check. */
  checksSince(appId: string, startedAt: string): string[] {
    return this.db.query<{ id: string }, [string, string]>(
      `SELECT wo.id FROM work_order_events e JOIN work_orders wo ON wo.id = e.work_order_id
       WHERE e.kind = 'check_started' AND wo.app_id = ? AND e.created_at >= ?`,
    ).all(appId, startedAt).map(row => row.id);
  }

  /** What the owner answered to earlier questions in this app, newest first. */
  ownerAnswers(appId: string, limit = 12, excludeOrderId = '') {
    return this.db.query<{ question: string; answer: string }, [string, string, number]>(
      `SELECT question, answer FROM (SELECT e.id, e.summary AS question, ${firstAnswer} AS answer
         FROM work_order_events e JOIN work_orders wo ON wo.id = e.work_order_id
         WHERE e.kind = 'owner_asked' AND wo.app_id = ? AND wo.id <> ?)
       WHERE question IS NOT NULL AND answer IS NOT NULL ORDER BY id DESC LIMIT ?`,
    ).all(appId, excludeOrderId, limit);
  }

  /** How often the owner was asked and took the recommendation, on how many orders a worker chose by itself, and how many of those came back. */
  ownerLoadSince(startedAt: string, appId = '') {
    return this.db.query<{ asked: number; accepted: number; decided: number; overturned: number }, [string, string]>(
      `SELECT COUNT(*) FILTER (WHERE e.kind = 'owner_asked') AS asked,
         COUNT(*) FILTER (WHERE e.kind = 'owner_asked' AND (${firstAnswer} LIKE '按推荐%' OR ${firstAnswer} LIKE 'Go with the recommendation%')) AS accepted, COUNT(DISTINCT e.work_order_id) FILTER (WHERE e.kind = 'decided') AS decided,
         COUNT(DISTINCT e.work_order_id) FILTER (WHERE e.kind = 'decided' AND EXISTS (SELECT 1 FROM work_order_events r
           WHERE r.work_order_id = e.work_order_id AND r.id > e.id AND r.kind = 'reopened')) AS overturned
       FROM work_order_events e JOIN work_orders wo ON wo.id = e.work_order_id
       WHERE e.created_at >= ?1 AND e.kind IN ('owner_asked', 'decided') AND (?2 = '' OR wo.app_id = ?2)`,
    ).get(startedAt, appId)!;
  }

  save(run: WorkOrderRun): void {
    upsertRow(this.db, 'work_order_runs', 'run_id', {
      run_id: run.runId, work_order_id: run.workOrderId, epoch: run.epoch, started_at: run.startedAt,
    }, {
      owner_kind: run.ownerKind, owner_ref: run.ownerRef, trigger: run.trigger, status: run.status,
      model: run.model, account_slot: run.accountSlot, acp_session_id: run.acpSessionId,
      cost_cny: run.costCny, error: run.error, ended_at: run.endedAt,
    });
  }
}
