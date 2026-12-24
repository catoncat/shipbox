import path from 'node:path';
import type { Database } from 'bun:sqlite';
import { computeTurnUsd, expandDescendants, resolvePrice, scanAgy, scanPi, type GlobalShipboxConfig, type UsageTurn } from '@shipbox/core';

export interface PromptWindow {
  sessionId: string;
  start: number;
  end: number;
}

export interface WorkerPrompt extends PromptWindow {
  id: number;
  orderId: string;
  turns: number;
}

export interface PromptCharge { turns: number; cny: number }

// Only a time-bounded slice belongs to the caller, even when the session is reused.
export async function pricePrompts(windows: readonly PromptWindow[], homeDir: string, config: GlobalShipboxConfig) {
  const amounts = new Map<PromptWindow, PromptCharge>();
  const priceScan = (turns: readonly UsageTurn[], childrenMap: Readonly<Record<string, readonly string[]>>) => {
    const owners = new Map<string, PromptWindow[]>();
    for (const w of windows) {
      for (const sid of expandDescendants([w.sessionId], childrenMap)) {
        const list = owners.get(sid) ?? [];
        list.push(w);
        owners.set(sid, list);
      }
    }
    for (const turn of turns) {
      const ms = Date.parse(turn.timestampIso);
      const w = owners.get(turn.sessionId)?.find(p => ms >= p.start && ms <= p.end);
      if (!w) continue;
      const amount = amounts.get(w) ?? { turns: 0, cny: 0 };
      amount.turns++;
      amount.cny += computeTurnUsd(turn, resolvePrice(turn.model, turn.localDay || turn.timestampIso, config)) * config.usdToCny;
      amounts.set(w, amount);
    }
  };
  const agy = await scanAgy({
    homeDir, extraDirs: config.agyExtraDirs,
    selectSessions: (_, children) => {
      const ids = new Set<string>();
      for (const w of windows) for (const sid of expandDescendants([w.sessionId], children)) ids.add(sid);
      return ids;
    },
  });
  priceScan(agy.turns, agy.childrenMap);
  if (windows.length) {
    const pi = await scanPi({
      sessionsDir: path.join(homeDir, '.pi', 'agent', 'sessions'),
      sessionIds: windows.map(w => w.sessionId),
    });
    priceScan(pi.turns, pi.childrenMap);
  }
  for (const amount of amounts.values()) amount.cny = Math.round(amount.cny * 10000) / 10000;
  return amounts;
}

export class PromptLedger {
  readonly cutoff: string;

