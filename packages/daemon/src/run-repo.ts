import { upsertRow } from './store-schema';
import type { Database } from 'bun:sqlite';
import type { WorkOrderRun } from './types';

const selectRun = `SELECT run_id AS runId, work_order_id AS workOrderId, epoch,
  owner_kind AS ownerKind, owner_ref AS ownerRef, trigger, status, model,
  account_slot AS accountSlot, acp_session_id AS acpSessionId, cost_cny AS costCny,
  error, started_at AS startedAt, ended_at AS endedAt FROM work_order_runs`;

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
  }

  get(runId: string): WorkOrderRun | null {
    return this.db.query<WorkOrderRun, [string]>(`${selectRun} WHERE run_id = ?`).get(runId);
  }

  list(workOrderId?: string): WorkOrderRun[] {
    return workOrderId === undefined
      ? this.db.query<WorkOrderRun, []>(`${selectRun} ORDER BY started_at, rowid`).all()
      : this.db.query<WorkOrderRun, [string]>(`${selectRun} WHERE work_order_id = ? ORDER BY started_at, rowid`).all(workOrderId);
  }

  automaticCostSince(startedAt: string): number {
    return this.db.query<{ total: number }, [string]>(
      `SELECT COALESCE(SUM(cost_cny), 0) AS total FROM work_order_runs WHERE trigger IN ('recover', 'rebuild') AND started_at >= ?`,
    ).get(startedAt)!.total;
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
