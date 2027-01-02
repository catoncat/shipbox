import path from 'node:path';
import type { WorkOrderRecord } from './types';
import type { Database } from 'bun:sqlite';
import {
  computeTurnUsd, expandDescendants, isAmpThreadId, resolvePrice, scanAgy, scanAmp, scanCodex, scanPi,
  type GlobalShipboxConfig, type UsageTurn,
} from '@shipbox/core';

export interface PromptWindow {
  sessionId: string;
  start: number;
  end: number;
}

export interface WorkerPrompt extends PromptWindow {
  id: number;
  orderId: string;
  turns: number;
  /** The session keeps working for this order after its run ends. */
  follows: boolean;
  closed: boolean;
  scannedMs: number | null;
  billedUsd: number | null;
}

export interface PromptCharge { turns: number; cny: number; model?: string | null }

export const REX_BLOAT_TURNS = 40;
export const REX_BLOAT_MIN_TURNS_FOR_UNIT_COST = 10;
export const REX_BLOAT_CNY_PER_TURN = 1.5;

export function isRexContextBloated(turns: number, cny: number | null | undefined): boolean {
  if (turns >= REX_BLOAT_TURNS) return true;
  return turns >= REX_BLOAT_MIN_TURNS_FOR_UNIT_COST
    && typeof cny === 'number' && Number.isFinite(cny) && cny / turns >= REX_BLOAT_CNY_PER_TURN;
}

const ORDER_LINE = /^\[Shipbox\b[^\n]*?\bworkOrder=([\w.-]+)/m;
const HANDOFF_LINE = /^\[Shipbox (?:接管|反馈总控|追加相关反馈|反馈补充回复)\][^\n]*?\bworkOrder=([\w.-]+)/m;

export interface HandoffMessage { orderId: string; sessionId: string; at: number }

/** AGY picks its session ID after launch, so a handoff is found by the order named in the message it received. */
export async function findHandoffMessages(since: number, homeDir: string, config: GlobalShipboxConfig): Promise<HandoffMessage[]> {
  const found: HandoffMessage[] = [];
  await scanAgy({
    homeDir, extraDirs: config.agyExtraDirs,
    selectSessions: sessions => new Set(sessions.filter(s => !(Date.parse(s.lastModifiedIso) < since)).map(s => s.sessionId)),
    onUserInput(sessionId, iso, content) {
      const orderId = HANDOFF_LINE.exec(content)?.[1];
      const at = Date.parse(iso);
      if (orderId && at >= since) found.push({ orderId, sessionId, at });
    },
  });
  return found.sort((a, b) => a.at - b.at);
}

// Only a time-bounded slice belongs to the caller, even when the session is reused.
export async function pricePrompts(windows: readonly (PromptWindow | WorkerPrompt)[], homeDir: string, config: GlobalShipboxConfig) {
  const amounts = new Map<PromptWindow, PromptCharge>();
  const modelCosts = new Map<PromptWindow, Map<string, number>>();
  /** Windows cut short because their session moved to another order. */
  const handedOver = new Map<PromptWindow, number>();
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
      const w = owners.get(turn.sessionId)?.find(p => ms >= p.start && ms <= (handedOver.get(p) ?? p.end));
      if (!w) continue;
      const amount = amounts.get(w) ?? { turns: 0, cny: 0 };
      const turnCny = computeTurnUsd(turn, resolvePrice(turn.model, turn.localDay || turn.timestampIso, config)) * config.usdToCny;
      amount.turns++;
      amount.cny += turnCny;
      const modelName = turn.model?.trim();
      if (modelName) {
        let byModel = modelCosts.get(w);
        if (!byModel) {
          byModel = new Map();
          modelCosts.set(w, byModel);
        }
        byModel.set(modelName, (byModel.get(modelName) ?? 0) + (turnCny > 0 ? turnCny : 0.0001));
      }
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
    onUserInput(sessionId, iso, content) {
      const orderId = ORDER_LINE.exec(content)?.[1];
      const at = Date.parse(iso);
      if (!orderId) return;
      for (const w of windows) {
        if (!('follows' in w) || !w.follows || w.sessionId !== sessionId || w.orderId === orderId) continue;
        if (at > w.start && at <= (handedOver.get(w) ?? w.end)) handedOver.set(w, at - 1);
      }
    },
  });
  priceScan(agy.turns, agy.childrenMap);
  const sessionIds = [...new Set(windows.map(w => w.sessionId))];
  const threadIds = sessionIds.filter(isAmpThreadId);
  const amp = await scanAmp({ threadIds });
  priceScan(amp.turns, amp.childrenMap);
  if (sessionIds.length > threadIds.length) {
    const pi = await scanPi({ sessionsDir: path.join(homeDir, '.pi', 'agent', 'sessions'), sessionIds });
    priceScan(pi.turns, pi.childrenMap);
    const codex = await scanCodex({ sessionsDir: path.join(homeDir, '.codex', 'sessions'), sessionIds });
    priceScan(codex.turns, codex.childrenMap);
  }
  for (const [w, amount] of amounts.entries()) {
    amount.cny = Math.round(amount.cny * 10000) / 10000;
    const byModel = modelCosts.get(w);
    if (byModel?.size) {
      let bestModel: string | undefined;
      let bestWeight = -1;
      for (const [modelName, weight] of byModel.entries()) {
        if (weight > bestWeight) {
          bestWeight = weight;
          bestModel = modelName;
        }
      }
      if (bestModel) amount.model = bestModel;
    }
  }
  const read = new Set(amp.sessions.map(s => s.sessionId));
  return { amounts, handedOver, unread: new Set(threadIds.filter(id => !read.has(id))) };
}

