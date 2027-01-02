import { OperatorNotesRepo } from './operator-notes';
import { WorkOrderDiscussionsRepo } from './work-order-discussions';
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { DeliveryRepo } from './delivery-repo';
import { ErrorDeskStore } from './error-desk-store';
import { assertNotLiveStateInTest, resolveHomeDir, resolveHomeScopedEnv } from './env';
import { PromptLedger } from './prompt-cost';
import { RunRepo } from './run-repo';
import { eraseOrderText } from './store-erase';
import { initStoreSchema, upsertRow } from './store-schema';
import {
  type CloudOutboxRecord, type CloudOutboxStatus,
  type DaemonEventType, type EnqueueCloudOutboxInput, type InsertWorkOrderEventInput,
  type OrchestratorRecord, type ProcessedEventInput, type ProcessedEventRecord,
  type UpsertWorkOrderInput, type WorkOrderEventRecord,
  type WorkOrderProofRecord, type WorkOrderRecord, type WorkOrderStatus,
} from './types';
import { MERGEABLE_WORK_ORDER_STATUSES } from './work-order-state';

const SELECT_WORK_ORDERS = `SELECT id, app_id AS appId, title, status, track, kind, manual_control AS manualControl,
  worktree_path AS worktreePath, session_ref AS sessionRef, primary_thread_id AS primaryThreadId,
  triage_route AS triageRoute, triage_reason AS triageReason, triage_model AS triageModel,
  triage_cost_cny AS triageCostCny, triage_summary AS triageSummary, acceptance, acp_session_id AS acpSessionId,
  account_slot AS accountSlot, worker_model AS workerModel, worker_runner AS workerRunner, worker_tier AS workerTier, worker_cost_cny AS workerCostCny,
  worker_summary AS workerSummary, summary_commit_sha AS summaryCommitSha, worker_error AS workerError,
  resolution_kind AS resolutionKind, execution_epoch AS executionEpoch, active_run_id AS activeRunId,
  parent_id AS parentId, child_seq AS childSeq, split_mode AS splitMode, split_plan_json AS splitPlan,
  split_dedupe_key AS splitDedupeKey, scope_paths_json AS scopePaths,
  pending_question_json AS pendingQuestion, outbound_draft AS outboundDraft, coordination_reason AS coordinationReason, next_step_json AS nextStep,
  injected_skills_json AS skills, proof_json AS proof, created_at AS createdAt, updated_at AS updatedAt,
  (SELECT json_group_array(thread_id) FROM (
    SELECT thread_id FROM work_order_threads WHERE work_order_id = wo.id ORDER BY rowid
  )) AS threads FROM work_orders wo`;

interface WorkOrderRow extends Omit<WorkOrderRecord, 'threadIds' | 'injectedSkills' | 'manualControl' | 'proof' | 'splitPlan' | 'scopePaths' | 'pendingQuestion' | 'nextStep'> {
  threads: string;
  skills: string | null;
  manualControl: number;
  proof: string | null;
  splitPlan: string | null;
  scopePaths: string | null;
  pendingQuestion: string | null;
  nextStep: string | null;
}

function readOrder({ threads, skills, proof, manualControl, splitPlan, scopePaths, pendingQuestion, nextStep, ...row }: WorkOrderRow): WorkOrderRecord {
  const record: WorkOrderProofRecord | null = proof && JSON.parse(proof);
  return {
    ...row, manualControl: Boolean(manualControl), threadIds: JSON.parse(threads),
    injectedSkills: skills ? JSON.parse(skills) : [],
    proof: record ? { ...record, commitSha: record.commitSha ?? null } : null,
    splitPlan: splitPlan ? JSON.parse(splitPlan) : null,
    scopePaths: scopePaths ? JSON.parse(scopePaths) : null,
    nextStep: nextStep ? JSON.parse(nextStep) : null,
    pendingQuestion: pendingQuestion ? JSON.parse(pendingQuestion) : null,
  };
}

type OutboxRow = Omit<CloudOutboxRecord, 'payload'> & { payload: string };
const OUTBOX_FIELDS = `id, work_order_id AS workOrderId, thread_id AS threadId, action, payload_json AS payload,
  attempts, max_attempts AS maxAttempts, next_attempt_at AS nextAttemptAt, last_error AS lastError,
  status, created_at AS createdAt, updated_at AS updatedAt`;

function readOutbox(row: OutboxRow): CloudOutboxRecord {
  return { ...row, payload: JSON.parse(row.payload) };
}

const SELECT_PROCESSED_EVENTS = `SELECT event_id AS eventId, event_type AS eventType,
  app_id AS appId, thread_id AS threadId, outcome, processed_at AS processedAt FROM processed_events`;

