import { upsertRow } from './store-schema';
import type { Database } from 'bun:sqlite';
import type { WorkOrderDelivery, WorkOrderRun } from './types';

interface DeliveryRow extends Omit<WorkOrderDelivery, 'requiredChecks' | 'merged' | 'pushed' | 'deployed'> {
  requiredChecksJson: string;
  merged: number;
  pushed: number;
  deployed: number;
}

const selectDelivery = `SELECT delivery_id AS deliveryId, work_order_id AS workOrderId, run_id AS runId,
  candidate_sha AS candidateSha, base_ref AS baseRef, required_checks_json AS requiredChecksJson,
  proof_commit_sha AS proofCommitSha, proof_outcome AS proofOutcome, merged, pushed, deployed,
  deploy_command AS deployCommand, receipt, status, error, started_at AS startedAt,
  ended_at AS endedAt FROM work_order_deliveries`;

function readDelivery({ requiredChecksJson, merged, pushed, deployed, ...fields }: DeliveryRow): WorkOrderDelivery {
  return {
    ...fields,
    requiredChecks: JSON.parse(requiredChecksJson) as WorkOrderDelivery['requiredChecks'],
    merged: Boolean(merged),
    pushed: Boolean(pushed),
    deployed: Boolean(deployed),
  };
}

export class DeliveryRepo {
  constructor(private readonly db: Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS work_order_deliveries (
        delivery_id TEXT PRIMARY KEY NOT NULL,
        work_order_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        candidate_sha TEXT NOT NULL,
        base_ref TEXT NOT NULL,
        required_checks_json TEXT NOT NULL,
        proof_commit_sha TEXT,
        proof_outcome TEXT,
        merged INTEGER NOT NULL,
        pushed INTEGER NOT NULL,
        deployed INTEGER NOT NULL,
        deploy_command TEXT,
        receipt TEXT,
        status TEXT NOT NULL,
        error TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        FOREIGN KEY (work_order_id, run_id) REFERENCES work_order_runs(work_order_id, run_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_wo_deliveries_started
        ON work_order_deliveries (work_order_id, started_at);
    `);
  }

  get(deliveryId: string): WorkOrderDelivery | null {
    const row = this.db.query<DeliveryRow, [string]>(`${selectDelivery} WHERE delivery_id = ?`).get(deliveryId);
    return row ? readDelivery(row) : null;
  }

  latest(run: WorkOrderRun): WorkOrderDelivery | null {
    const row = this.db.query<DeliveryRow, [string, string]>(
      `${selectDelivery} WHERE work_order_id = ? AND run_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1`,
    ).get(run.workOrderId, run.runId);
    return row ? readDelivery(row) : null;
  }

  list(workOrderId?: string): WorkOrderDelivery[] {
    const rows = workOrderId === undefined
      ? this.db.query<DeliveryRow, []>(`${selectDelivery} ORDER BY started_at, rowid`).all()
      : this.db.query<DeliveryRow, [string]>(
        `${selectDelivery} WHERE work_order_id = ? ORDER BY started_at, rowid`,
      ).all(workOrderId);
    return rows.map(readDelivery);
  }

  save(d: WorkOrderDelivery): void {
    upsertRow(this.db, 'work_order_deliveries', 'delivery_id', {
      delivery_id: d.deliveryId, work_order_id: d.workOrderId, run_id: d.runId, started_at: d.startedAt,
    }, {
      candidate_sha: d.candidateSha, base_ref: d.baseRef, required_checks_json: JSON.stringify(d.requiredChecks),
      proof_commit_sha: d.proofCommitSha, proof_outcome: d.proofOutcome,
      merged: Number(d.merged), pushed: Number(d.pushed), deployed: Number(d.deployed),
      deploy_command: d.deployCommand, receipt: d.receipt, status: d.status, error: d.error, ended_at: d.endedAt,
    });
  }
}
