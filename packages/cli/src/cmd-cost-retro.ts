import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { loadDaemonLocalConfig, resolveDaemonConfigPath, resolveDaemonLedgerDbPath, resolveHomeDir, resolvePolicyForApp } from '@shipbox/daemon';
import { readCostLedger } from './cost-ledger';
import {
  classifyOrderNonWorkerCosts, EMPTY_NON_WORKER_BREAKDOWN, NON_WORKER_EVENT_KINDS_SQL,
  parseExecutionRunner, resolveRoundModelAndTier,
  type CostRetroNonWorkerBreakdown, type DiscussionCostRow, type NonWorkerEventRow,
} from './cost-retro-attribution';
import { CliUsageError, fmtCny, parsePositiveInt, writeJson } from './shared';

export type { CostRetroNonWorkerBreakdown };

export interface CostRetroRound {
  readonly phase: string;
  readonly model?: string | null;
  readonly tier?: string | null;
  readonly turns: number;
  readonly costCny: number | null;
  readonly durationSec: number;
}

export interface CostRetroOrder {
  readonly id: string;
  readonly appId: string;
  readonly title: string;
  readonly track: string;
  readonly triageRoute: string | null;
  readonly status: string;
  readonly workerTier: string | null;
  readonly workerModel: string | null;
  readonly triageCostCny: number | null;
  readonly workerCostCny: number | null;
  readonly priorCostCny?: number;
  readonly unassignedCny?: number;
  readonly turns: number;
  readonly cnyPerTurn: number | null;
  readonly durationSec: number;
  readonly reopenCount: number;
  readonly mergedThreadCount: number;
  readonly manualControl: boolean;
  readonly rexAttached: boolean;
  readonly changedFileCount: number;
  readonly changedFiles: readonly string[];
  readonly rounds: readonly CostRetroRound[];
  readonly clues: readonly string[];
}

export interface CostRetroSnapshot {
  readonly generatedAt: string;
  readonly queryMs: number;
  readonly window: { readonly label: string; readonly sinceIso: string; readonly untilIso: string };
  readonly appId: string | null;
  readonly policy: {
    readonly triageModel: string;
    readonly economyWorkerModel: string | null;
    readonly heavyWorkerModel: string | null;
    readonly workerModelByTrack: Readonly<Record<string, string>>;
    readonly highRiskReviewModel: string;
    readonly autonomousDefault: boolean;
    readonly allowAutoShip: boolean;
  };
  readonly summary: {
    readonly ordersCount: number;
    readonly billedOrdersCount: number;
    readonly totalTriageCny: number;
    readonly nonWorkerByPhase: CostRetroNonWorkerBreakdown;
    readonly totalWorkerCny: number;
    readonly automaticCny: number;
    readonly takeoverCny: number;
    readonly unassignedCny: number;
    readonly avgWorkerCny: number;
    readonly maxWorkerCny: number;
    readonly economyCount: number;
    readonly economySharePct: number;
    readonly noiseIgnoredEvents: number;
    readonly mergedEvents: number;
    readonly appendedRexEvents: number;
    readonly proofBypassedCount: number;
    readonly proofFailedDomCount: number;
    readonly byModel: readonly {
      readonly model: string;
      readonly orders: number;
      readonly turns: number;
      readonly totalCny: number;
      readonly cnyPerTurn: number | null;
    }[];
    readonly byTier: readonly {
      readonly tier: string;
      readonly orders: number;
      readonly totalCny: number;
      readonly avgCny: number;
    }[];
  };
  readonly baseline7d: {
    readonly billedOrdersCount: number;
    readonly avgWorkerCny: number;
    readonly maxWorkerCny: number;
    readonly economySharePct: number;
  };
  readonly orders: readonly CostRetroOrder[];
  readonly hasNotableClues: boolean;
  readonly priorContext: {
    readonly alreadyShipped: readonly string[];
    readonly knownBoundaries: readonly string[];
    readonly mandate: string;
  };
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const round3 = (n: number): number => Math.round(n * 1000) / 1000;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;

export function parseRetroSince(raw: string | undefined, nowMs = Date.now()): { label: string; sinceIso: string } {
  const input = (raw ?? '24h').trim();
  const rel = /^(\d+)\s*([hd])$/i.exec(input);
  if (rel) {
    const qty = Number(rel[1]);
    if (!Number.isFinite(qty) || qty <= 0) throw new CliUsageError(`Invalid --since duration: ${input}`);
    const unit = rel[2]!.toLowerCase();
    const deltaMs = qty * (unit === 'd' ? 86_400_000 : 3_600_000);
    return { label: `${qty}${unit}`, sinceIso: new Date(nowMs - deltaMs).toISOString() };
  }
  const parsed = Date.parse(input);
  if (!Number.isFinite(parsed)) {
    throw new CliUsageError(`Invalid --since value '${input}'. Use e.g. 24h, 7d, YYYY-MM-DD, or ISO timestamp.`);
  }
  return { label: input, sinceIso: new Date(parsed).toISOString() };
}

function parseDeliveryFiles(deliveryGit: string | null): { files: string[]; totalCount: number } {
  if (!deliveryGit) return { files: [], totalCount: 0 };
  let files: string[] = [];
  const m = /files=(\[[^\]]*\])/.exec(deliveryGit);
  if (m?.[1]) {
    try {
      const arr = JSON.parse(m[1]) as unknown;
      if (Array.isArray(arr)) files = arr.filter((s): s is string => typeof s === 'string');
    } catch { /* ignore malformed files list */ }
  }
  const countMatch = /\bfileCount=(\d+)/.exec(deliveryGit);
  const parsedCount = countMatch?.[1] ? Number(countMatch[1]) : Number.NaN;
  const totalCount = Number.isFinite(parsedCount) && parsedCount >= files.length ? parsedCount : files.length;
  return { files, totalCount };
}

