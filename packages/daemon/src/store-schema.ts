import type { Database } from 'bun:sqlite';

const WORK_ORDER_MIGRATION_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['kind', "TEXT NOT NULL DEFAULT 'feedback'"],
  ['manual_control', 'INTEGER NOT NULL DEFAULT 0'],
  ['primary_thread_id', 'TEXT'], ['triage_route', 'TEXT'], ['triage_reason', 'TEXT'],
  ['triage_model', 'TEXT'], ['triage_cost_cny', 'REAL'], ['triage_summary', 'TEXT'], ['acceptance', 'TEXT'],
  ['acp_session_id', 'TEXT'], ['account_slot', 'INTEGER'], ['worker_model', 'TEXT'], ['worker_runner', 'TEXT'],
  ['worker_cost_cny', 'REAL'], ['worker_tier', 'TEXT'], ['injected_skills_json', 'TEXT'], ['worker_summary', 'TEXT'], ['worker_error', 'TEXT'],
  ['summary_commit_sha', 'TEXT'], ['delivery_git', 'TEXT'],
  ['proof_json', 'TEXT'],
  ['resolution_kind', 'TEXT'],
  ['execution_epoch', 'INTEGER NOT NULL DEFAULT 0'],
  ['active_run_id', 'TEXT'],
  ['parent_id', 'TEXT'],
  ['child_seq', 'INTEGER'],
  ['split_mode', 'TEXT'],
  ['split_plan_json', 'TEXT'],
  ['split_dedupe_key', 'TEXT'],
  ['scope_paths_json', 'TEXT'],
  ['pending_question_json', 'TEXT'],
  ['outbound_draft', 'TEXT'],
  ['coordination_reason', 'TEXT'],
  ['next_step_json', 'TEXT'],
];

type SqlValue = string | number | null;