const money = (value: number | null | undefined): number | null =>
  value != null && Number.isFinite(value) ? value : null;

const slot = (value: number | null | undefined): number | null =>
  value != null && Number.isInteger(value) && value > 0 ? value : null;

export function resolveDaemonDbPath(homeDir?: string): string {
  const override = resolveHomeScopedEnv('SHIPBOX_DAEMON_DB', homeDir);
  return override ? path.resolve(override) : path.join(resolveHomeDir(homeDir), '.config', 'shipbox', 'daemon.db');
}

/** Read-only cost/provenance ledger DB path. Account-slot workers and Rex sessions pass
 *  SHIPBOX_LEDGER_DB instead of SHIPBOX_DAEMON_DB so child tests or older worktrees never
 *  inherit a writable override pointing at the live daemon DB. */
export function resolveDaemonLedgerDbPath(homeDir?: string): string {
  const override = resolveHomeScopedEnv('SHIPBOX_LEDGER_DB', homeDir);
  return override ? path.resolve(override) : resolveDaemonDbPath(homeDir);
}

export class DaemonStore {
  readonly dbPath: string;
  private readonly db: Database;
  private readonly orderChangeListeners = new Set<(workOrderId: string) => void>();
  private readonly pendingOrderChanges: Set<string>[] = [];
  readonly runs: RunRepo;
  readonly deliveries: DeliveryRepo;
  readonly promptLedger: PromptLedger;
  readonly operatorNotes: OperatorNotesRepo;
  readonly discussions: WorkOrderDiscussionsRepo;
  readonly errorDesk: ErrorDeskStore;