export function buildCostRetroSnapshot(opts: {
  readonly since?: string;
  readonly appId?: string;
  readonly limit?: number;
  readonly homeDir?: string;
  readonly dbPath?: string;
  readonly nowMs?: number;
}): CostRetroSnapshot {
  const startedAt = performance.now();
  const nowMs = opts.nowMs ?? Date.now();
  const untilIso = new Date(nowMs).toISOString();
  const { label, sinceIso } = parseRetroSince(opts.since, nowMs);
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const dbPath = opts.dbPath ?? resolveDaemonLedgerDbPath(opts.homeDir);
  const daemonCfg = loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir));
  const resolved = resolvePolicyForApp(daemonCfg, opts.appId);
  const limit = Math.max(1, Math.min(100, opts.limit ?? 25));

  const policy = {
    triageModel: resolved.triage.model,
    economyWorkerModel: resolved.dispatch.economyWorkerModel,
    heavyWorkerModel: resolved.dispatch.heavyWorkerModel,
    workerModelByTrack: { ...resolved.dispatch.workerModelByTrack },
    highRiskReviewModel: resolved.dispatch.highRiskReviewModel,
    autonomousDefault: resolved.triage.autonomousDefault,
    allowAutoShip: resolved.dispatch.allowAutoShip,
  };

  const priorContext = {
    alreadyShipped: [
      '3-tier complexity routing (economy / standard / heavy) independent of Track A/B, with reopen/follow-up tier re-evaluation',
      'Compact 14-day related work order index + prior delivery changed-file handoff (delivery_git)',
      'Pre-dispatch pairing of small complementary queued tweaks + duplicate merge + live session append',
      'In-app personal mini-app handoff (personalApps) to avoid core-code edits for individual dashboards/tools',
      'Human-takeover lock (manualControl) preventing background worker re-dispatch on human-owned threads',
      'Deterministic zero-token high-risk classifier (~80% routine diffs bypass second AI review)',
      'Time-bounded prompt-window billing (PromptLedger) eliminating cross-session and thought double-counting',
    ],
    knownBoundaries: [
      'Economy-tier models are suited for bounded, mechanical edits — avoid pushing ambiguous UX, architecture, or complex root-cause debugging onto them.',
      'Intentionally complex cross-module builds or manually steered flagship sessions may legitimately cost more; focus on disproportionate waste, avoidable rework, or repeated code edits that belong in config/docs/mini-apps.',
    ],
    mandate:
      'Treat clues as starting hints, not a fixed checklist. Look freely across orders for unexpected systemic waste: miscalibrated tiers, repo/skill blind spots causing turn snowballs, repeated code tweaks that should become config or personal mini-apps, or Shipbox daemon improvements. If the window looks healthy, say so briefly in 3 lines and stop.',
  };

  if (!existsSync(dbPath)) {
    return {
      generatedAt: untilIso,
      queryMs: round2(performance.now() - startedAt),
      window: { label, sinceIso, untilIso },
      appId: opts.appId ?? null,
      policy,
      summary: {
        ordersCount: 0, billedOrdersCount: 0, totalTriageCny: 0, nonWorkerByPhase: { ...EMPTY_NON_WORKER_BREAKDOWN }, totalWorkerCny: 0,
        automaticCny: 0, takeoverCny: 0, unassignedCny: 0,
        avgWorkerCny: 0, maxWorkerCny: 0, economyCount: 0, economySharePct: 0,
        noiseIgnoredEvents: 0, mergedEvents: 0, appendedRexEvents: 0,
        proofBypassedCount: 0, proofFailedDomCount: 0, byModel: [], byTier: [],
      },
      baseline7d: { billedOrdersCount: 0, avgWorkerCny: 0, maxWorkerCny: 0, economySharePct: 0 },
      orders: [],
      hasNotableClues: false,
      priorContext,
    };
  }

  return readCostLedger(dbPath, db => {
    const sinceMs = Date.parse(sinceIso);
    const untilMs = nowMs;
    const appFilter = opts.appId?.trim() || null;
    const woCols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(work_orders)').all().map(c => c.name));
    const hasWorkerRunner = woCols.has('worker_runner');
    const promptCols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(worker_prompts)').all().map(c => c.name));
    const hasRuns = promptCols.has('run_id');
    const runCols = hasRuns
      ? new Set(db.query<{ name: string }, []>('PRAGMA table_info(work_order_runs)').all().map(c => c.name))
      : new Set<string>();
    const hasRunExecJson = runCols.has('execution_json');
    const evCols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(work_order_events)').all().map(c => c.name));
    const hasEvRunId = evCols.has('run_id');
    const hasDiscussionsTable = Boolean(
      db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name='work_order_discussions'").get(),
    );
    type WoRow = {
      id: string; app_id: string; title: string; track: string; triage_route: string | null; status: string;
      worker_tier: string | null; worker_model: string | null; worker_runner: string | null; triage_cost_cny: number | null;
      worker_cost_cny: number | null; manual_control: number; delivery_git: string | null; proof_json: string | null;
      created_at: string; updated_at: string;
    };
    const woRows = db.query<WoRow, [string, string, number, number, string | null]>(
      `SELECT w.id, w.app_id, w.title, w.track, w.triage_route, w.status, w.worker_tier, w.worker_model,
              ${hasWorkerRunner ? 'w.worker_runner' : 'NULL AS worker_runner'},
              w.triage_cost_cny, w.worker_cost_cny, COALESCE(w.manual_control, 0) AS manual_control,
              w.delivery_git, w.proof_json, w.created_at, w.updated_at
       FROM work_orders w
       WHERE (
         w.updated_at BETWEEN ?1 AND ?2 OR w.created_at BETWEEN ?1 AND ?2
         OR EXISTS (
           SELECT 1 FROM worker_prompts p
           WHERE p.order_id = w.id AND COALESCE(p.end_ms, p.start_ms) >= ?3 AND p.start_ms <= ?4
         )
         ${hasRuns ? `OR EXISTS (SELECT 1 FROM work_order_runs r WHERE r.work_order_id=w.id
           AND r.cost_cny IS NOT NULL AND COALESCE(r.ended_at,r.started_at)>=?1 AND r.started_at<=?2)` : ''}
         OR EXISTS (
           SELECT 1 FROM work_order_events e
           WHERE e.work_order_id = w.id AND e.cost_cny IS NOT NULL
             AND e.kind IN (${NON_WORKER_EVENT_KINDS_SQL})
             AND e.created_at BETWEEN ?1 AND ?2
         )
         ${hasDiscussionsTable ? `OR EXISTS (
           SELECT 1 FROM work_order_discussions d
           WHERE d.work_order_id = w.id AND d.cost_cny IS NOT NULL AND d.created_at BETWEEN ?1 AND ?2
         )` : ''}
       ) AND (?5 IS NULL OR w.app_id = ?5)`,
    ).all(sinceIso, untilIso, sinceMs, untilMs, appFilter);

    const woIds = woRows.map(r => r.id);
    type RawPrompt = {
      phase: string;
      promptModel: string | null;
      runModel: string | null;
      eventModel: string | null;
      runRunner: string | null;
      turns: number;
      rawCny: number | null;
      durationSec: number;
      startMs: number;
      endMs: number | null;
    };
    const promptsByWo = new Map<string, RawPrompt[]>();
    const eventsByWo = new Map<string, { reopen: number; rex: number }>();
    const nonWorkerEventsByWo = new Map<string, NonWorkerEventRow[]>();
    const discussionsByWo = new Map<string, DiscussionCostRow[]>();
    const threadsByWo = new Map<string, number>();

    if (woIds.length > 0) {
      const ph = woIds.map(() => '?').join(',');
      const hasEventId = promptCols.has('event_id');
      const hasPromptModel = promptCols.has('model');
      const joins = [
        hasRuns ? 'LEFT JOIN work_order_runs r ON r.run_id = p.run_id' : '',
        hasEventId ? 'LEFT JOIN work_order_events e ON e.id = p.event_id' : '',
      ].filter(Boolean).join(' ');
      // CLI runners can report only a run receipt. A metered run already contains its prompt charges.
      const runOnly = hasRuns ? `UNION ALL
        SELECT r.work_order_id, CASE WHEN r.owner_kind IN ('rex','manual') THEN 'rex' ELSE 'worker' END,
               0, r.cost_cny, unixepoch(r.started_at,'subsec')*1000, unixepoch(r.ended_at,'subsec')*1000,
               NULL, r.model, NULL, ${hasRunExecJson ? 'r.execution_json' : 'NULL'}
        FROM work_order_runs r WHERE r.work_order_id IN (${ph}) AND r.cost_cny IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM worker_prompts p WHERE p.order_id=r.work_order_id AND p.run_id=r.run_id)` : '';
      const promptRows = db.query<{
        order_id: string; phase: string; turns: number; charged: number | null;
        start_ms: number; end_ms: number | null;
        prompt_model: string | null; run_model: string | null; event_model: string | null; run_exec_json: string | null;
      }, string[]>(
        `SELECT p.order_id, p.phase, p.turns, p.charged, p.start_ms, p.end_ms,
                ${hasPromptModel ? 'p.model' : 'NULL'} AS prompt_model,
                ${hasRuns ? 'r.model' : 'NULL'} AS run_model,
                ${hasEventId ? 'e.model' : 'NULL'} AS event_model,
                ${hasRuns && hasRunExecJson ? 'r.execution_json' : 'NULL'} AS run_exec_json
         FROM worker_prompts p ${joins}
         WHERE p.order_id IN (${ph}) ${runOnly} ORDER BY start_ms ASC`,
      ).all(...woIds, ...(hasRuns ? woIds : []));
      for (const p of promptRows) {
        const list = promptsByWo.get(p.order_id) ?? [];
        const dur = p.end_ms && p.end_ms > p.start_ms ? Math.round((p.end_ms - p.start_ms) / 1000) : 0;
        list.push({
          phase: p.phase,
          promptModel: p.phase === 'review' ? null : (p.prompt_model?.trim() || null),
          runModel: p.phase === 'review' ? null : (p.run_model?.trim() || null),
          eventModel: p.phase === 'review' ? null : (p.event_model?.trim() || null),
          runRunner: p.phase === 'review' ? null : parseExecutionRunner(p.run_exec_json),
          turns: p.turns,
          rawCny: typeof p.charged === 'number' && Number.isFinite(p.charged) ? p.charged : null,
          durationSec: dur,
          startMs: p.start_ms,
          endMs: p.end_ms,
        });
        promptsByWo.set(p.order_id, list);
      }

      const evRows = db.query<{ work_order_id: string; reopen: number; rex: number }, string[]>(
        `SELECT work_order_id,
                SUM(CASE WHEN kind = 'reopened' THEN 1 ELSE 0 END) AS reopen,
                SUM(CASE WHEN kind = 'rex_attached' THEN 1 ELSE 0 END) AS rex
         FROM work_order_events WHERE work_order_id IN (${ph}) GROUP BY work_order_id`,
      ).all(...woIds);
      for (const e of evRows) eventsByWo.set(e.work_order_id, { reopen: e.reopen ?? 0, rex: e.rex ?? 0 });

      const nonWorkerEvRows = db.query<NonWorkerEventRow, string[]>(
        `SELECT id, work_order_id, kind, ${hasEvRunId ? 'run_id' : 'NULL AS run_id'}, cost_cny, summary, created_at
         FROM work_order_events
         WHERE work_order_id IN (${ph})
           AND cost_cny IS NOT NULL
           AND kind IN (${NON_WORKER_EVENT_KINDS_SQL})
         ORDER BY created_at ASC, id ASC`,
      ).all(...woIds);
      for (const e of nonWorkerEvRows) {
        if (!Number.isFinite(e.cost_cny)) continue;
        const list = nonWorkerEventsByWo.get(e.work_order_id) ?? [];
        list.push(e);
        nonWorkerEventsByWo.set(e.work_order_id, list);
      }

      if (hasDiscussionsTable) {
        const discRows = db.query<DiscussionCostRow, string[]>(
          `SELECT id, work_order_id, cost_cny, created_at
           FROM work_order_discussions
           WHERE work_order_id IN (${ph}) AND cost_cny IS NOT NULL
           ORDER BY created_at ASC, id ASC`,
        ).all(...woIds);
        for (const d of discRows) {
          if (!Number.isFinite(d.cost_cny)) continue;
          const list = discussionsByWo.get(d.work_order_id) ?? [];
          list.push(d);
          discussionsByWo.set(d.work_order_id, list);
        }
      }

      const thRows = db.query<{ work_order_id: string; cnt: number }, string[]>(
        `SELECT work_order_id, COUNT(*) AS cnt FROM work_order_threads WHERE work_order_id IN (${ph}) GROUP BY work_order_id`,
      ).all(...woIds);
      for (const t of thRows) threadsByWo.set(t.work_order_id, t.cnt ?? 1);
    }

    const procRow = db.query<{ noise: number; merged: number; rex: number }, [string, string | null, string | null]>(
      `SELECT
         SUM(CASE WHEN outcome = 'triage:ignore' THEN 1 ELSE 0 END) AS noise,
         SUM(CASE WHEN outcome = 'triage:link_existing' THEN 1 ELSE 0 END) AS merged,
         SUM(CASE WHEN outcome = 'dispatch:appended_rex' THEN 1 ELSE 0 END) AS rex
       FROM processed_events
       WHERE processed_at >= ? AND (? IS NULL OR app_id = ?)`,
    ).get(sinceIso, appFilter, appFilter);

    const sevenDaysAgo = new Date(nowMs - 7 * 86_400_000).toISOString();
    const baseRow = db.query<{
      billed: number; avg_cny: number | null; max_cny: number | null; eco_cnt: number;
    }, [string, string | null, string | null]>(
      `SELECT COUNT(*) AS billed, AVG(worker_cost_cny) AS avg_cny, MAX(worker_cost_cny) AS max_cny,
              SUM(CASE WHEN worker_tier = 'economy' THEN 1 ELSE 0 END) AS eco_cnt
       FROM work_orders
       WHERE created_at >= ? AND worker_cost_cny IS NOT NULL AND (? IS NULL OR app_id = ?)`,
    ).get(sevenDaysAgo, appFilter, appFilter);

    const modelAgg = new Map<string, { orders: number; turns: number; cny: number }>();
    const tierAgg = new Map<string, { orders: number; cny: number }>();
    const nonWorkerTotals = {
      triage: 0,
      intakeCheck: 0,
      releaseReview: 0,
      discussion: 0,
      failedCheck: 0,
      unclassified: 0,
    };
    let totalWorkerCny = 0;
    let automaticCny = 0;
    let takeoverCny = 0;
    let unassignedCny = 0;
    let billedOrdersCount = 0;
    let maxWorkerCny = 0;
    let economyCount = 0;
    let proofBypassedCount = 0;
    let proofFailedDomCount = 0;

    const appPolicyCache = new Map<string, ReturnType<typeof resolvePolicyForApp>['dispatch']>();
    const dispatchForApp = (appId: string) => {
      let cached = appPolicyCache.get(appId);
      if (!cached) {
        cached = resolvePolicyForApp(daemonCfg, appId).dispatch;
        appPolicyCache.set(appId, cached);
      }
      return cached;
    };

    const rankedOrders = woRows.map(r => {
      if (r.proof_json) {
        try {
          const outcome = (JSON.parse(r.proof_json) as { outcome?: unknown }).outcome;
          if (outcome === 'error_bypassed') proofBypassedCount += 1;
          else if (outcome === 'failed_dom') proofFailedDomCount += 1;
        } catch { /* Ignore malformed legacy proof_json. */ }
      }
      const allPrompts = promptsByWo.get(r.id) ?? [];
      const inWindowPrompts = allPrompts.filter(p => (p.endMs ?? p.startMs) >= sinceMs && p.startMs <= untilMs);
      const priorPrompts = allPrompts.filter(p => (p.endMs ?? p.startMs) < sinceMs);
      const priorRawCny = priorPrompts.reduce((s, p) => s + (p.rawCny ?? 0), 0);
      const priorCostCny = priorRawCny > 0 ? round4(priorRawCny) : undefined;
      const createdInWindow = r.created_at >= sinceIso && r.created_at <= untilIso;

      const ev = eventsByWo.get(r.id) ?? { reopen: 0, rex: 0 };
      const canFallbackToOrderModel = ev.reopen === 0 && !allPrompts.some(p => (p.promptModel ?? p.runModel ?? p.eventModel) !== null);
      const appDispatch = dispatchForApp(r.app_id);
      const orderRunner = r.worker_runner?.trim() || null;
      const fallbackTier = r.worker_tier || 'unset';
      const rounds: CostRetroRound[] = inWindowPrompts.map(p => {
        if (p.phase === 'review') {
          return {
            phase: p.phase,
            model: null,
            tier: 'review',
            turns: p.turns,
            costCny: p.rawCny,
            durationSec: p.durationSec,
          };
        }
        const roundRunner = p.runRunner ?? (p.phase === 'rex' ? null : orderRunner);
        const resolved = resolveRoundModelAndTier({
          promptModel: p.promptModel,
          runModel: p.runModel,
          eventModel: p.eventModel,
          runner: roundRunner,
          woModel: r.worker_model,
          woTier: r.worker_tier,
          policy: appDispatch,
        });
        const resolvedModel = resolved.model ?? (canFallbackToOrderModel ? (r.worker_model?.trim() || null) : null);
        const inferredTier = resolved.tier ?? (canFallbackToOrderModel ? fallbackTier : 'unknown');
        const resolvedTier = p.phase === 'rex' && inferredTier === 'unknown' ? 'takeover' : inferredTier;
        return {
          phase: p.phase,
          ...(resolvedModel ? { model: resolvedModel } : {}),
          tier: resolvedTier,
          turns: p.turns,
          costCny: p.rawCny,
          durationSec: p.durationSec,
        };
      });
      const turns = rounds.reduce((s, x) => s + x.turns, 0);
      const durationSec = rounds.reduce((s, x) => s + x.durationSec, 0);
      const mergedThreadCount = threadsByWo.get(r.id) ?? 1;
      const delivery = parseDeliveryFiles(r.delivery_git);
      const billedRounds = rounds.filter(rd => rd.costCny !== null);
      const assigned = billedRounds.reduce((s, rd) => s + rd.costCny!, 0);
      // Only an order wholly inside the window can explain a difference from its lifetime total.
      const lifetime = createdInWindow && r.updated_at <= untilIso && allPrompts.length === inWindowPrompts.length
        ? r.worker_cost_cny : null;
      const remainder = Math.max(0, round4((lifetime ?? 0) - assigned));
      const wCny = billedRounds.length || lifetime !== null ? round4(assigned + remainder) : null;
      const nonWorker = classifyOrderNonWorkerCosts({
        events: nonWorkerEventsByWo.get(r.id) ?? [],
        discussions: discussionsByWo.get(r.id) ?? [],
        sinceIso,
        untilIso,
        createdInWindow,
        updatedAt: r.updated_at,
        lifetimeTriageCostCny: r.triage_cost_cny,
      });
      const tCny = nonWorker.orderTriageCny;
      nonWorkerTotals.triage += nonWorker.breakdown.triage;
      nonWorkerTotals.intakeCheck += nonWorker.breakdown.intakeCheck;
      nonWorkerTotals.releaseReview += nonWorker.breakdown.releaseReview;
      nonWorkerTotals.discussion += nonWorker.breakdown.discussion;
      nonWorkerTotals.failedCheck += nonWorker.breakdown.failedCheck;
      nonWorkerTotals.unclassified += nonWorker.breakdown.unclassified;
      if (wCny !== null) {
        billedOrdersCount += 1;
        totalWorkerCny += wCny;
        if (wCny > maxWorkerCny) maxWorkerCny = wCny;
        const knownWorkerTiers = rounds
          .filter(rd => rd.phase === 'worker')
          .map(rd => rd.tier)
          .filter((t): t is string => Boolean(t && t !== 'unknown' && t !== 'unset'));
        const isEconomyOrder = knownWorkerTiers.length > 0
          ? knownWorkerTiers.every(t => t === 'economy')
          : r.worker_tier === 'economy';
        if (isEconomyOrder) economyCount += 1;

        const seenModels = new Set<string>();
        const seenTiers = new Set<string>();
        const count = (model: string, tier: string, turns: number, cny: number) => {
          const m = modelAgg.get(model) ?? { orders: 0, turns: 0, cny: 0 };
          if (!seenModels.has(model)) { m.orders++; seenModels.add(model); }
          m.turns += turns;
          m.cny += cny;
          modelAgg.set(model, m);
          const t = tierAgg.get(tier) ?? { orders: 0, cny: 0 };
          if (!seenTiers.has(tier)) { t.orders++; seenTiers.add(tier); }
          t.cny += cny;
          tierAgg.set(tier, t);
        };
        for (const rd of billedRounds) {
          const cny = rd.costCny!;
          if (rd.phase === 'rex') takeoverCny += cny;
          else automaticCny += cny;
          count(rd.phase === 'review' ? 'review' : rd.model || 'unknown', rd.tier || 'unknown', rd.turns, cny);
        }
        if (remainder) {
          const unmeteredTakeover = (ev.rex > 0 || r.manual_control === 1) && !billedRounds.some(rd => rd.phase === 'rex');
          if (unmeteredTakeover) {
            takeoverCny += remainder;
            count('rex_unmetered', 'takeover', 0, remainder);
          } else {
            unassignedCny += remainder;
            count('unknown', 'unknown', 0, remainder);
          }
        }
      }

      const clues: string[] = [];
      const workerRounds = rounds.filter(x => x.phase === 'worker');
      const isExpensiveTier = (t: string | null | undefined) => t === 'standard' || t === 'heavy';
      const maxSingleRoundCost = workerRounds.reduce((m, x) => Math.max(m, x.costCny ?? 0), 0);
      const maxSingleRoundTurns = workerRounds.reduce((m, x) => Math.max(m, x.turns), 0);
      if (maxSingleRoundCost >= 80 || (wCny !== null && wCny >= 100)) clues.push('high_cost_order');
      if (maxSingleRoundTurns >= 55) clues.push('high_turns_snowball');
      const lastWorkerRound = workerRounds[workerRounds.length - 1];
      const smallDiffCost = lastWorkerRound ? lastWorkerRound.costCny : wCny;
      const smallDiffTier = lastWorkerRound ? lastWorkerRound.tier : r.worker_tier;
      if (delivery.totalCount >= 1 && delivery.totalCount <= 3 && smallDiffCost !== null && smallDiffCost >= 20 && isExpensiveTier(smallDiffTier)) {
        clues.push('small_diff_expensive_model');
      }
      if (ev.reopen >= 2 && (workerRounds.length > 0 || createdInWindow)) clues.push('multi_reopen');
      if (workerRounds.length >= 2 && workerRounds.some((x, i) => i > 0 && (x.costCny ?? 0) >= 15 && isExpensiveTier(x.tier))) {
        clues.push('followup_heavy_cost');
      }
      if (rounds.some(x => x.phase === 'rex' && (x.turns >= 40 || (x.turns >= 10 && x.costCny !== null && x.costCny / x.turns >= 1.5)))) {
        clues.push('rex_context_bloat');
      }

      const order: CostRetroOrder = {
        id: r.id,
        appId: r.app_id,
        title: r.title.slice(0, 90),
        track: r.track,
        triageRoute: r.triage_route,
        status: r.status,
        workerTier: r.worker_tier,
        workerModel: r.worker_model,
        triageCostCny: tCny,
        workerCostCny: wCny,
        ...(priorCostCny !== undefined ? { priorCostCny } : {}),
        ...(remainder ? { unassignedCny: remainder } : {}),
        turns,
        cnyPerTurn: wCny !== null && turns > 0 && !remainder && billedRounds.every(b => b.turns > 0) ? round3(wCny / turns) : null,
        durationSec,
        reopenCount: ev.reopen,
        mergedThreadCount,
        manualControl: r.manual_control === 1,
        rexAttached: ev.rex > 0,
        changedFileCount: delivery.totalCount,
        changedFiles: delivery.files.slice(0, 8),
        rounds,
        clues,
      };
      return { order, sortCost: wCny ?? -1, updatedAt: r.updated_at };
    });

    rankedOrders.sort((a, b) => (b.sortCost - a.sortCost) || b.updatedAt.localeCompare(a.updatedAt));
    const orders: CostRetroOrder[] = rankedOrders.map(entry => entry.order);

    const nonWorkerByPhase: CostRetroNonWorkerBreakdown = {
      triage: round4(nonWorkerTotals.triage),
      intakeCheck: round4(nonWorkerTotals.intakeCheck),
      releaseReview: round4(nonWorkerTotals.releaseReview),
      discussion: round4(nonWorkerTotals.discussion),
      failedCheck: round4(nonWorkerTotals.failedCheck),
      unclassified: round4(nonWorkerTotals.unclassified),
    };
    const totalTriageCny = round4(
      nonWorkerByPhase.triage
      + nonWorkerByPhase.intakeCheck
      + nonWorkerByPhase.releaseReview
      + nonWorkerByPhase.discussion
      + nonWorkerByPhase.failedCheck
      + nonWorkerByPhase.unclassified,
    );

    const economySharePct = billedOrdersCount > 0 ? round2((economyCount / billedOrdersCount) * 100) : 0;
    const baseBilled = baseRow?.billed ?? 0;
    const hasNotableClues = orders.some(o => o.clues.length > 0) || proofBypassedCount >= 2;

    return {
      generatedAt: untilIso,
      queryMs: round2(performance.now() - startedAt),
      window: { label, sinceIso, untilIso },
      appId: opts.appId ?? null,
      policy,
      summary: {
        ordersCount: woRows.length,
        billedOrdersCount,
        totalTriageCny,
        nonWorkerByPhase,
        totalWorkerCny: round4(totalWorkerCny),
        automaticCny: round4(automaticCny), takeoverCny: round4(takeoverCny), unassignedCny: round4(unassignedCny),
        avgWorkerCny: billedOrdersCount > 0 ? round2(totalWorkerCny / billedOrdersCount) : 0,
        maxWorkerCny: round2(maxWorkerCny),
        economyCount,
        economySharePct,
        noiseIgnoredEvents: procRow?.noise ?? 0,
        mergedEvents: procRow?.merged ?? 0,
        appendedRexEvents: procRow?.rex ?? 0,
        proofBypassedCount,
        proofFailedDomCount,
        byModel: [...modelAgg.entries()]
          .map(([model, v]) => ({
            model,
            orders: v.orders,
            turns: v.turns,
            totalCny: round4(v.cny),
            cnyPerTurn: v.turns > 0 ? round3(v.cny / v.turns) : null,
          }))
          .sort((a, b) => b.totalCny - a.totalCny),
        byTier: [...tierAgg.entries()]
          .map(([tier, v]) => ({
            tier,
            orders: v.orders,
            totalCny: round4(v.cny),
            avgCny: round2(v.cny / Math.max(1, v.orders)),
          }))
          .sort((a, b) => b.totalCny - a.totalCny),
      },
      baseline7d: {
        billedOrdersCount: baseBilled,
        avgWorkerCny: round2(baseRow?.avg_cny ?? 0),
        maxWorkerCny: round2(baseRow?.max_cny ?? 0),
        economySharePct: baseBilled > 0 ? round2(((baseRow?.eco_cnt ?? 0) / baseBilled) * 100) : 0,
      },
      orders: orders.slice(0, limit),
      hasNotableClues,
      priorContext,
    };
  });
}

