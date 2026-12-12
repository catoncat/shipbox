import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { PromptLedger } from './prompt-cost';
import {
  TRIAGE_ROUTES,
  type CloudOutboxAction, type CloudOutboxRecord, type CloudOutboxStatus,
  type DaemonEventType, type DaemonStoreApi, type EnqueueCloudOutboxInput, type InsertWorkOrderEventInput,
  type OrchestratorRecord, type ProcessedEventInput, type ProcessedEventRecord, type TriageRoute,
  type UpsertWorkOrderInput, type WorkOrderEventKind, type WorkOrderEventRecord,
  type WorkOrderRecord, type WorkOrderStatus, type WorkOrderTrack,
} from './types';
import { classifyWorkOrderTransition } from './work-order-history';
import { isTerminalWorkOrderStatus, MERGEABLE_WORK_ORDER_STATUSES } from './work-order-state';

interface WorkOrderRow {
  id: string; app_id: string; title: string; status: string; track: string; kind: string | null;
  manual_control: number;
  worktree_path: string | null; session_ref: string | null; primary_thread_id: string | null;
  triage_route: string | null; triage_reason: string | null; triage_model: string | null;
  triage_cost_cny: number | null; triage_summary: string | null; acp_session_id: string | null;
  account_slot: number | null; worker_model: string | null; worker_cost_cny: number | null; worker_tier: string | null;
  injected_skills_json: string | null; worker_summary: string | null; worker_error: string | null; created_at: string; updated_at: string;
  delivery_git: string | null;
}

interface ProcessedEventRow {
  event_id: number; event_type: string; app_id: string;
  thread_id: string; outcome: string; processed_at: string;
}

interface OrchestratorRow {
  app_id: string; repo_root: string; rex_window_id: string | null;
  rex_block_id: string | null; last_dispatched_at: string | null;
}

interface CloudOutboxRow {
  id: number; work_order_id: string; thread_id: string; action: string;
  payload_json: string; attempts: number; max_attempts: number;
  next_attempt_at: string; last_error: string | null; status: string;
  created_at: string; updated_at: string;
}

interface WorkOrderEventRow {
  id: number; work_order_id: string; kind: string;
  from_status: string | null; to_status: string | null;
  model: string | null; account_slot: number | null; cost_cny: number | null;
  acp_session_id: string | null; summary: string | null; error: string | null;
  created_at: string;
}

const TRIAGE_ROUTE_SET = new Set<string>(TRIAGE_ROUTES);
const WORK_ORDER_MIGRATION_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['kind', "TEXT NOT NULL DEFAULT 'feedback'"],
  ['manual_control', 'INTEGER NOT NULL DEFAULT 0'],
  ['primary_thread_id', 'TEXT'], ['triage_route', 'TEXT'], ['triage_reason', 'TEXT'],
  ['triage_model', 'TEXT'], ['triage_cost_cny', 'REAL'], ['triage_summary', 'TEXT'],
  ['acp_session_id', 'TEXT'], ['account_slot', 'INTEGER'], ['worker_model', 'TEXT'],
  ['worker_cost_cny', 'REAL'], ['worker_tier', 'TEXT'], ['injected_skills_json', 'TEXT'], ['worker_summary', 'TEXT'], ['worker_error', 'TEXT'],
  ['delivery_git', 'TEXT'],
];

const pickField = <T>(incoming: T | undefined, existing: T | null | undefined): T | null =>
  incoming !== undefined ? incoming : (existing ?? null);