  constructor(dbPath = resolveDaemonDbPath()) {
    this.dbPath = dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath);
    assertNotLiveStateInTest(this.dbPath);
    if (this.dbPath !== ':memory:') {
      const dir = path.dirname(this.dbPath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try { chmodSync(dir, 0o700); } catch {}
    }
    this.db = new Database(this.dbPath, { create: true });
    if (this.dbPath !== ':memory:' && existsSync(this.dbPath)) {
      try { chmodSync(this.dbPath, 0o600); } catch {}
    }
    try {
      this.db.exec('PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      [this.runs, this.deliveries, this.promptLedger, this.operatorNotes, this.discussions, this.errorDesk] = this.atomic(() => {
        initStoreSchema(this.db);
        return [
          new RunRepo(this.db), new DeliveryRepo(this.db), new PromptLedger(this.db),
          new OperatorNotesRepo(this.db, id => this.emitOrderChange(id)), new WorkOrderDiscussionsRepo(this.db), new ErrorDeskStore(this.db),
        ] as const;
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private cursorKey(appId?: string): string {
    const trimmed = appId?.trim();
    return trimmed ? `last_event_id:${trimmed}` : 'last_event_id';
  }

  getCursor(appId?: string): number {
    const row = this.db.query<{ value: string }, [string]>(`
      SELECT value FROM kv_state WHERE key IN (?1, 'last_event_id') ORDER BY key = ?1 DESC LIMIT 1
    `).get(this.cursorKey(appId));
    const id = Number(row?.value);
    return Number.isInteger(id) && id > 0 ? id : 0;
  }

  setCursor(eventId: number, appId?: string): void {
    const safe = Math.max(0, Math.trunc(eventId));
    this.writeValue(this.cursorKey(appId), String(safe));
  }

  readValue(key: string): string | null {
    return this.db.query<{ value: string }, [string]>('SELECT value FROM kv_state WHERE key = ?').get(key)?.value ?? null;
  }

  writeValue(key: string, value: string): void {
    this.db.run('INSERT INTO kv_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [key, value]);
  }

  deleteValue(key: string): void {
    this.db.run('DELETE FROM kv_state WHERE key = ?', [key]);
  }

  listValues(prefix: string): [key: string, value: string][] {
    return this.db.query<{ key: string; value: string }, [string]>('SELECT key, value FROM kv_state WHERE substr(key, 1, length(?1)) = ?1 ORDER BY key')
      .all(prefix).map(row => [row.key, row.value]);
  }

  /** The order that covers this error because both have one cause. */
  errorCoveredBy(familyId: string): string | null {
    return this.readValue('error_covered_by:' + familyId);
  }

  coverError(familyId: string, workOrderId: string): void {
    this.writeValue('error_covered_by:' + familyId, workOrderId);
  }

  hasProcessedEvent(eventId: number): boolean {
    return this.db.query<{ ok: number }, [number]>('SELECT 1 AS ok FROM processed_events WHERE event_id = ?').get(eventId) !== null;
  }

  hasProcessedThreadEvent(eventType: DaemonEventType, appId: string, threadId: string): boolean {
    const cleanTid = threadId.trim();
    if (!cleanTid) return false;
    return this.db.query<{ ok: number }, [string, string, string]>(
      'SELECT 1 AS ok FROM processed_events WHERE event_type = ? AND app_id = ? AND thread_id = ? LIMIT 1',
    ).get(eventType, appId, cleanTid) !== null;
  }

  markEventProcessed(input: ProcessedEventInput): void {
    const processedAt = input.processedAt ?? new Date().toISOString();
    this.db.run(
      `INSERT INTO processed_events (event_id, event_type, app_id, thread_id, outcome, processed_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(event_id) DO UPDATE SET outcome = excluded.outcome, processed_at = excluded.processed_at`,
      [input.eventId, input.eventType, input.appId, input.threadId, input.outcome, processedAt],
    );
  }

  listProcessedEvents(limit = 50): ProcessedEventRecord[] {
    const safeLimit = Math.trunc(limit);
    if (!Number.isFinite(safeLimit) || safeLimit <= 0) return [];
    return this.db.query<ProcessedEventRecord, [number]>(
      `${SELECT_PROCESSED_EVENTS} ORDER BY event_id DESC LIMIT ?`,
    ).all(Math.min(1000, safeLimit));
  }

  getWorkOrder(id: string): WorkOrderRecord | null {
    const row = this.db.query<WorkOrderRow, [string]>(`${SELECT_WORK_ORDERS} WHERE id = ?`).get(id);
    return row && readOrder(row);
  }

  listChildWorkOrders(parentId: string): WorkOrderRecord[] {
    return this.db.query<WorkOrderRow, [string]>(
      `${SELECT_WORK_ORDERS} WHERE parent_id = ? ORDER BY child_seq ASC, id ASC`,
    ).all(parentId).map(readOrder);
  }

  findChildByDedupeKey(parentId: string, dedupeKey: string): WorkOrderRecord | null {
    const row = this.db.query<WorkOrderRow, [string, string]>(
      `${SELECT_WORK_ORDERS} WHERE parent_id = ? AND split_dedupe_key = ?`,
    ).get(parentId, dedupeKey);
    return row && readOrder(row);
  }

  findActiveByDedupeKey(dedupeKey: string, excludeId?: string): WorkOrderRecord | null {
    const row = this.db.query<WorkOrderRow, [string, string]>(
      `${SELECT_WORK_ORDERS} WHERE split_dedupe_key = ? AND id != ? AND status NOT IN ('dropped', 'shipped')
       ORDER BY updated_at DESC, id ASC LIMIT 1`,
    ).get(dedupeKey, excludeId ?? '');
    return row && readOrder(row);
  }

  findActiveByTitle(appId: string, title: string, excludeId?: string): WorkOrderRecord | null {
    const needle = title.trim().toLowerCase();
    const match = this.db.query<WorkOrderRow, [string, string]>(
      `${SELECT_WORK_ORDERS} WHERE app_id = ? AND id != ? AND status NOT IN ('dropped', 'shipped')
       ORDER BY updated_at DESC, id ASC`,
    ).all(appId, excludeId ?? '').find(row => row.title.trim().toLowerCase() === needle);
    return match ? readOrder(match) : null;
  }

  getDeliveryGit(appId: string, workOrderId: string): string | null {
    return this.db.query<{ delivery_git: string | null }, [string, string]>(
      `SELECT delivery_git FROM work_orders WHERE app_id = ? AND id = ? AND status = 'shipped'`,
    ).get(appId, workOrderId)?.delivery_git ?? null;
  }

  onWorkOrderChange(listener: (workOrderId: string) => void): () => void {
    this.orderChangeListeners.add(listener);
    return () => { this.orderChangeListeners.delete(listener); };
  }

  private emitOrderChange(workOrderId: string): void {
    if (!this.orderChangeListeners.size) return;
    const activeTx = this.pendingOrderChanges.at(-1);
    if (activeTx) {
      activeTx.add(workOrderId);
      return;
    }
    for (const listener of this.orderChangeListeners) listener(workOrderId);
  }

  atomic<T>(write: () => T): T {
    const scope = new Set<string>();
    this.pendingOrderChanges.push(scope);
    let committed = false;
    try {
      const result = this.db.transaction(write).immediate();
      committed = true;
      return result;
    } finally {
      this.pendingOrderChanges.pop();
      if (committed && scope.size) {
        const parent = this.pendingOrderChanges.at(-1);
        if (parent) {
          for (const id of scope) parent.add(id);
        } else {
          for (const id of scope) {
            for (const listener of this.orderChangeListeners) listener(id);
          }
        }
      }
    }
  }

  /** @internal Only lifecycle transitions and fixtures write raw rows. */
  upsertWorkOrder(order: UpsertWorkOrderInput): WorkOrderRecord {
    return this.atomic(() => {
      const now = new Date().toISOString();
      upsertRow(this.db, 'work_orders', 'id', { id: order.id, created_at: order.createdAt ?? now }, {
        app_id: order.appId, title: order.title, status: order.status, track: order.track, kind: order.kind,
        worktree_path: order.worktreePath, session_ref: order.sessionRef, primary_thread_id: order.primaryThreadId,
        manual_control: order.manualControl === undefined ? undefined : Number(order.manualControl),
        triage_route: order.triageRoute, triage_reason: order.triageReason, triage_model: order.triageModel,
        triage_cost_cny: order.triageCostCny === undefined ? undefined : money(order.triageCostCny),
        triage_summary: order.triageSummary, acceptance: order.acceptance, acp_session_id: order.acpSessionId,
        account_slot: order.accountSlot === undefined ? undefined : slot(order.accountSlot),
        worker_model: order.workerModel, worker_runner: order.workerRunner, worker_tier: order.workerTier,
        worker_cost_cny: order.workerCostCny === undefined ? undefined : money(order.workerCostCny),
        injected_skills_json: JSON.stringify(order.injectedSkills), worker_summary: order.workerSummary,
        summary_commit_sha: order.summaryCommitSha !== undefined ? order.summaryCommitSha : order.workerSummary === undefined ? undefined : null,
        worker_error: order.workerError, delivery_git: order.deliveryGit,
        proof_json: order.proof == null ? order.proof : JSON.stringify(order.proof),
        resolution_kind: order.resolutionKind, execution_epoch: order.executionEpoch,
        active_run_id: order.activeRunId,
        parent_id: order.parentId, child_seq: order.childSeq, split_mode: order.splitMode,
        split_plan_json: order.splitPlan === undefined ? undefined : order.splitPlan == null ? null : JSON.stringify(order.splitPlan),
        split_dedupe_key: order.splitDedupeKey,
        scope_paths_json: order.scopePaths === undefined ? undefined : order.scopePaths == null ? null : JSON.stringify(order.scopePaths),
        next_step_json: order.nextStep === undefined ? undefined : order.nextStep && JSON.stringify(order.nextStep),
        pending_question_json: order.pendingQuestion === undefined ? undefined : order.pendingQuestion == null ? null : JSON.stringify(order.pendingQuestion),
        outbound_draft: order.outboundDraft, coordination_reason: order.coordinationReason,
        updated_at: order.updatedAt ?? now,
      });
      for (const tid of order.threadIds ?? []) {
        if (tid.trim()) this.db.run('INSERT OR IGNORE INTO work_order_threads (work_order_id, thread_id) VALUES (?, ?)', [order.id, tid.trim()]);
      }
      this.emitOrderChange(order.id);
      return this.getWorkOrder(order.id)!;
    });
  }

  linkThreadToWorkOrder(workOrderId: string, threadId: string): void {
    this.atomic(() => {
      this.db.run('INSERT INTO work_order_threads (work_order_id, thread_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [
        workOrderId, threadId.trim(),
      ]);
      this.db.run('UPDATE work_orders SET updated_at = ? WHERE id = ?', [new Date().toISOString(), workOrderId]);
      this.emitOrderChange(workOrderId);
    });
  }

  recordThreadMessage(workOrderId: string, threadId: string, messageId: string): void {
    const changes = this.db.run(
      'UPDATE work_order_threads SET last_message_id = ? WHERE work_order_id = ? AND thread_id = ?',
      [messageId, workOrderId, threadId],
    ).changes;
    if (changes > 0) this.emitOrderChange(workOrderId);
  }

  lastThreadMessageId(workOrderId: string, threadId: string): string | undefined {
    return this.db.query<{ last_message_id: string | null }, [string, string]>(
      'SELECT last_message_id FROM work_order_threads WHERE work_order_id = ? AND thread_id = ?',
    ).get(workOrderId, threadId)?.last_message_id ?? undefined;
  }

  tryLinkThreadToWorkOrder(
    workOrderId: string,
    threadId: string,
    opts?: {
      readonly allowedStatuses?: readonly WorkOrderStatus[];
      /** The order as triage saw it. It must not have changed hands since. */
      readonly pair?: WorkOrderRecord;
      readonly messageId?: string;
      readonly appendTriageSummary?: string;
      readonly appendAcceptance?: string;
      readonly triageCostDeltaCny?: number | null;
    },
  ): WorkOrderRecord | null {
    const cleanTid = threadId.trim();
    if (!cleanTid) return null;
    const allowed = opts?.allowedStatuses ? new Set<WorkOrderStatus>(opts.allowedStatuses) : MERGEABLE_WORK_ORDER_STATUSES;
    return this.atomic(() => {
      const row = this.getWorkOrder(workOrderId);
      if (!row || row.manualControl || row.kind === 'requirement') return null;
      if (!allowed.has(row.status)) return null;
      const pair = opts?.pair;
      if (pair && (row.status !== pair.status || row.activeRunId !== pair.activeRunId
        || (row.status === 'queued' && row.updatedAt !== pair.updatedAt))) return null;
      const now = new Date().toISOString();
      this.db.run('INSERT OR IGNORE INTO work_order_threads (work_order_id, thread_id, last_message_id) VALUES (?, ?, ?)', [
        workOrderId, cleanTid, opts?.messageId ?? null,
      ]);
      const note = opts?.appendTriageSummary?.trim();
      const prevSummary = row.triageSummary?.trim() ?? '';
      const nextSummary = note
        ? (!prevSummary ? note : (prevSummary.includes(note) ? prevSummary : `${prevSummary}\n${note}`))
        : row.triageSummary;
      const delta = money(opts?.triageCostDeltaCny);
      const nextCost = delta !== null
        ? Math.round(((row.triageCostCny ?? 0) + delta) * 10_000) / 10_000
        : row.triageCostCny;
      const extraAcceptance = opts?.appendAcceptance?.trim();
      const priorAcceptance = row.acceptance?.trim()
        || row.triageSummary?.match(/^验收：(.+)$/m)?.[1]?.trim() || '';
      const nextAcceptance = extraAcceptance
        ? [priorAcceptance, extraAcceptance].filter(Boolean).join('\n')
        : (row.acceptance ?? null);
      this.db.run(
        'UPDATE work_orders SET triage_summary = ?, acceptance = ?, triage_cost_cny = ?, updated_at = ? WHERE id = ?',
        [nextSummary, nextAcceptance, nextCost, now, workOrderId],
      );
      this.emitOrderChange(workOrderId);
      return this.getWorkOrder(workOrderId);
    });
  }

  updateWorkOrderCost(workOrderId: string, workerCostCny: number | null): boolean {
    return this.db.run(`UPDATE work_orders SET worker_cost_cny = ? WHERE id = ? AND created_at>=?
      AND NOT EXISTS (SELECT 1 FROM worker_prompts WHERE order_id=work_orders.id)`,
    [money(workerCostCny), workOrderId, this.promptLedger.cutoff]).changes > 0;
  }

  deleteWorkOrder(workOrderId: string): boolean {
    return this.atomic(() => {
      this.db.run('DELETE FROM operator_notes WHERE work_order_id = ?', [workOrderId]);
      this.db.run('DELETE FROM cloud_outbox WHERE work_order_id = ?', [workOrderId]);
      this.db.run('DELETE FROM work_order_threads WHERE work_order_id = ?', [workOrderId]);
      this.db.run('DELETE FROM work_order_events WHERE work_order_id = ?', [workOrderId]);
      this.db.run('DELETE FROM work_order_deliveries WHERE work_order_id = ?', [workOrderId]);
      this.db.run('DELETE FROM work_order_runs WHERE work_order_id = ?', [workOrderId]);
      this.db.run('DELETE FROM worker_prompts WHERE order_id = ?', [workOrderId]);
      const deleted = this.db.run('DELETE FROM work_orders WHERE id = ?', [workOrderId]).changes > 0;
      if (deleted) this.emitOrderChange(workOrderId);
      return deleted;
    });
  }

  findOpenWorkOrderForThread(appId: string, threadId: string): WorkOrderRecord | null {
    return this.findWorkOrderForThread(appId, threadId, true);
  }

  findWorkOrderForThread(appId: string | undefined, threadId: string, openOnly = false): WorkOrderRecord | null {
    const cleanTid = threadId.trim();
    if (!cleanTid) return null;
    const row = this.db.query<WorkOrderRow, [string | null, string, string]>(
      `${SELECT_WORK_ORDERS}
       WHERE (?1 IS NULL OR wo.app_id = ?1) AND wo.id IN (
         SELECT work_order_id FROM work_order_threads WHERE thread_id = ?2
         UNION ALL SELECT id FROM work_orders WHERE primary_thread_id = ?2
         UNION ALL SELECT ?3
       )
       ${openOnly ? "AND wo.status NOT IN ('shipped', 'dropped')" : ''}
       ORDER BY CASE WHEN wo.status = 'dropped' AND (wo.worker_summary LIKE '已合并至工单 %' OR wo.triage_summary LIKE '已并入 %') THEN 1 ELSE 0 END ASC,
         wo.status IN ('shipped', 'dropped') ASC, wo.updated_at DESC LIMIT 1`,
    ).get(appId ?? null, cleanTid, `wo_${cleanTid}`);
    return row && readOrder(row);
  }

  /** Every order this feedback ever belonged to. */
  workOrderIdsForThread(threadId: string): string[] {
    return this.db.query<{ id: string }, [string, string]>(`SELECT id FROM work_orders WHERE primary_thread_id = ?1 OR id = ?2
      OR id IN (SELECT work_order_id FROM work_order_threads WHERE thread_id = ?1)`).all(threadId, `wo_${threadId}`).map(row => row.id);
  }

  /** Sessions of the agents that worked on these orders. */
  agentSessions(orderIds: readonly string[]): string[] {
    const ids = JSON.stringify(orderIds);
    return this.db.query<{ id: string }, [string]>(`WITH ids AS (SELECT value FROM json_each(?1))
      SELECT acp_session_id AS id FROM work_orders WHERE id IN ids AND acp_session_id IS NOT NULL
      UNION SELECT acp_session_id FROM work_order_events WHERE work_order_id IN ids AND acp_session_id IS NOT NULL
      UNION SELECT acp_session_id FROM work_order_runs WHERE work_order_id IN ids AND acp_session_id IS NOT NULL
      UNION SELECT session_id FROM worker_prompts WHERE order_id IN ids`).all(ids).map(row => row.id);
  }

  /** Removes the text of these orders. Their costs and deliveries stay. */
  eraseOrders(orderIds: readonly string[], threadId: string | null): void {
    eraseOrderText(this.db, orderIds, threadId);
  }

  /** Deleted text stays in free pages and in the write-ahead log until both are rewritten. */
  compact(): void {
    this.db.run('VACUUM');
    this.db.run('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  // Count orders still stopped by this failure, never the number of attempts.
  blockedByFailure(appId: string, phase: 'run_failed' | 'triage_failed', error: string): string[] {
    return this.db.query<{ id: string }, string[]>(`
      SELECT wo.id FROM work_orders wo
      WHERE wo.app_id = ? AND wo.status = 'needs_human' AND wo.manual_control = 0
        AND wo.active_run_id IS NULL AND wo.worker_error = ?
        AND (SELECT kind FROM work_order_events WHERE work_order_id = wo.id ORDER BY id DESC LIMIT 1) = ?
      ORDER BY wo.id
    `).all(appId, error, phase).map(row => row.id);
  }

  listOpenWorkOrders(appId?: string): WorkOrderRecord[] {
    const trimmed = appId?.trim();
    const sql = `${SELECT_WORK_ORDERS} WHERE ${trimmed ? 'app_id = ? AND' : ''}
      status NOT IN ('shipped', 'dropped', 'collected') ORDER BY updated_at DESC, id ASC`;
    return this.db.query<WorkOrderRow, string[]>(sql).all(...(trimmed ? [trimmed] : [])).map(readOrder);
  }

  listOrderCountInputs() {
    type Row = Pick<WorkOrderRow, 'id' | 'appId' | 'status' | 'manualControl' | 'nextStep' | 'workerError'>;
    return this.db.query<Row, []>(`
      SELECT id, app_id AS appId, status, manual_control AS manualControl,
        next_step_json AS nextStep, worker_error AS workerError
      FROM work_orders ORDER BY updated_at DESC, id ASC
    `).all().map(({ manualControl, nextStep, ...row }) => ({
      ...row, manualControl: Boolean(manualControl), nextStep: nextStep ? JSON.parse(nextStep) : null,
    }));
  }

  listWorkOrders(filter: {
    readonly appId?: string;
    readonly status?: WorkOrderStatus;
    readonly unclosed?: boolean;
    readonly withWorktree?: boolean;
    readonly resolutionKind?: WorkOrderRecord['resolutionKind'];
    readonly verifiableSinceMs?: number;
    readonly createdSince?: string;
    readonly limit?: number;
  } = {}): WorkOrderRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.appId) { clauses.push('app_id = ?'); params.push(filter.appId); }
    if (filter.unclosed) clauses.push("status NOT IN ('shipped', 'dropped')");
    if (filter.status) { clauses.push('status = ?'); params.push(filter.status); }
    if (filter.withWorktree) clauses.push("worktree_path <> ''");
    if (filter.resolutionKind) { clauses.push('resolution_kind = ?'); params.push(filter.resolutionKind); }
    if (filter.verifiableSinceMs !== undefined) {
      clauses.push("resolution_kind IN ('cloud_resolved', 'manual_closed', 'merged_only')",
        `max(coalesce(unixepoch(updated_at, 'subsec'), 0), coalesce(unixepoch(created_at, 'subsec'), 0)) >= ?`);
      params.push(filter.verifiableSinceMs / 1000);
    }
    if (filter.createdSince) { clauses.push('created_at >= ?'); params.push(filter.createdSince); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const orderBy = filter.createdSince ? 'created_at DESC, id ASC' : 'updated_at DESC, id ASC';
    const limit = typeof filter.limit === 'number' && Number.isSafeInteger(filter.limit) && filter.limit > 0 ? filter.limit : null;
    return this.db
      .query<WorkOrderRow, (string | number)[]>(`${SELECT_WORK_ORDERS} ${where} ORDER BY ${orderBy} ${limit !== null ? 'LIMIT ?' : ''}`)
      .all(...params, ...(limit !== null ? [limit] : []))
      .map(readOrder);
  }

  getOrchestrator(appId: string): OrchestratorRecord | null {
    return this.db.query<OrchestratorRecord, [string]>(`
      SELECT app_id AS appId, repo_root AS repoRoot, rex_window_id AS rexWindowId,
        rex_block_id AS rexBlockId, last_dispatched_at AS lastDispatchedAt
      FROM project_orchestrators WHERE app_id = ?
    `).get(appId);
  }

  upsertOrchestrator(input: OrchestratorRecord): OrchestratorRecord {
    upsertRow(this.db, 'project_orchestrators', 'app_id', { app_id: input.appId }, {
      repo_root: input.repoRoot, rex_window_id: input.rexWindowId, rex_block_id: input.rexBlockId,
      last_dispatched_at: input.lastDispatchedAt,
    });
    return input;
  }

  // A changed status is a new message. A receipt can only acknowledge its own id.
  enqueueOutbox(input: EnqueueCloudOutboxInput): CloudOutboxRecord {
    return this.atomic(() => {
      const { workOrderId, action } = input;
      const owner = this.db.query<{ parentId: string | null }, [string]>(
        'SELECT parent_id AS parentId FROM work_orders WHERE id = ?',
      ).get(workOrderId);
      if (owner?.parentId) throw new Error('Child work order cannot write cloud_outbox');
      const threadId = input.threadId.trim();
      const payload = JSON.stringify(input.payload);
      const now = new Date().toISOString();
      const existing = this.db.query<OutboxRow, string[]>(`
        SELECT ${OUTBOX_FIELDS} FROM cloud_outbox
        WHERE thread_id = ? AND action = ? AND status = 'pending' AND work_order_id = ? AND payload_json = ?
      `).get(threadId, action, workOrderId, payload);
      if (existing) return readOutbox(existing);
      if (action === 'update_status') {
        this.db.run(`UPDATE cloud_outbox SET status = 'superseded', updated_at = ?
          WHERE thread_id = ? AND action = 'update_status' AND status = 'pending'`, [now, threadId]);
      }
      return readOutbox(this.db.query<OutboxRow, (string | number)[]>(`
        INSERT INTO cloud_outbox (work_order_id, thread_id, action, payload_json, max_attempts, next_attempt_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${OUTBOX_FIELDS}
      `).get(workOrderId, threadId, action, payload, Math.max(1, Math.trunc(input.maxAttempts ?? 8)),
        input.nextAttemptAt ?? now, now, now)!);
    });
  }

  listDueOutbox(nowIso = new Date().toISOString(), limit = 50): CloudOutboxRecord[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    return this.db
      .query<OutboxRow, [string, number]>(
        `SELECT ${OUTBOX_FIELDS} FROM cloud_outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at ASC, id ASC LIMIT ?`,
      )
      .all(nowIso, safeLimit)
      .map(readOutbox);
  }

  listOutbox(filter: { readonly status?: CloudOutboxStatus; readonly workOrderId?: string } = {}): CloudOutboxRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.status) { clauses.push('status = ?'); params.push(filter.status); }
    if (filter.workOrderId) { clauses.push('work_order_id = ?'); params.push(filter.workOrderId); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.query<OutboxRow, string[]>(`SELECT ${OUTBOX_FIELDS} FROM cloud_outbox ${where} ORDER BY id ASC`).all(...params).map(readOutbox);
  }

  supersedePendingStatus(workOrderId: string): void {
    this.db.run(
      `UPDATE cloud_outbox SET status = 'superseded', updated_at = ?
       WHERE work_order_id = ? AND status = 'pending' AND json_extract(payload_json, '$.status') IS NOT NULL`,
      [new Date().toISOString(), workOrderId],
    );
  }

  // Reserve across processes. If the sender exits it becomes due again.
  claimOutbox(row: CloudOutboxRecord, nowMs: number): CloudOutboxRecord | null {
    const nextAttemptAt = new Date(nowMs + 60_000).toISOString();
    const result = this.db.run(
      `UPDATE cloud_outbox SET next_attempt_at = ?
       WHERE id = ? AND status = 'pending' AND next_attempt_at <= ?`,
      [nextAttemptAt, row.id, new Date(nowMs).toISOString()],
    );
    return result.changes ? { ...row, nextAttemptAt } : null;
  }

  markOutboxDone(row: CloudOutboxRecord, status: 'done' | 'superseded' = 'done'): void {
    this.db.run(
      `UPDATE cloud_outbox SET status = ?, last_error = NULL, updated_at = ?
       WHERE id = ? AND status = 'pending' AND next_attempt_at = ?`,
      [status, new Date().toISOString(), row.id, row.nextAttemptAt],
    );
  }

  markOutboxRetry(row: CloudOutboxRecord, nextAttemptAt: string, lastError: string): CloudOutboxRecord | null {
    const saved = this.db.query<OutboxRow, (string | number)[]>(
      `UPDATE cloud_outbox SET attempts = attempts + 1, next_attempt_at = ?, last_error = ?,
       status = CASE WHEN attempts + 1 >= max_attempts THEN 'dead' ELSE 'pending' END, updated_at = ?
       WHERE id = ? AND status = 'pending' AND next_attempt_at = ? RETURNING ${OUTBOX_FIELDS}`,
    ).get(nextAttemptAt, lastError.slice(0, 600), new Date().toISOString(), row.id, row.nextAttemptAt);
    return saved ? readOutbox(saved) : null;
  }

  recordWorkOrderEvent(input: InsertWorkOrderEventInput): void {
    this.db.run(
      `INSERT INTO work_order_events (
         work_order_id, kind, run_id, resolution_kind, from_status, to_status, model, account_slot,
         cost_cny, acp_session_id, summary, error, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.workOrderId, input.kind, input.runId ?? null, input.resolutionKind ?? null, input.fromStatus, input.toStatus, input.model,
        slot(input.accountSlot), money(input.costCny), input.acpSessionId, input.summary, input.error,
        input.createdAt ?? new Date().toISOString(),
      ],
    );
  }

  listWorkOrderEvents(workOrderId?: string): WorkOrderEventRecord[] {
    const id = workOrderId?.trim();
    return this.db.query<WorkOrderEventRecord, string[]>(`
      SELECT id, work_order_id AS workOrderId, kind, run_id AS runId, resolution_kind AS resolutionKind,
        from_status AS fromStatus, to_status AS toStatus, model, account_slot AS accountSlot,
        cost_cny AS costCny, acp_session_id AS acpSessionId, summary, error, created_at AS createdAt
      FROM work_order_events ${id ? 'WHERE work_order_id = ?' : ''} ORDER BY created_at, id
    `).all(...(id ? [id] : []));
  }

  lastWorkOrderEventId(): number {
    return this.db.query<{ id: number | null }, []>('SELECT MAX(id) AS id FROM work_order_events').get()?.id ?? 0;
  }

  /** Changes that went live or were undone after this event, and those that could not be undone. */
  liveSince(eventId: number): { readonly id: number; readonly workOrderId: string; readonly outcome: 'live' | 'undone' | 'undo_failed' }[] {
    return this.db.query<{ id: number; workOrderId: string; outcome: 'live' | 'undone' | 'undo_failed' }, [number]>(
      `SELECT id, work_order_id AS workOrderId,
         CASE WHEN kind = 'undo_failed' THEN kind WHEN resolution_kind = 'undone' THEN 'undone' ELSE 'live' END AS outcome
       FROM work_order_events WHERE id > ? AND (resolution_kind IN ('deployed', 'undone') OR kind = 'undo_failed') ORDER BY id`,
    ).all(eventId);
  }

  listProcessedEventsForThreads(threadIds?: readonly string[]): ProcessedEventRecord[] {
    const ids = threadIds && [...new Set(threadIds.map(t => t.trim()).filter(Boolean))];
    if (ids?.length === 0) return [];
    const where = ids ? `WHERE thread_id IN (${ids.map(() => '?').join(', ')})` : '';
    return this.db.query<ProcessedEventRecord, string[]>(
      `${SELECT_PROCESSED_EVENTS} ${where} ORDER BY event_id`,
    ).all(...(ids ?? []));
  }

  close(): void {
    this.db.close();
  }
}