export function formatCostRetroPrompt(snapshot: CostRetroSnapshot): string {
  const compact = {
    window: snapshot.window,
    appId: snapshot.appId,
    policy: snapshot.policy,
    summary: snapshot.summary,
    baseline7d: snapshot.baseline7d,
    orders: snapshot.orders.map(o => ({
      id: o.id,
      app: o.appId,
      title: o.title,
      track: o.track,
      tier: o.workerTier,
      model: o.workerModel,
      wCny: o.workerCostCny,
      ...(o.unassignedCny !== undefined ? { unassignedCny: o.unassignedCny } : {}),
      ...(o.priorCostCny !== undefined ? { priorCostCny: o.priorCostCny } : {}),
      tCny: o.triageCostCny,
      turns: o.turns,
      cnyPerTurn: o.cnyPerTurn,
      sec: o.durationSec,
      ...(o.reopenCount > 0 ? { reopens: o.reopenCount } : {}),
      ...(o.mergedThreadCount > 1 ? { threads: o.mergedThreadCount } : {}),
      ...(o.manualControl ? { manual: true } : {}),
      ...(o.rexAttached ? { rex: true } : {}),
      ...(o.changedFileCount > 0 ? { files: o.changedFiles, fileCount: o.changedFileCount } : {}),
      ...(o.rounds.length > 0 ? {
        rounds: o.rounds.map(rd => ({
          phase: rd.phase,
          ...(rd.model == null ? { model: null } : rd.model !== o.workerModel ? { model: rd.model } : {}),
          ...(rd.tier && rd.tier !== o.workerTier ? { tier: rd.tier } : {}),
          turns: rd.turns,
          costCny: rd.costCny,
          durationSec: rd.durationSec,
        })),
      } : {}),
      ...(o.clues.length > 0 ? { clues: o.clues } : {}),
    })),
  };
  return [
    '# Shipbox Daily Cost Retro (Read-Only Dogfood Audit)',
    '',
    'Analyze the compact JSON snapshot below directly (pre-computed from local SQLite in milliseconds; avoid redundant DB scans unless drilling into one specific order).',
    '',
    '## Already-Shipped Optimizations (do not re-suggest)',
    ...snapshot.priorContext.alreadyShipped.map(s => `- ${s}`),
    '',
    '## Known Boundaries',
    ...snapshot.priorContext.knownBoundaries.map(s => `- ${s}`),
    '',
    '## Mandate',
    snapshot.priorContext.mandate,
    '',
    '## Snapshot JSON',
    '```json',
    JSON.stringify(compact),
    '```',
    '',
    'Output a concise brief in the language of the order titles: (1) 2-line health verdict vs 7d baseline, (2) up to 3 highest-leverage concrete improvements (routing, repo docs/skills, productizing repeated edits into config/mini-apps, or Shipbox daemon tweaks) citing order IDs and evidence — or stop in 3 lines if healthy.',
  ].join('\n');
}