// Only callers' literal column names enter SQL. Omitted properties keep their previous value;
// null explicitly clears a value. Identity and creation fields are insert-only.
export function upsertRow(
  db: Database, table: string, primaryKey: string,
  identity: Record<string, SqlValue>, patch: Record<string, SqlValue | undefined>,
) {
  const fields = Object.keys(patch).filter(key => patch[key] !== undefined);
  const columns = [...Object.keys(identity), ...fields];
  const update = fields.map(key => `${key}=excluded.${key}`).join(', ');
  db.run(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
    ON CONFLICT(${primaryKey}) DO UPDATE SET ${update}`, [...Object.values(identity), ...fields.map(key => patch[key]!)]);
}

export function initStoreSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS processed_events (
      event_id INTEGER PRIMARY KEY, event_type TEXT NOT NULL, app_id TEXT NOT NULL,
      thread_id TEXT NOT NULL, outcome TEXT NOT NULL, processed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS work_orders (
      id TEXT PRIMARY KEY, app_id TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
      track TEXT NOT NULL, worktree_path TEXT, session_ref TEXT,
      ${WORK_ORDER_MIGRATION_COLUMNS.map(([column, definition]) => `${column} ${definition}`).join(',\n      ')},
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS work_order_threads (
      work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
      thread_id TEXT NOT NULL, last_message_id TEXT, PRIMARY KEY (work_order_id, thread_id)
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
      kind TEXT NOT NULL, run_id TEXT, resolution_kind TEXT,
      from_status TEXT, to_status TEXT,
      model TEXT, account_slot INTEGER, cost_cny REAL,
      acp_session_id TEXT, summary TEXT, error TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS work_order_discussions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      work_order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
      question TEXT NOT NULL,
      answer TEXT NOT NULL,
      model TEXT,
      account_slot INTEGER,
      cost_cny REAL,
      head_sha TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_work_orders_app_updated ON work_orders (app_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_work_order_threads_thread ON work_order_threads (thread_id);
    CREATE INDEX IF NOT EXISTS idx_processed_events_type_app_thread ON processed_events (event_type, app_id, thread_id);
    CREATE INDEX IF NOT EXISTS idx_cloud_outbox_due ON cloud_outbox (status, next_attempt_at ASC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_cloud_outbox_thread_action ON cloud_outbox (thread_id, action, status);
    CREATE INDEX IF NOT EXISTS idx_wo_events_wo_id ON work_order_events (work_order_id, created_at ASC, id ASC);
    CREATE INDEX IF NOT EXISTS idx_wo_discussions_wo_id ON work_order_discussions (work_order_id, id ASC);
  `);

  for (const [table, columns] of [
    ['work_orders', WORK_ORDER_MIGRATION_COLUMNS],
    ['work_order_threads', [['last_message_id', 'TEXT']]],
    ['work_order_events', [['run_id', 'TEXT'], ['resolution_kind', 'TEXT']]],
    ['work_order_discussions', [['files_json', 'TEXT']]],
  ] as const) {
    const existing = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(c => c.name));
    for (const [col, sqlType] of columns) {
      if (!existing.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${sqlType}`);
    }
  }
  // Shelving was removed, so what the owner had put aside waits as a requirement.
  db.exec("UPDATE work_orders SET status = 'collected', kind = 'requirement', track = 'C' WHERE status = 'deferred'");
  db.exec('CREATE INDEX IF NOT EXISTS idx_work_orders_primary_thread ON work_orders (primary_thread_id)');
  // Older split plans used parent-local keys such as "a" on multiple parents. Prefix only
  // colliding active legacy keys before enforcing global active-key uniqueness.
  db.transaction(() => {
    const legacySplitRows = db.query<{ id: string; parent_id: string | null; status: string; split_dedupe_key: string }, []>(
      `SELECT id, parent_id, status, split_dedupe_key FROM work_orders
       WHERE split_dedupe_key IS NOT NULL ORDER BY created_at ASC, id ASC`,
    ).all();
    const occupied = new Set(legacySplitRows.map(row => row.split_dedupe_key));
    const seenActive = new Set<string>();
    for (const row of legacySplitRows) {
      if (row.status === 'dropped' || row.status === 'shipped') continue;
      let key = row.split_dedupe_key;
      if (seenActive.has(key)) {
        const base = `${row.parent_id ?? row.id}:${key}`;
        let candidate = base;
        let suffix = 1;
        while (occupied.has(candidate) || seenActive.has(candidate)) candidate = `${base}:${++suffix}`;
        db.run('UPDATE work_orders SET split_dedupe_key = ? WHERE id = ?', [candidate, row.id]);
        occupied.add(candidate);
        key = candidate;
      }
      seenActive.add(key);
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_work_orders_active_split_dedupe ON work_orders (split_dedupe_key) WHERE split_dedupe_key IS NOT NULL AND status NOT IN (\'dropped\', \'shipped\')');
  })();
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_work_orders_parent ON work_orders (parent_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_work_orders_parent_seq ON work_orders (parent_id, child_seq) WHERE parent_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_work_orders_parent_dedupe ON work_orders (parent_id, split_dedupe_key) WHERE parent_id IS NOT NULL AND split_dedupe_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_work_orders_split_dedupe ON work_orders (split_dedupe_key);
    CREATE TRIGGER IF NOT EXISTS trg_work_orders_coordinating_insert BEFORE INSERT ON work_orders
      WHEN NEW.status = 'coordinating' AND (NEW.parent_id IS NOT NULL OR NEW.active_run_id IS NOT NULL)
      BEGIN SELECT RAISE(ABORT, 'coordinating work order must be a top-level order without an active run'); END;
    CREATE TRIGGER IF NOT EXISTS trg_work_orders_coordinating_update BEFORE UPDATE OF status, parent_id, active_run_id ON work_orders
      WHEN NEW.status = 'coordinating' AND (NEW.parent_id IS NOT NULL OR NEW.active_run_id IS NOT NULL)
      BEGIN SELECT RAISE(ABORT, 'coordinating work order must be a top-level order without an active run'); END;
    CREATE TRIGGER IF NOT EXISTS trg_work_orders_split_depth_insert BEFORE INSERT ON work_orders
      WHEN NEW.parent_id IS NOT NULL AND (SELECT parent_id FROM work_orders WHERE id = NEW.parent_id) IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'child work order cannot have a parent'); END;
    CREATE TRIGGER IF NOT EXISTS trg_work_orders_split_depth_update BEFORE UPDATE OF parent_id ON work_orders
      WHEN NEW.parent_id IS NOT NULL AND (SELECT parent_id FROM work_orders WHERE id = NEW.parent_id) IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'child work order cannot have a parent'); END;
    CREATE TRIGGER IF NOT EXISTS trg_work_order_threads_child_guard BEFORE INSERT ON work_order_threads
      WHEN (SELECT parent_id FROM work_orders WHERE id = NEW.work_order_id) IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'child work order cannot link a feedback thread'); END;
    CREATE TRIGGER IF NOT EXISTS trg_cloud_outbox_child_guard BEFORE INSERT ON cloud_outbox
      WHEN (SELECT parent_id FROM work_orders WHERE id = NEW.work_order_id) IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'child work order cannot write cloud_outbox'); END;
    CREATE TRIGGER IF NOT EXISTS trg_work_orders_child_primary_thread_insert BEFORE INSERT ON work_orders
      WHEN NEW.parent_id IS NOT NULL AND NEW.primary_thread_id IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'child work order cannot have a primary thread'); END;
    CREATE TRIGGER IF NOT EXISTS trg_work_orders_child_primary_thread_update BEFORE UPDATE OF parent_id, primary_thread_id ON work_orders
      WHEN NEW.parent_id IS NOT NULL AND NEW.primary_thread_id IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'child work order cannot have a primary thread'); END;
  `);
  // Only legacy orders need summary-based pricing. New runs have their own ledger.
  const costRows = db
    .query<{ id: string; worker_summary: string }, []>(
      `SELECT id, worker_summary FROM work_orders WHERE execution_epoch = 0 AND worker_cost_cny IS NULL AND worker_summary LIKE '%workerCostCny: ¥%'
       AND created_at >= (SELECT value FROM kv_state WHERE key='prompt_cost_since')`,
    )
    .all();
  for (const r of costRows) {
    const m = r.worker_summary.match(/workerCostCny:\s*¥([0-9]+(?:\.[0-9]+)?)/);
    const parsed = m ? Number(m[1]) : Number.NaN;
    if (Number.isFinite(parsed) && parsed >= 0) {
      db.run('UPDATE work_orders SET worker_cost_cny = ? WHERE id = ?', [parsed, r.id]);
    }
  }
}