  constructor(private db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS worker_prompts (
      id INTEGER PRIMARY KEY, order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL, phase TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER,
      event_id INTEGER, estimate REAL, turns INTEGER NOT NULL DEFAULT 0, charged REAL
    );
    CREATE INDEX IF NOT EXISTS worker_prompts_order ON worker_prompts(order_id);
    CREATE INDEX IF NOT EXISTS worker_prompts_end ON worker_prompts(end_ms);`);
    if (!db.query("SELECT 1 FROM pragma_table_info('worker_prompts') WHERE name='run_id'").get()) {
      db.exec('ALTER TABLE worker_prompts ADD COLUMN run_id TEXT REFERENCES work_order_runs(run_id) ON DELETE SET NULL');
    }
    db.run("INSERT OR IGNORE INTO kv_state(key,value) VALUES ('prompt_cost_since',?)", [new Date().toISOString()]);
    this.cutoff = db.query<{value: string}, []>("SELECT value FROM kv_state WHERE key='prompt_cost_since'").get()!.value;
  }

  start(orderId: string, sessionId: string, phase: 'worker' | 'review' | 'repair', start: number, runId?: string): number {
    // Bind before dispatch. A delayed scan must credit the original run even after
    // handoff or a retry in the same ACP session.
    const result = this.db.run(`INSERT INTO worker_prompts(order_id,session_id,phase,start_ms,run_id,event_id)
      SELECT id,?,?,?,active_run_id, (SELECT MAX(id) FROM work_order_events WHERE work_order_id=? AND created_at>=?
        AND kind IN ('run_started','followup_started'))
      FROM work_orders WHERE id=? AND active_run_id IS ?`,
    [sessionId, phase, start, orderId, this.cutoff, orderId, runId ?? null]);
    if (!result.changes) throw new Error('Prompt execution no longer owns this work order');
    return Number(result.lastInsertRowid);
  }

  // Rex continues the same conversation outside ACP, or starts a new one with a known session ID.
  trackRexResume(runId: string, previousRunId?: string) {
    // Both bounds are inclusive. A late worker scan must leave the handoff millisecond to Rex.
    if (previousRunId) this.db.run(`UPDATE worker_prompts SET end_ms=unixepoch(r.started_at,'subsec')*1000-1
      FROM work_order_runs r WHERE r.run_id=? AND worker_prompts.run_id=?
        AND order_id=r.work_order_id AND session_id=r.acp_session_id AND end_ms IS NULL`, [runId, previousRunId]);
    this.db.run(`INSERT INTO worker_prompts(order_id,session_id,phase,start_ms,run_id,event_id)
      SELECT r.work_order_id,r.acp_session_id,'rex',unixepoch(r.started_at,'subsec')*1000,r.run_id,e.id
      FROM work_order_runs r JOIN work_order_events e ON e.run_id=r.run_id AND e.kind='rex_attached'
      WHERE r.run_id=? AND r.owner_kind='rex'
        AND r.acp_session_id IS NOT NULL AND r.acp_session_id <> ''
        AND NOT EXISTS (SELECT 1 FROM worker_prompts WHERE order_id=r.work_order_id AND run_id=r.run_id)`, [runId]);
  }

  // Close the window before scanning the transcript. A late reply after takeover
  // must not include any turns from the new owner of this session.
  finishWindow(id: number, now: number): number {
    return this.db.query<{ end: number }, [number, number]>(`UPDATE worker_prompts
      SET end_ms=COALESCE(end_ms, (SELECT MAX(start_ms,unixepoch(ended_at,'subsec')*1000)
        FROM work_order_runs r WHERE r.run_id=worker_prompts.run_id AND r.ended_at IS NOT NULL), ?)
      WHERE id=? RETURNING end_ms AS end`).get(now, id)?.end ?? now;
  }

  tracked(orderId: string): boolean {
    return !!this.db.query('SELECT 1 FROM worker_prompts WHERE order_id=? LIMIT 1').get(orderId);
  }

  runTurns(orderId: string, runId?: string | null): number {
    if (!runId) return 0;
    const row = this.db.query<{ total: number | null }, [string, string]>(
      'SELECT SUM(turns) AS total FROM worker_prompts WHERE order_id=? AND run_id=?',
    ).get(orderId, runId);
    return row?.total ?? 0;
  }

  recent(since: number, now: number, appId?: string, includeUnpriced = false): WorkerPrompt[] {
    // A killed worker cannot close its own prompt. Bound it at the status change
    // before a later manual continuation can be mistaken for worker usage.
    this.db.run(`UPDATE worker_prompts AS p SET end_ms=MAX(start_ms,unixepoch(r.ended_at,'subsec')*1000)
      FROM work_order_runs r JOIN work_orders w ON w.id=r.work_order_id
      WHERE p.end_ms IS NULL AND p.run_id=r.run_id AND r.ended_at IS NOT NULL
        AND (?1 IS NULL OR w.app_id=?1)`, [appId ?? null]);
    this.db.run(`UPDATE worker_prompts AS p SET end_ms=(SELECT unixepoch(w.updated_at,'subsec')*1000 FROM work_orders w WHERE w.id=p.order_id)
      WHERE p.run_id IS NULL AND end_ms IS NULL AND EXISTS (SELECT 1 FROM work_orders w WHERE w.id=p.order_id
        AND (?1 IS NULL OR w.app_id=?1)
        AND w.status NOT IN ('in_progress','verifying') AND unixepoch(w.updated_at,'subsec')*1000 >= p.start_ms)`, [appId ?? null]);
    // Startup also retries estimates and missing charges whose transcript arrived while offline.
    return this.db.query<WorkerPrompt, [number,number,number,string|null]>(`SELECT p.id,order_id AS orderId,session_id AS sessionId,
      start_ms AS start, COALESCE(end_ms,?) AS end, turns FROM worker_prompts p JOIN work_orders w ON w.id=p.order_id
      WHERE (end_ms IS NULL OR end_ms>=? OR (? AND turns=0)) AND (?4 IS NULL OR w.app_id=?4) ORDER BY start_ms DESC`)
      .all(now, since, Number(includeUnpriced), appId ?? null);
  }

  // The daemon and detached worker can finish scans in either order. Apply only the
  // difference from the last posting, including negative corrections to estimates.
  post(id: number, charge?: PromptCharge, finish?: { end: number; estimate: number | null }): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<{ order_id: string; run_id: string | null; event_id: number | null; turns: number; charged: number | null; end_ms: number | null }, [number]>(
        'SELECT order_id,run_id,event_id,turns,charged,end_ms FROM worker_prompts WHERE id=?').get(id);
      if (!row) return false;
      if (finish) this.db.run('UPDATE worker_prompts SET end_ms=COALESCE(end_ms,?), estimate=? WHERE id=?', [finish.end, finish.estimate, id]);
      const next = charge && charge.turns > row.turns ? charge.cny : row.charged ?? finish?.estimate;
      if (next == null || (row.charged === next && (charge?.turns ?? 0) <= row.turns)) return false;
      const delta = next - (row.charged ?? 0);
      this.db.run('UPDATE worker_prompts SET charged=?, turns=MAX(turns,?) WHERE id=?', [next, charge?.turns ?? 0, id]);
      this.db.run('UPDATE work_orders SET worker_cost_cny=ROUND(COALESCE(worker_cost_cny,0)+?,4) WHERE id=?', [delta, row.order_id]);
      if (row.run_id !== null) {
        this.db.run('UPDATE work_order_runs SET cost_cny=ROUND(COALESCE(cost_cny,0)+?,4) WHERE run_id=?', [delta, row.run_id]);
      }
      if (row.event_id !== null) this.db.run('UPDATE work_order_events SET cost_cny=ROUND(COALESCE(cost_cny,0)+?,4) WHERE id=?', [delta, row.event_id]);
      return true;
    }).immediate();
  }
}