function printHumanRetro(snap: CostRetroSnapshot): void {
  const s = snap.summary;
  const lines = [
    `Shipbox 成本复盘快照 · 近 ${snap.window.label}${snap.appId ? ` (${snap.appId})` : ''}  [${snap.queryMs}ms]`,
    `总计: ${s.ordersCount} 单（已计费 ${s.billedOrdersCount} 单） | 开发 ¥${s.totalWorkerCny.toFixed(4)}（均 ${fmtCny(s.avgWorkerCny)}，顶 ${fmtCny(s.maxWorkerCny)}） | 非开发 ¥${s.totalTriageCny.toFixed(4)}`,
    `开发归属: 自动开发 ¥${s.automaticCny.toFixed(4)} · 人工接管 ¥${s.takeoverCny.toFixed(4)} · 未归属 ¥${s.unassignedCny.toFixed(4)}`,
  ];
  const nw = s.nonWorkerByPhase;
  const nwParts = [
    nw.triage > 0 && `分诊 ¥${nw.triage.toFixed(4)}`,
    nw.intakeCheck > 0 && `核查 ¥${nw.intakeCheck.toFixed(4)}`,
    nw.releaseReview > 0 && `上线验收 ¥${nw.releaseReview.toFixed(4)}`,
    nw.discussion > 0 && `讨论 ¥${nw.discussion.toFixed(4)}`,
    nw.failedCheck > 0 && `失败核查 ¥${nw.failedCheck.toFixed(4)}`,
    nw.unclassified > 0 && `未归类 ¥${nw.unclassified.toFixed(4)}`,
  ].filter((part): part is string => Boolean(part));
  if (nwParts.length > 0) {
    lines.push(`非开发明细: ${nwParts.join(' · ')}`);
  }
  lines.push(
    `对比 7 日基线: 均 ${fmtCny(snap.baseline7d.avgWorkerCny)} · 顶 ${fmtCny(snap.baseline7d.maxWorkerCny)} · 经济档占比 ${s.economySharePct}%（7日 ${snap.baseline7d.economySharePct}%）`,
    `导诊分流: 忽略噪点 ${s.noiseIgnoredEvents} 次 · 合单/拼单 ${s.mergedEvents} 次 · 顺路追加 ${s.appendedRexEvents} 次`,
  );
  if (s.proofBypassedCount > 0 || s.proofFailedDomCount > 0) {
    lines.push(`沙箱参考图: 异常跳过 ${s.proofBypassedCount} 单 · 检查未通过 ${s.proofFailedDomCount} 单`);
  }
  if (s.byModel.length > 0) {
    lines.push('按模型:');
    for (const m of s.byModel) {
      lines.push(`  - ${m.model.padEnd(26)} ${String(m.orders).padStart(2)} 单  ${fmtCny(m.totalCny).padStart(9)}  ${m.turns > 0 ? `${m.turns} 轮 (${fmtCny(m.cnyPerTurn ?? 0)}/轮)` : ''}`);
    }
  }
  const flagged = snap.orders.filter(o => o.clues.length > 0);
  if (flagged.length > 0) {
    lines.push(`待关注线索 (${flagged.length}):`);
    for (const o of flagged.slice(0, 8)) {
      lines.push(`  - ${fmtCny(o.workerCostCny ?? 0).padStart(8)} [${o.clues.join(',')}] ${o.id} (${o.workerModel ?? '-'}) ${o.title}`);
    }
  } else {
    lines.push('待关注线索: 无明显异常');
  }
  lines.push('');
  process.stdout.write(lines.join('\n'));
}

export function runCostRetro(argv: readonly string[]): number {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: false,
    strict: true,
    options: {
      since: { type: 'string' },
      app: { type: 'string' },
      limit: { type: 'string' },
      json: { type: 'boolean', default: false },
      prompt: { type: 'boolean', default: false },
    },
  });
  const limit = parsePositiveInt(parsed.values.limit, '--limit') ?? 25;
  const snapshot = buildCostRetroSnapshot({
    since: parsed.values.since,
    appId: parsed.values.app?.trim() || undefined,
    limit,
  });
  if (parsed.values.prompt) {
    process.stdout.write(`${formatCostRetroPrompt(snapshot)}\n`);
    return 0;
  }
  if (parsed.values.json) {
    writeJson(snapshot);
    return 0;
  }
  printHumanRetro(snapshot);
  return 0;
}