export class PromptLedger {
  readonly cutoff: string;
  /** Handoffs before this version have no reliable session link, so they stay unknown. */
  readonly handoffsSince: number;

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
    db.exec('CREATE INDEX IF NOT EXISTS worker_prompts_run ON worker_prompts(run_id)');
    // billed_usd holds the credits a provider reports. It is a different amount from the CNY estimate and is never added to it.
    if (!db.query("SELECT 1 FROM pragma_table_info('worker_prompts') WHERE name='follows_order'").get()) {
      db.exec(`ALTER TABLE worker_prompts ADD COLUMN follows_order INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE worker_prompts ADD COLUMN scanned_ms INTEGER;
        ALTER TABLE worker_prompts ADD COLUMN billed_usd REAL;`);
    }
    if (!db.query("SELECT 1 FROM pragma_table_info('worker_prompts') WHERE name='model'").get()) {
      db.exec('ALTER TABLE worker_prompts ADD COLUMN model TEXT');
    }
    const since = (key: string) => {
      db.run('INSERT OR IGNORE INTO kv_state(key,value) VALUES (?,?)', [key, new Date().toISOString()]);
      return db.query<{ value: string }, [string]>('SELECT value FROM kv_state WHERE key=?').get(key)!.value;
    };
    this.cutoff = since('prompt_cost_since');
    this.handoffsSince = Date.parse(since('handoff_cost_since'));
  }

  start(orderId: string, sessionId: string, phase: 'worker' | 'review' | 'repair', start: number, runId?: string, follows = false): number {
    // Bind before dispatch. A delayed scan must credit the original run even after
    // handoff or a retry in the same ACP session.
    const result = this.db.run(`INSERT INTO worker_prompts(order_id,session_id,phase,start_ms,follows_order,run_id,event_id)
      SELECT id,?,?,?,?,active_run_id, (SELECT MAX(id) FROM work_order_events WHERE work_order_id=? AND created_at>=?
        AND kind IN ('run_started','followup_started'))
      FROM work_orders WHERE id=? AND active_run_id IS ?`,
    [sessionId, phase, start, Number(follows), orderId, this.cutoff, orderId, runId ?? null]);
    if (!result.changes) throw new Error('Prompt execution no longer owns this work order');
    this.releaseSession(sessionId, start);
    return Number(result.lastInsertRowid);
  }

  // A session has one owner at a time, so the same usage is never counted twice.
  private releaseSession(sessionId: string, start: number) {
    this.db.run(`UPDATE worker_prompts SET end_ms=MAX(start_ms,?1-1)
      WHERE session_id=?2 AND follows_order=1 AND end_ms IS NULL AND start_ms<?1`, [start, sessionId]);
  }

  // Rex continues the same conversation outside ACP, or starts a new one with a known session ID.
  trackRexResume(runId: string, previousRunId?: string) {
    // Both bounds are inclusive. A late worker scan must leave the handoff millisecond to Rex.
    if (previousRunId) this.db.run(`UPDATE worker_prompts SET end_ms=unixepoch(r.started_at,'subsec')*1000-1
      FROM work_order_runs r WHERE r.run_id=? AND worker_prompts.run_id=?
        AND order_id=r.work_order_id AND session_id=r.acp_session_id AND end_ms IS NULL`, [runId, previousRunId]);
    const run = this.db.query<{ sessionId: string | null; start: number }, [string]>(
      "SELECT acp_session_id AS sessionId, unixepoch(started_at,'subsec')*1000 AS start FROM work_order_runs WHERE run_id=?").get(runId);
    if (!run?.sessionId) return;
    this.releaseSession(run.sessionId, run.start);
    // Shipping ends the run while the window keeps working, so the session follows the order until it closes.
    this.db.run(`INSERT INTO worker_prompts(order_id,session_id,phase,start_ms,follows_order,run_id,event_id)
      SELECT r.work_order_id,r.acp_session_id,'rex',unixepoch(r.started_at,'subsec')*1000,1,r.run_id,e.id
      FROM work_order_runs r JOIN work_order_events e ON e.run_id=r.run_id AND e.kind='rex_attached'
      WHERE r.run_id=? AND r.owner_kind='rex'
        AND NOT EXISTS (SELECT 1 FROM worker_prompts WHERE order_id=r.work_order_id AND run_id=r.run_id)`, [runId]);
  }

  /** Handoffs whose session is still unknown. The session can start after a short run has already ended. */
  unlinkedHandoffs(since: number, appId?: string): { runId: string; orderId: string; start: number }[] {
    return this.db.query<{ runId: string; orderId: string; start: number }, [number, string | null]>(`
      SELECT r.run_id AS runId, r.work_order_id AS orderId, unixepoch(r.started_at,'subsec')*1000 AS start
      FROM work_order_runs r JOIN work_orders w ON w.id=r.work_order_id
      WHERE r.owner_kind='rex' AND COALESCE(r.acp_session_id,'')='' AND unixepoch(r.started_at,'subsec')*1000>=?1
        AND (?2 IS NULL OR w.app_id=?2)
        AND NOT EXISTS (SELECT 1 FROM worker_prompts p WHERE p.run_id=r.run_id)
      ORDER BY r.started_at`).all(Math.max(since, this.handoffsSince), appId ?? null);
  }

  linkHandoff(runId: string, message: HandoffMessage): boolean {
    return this.db.transaction(() => {
      if (this.db.query('SELECT 1 FROM worker_prompts WHERE session_id=? AND start_ms=?').get(message.sessionId, message.at)) return false;
      this.releaseSession(message.sessionId, message.at);
      return this.db.run(`INSERT INTO worker_prompts(order_id,session_id,phase,start_ms,follows_order,run_id,event_id)
        SELECT r.work_order_id,?,'rex',?,1,r.run_id,(SELECT MAX(id) FROM work_order_events e WHERE e.run_id=r.run_id AND e.kind='rex_attached')
        FROM work_order_runs r WHERE r.run_id=? AND NOT EXISTS (SELECT 1 FROM worker_prompts p WHERE p.run_id=r.run_id)`,
      [message.sessionId, message.at, runId]).changes > 0;
    }).immediate();
  }

  // Close the window before scanning the transcript. A late reply after takeover
  // must not include any turns from the new owner of this session.
  finishWindow(id: number, now: number): number {
    return this.db.query<{ end: number }, [number, number]>(`UPDATE worker_prompts
      SET end_ms=COALESCE(end_ms, (SELECT MAX(start_ms,unixepoch(ended_at,'subsec')*1000)
        FROM work_order_runs r WHERE r.run_id=worker_prompts.run_id AND r.ended_at IS NOT NULL), ?)
      WHERE id=? RETURNING end_ms AS end`).get(now, id)?.end ?? now;
  }

  transcriptCandidates(closedSinceMs: number, appId?: string) {
    type Candidate = Pick<WorkOrderRecord, 'id' | 'executionEpoch' | 'workerCostCny'> & { acpSessionId: string };
    // SQLite trim defaults to spaces only. Match String.trim for session comparisons.
    const whitespace = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
    const sharedSessionIds = `
      SELECT trim(acp_session_id, ?4) FROM work_orders WHERE acp_session_id IS NOT NULL
      GROUP BY trim(acp_session_id, ?4) HAVING count(*) > 1`;
    return this.db.query<Candidate, [string, string, number, string]>(`
      SELECT id, execution_epoch AS executionEpoch, worker_cost_cny AS workerCostCny, acp_session_id AS acpSessionId
      FROM work_orders wo
      WHERE created_at >= ?1 AND (?2 = '' OR app_id = ?2)
        AND (status NOT IN ('shipped', 'dropped') OR round(unixepoch(updated_at, 'subsec') * 1000) >= ?3)
        AND trim(acp_session_id, ?4) <> ''
        AND NOT EXISTS (SELECT 1 FROM worker_prompts WHERE order_id = wo.id)
        AND NOT EXISTS (SELECT 1 FROM work_order_runs r WHERE r.work_order_id = wo.id
          AND r.owner_kind IN ('acp', 'sidecar') AND (r.ended_at IS NULL OR
            (r.cost_cny IS NOT NULL AND trim(r.acp_session_id, ?4) = trim(wo.acp_session_id, ?4))))
        AND trim(acp_session_id, ?4) NOT IN (${sharedSessionIds})
      ORDER BY updated_at DESC, id ASC`).all(this.cutoff, appId ?? '', closedSinceMs, whitespace);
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
      WHERE p.end_ms IS NULL AND p.follows_order=0 AND p.run_id=r.run_id AND r.ended_at IS NOT NULL
        AND (?1 IS NULL OR w.app_id=?1)`, [appId ?? null]);
    this.db.run(`UPDATE worker_prompts AS p SET end_ms=(SELECT unixepoch(w.updated_at,'subsec')*1000 FROM work_orders w WHERE w.id=p.order_id)
      WHERE p.run_id IS NULL AND end_ms IS NULL AND p.follows_order=0 AND EXISTS (SELECT 1 FROM work_orders w WHERE w.id=p.order_id
        AND (?1 IS NULL OR w.app_id=?1)
        AND w.status NOT IN ('in_progress','verifying') AND unixepoch(w.updated_at,'subsec')*1000 >= p.start_ms)`, [appId ?? null]);
    // Later work in the session may concern something else, so spending after the order closes is not booked.
    this.db.run(`UPDATE worker_prompts AS p SET end_ms=(SELECT MIN(unixepoch(e.created_at,'subsec')*1000) FROM work_order_events e
        WHERE e.work_order_id=p.order_id AND e.kind IN ('shipped','dropped') AND unixepoch(e.created_at,'subsec')*1000>=p.start_ms)
      WHERE p.end_ms IS NULL AND p.follows_order=1
        AND (?1 IS NULL OR EXISTS (SELECT 1 FROM work_orders w WHERE w.id=p.order_id AND w.app_id=?1))`, [appId ?? null]);
    // Startup also retries estimates and missing charges whose transcript arrived while offline.
    // A followed session that closed while the daemon or the Amp service was unavailable is retried for a week.
    return this.db.query<Omit<WorkerPrompt, 'follows' | 'closed'> & { follows: number; closed: number }, [number,number,number,string|null]>(`SELECT p.id,order_id AS orderId,session_id AS sessionId,
      start_ms AS start, COALESCE(end_ms,?1) AS end, turns,
      follows_order AS follows, end_ms IS NOT NULL AS closed, scanned_ms AS scannedMs, billed_usd AS billedUsd FROM worker_prompts p JOIN work_orders w ON w.id=p.order_id
      WHERE (end_ms IS NULL OR end_ms>=?2 OR (?3 AND turns=0)
        OR (follows_order=1 AND end_ms>=?1-604800000 AND COALESCE(scanned_ms,0)<=end_ms)) AND (?4 IS NULL OR w.app_id=?4) ORDER BY start_ms DESC`)
      .all(now, since, Number(includeUnpriced), appId ?? null)
      .map(p => ({ ...p, follows: !!p.follows, closed: !!p.closed }));
  }

  scanned(id: number, now: number, end?: number) {
    this.db.run('UPDATE worker_prompts SET scanned_ms=?, end_ms=MIN(COALESCE(end_ms,?2),COALESCE(?2,end_ms)) WHERE id=?3', [now, end ?? null, id]);
  }

  setBilled(id: number, usd: number) {
    this.db.run('UPDATE worker_prompts SET billed_usd=? WHERE id=?', [usd, id]);
  }

  liveRexUsage(orderId: string): { turns: number; cny: number } | null {
    const row = this.db.query<{ turns: number; cny: number | null }, [string]>(
      `SELECT turns, charged AS cny FROM worker_prompts
       WHERE order_id=? AND phase='rex' AND end_ms IS NULL
       ORDER BY start_ms DESC LIMIT 1`,
    ).get(orderId);
    if (!row || row.turns <= 0) return null;
    return { turns: row.turns, cny: row.cny ?? 0 };
  }

  // The daemon and detached worker can finish scans in either order. Apply only the
  // difference from the last posting, including negative corrections to estimates.
  post(id: number, charge?: PromptCharge, finish?: { end: number; estimate: number | null }): boolean {
    return this.db.transaction(() => {
      const row = this.db.query<{ order_id: string; run_id: string | null; event_id: number | null; turns: number; charged: number | null; end_ms: number | null; follows_order: number; model: string | null }, [number]>(
        'SELECT order_id,run_id,event_id,turns,charged,end_ms,follows_order,model FROM worker_prompts WHERE id=?').get(id);
      if (!row) return false;
      if (finish) this.db.run('UPDATE worker_prompts SET end_ms=COALESCE(end_ms,?), estimate=? WHERE id=?', [finish.end, finish.estimate, id]);
      const nextModel = charge?.model?.trim() || null;
      if (nextModel && nextModel !== row.model) {
        this.db.run('UPDATE worker_prompts SET model=? WHERE id=?', [nextModel, id]);
        if (row.run_id !== null) {
          this.db.run("UPDATE work_order_runs SET model=COALESCE(NULLIF(TRIM(model),''),?) WHERE run_id=?", [nextModel, row.run_id]);
        }
      }
      // Closing a followed session can move its last usage to the next owner, so only there may the count go down.
      const recounted = !!charge && (charge.turns > row.turns || (!!row.follows_order && row.end_ms !== null && charge.turns < row.turns));
      const next = recounted ? charge!.cny : row.charged ?? finish?.estimate;
      if (next == null || (row.charged === next && !recounted)) return false;
      const delta = next - (row.charged ?? 0);
      this.db.run('UPDATE worker_prompts SET charged=?, turns=? WHERE id=?', [next, recounted ? charge!.turns : row.turns, id]);
      this.db.run('UPDATE work_orders SET worker_cost_cny=ROUND(COALESCE(worker_cost_cny,0)+?,4) WHERE id=?', [delta, row.order_id]);
      if (row.run_id !== null) {
        this.db.run('UPDATE work_order_runs SET cost_cny=ROUND(COALESCE(cost_cny,0)+?,4) WHERE run_id=?', [delta, row.run_id]);
      }
      if (row.event_id !== null) this.db.run('UPDATE work_order_events SET cost_cny=ROUND(COALESCE(cost_cny,0)+?,4) WHERE id=?', [delta, row.event_id]);
      return true;
    }).immediate();
  }
}
