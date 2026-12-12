import type { Database } from 'bun:sqlite';
import { computeTurnUsd, expandDescendants, resolvePrice, scanAgy, type GlobalShipboxConfig } from '@shipbox/core';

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
  const owners = new Map<string, PromptWindow[]>();
  const amounts = new Map<PromptWindow, PromptCharge>();
  const scan = await scanAgy({
    homeDir, extraDirs: config.agyExtraDirs,
    selectSessions: (_, children) => {
      for (const w of windows) {
        for (const sid of expandDescendants([w.sessionId], children)) {
          const list = owners.get(sid) ?? [];
          list.push(w);
          owners.set(sid, list);
        }
      }
      return new Set(owners.keys());
    },
  });
  for (const turn of scan.turns) {
    const ms = Date.parse(turn.timestampIso);
    const w = owners.get(turn.sessionId)?.find(p => ms >= p.start && ms <= p.end);
    if (!w) continue;
    const amount = amounts.get(w) ?? { turns: 0, cny: 0 };
    amount.turns++;
    amount.cny += computeTurnUsd(turn, resolvePrice(turn.model, turn.localDay || turn.timestampIso, config)) * config.usdToCny;
    amounts.set(w, amount);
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
    db.run("INSERT OR IGNORE INTO kv_state(key,value) VALUES ('prompt_cost_since',?)", [new Date().toISOString()]);
    this.cutoff = db.query<{value: string}, []>("SELECT value FROM kv_state WHERE key='prompt_cost_since'").get()!.value;
  }

  start(orderId: string, sessionId: string, phase: 'worker' | 'review' | 'repair', start: number): number {
    return Number(this.db.run(`INSERT INTO worker_prompts(order_id,session_id,phase,start_ms,event_id)
      VALUES (?,?,?,?, (SELECT MAX(id) FROM work_order_events WHERE work_order_id=? AND created_at>=?
        AND kind IN ('run_started','followup_started')))`,
    [orderId, sessionId, phase, start, orderId, this.cutoff]).lastInsertRowid);
  }

  tracked(orderId: string): boolean {
    return !!this.db.query('SELECT 1 FROM worker_prompts WHERE order_id=? LIMIT 1').get(orderId);
  }

  recent(since: number, now: number, appId?: string): WorkerPrompt[] {
    // A killed worker cannot close its own prompt. Bound it at the status change
    // before a later manual continuation can be mistaken for worker usage.
    this.db.run(`UPDATE worker_prompts AS p SET end_ms=(SELECT unixepoch(w.updated_at,'subsec')*1000 FROM work_orders w WHERE w.id=p.order_id)
      WHERE end_ms IS NULL AND EXISTS (SELECT 1 FROM work_orders w WHERE w.id=p.order_id
        AND w.status NOT IN ('in_progress','verifying') AND unixepoch(w.updated_at,'subsec')*1000 >= p.start_ms)`);
    return this.db.query<WorkerPrompt, [number,number,string|null,string|null]>(`SELECT p.id,order_id AS orderId,session_id AS sessionId,
      start_ms AS start, COALESCE(end_ms,?) AS end, turns FROM worker_prompts p JOIN work_orders w ON w.id=p.order_id
      WHERE (end_ms IS NULL OR end_ms>=?) AND (? IS NULL OR w.app_id=?) ORDER BY start_ms DESC`)
      .all(now, since, appId ?? null, appId ?? null);
  }

  // The daemon and detached worker can finish scans in either order. Apply only the
  // difference from the last posting, including negative corrections to estimates.
  post(id: number, charge?: PromptCharge, finish?: { end: number; estimate: number | null }): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<{ order_id: string; event_id: number | null; turns: number; charged: number | null; end_ms: number | null }, [number]>(
        'SELECT order_id,event_id,turns,charged,end_ms FROM worker_prompts WHERE id=?').get(id);
      if (!row) return false;
      if (finish && row.end_ms === null) this.db.run('UPDATE worker_prompts SET end_ms=?, estimate=? WHERE id=?', [finish.end, finish.estimate, id]);
      const next = charge && charge.turns > row.turns ? charge.cny : row.charged ?? finish?.estimate;
      if (next == null || (row.charged === next && (charge?.turns ?? 0) <= row.turns)) return false;
      const delta = next - (row.charged ?? 0);
      this.db.run('UPDATE worker_prompts SET charged=?, turns=MAX(turns,?) WHERE id=?', [next, charge?.turns ?? 0, id]);
      this.db.run('UPDATE work_orders SET worker_cost_cny=ROUND(COALESCE(worker_cost_cny,0)+?,4) WHERE id=?', [delta, row.order_id]);
      if (row.event_id !== null) this.db.run('UPDATE work_order_events SET cost_cny=ROUND(COALESCE(cost_cny,0)+?,4) WHERE id=?', [delta, row.event_id]);
      return true;
    }).immediate();
  }
}