function parseSkillsJson(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function resolveDaemonDbPath(homeDir = resolveHomeDir()): string {
  const override = process.env.SHIPBOX_DAEMON_DB?.trim();
  return override ? path.resolve(override) : path.join(homeDir, '.config', 'shipbox', 'daemon.db');
}

export class DaemonStore implements DaemonStoreApi {
  readonly dbPath: string;
  private readonly db: Database;
  readonly promptLedger: PromptLedger;

  constructor(dbPath = resolveDaemonDbPath()) {
    this.dbPath = dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath);
    if (this.dbPath !== ':memory:') {
      const dir = path.dirname(this.dbPath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try { chmodSync(dir, 0o700); } catch {}
    }
    this.db = new Database(this.dbPath, { create: true });
    if (this.dbPath !== ':memory:' && existsSync(this.dbPath)) {
      try { chmodSync(this.dbPath, 0o600); } catch {}
    }
    this.initSchema();
    this.promptLedger = new PromptLedger(this.db);
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 10000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS processed_events (
        event_id INTEGER PRIMARY KEY, event_type TEXT NOT NULL, app_id TEXT NOT NULL,
        thread_id TEXT NOT NULL, outcome TEXT NOT NULL, processed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS work_orders (
        id TEXT PRIMARY KEY, app_id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
        track TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'feedback', worktree_path TEXT, session_ref TEXT,
        manual_control INTEGER NOT NULL DEFAULT 0,
        primary_thread_id TEXT, triage_route TEXT, triage_reason TEXT, triage_model TEXT,
        triage_cost_cny REAL, triage_summary TEXT, acp_session_id TEXT,
        account_slot INTEGER, worker_model TEXT, worker_cost_cny REAL, worker_tier TEXT,
        injected_skills_json TEXT, worker_summary TEXT, worker_error TEXT, delivery_git TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS work_order_threads (
        work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
        thread_id TEXT NOT NULL, PRIMARY KEY (work_order_id, thread_id)
      );
      CREATE TABLE IF NOT EXISTS project_orchestrators (
        app_id TEXT PRIMARY KEY, repo_root TEXT NOT NULL,
        rex_window_id TEXT, rex_block_id TEXT, last_dispatched_at TEXT
      );
      CREATE TABLE IF NOT EXISTS cloud_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        work_order_id TEXT NOT NULL, thread_id TEXT NOT NULL, action TEXT NOT NULL,
        payload_json TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 8, next_attempt_at TEXT NOT NULL,
        last_error TEXT, status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS work_order_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        from_status TEXT, to_status TEXT,
        model TEXT, account_slot INTEGER, cost_cny REAL,
        acp_session_id TEXT, summary TEXT, error TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_work_orders_app_updated ON work_orders (app_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_work_order_threads_thread ON work_order_threads (thread_id);
      CREATE INDEX IF NOT EXISTS idx_processed_events_type_app_thread ON processed_events (event_type, app_id, thread_id);
      CREATE INDEX IF NOT EXISTS idx_cloud_outbox_due ON cloud_outbox (status, next_attempt_at ASC, id ASC);
      CREATE INDEX IF NOT EXISTS idx_cloud_outbox_thread_action ON cloud_outbox (thread_id, action, status);
      CREATE INDEX IF NOT EXISTS idx_wo_events_wo_id ON work_order_events (work_order_id, created_at ASC, id ASC);
    `);

    const existingCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(work_orders)').all().map(c => c.name),
    );
    for (const [col, sqlType] of WORK_ORDER_MIGRATION_COLUMNS) {
      if (!existingCols.has(col)) this.db.exec(`ALTER TABLE work_orders ADD COLUMN ${col} ${sqlType}`);
    }
    const costRows = this.db
      .query<{ id: string; worker_summary: string }, []>(
        `SELECT id, worker_summary FROM work_orders WHERE worker_cost_cny IS NULL AND worker_summary LIKE '%workerCostCny: ¥%'
         AND created_at >= (SELECT value FROM kv_state WHERE key='prompt_cost_since')`,
      )
      .all();
    for (const r of costRows) {
      const m = r.worker_summary.match(/workerCostCny:\s*¥([0-9]+(?:\.[0-9]+)?)/);
      const parsed = m ? Number(m[1]) : Number.NaN;
      if (Number.isFinite(parsed) && parsed >= 0) {
        this.db.run('UPDATE work_orders SET worker_cost_cny = ? WHERE id = ?', [parsed, r.id]);
      }
    }
  }

  private cursorKey(appId?: string): string {
    const trimmed = appId?.trim();
    return trimmed ? `last_event_id:${trimmed}` : 'last_event_id';
  }

  getCursor(appId?: string): number {
    const readKey = (key: string): number | null => {
      const row = this.db.query<{ value: string }, [string]>('SELECT value FROM kv_state WHERE key = ?').get(key);
      if (!row) return null;
      const parsed = Number(row.value);
      return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
    };
    if (appId?.trim()) {
      const scoped = readKey(this.cursorKey(appId));
      if (scoped !== null) return scoped;
    }
    return readKey('last_event_id') ?? 0;
  }

  setCursor(eventId: number, appId?: string): void {
    const safe = Math.max(0, Math.trunc(eventId));
    this.db.run(
      'INSERT INTO kv_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      [this.cursorKey(appId), String(safe)],
    );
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
    return this.db
      .query<ProcessedEventRow, [number]>(
        'SELECT event_id, event_type, app_id, thread_id, outcome, processed_at FROM processed_events ORDER BY event_id DESC LIMIT ?',
      )
      .all(Math.min(1000, safeLimit))
      .map(r => ({
        eventId: r.event_id, eventType: r.event_type as DaemonEventType, appId: r.app_id,
        threadId: r.thread_id, outcome: r.outcome, processedAt: r.processed_at,
      }));
  }

  private rowToWorkOrder(row: WorkOrderRow): WorkOrderRecord {
    const threadIds = this.db
      .query<{ thread_id: string }, [string]>('SELECT thread_id FROM work_order_threads WHERE work_order_id = ? ORDER BY rowid ASC')
      .all(row.id)
      .map(r => r.thread_id);
    return {
      id: row.id,
      appId: row.app_id,
      title: row.title,
      status: row.status as WorkOrderStatus,
      track: row.track as WorkOrderTrack,
      kind: row.kind === 'requirement' ? 'requirement' : 'feedback',
      worktreePath: row.worktree_path,
      sessionRef: row.session_ref,
      manualControl: Boolean(row.manual_control),
      threadIds,
      primaryThreadId: row.primary_thread_id ?? null,
      triageRoute: row.triage_route && TRIAGE_ROUTE_SET.has(row.triage_route) ? (row.triage_route as TriageRoute) : null,
      triageReason: row.triage_reason ?? null,
      triageModel: row.triage_model ?? null,
      triageCostCny: typeof row.triage_cost_cny === 'number' && Number.isFinite(row.triage_cost_cny) ? row.triage_cost_cny : null,
      triageSummary: row.triage_summary ?? null,
      acpSessionId: row.acp_session_id ?? null,
      accountSlot: typeof row.account_slot === 'number' && Number.isInteger(row.account_slot) && row.account_slot >= 1 ? row.account_slot : null,
      workerModel: row.worker_model ?? null,
      workerTier: row.worker_tier === 'economy' || row.worker_tier === 'standard' ? row.worker_tier : null,
      workerCostCny: typeof row.worker_cost_cny === 'number' && Number.isFinite(row.worker_cost_cny) ? row.worker_cost_cny : null,
      injectedSkills: parseSkillsJson(row.injected_skills_json),
      workerSummary: row.worker_summary ?? null,
      workerError: row.worker_error ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getWorkOrder(id: string): WorkOrderRecord | null {
    const row = this.db.query<WorkOrderRow, [string]>('SELECT * FROM work_orders WHERE id = ?').get(id);
    return row ? this.rowToWorkOrder(row) : null;
  }

  getDeliveryGit(appId: string, workOrderId: string): string | null {
    return this.db.query<{ delivery_git: string | null }, [string, string]>(
      `SELECT delivery_git FROM work_orders WHERE app_id = ? AND id = ? AND status = 'shipped'`,
    ).get(appId, workOrderId)?.delivery_git ?? null;
  }

  upsertWorkOrder(input: UpsertWorkOrderInput): WorkOrderRecord {
    return this.db.transaction(() => {
      const existing = this.db.query<WorkOrderRow, [string]>('SELECT * FROM work_orders WHERE id = ?').get(input.id);
      const now = new Date().toISOString();
      const createdAt = existing?.created_at ?? input.createdAt ?? now;
      const updatedAt = input.updatedAt ?? now;
      const triageCostCny = input.triageCostCny !== undefined
        ? (input.triageCostCny !== null && Number.isFinite(input.triageCostCny) ? input.triageCostCny : null)
        : (existing?.triage_cost_cny ?? null);
      const workerCostCny = input.workerCostCny !== undefined
        ? (input.workerCostCny !== null && Number.isFinite(input.workerCostCny) ? input.workerCostCny : null)
        : (existing?.worker_cost_cny ?? null);
      const accountSlot = input.accountSlot !== undefined
        ? (input.accountSlot !== null && Number.isInteger(input.accountSlot) && input.accountSlot >= 1 ? input.accountSlot : null)
        : (existing?.account_slot ?? null);
      const injectedSkillsJson = input.injectedSkills !== undefined
        ? JSON.stringify([...input.injectedSkills])
        : (existing?.injected_skills_json ?? null);
      // A reopened order may next close with no code change. Never carry over the old merge.
      const deliveryGit = input.status === 'shipped'
        ? pickField(input.deliveryGit, existing?.app_id === input.appId ? existing.delivery_git : null)
        : null;

      const kind = input.kind === 'requirement' || input.kind === 'feedback'
        ? input.kind
        : (existing?.kind === 'requirement' ? 'requirement' : 'feedback');
      const manualControl = !isTerminalWorkOrderStatus(input.status) && (input.manualControl ?? Boolean(existing?.manual_control));

      this.db.run(
        `INSERT INTO work_orders (
           id, app_id, title, status, track, kind, worktree_path, session_ref, manual_control,
           primary_thread_id, triage_route, triage_reason, triage_model,
           triage_cost_cny, triage_summary, acp_session_id, account_slot, worker_model, worker_cost_cny,
           worker_tier, injected_skills_json, worker_summary, worker_error, delivery_git, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           app_id = excluded.app_id, title = excluded.title, status = excluded.status,
           manual_control = excluded.manual_control,
           track = excluded.track, kind = excluded.kind, worktree_path = excluded.worktree_path,
           session_ref = excluded.session_ref, primary_thread_id = excluded.primary_thread_id,
           triage_route = excluded.triage_route, triage_reason = excluded.triage_reason,
           triage_model = excluded.triage_model, triage_cost_cny = excluded.triage_cost_cny,
           triage_summary = excluded.triage_summary, acp_session_id = excluded.acp_session_id,
           account_slot = excluded.account_slot, worker_model = excluded.worker_model,
           worker_cost_cny = excluded.worker_cost_cny, worker_tier = excluded.worker_tier,
           injected_skills_json = excluded.injected_skills_json, worker_summary = excluded.worker_summary,
           worker_error = excluded.worker_error, delivery_git = excluded.delivery_git, updated_at = excluded.updated_at`,
        [
          input.id, input.appId, input.title, input.status, input.track, kind,
          pickField(input.worktreePath, existing?.worktree_path),
          pickField(input.sessionRef, existing?.session_ref),
          Number(manualControl),
          pickField(input.primaryThreadId, existing?.primary_thread_id),
          pickField(input.triageRoute, existing?.triage_route),
          pickField(input.triageReason, existing?.triage_reason),
          pickField(input.triageModel, existing?.triage_model),
          triageCostCny,
          pickField(input.triageSummary, existing?.triage_summary),
          pickField(input.acpSessionId, existing?.acp_session_id),
          accountSlot,
          pickField(input.workerModel, existing?.worker_model),
          workerCostCny,
          pickField(input.workerTier, existing?.worker_tier),
          injectedSkillsJson,
          pickField(input.workerSummary, existing?.worker_summary),
          pickField(input.workerError, existing?.worker_error),
          deliveryGit, createdAt, updatedAt,
        ],
      );
      for (const tid of input.threadIds ?? []) {
        if (tid.trim()) {
          this.db.run('INSERT OR IGNORE INTO work_order_threads (work_order_id, thread_id) VALUES (?, ?)', [input.id, tid.trim()]);
        }
      }
      const saved = this.rowToWorkOrder(this.db.query<WorkOrderRow, [string]>('SELECT * FROM work_orders WHERE id = ?').get(input.id)!);
      const pending = classifyWorkOrderTransition({
        existing: existing
          ? {
            status: existing.status,
            manualControl: Boolean(existing.manual_control),
            acpSessionId: existing.acp_session_id,
            sessionRef: existing.session_ref,
            workerError: existing.worker_error,
            workerCostCny: existing.worker_cost_cny,
            triageCostCny: existing.triage_cost_cny,
          }
          : null,
        next: {
          status: saved.status,
          manualControl: saved.manualControl,
          title: saved.title,
          acpSessionId: saved.acpSessionId,
          sessionRef: saved.sessionRef,
          workerModel: saved.workerModel,
          triageModel: saved.triageModel,
          accountSlot: saved.accountSlot,
          workerCostCny: saved.workerCostCny ?? null,
          triageCostCny: saved.triageCostCny,
          workerSummary: saved.workerSummary,
          workerError: saved.workerError,
          triageReason: saved.triageReason,
        },
      });
      if (pending) {
        this.db.run(
          `INSERT INTO work_order_events (
             work_order_id, kind, from_status, to_status, model, account_slot, cost_cny, acp_session_id, summary, error, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            saved.id, pending.kind, pending.fromStatus, pending.toStatus, pending.model,
            pending.accountSlot, pending.costCny, pending.acpSessionId, pending.summary, pending.error,
            existing ? updatedAt : createdAt,
          ],
        );
      }
      return saved;
    }).immediate();
  }

  linkThreadToWorkOrder(workOrderId: string, threadId: string): void {
    this.db.transaction(() => {
      this.db.run('INSERT INTO work_order_threads (work_order_id, thread_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [
        workOrderId, threadId.trim(),
      ]);
      this.db.run('UPDATE work_orders SET updated_at = ? WHERE id = ?', [new Date().toISOString(), workOrderId]);
    }).immediate();
  }

  tryLinkThreadToWorkOrder(
    workOrderId: string,
    threadId: string,
    opts?: {
      readonly allowedStatuses?: readonly WorkOrderStatus[];
      readonly queuedPairVersion?: string;
      readonly appendTriageSummary?: string;
      readonly triageCostDeltaCny?: number | null;
    },
  ): WorkOrderRecord | null {
    const cleanTid = threadId.trim();
    if (!cleanTid) return null;
    const allowed = opts?.allowedStatuses ? new Set<WorkOrderStatus>(opts.allowedStatuses) : MERGEABLE_WORK_ORDER_STATUSES;
    return this.db.transaction(() => {
      const row = this.db.query<WorkOrderRow, [string]>('SELECT * FROM work_orders WHERE id = ?').get(workOrderId);
      if (!row || row.manual_control || row.kind === 'requirement') return null;
      if (!allowed.has(row.status as WorkOrderStatus)) return null;
      if (opts?.queuedPairVersion !== undefined && (row.status !== 'queued' || row.triage_route !== 'auto_acp'
        || row.updated_at !== opts.queuedPairVersion || this.rowToWorkOrder(row).threadIds.length !== 1)) return null;
      const now = new Date().toISOString();
      this.db.run('INSERT INTO work_order_threads (work_order_id, thread_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [
        workOrderId, cleanTid,
      ]);
      const note = opts?.appendTriageSummary?.trim();
      const prevSummary = row.triage_summary?.trim() ?? '';
      const nextSummary = note
        ? (!prevSummary ? note : (prevSummary.includes(note) ? prevSummary : `${prevSummary}\n${note}`))
        : row.triage_summary;
      const delta = typeof opts?.triageCostDeltaCny === 'number' && Number.isFinite(opts.triageCostDeltaCny)
        ? opts.triageCostDeltaCny
        : null;
      const nextCost = delta !== null
        ? Math.round(((row.triage_cost_cny ?? 0) + delta) * 10_000) / 10_000
        : row.triage_cost_cny;
      this.db.run(
        'UPDATE work_orders SET triage_summary = ?, triage_cost_cny = ?, updated_at = ? WHERE id = ?',
        [nextSummary, nextCost, now, workOrderId],
      );
      const updatedRow = this.db.query<WorkOrderRow, [string]>('SELECT * FROM work_orders WHERE id = ?').get(workOrderId);
      return updatedRow ? this.rowToWorkOrder(updatedRow) : null;
    }).immediate();
  }

  updateWorkOrderCost(workOrderId: string, workerCostCny: number | null): boolean {
    const safeCost = workerCostCny !== null && Number.isFinite(workerCostCny) ? workerCostCny : null;
    return this.db.run(`UPDATE work_orders SET worker_cost_cny = ? WHERE id = ? AND created_at>=?
      AND NOT EXISTS (SELECT 1 FROM worker_prompts WHERE order_id=work_orders.id)`,
    [safeCost, workOrderId, this.promptLedger.cutoff]).changes > 0;
  }

  deleteWorkOrder(workOrderId: string): boolean {
    return this.db.run('DELETE FROM work_orders WHERE id = ?', [workOrderId]).changes > 0;
  }

  findOpenWorkOrderForThread(appId: string, threadId: string): WorkOrderRecord | null {
    const row = this.db.query<WorkOrderRow, [string, string]>(
      `SELECT wo.* FROM work_orders wo
       INNER JOIN work_order_threads wot ON wot.work_order_id = wo.id
       WHERE wo.app_id = ? AND wot.thread_id = ? AND wo.status NOT IN ('shipped', 'dropped')
       ORDER BY wo.updated_at DESC LIMIT 1`,
    ).get(appId, threadId);
    return row ? this.rowToWorkOrder(row) : null;
  }

  findWorkOrderForThread(appId: string, threadId: string): WorkOrderRecord | null {
    const cleanTid = threadId.trim();
    if (!cleanTid) return null;
    const row = this.db.query<WorkOrderRow, [string, string, string, string]>(
      `SELECT wo.* FROM work_orders wo
       LEFT JOIN work_order_threads wot ON wot.work_order_id = wo.id
       WHERE wo.app_id = ? AND (wot.thread_id = ? OR wo.primary_thread_id = ? OR wo.id = ?)
       ORDER BY wo.updated_at DESC LIMIT 1`,
    ).get(appId, cleanTid, cleanTid, `wo_${cleanTid}`);
    return row ? this.rowToWorkOrder(row) : null;
  }

  listOpenWorkOrders(appId?: string): WorkOrderRecord[] {
    const trimmed = appId?.trim();
    const sql = trimmed
      ? "SELECT * FROM work_orders WHERE app_id = ? AND status NOT IN ('shipped', 'dropped', 'collected') ORDER BY updated_at DESC, id ASC"
      : "SELECT * FROM work_orders WHERE status NOT IN ('shipped', 'dropped', 'collected') ORDER BY updated_at DESC, id ASC";
    const rows = trimmed ? this.db.query<WorkOrderRow, [string]>(sql).all(trimmed) : this.db.query<WorkOrderRow, []>(sql).all();
    return rows.map(r => this.rowToWorkOrder(r));
  }

  listWorkOrders(filter: { readonly appId?: string; readonly status?: WorkOrderStatus; readonly limit?: number } = {}): WorkOrderRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.appId) { clauses.push('app_id = ?'); params.push(filter.appId); }
    if (filter.status) { clauses.push('status = ?'); params.push(filter.status); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = typeof filter.limit === 'number' && Number.isSafeInteger(filter.limit) && filter.limit > 0 ? filter.limit : null;
    return this.db
      .query<WorkOrderRow, (string | number)[]>(`SELECT * FROM work_orders ${where} ORDER BY updated_at DESC, id ASC ${limit !== null ? 'LIMIT ?' : ''}`)
      .all(...params, ...(limit !== null ? [limit] : []))
      .map(r => this.rowToWorkOrder(r));
  }

  getOrchestrator(appId: string): OrchestratorRecord | null {
    const row = this.db.query<OrchestratorRow, [string]>('SELECT * FROM project_orchestrators WHERE app_id = ?').get(appId);
    return row ? {
      appId: row.app_id, repoRoot: row.repo_root, rexWindowId: row.rex_window_id,
      rexBlockId: row.rex_block_id, lastDispatchedAt: row.last_dispatched_at,
    } : null;
  }

  upsertOrchestrator(input: OrchestratorRecord): OrchestratorRecord {
    this.db.run(
      `INSERT INTO project_orchestrators (app_id, repo_root, rex_window_id, rex_block_id, last_dispatched_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(app_id) DO UPDATE SET
         repo_root = excluded.repo_root, rex_window_id = excluded.rex_window_id,
         rex_block_id = excluded.rex_block_id, last_dispatched_at = excluded.last_dispatched_at`,
      [input.appId, input.repoRoot, input.rexWindowId, input.rexBlockId, input.lastDispatchedAt],
    );
    return this.getOrchestrator(input.appId)!;
  }

  private rowToOutbox(row: CloudOutboxRow): CloudOutboxRecord {
    return {
      id: row.id, workOrderId: row.work_order_id, threadId: row.thread_id,
      action: row.action as CloudOutboxAction, payload: parseJsonObject(row.payload_json),
      attempts: row.attempts, maxAttempts: row.max_attempts, nextAttemptAt: row.next_attempt_at,
      lastError: row.last_error, status: row.status as CloudOutboxStatus,
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  enqueueOutbox(input: EnqueueCloudOutboxInput): CloudOutboxRecord {
    return this.db.transaction(() => {
      const now = new Date().toISOString();
      const threadId = input.threadId.trim();
      const payloadJson = JSON.stringify(input.payload);
      const maxAttempts = Math.max(1, Math.trunc(input.maxAttempts ?? 8));
      const nextAttemptAt = input.nextAttemptAt ?? now;
      const existing = input.action === 'update_status'
        ? this.db.query<CloudOutboxRow, [string, string]>(
          "SELECT * FROM cloud_outbox WHERE thread_id = ? AND action = ? AND status = 'pending' ORDER BY id DESC LIMIT 1",
        ).get(threadId, input.action)
        : this.db.query<CloudOutboxRow, [string, string, string]>(
          "SELECT * FROM cloud_outbox WHERE thread_id = ? AND action = ? AND status = 'pending' AND payload_json = ? ORDER BY id DESC LIMIT 1",
        ).get(threadId, input.action, payloadJson);
      if (existing) {
        this.db.run(
          'UPDATE cloud_outbox SET work_order_id = ?, payload_json = ?, attempts = 0, max_attempts = ?, next_attempt_at = ?, last_error = NULL, updated_at = ? WHERE id = ?',
          [input.workOrderId, payloadJson, maxAttempts, nextAttemptAt, now, existing.id],
        );
        return this.rowToOutbox(this.db.query<CloudOutboxRow, [number]>('SELECT * FROM cloud_outbox WHERE id = ?').get(existing.id)!);
      }
      const res = this.db.run(
        `INSERT INTO cloud_outbox (work_order_id, thread_id, action, payload_json, attempts, max_attempts, next_attempt_at, last_error, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?, NULL, 'pending', ?, ?)`,
        [input.workOrderId, threadId, input.action, payloadJson, maxAttempts, nextAttemptAt, now, now],
      );
      return this.rowToOutbox(this.db.query<CloudOutboxRow, [number]>('SELECT * FROM cloud_outbox WHERE id = ?').get(Number(res.lastInsertRowid))!);
    }).immediate();
  }

  listDueOutbox(nowIso = new Date().toISOString(), limit = 50): CloudOutboxRecord[] {
    const safeLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    return this.db
      .query<CloudOutboxRow, [string, number]>(
        "SELECT * FROM cloud_outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at ASC, id ASC LIMIT ?",
      )
      .all(nowIso, safeLimit)
      .map(r => this.rowToOutbox(r));
  }

  listOutbox(filter: { readonly status?: CloudOutboxStatus; readonly workOrderId?: string } = {}): CloudOutboxRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.status) { clauses.push('status = ?'); params.push(filter.status); }
    if (filter.workOrderId) { clauses.push('work_order_id = ?'); params.push(filter.workOrderId); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.query<CloudOutboxRow, string[]>(`SELECT * FROM cloud_outbox ${where} ORDER BY id ASC`).all(...params).map(r => this.rowToOutbox(r));
  }

  markOutboxDone(id: number): void {
    this.db.run("UPDATE cloud_outbox SET status = 'done', last_error = NULL, updated_at = ? WHERE id = ?", [new Date().toISOString(), id]);
  }

  markOutboxRetry(id: number, nextAttemptAt: string, lastError: string): CloudOutboxRecord | null {
    return this.db.transaction(() => {
      const existing = this.db.query<CloudOutboxRow, [number]>('SELECT * FROM cloud_outbox WHERE id = ?').get(id);
      if (!existing) return null;
      const nextAttempts = existing.attempts + 1;
      const nextStatus: CloudOutboxStatus = nextAttempts >= existing.max_attempts ? 'dead' : 'pending';
      const now = new Date().toISOString();
      this.db.run(
        'UPDATE cloud_outbox SET attempts = ?, next_attempt_at = ?, last_error = ?, status = ?, updated_at = ? WHERE id = ?',
        [nextAttempts, nextAttemptAt, lastError.slice(0, 600), nextStatus, now, id],
      );
      return this.rowToOutbox(this.db.query<CloudOutboxRow, [number]>('SELECT * FROM cloud_outbox WHERE id = ?').get(id)!);
    }).immediate();
  }

  recordWorkOrderEvent(input: InsertWorkOrderEventInput): void {
    const accountSlot = typeof input.accountSlot === 'number' && Number.isInteger(input.accountSlot) && input.accountSlot >= 1 ? input.accountSlot : null;
    const costCny = typeof input.costCny === 'number' && Number.isFinite(input.costCny) ? input.costCny : null;
    this.db.run(
      `INSERT INTO work_order_events (
         work_order_id, kind, from_status, to_status, model, account_slot, cost_cny, acp_session_id, summary, error, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        input.workOrderId, input.kind, input.fromStatus, input.toStatus, input.model,
        accountSlot, costCny, input.acpSessionId, input.summary, input.error,
        input.createdAt ?? new Date().toISOString(),
      ],
    );
  }

  listWorkOrderEvents(workOrderId?: string): WorkOrderEventRecord[] {
    const mapRow = (r: WorkOrderEventRow): WorkOrderEventRecord => ({
      id: r.id,
      workOrderId: r.work_order_id,
      kind: r.kind as WorkOrderEventKind,
      fromStatus: r.from_status,
      toStatus: r.to_status,
      model: r.model,
      accountSlot: r.account_slot,
      costCny: typeof r.cost_cny === 'number' && Number.isFinite(r.cost_cny) ? r.cost_cny : null,
      acpSessionId: r.acp_session_id,
      summary: r.summary,
      error: r.error,
      createdAt: r.created_at,
    });
    const trimmed = workOrderId?.trim();
    const rows = trimmed
      ? this.db.query<WorkOrderEventRow, [string]>(
        'SELECT * FROM work_order_events WHERE work_order_id = ? ORDER BY created_at ASC, id ASC',
      ).all(trimmed)
      : this.db.query<WorkOrderEventRow, []>(
        'SELECT * FROM work_order_events ORDER BY created_at ASC, id ASC',
      ).all();
    return rows.map(mapRow);
  }

  listProcessedEventsForThreads(threadIds?: readonly string[]): ProcessedEventRecord[] {
    const mapRow = (r: ProcessedEventRow): ProcessedEventRecord => ({
      eventId: r.event_id, eventType: r.event_type as DaemonEventType, appId: r.app_id,
      threadId: r.thread_id, outcome: r.outcome, processedAt: r.processed_at,
    });
    if (!threadIds) {
      return this.db.query<ProcessedEventRow, []>(
        'SELECT event_id, event_type, app_id, thread_id, outcome, processed_at FROM processed_events ORDER BY event_id ASC',
      ).all().map(mapRow);
    }
    const clean = [...new Set(threadIds.map(t => t.trim()).filter(Boolean))];
    if (clean.length === 0) return [];
    const placeholders = clean.map(() => '?').join(', ');
    return this.db.query<ProcessedEventRow, string[]>(
      `SELECT event_id, event_type, app_id, thread_id, outcome, processed_at FROM processed_events WHERE thread_id IN (${placeholders}) ORDER BY event_id ASC`,
    ).all(...clean).map(mapRow);
  }

  close(): void {
    this.db.close();
  }
}
