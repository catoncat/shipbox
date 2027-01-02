import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DaemonStore, DEFAULT_DISPATCH_POLICY, readTriageVerdict, resolveDaemonConfigPath, selectWorkerModel } from '@shipbox/daemon';
import { buildCostRetroSnapshot, formatCostRetroPrompt } from '../src/cmd-cost-retro';
import { buildReleaseCostNote } from '../src/release-cost-note';
import { project } from './helpers';

const nowMs = Date.parse('2026-12-13T04:00:00Z');

function bill(store: DaemonStore, orderId: string, phase: 'worker' | 'review', minutesAgo: number, turns: number, cny: number) {
  const start = nowMs - minutesAgo * 60_000;
  const prompt = store.promptLedger.start(orderId, 'session-' + orderId, phase, start);
  store.promptLedger.post(prompt, { turns, cny }, { end: start + 60_000, estimate: null });
}

test('a merged follow-up and its review are attributed once, separately from manual sessions', () => {
  using ctx = project();
  const dbPath = path.join(ctx.homeDir, 'daemon.db');
  const store = new DaemonStore(dbPath);
  const id = 'wo_reopen';
  try {
    store.upsertWorkOrder({
      id, appId: 'demo', title: 'Stats tweak', status: 'shipped', track: 'B', workerTier: 'heavy',
      acpSessionId: 'session-' + id, threadIds: ['t1', 't2'],
    });
    store.recordWorkOrderEvent({
      workOrderId: id, kind: 'reopened', fromStatus: 'shipped', toStatus: 'queued', model: 'heavy-model',
      accountSlot: 1, costCny: null, acpSessionId: 'session-' + id, summary: 'Follow-up metric', error: null,
    });
    bill(store, id, 'worker', 180, 30, 45.2);
    bill(store, id, 'worker', 160, 40, 62.1);
    bill(store, id, 'review', 156, 1, 0.8);
    expect(store.getWorkOrder(id)?.workerCostCny).toBe(108.1);
  } finally {
    store.close();
  }

  const sinceIso = '2026-12-13T01:00:00Z';
  const untilIso = '2026-12-13T01:25:00Z';
  const auto = buildReleaseCostNote({
    dbPath, workOrderId: id, costCny: 108.1, itemsCount: 2,
    costDetail: { turns: 71, sinceIso, untilIso, claimedSessions: [{ sessionId: 'session-' + id, sinceIso, untilIso }] },
  });
  expect(auto).toBe('自动反馈（第 2 轮追补） · 合并 2 条反馈 · 含高风险复审 · 历时 25 分钟 · 打包 2 项更新');

  const manual = { sinceIso: '2026-12-12T13:53:00Z', untilIso: '2026-12-13T02:55:00Z' };
  const note = buildReleaseCostNote({
    dbPath, costCny: 765.91, itemsCount: 4,
    costDetail: { turns: 484, ...manual, claimedSessions: ['one', 'two'].map(sessionId => ({ sessionId, ...manual })) },
  });
  expect(note).toBe('人工深度开发 · 2 个会话 · 跨 13 小时 · 打包 4 项更新');
  expect(buildReleaseCostNote({ dbPath, itemsCount: 1, explicitNote: '补充说明' })).toBe('补充说明');
});

test('retro includes run-only workers alongside a metered takeover without adding the run twice', () => {
  using ctx = project();
  const dbPath = path.join(ctx.homeDir, 'daemon.db');
  const store = new DaemonStore(dbPath);
  const id = 'wo_mixed';
  const startedAt = new Date(nowMs - 60_000).toISOString();
  try {
    store.upsertWorkOrder({ id, appId: 'demo', title: id, status: 'in_progress', track: 'A', createdAt: startedAt, updatedAt: startedAt });
    const common = { workOrderId: id, startedAt, endedAt: new Date(nowMs).toISOString(), status: 'shipped',
      ownerRef: null, acpSessionId: 's', accountSlot: null, error: null } as const;
    store.runs.save({ ...common, runId: 'cli', trigger: 'initial', ownerKind: 'sidecar', epoch: 1, model: 'cli', costCny: 7.12 });
    store.runs.save({ ...common, runId: 'human', trigger: 'rex', ownerKind: 'rex', epoch: 2, model: 'human', costCny: null });
    // The order also has 0.0134 without a matching receipt.
    store.upsertWorkOrder({ ...store.getWorkOrder(id)!, activeRunId: 'human', workerCostCny: 7.1334 });
    store.recordWorkOrderEvent({ workOrderId: id, runId: 'human', kind: 'rex_attached', fromStatus: 'in_progress', toStatus: 'in_progress',
      model: 'human', accountSlot: null, acpSessionId: 's', summary: null, error: null, costCny: null });
    store.promptLedger.trackRexResume('human');
    const [prompt] = store.promptLedger.recent(0, nowMs);
    store.promptLedger.post(prompt!.id, { turns: 3, cny: 2.3548 });
  } finally { store.close(); }
  const snap = buildCostRetroSnapshot({ homeDir: ctx.homeDir, dbPath, nowMs });
  expect(snap.summary).toMatchObject({ totalWorkerCny: 9.4882, automaticCny: 7.12, takeoverCny: 2.3548, unassignedCny: 0.0134 });
  expect(snap.orders[0]).toMatchObject({ workerCostCny: 9.4882, unassignedCny: 0.0134, turns: 3, cnyPerTurn: null });
  expect(snap.orders[0]?.rounds).toHaveLength(2);
});

test('worker tiers override track defaults and the cost report flags expensive small patches', () => {
  using ctx = project();
  const dbPath = path.join(ctx.homeDir, 'daemon.db');
  const store = new DaemonStore(dbPath);
  const policy = {
    ...DEFAULT_DISPATCH_POLICY,
    economyWorkerModel: 'eco-model', heavyWorkerModel: 'heavy-model',
    workerModelByTrack: { A: 'std-a', B: 'std-b', C: 'std-c' },
  };
  const samples = [
    { id: 'wo_expensive', track: 'A', workerTier: 'heavy', expected: 'heavy-model', turns: 28, cost: 28.5 },
    { id: 'wo_cheap', track: 'B', workerTier: 'economy', expected: 'eco-model', turns: 42, cost: 8.4 },
  ] as const;
  try {
    for (const { id, track, workerTier, expected, turns, cost } of samples) {
      const title = 'Change field label';
      const verdict = readTriageVerdict(JSON.stringify({
        route: 'auto_acp', track, workerTier, title, reason: 'Field display',
      }), title);
      if (typeof verdict === 'string') throw new Error(verdict);
      const workerModel = selectWorkerModel(policy, verdict);
      expect(workerModel).toBe(expected);
      const createdAt = '2026-12-13T02:00:00Z';
      store.upsertWorkOrder({
        id, appId: 'demo', title, status: 'shipped', track, workerTier, workerModel, triageRoute: verdict.route,
        triageCostCny: 0.4, deliveryGit: 'merge=abc | files=["web/src/Label.tsx"]', createdAt, updatedAt: createdAt,
      });
      bill(store, id, 'worker', 60, turns, cost);
    }
    expect(selectWorkerModel(policy, { track: 'A', workerTier: 'standard' })).toBe('std-a');
    const standard = { ...policy, heavyWorkerModel: null };
    expect(selectWorkerModel(standard, { track: 'B', workerTier: 'heavy' })).toBe('std-b');
  } finally {
    store.close();
  }

  const snap = buildCostRetroSnapshot({ since: '24h', homeDir: ctx.homeDir, dbPath, nowMs });
  expect(snap.summary).toMatchObject({
    billedOrdersCount: 2, economySharePct: 50, totalTriageCny: 0.8, totalWorkerCny: 36.9,
  });
  expect(snap.summary.byModel.find(row => row.model === 'eco-model')?.cnyPerTurn).toBe(0.2);
  expect(snap.hasNotableClues).toBe(true);
  expect(snap.orders[0]).toMatchObject({ id: 'wo_expensive', changedFileCount: 1, cnyPerTurn: 1.018 });
  expect(snap.orders[0]?.clues).toContain('small_diff_expensive_model');
  expect(formatCostRetroPrompt(snap)).toContain('wo_expensive');
});

test('quiet day with healthy standard orders stays 0-token while repeated proof outages trigger retro clues', () => {
  using ctx = project();
  const dbPath = path.join(ctx.homeDir, 'daemon.db');
  const store = new DaemonStore(dbPath);
  const createdAt = '2026-12-13T02:00:00Z';
  try {
    for (let i = 1; i <= 3; i++) {
      const id = `wo_healthy_${i}`;
      store.upsertWorkOrder({
        id, appId: 'demo', title: `Healthy order ${i}`, status: 'shipped', track: 'B',
        workerTier: 'standard', workerModel: 'std-b', triageRoute: 'auto_acp',
        triageCostCny: 0.3, deliveryGit: 'merge=abc | files=["a.ts","b.ts","c.ts","d.ts"]',
        createdAt, updatedAt: createdAt,
      });
      bill(store, id, 'worker', 60, 20, 12);
    }
  } finally {
    store.close();
  }

  const quiet = buildCostRetroSnapshot({ since: '24h', homeDir: ctx.homeDir, dbPath, nowMs });
  expect(quiet.summary.billedOrdersCount).toBe(3);
  expect(quiet.summary.economySharePct).toBe(0);
  expect(quiet.summary.proofBypassedCount).toBe(0);
  expect(quiet.hasNotableClues).toBe(false);

  const store2 = new DaemonStore(dbPath);
  try {
    const bypassed = { outcome: 'error_bypassed', tier: 'L1', route: '/finance', role: 'boss', screenshots: [], reason: 'Cannot find package', commitSha: 'abc', verifiedAt: createdAt } as const;
    for (const id of ['wo_healthy_1', 'wo_healthy_2']) {
      const wo = store2.getWorkOrder(id)!;
      store2.upsertWorkOrder({ ...wo, proof: bypassed });
    }
  } finally {
    store2.close();
  }
  const outage = buildCostRetroSnapshot({ since: '24h', homeDir: ctx.homeDir, dbPath, nowMs });
  expect(outage.summary.proofBypassedCount).toBe(2);
  expect(outage.hasNotableClues).toBe(true);
});

test('reopened order that downgrades to economy attributes earlier runs, reviews, and unbilled rounds accurately', () => {
  using ctx = project();
  const dbPath = path.join(ctx.homeDir, 'daemon.db');
  const prevCfgEnv = process.env.SHIPBOX_DAEMON_CONFIG_PATH;
  delete process.env.SHIPBOX_DAEMON_CONFIG_PATH;
  try {
    const configPath = resolveDaemonConfigPath(ctx.homeDir);
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      dispatch: {
        economyWorkerModel: 'eco-model',
        heavyWorkerModel: 'heavy-model',
        workerModelByTrack: { A: 'std-model', B: 'std-model', C: 'std-model' },
      },
    }));
    const store = new DaemonStore(dbPath);
    const createdAt = '2026-12-13T01:00:00Z';
    const id = 'wo_reopen_downgrade';
    try {
      // Round 1: legacy event-only attribution (run_id = null, model on work_order_events)
      store.upsertWorkOrder({
        id, appId: 'demo', title: 'Adjust default cutoff date', status: 'in_progress', track: 'B',
        workerTier: 'heavy', workerModel: 'heavy-model', activeRunId: null, triageRoute: 'auto_acp',
        triageCostCny: 0.5, deliveryGit: 'merge=abc | files=["server/cutoff.sql","server/query.ts"]',
        createdAt, updatedAt: '2026-12-13T03:00:00Z',
      });
      store.recordWorkOrderEvent({
        workOrderId: id, kind: 'run_started', fromStatus: 'queued', toStatus: 'in_progress',
        model: 'heavy-model', accountSlot: 1, costCny: null, acpSessionId: 'session-legacy',
        summary: 'Initial heavy build', error: null,
      });
      const r1Start = nowMs - 150 * 60_000;
      const p1 = store.promptLedger.start(id, 'session-legacy', 'worker', r1Start);
      store.promptLedger.post(p1, { turns: 50, cny: 98.6 }, { end: r1Start + 60_000, estimate: null });

      // Round 2 (heavy) + review + Round 3 (economy reopen) + unbilled prompt
      const runs = [
        { runId: 'run-2', epoch: 2, model: 'heavy-model', tier: 'heavy' as const, minutesAgo: 90, turns: 45, cny: 73.9 },
        { runId: 'run-3', epoch: 3, model: 'eco-model', tier: 'economy' as const, minutesAgo: 30, turns: 20, cny: 9.9 },
      ];
      for (const run of runs) {
        const start = nowMs - run.minutesAgo * 60_000;
        store.upsertWorkOrder({
          id, appId: 'demo', title: 'Adjust default cutoff date', status: 'in_progress', track: 'B',
          workerTier: run.tier, workerModel: run.model, activeRunId: run.runId, triageRoute: 'auto_acp',
          triageCostCny: 0.5, deliveryGit: 'merge=abc | files=["server/cutoff.sql","server/query.ts"]',
          createdAt, updatedAt: '2026-12-13T03:00:00Z',
        });
        store.runs.save({
          runId: run.runId, workOrderId: id, epoch: run.epoch, ownerKind: 'acp', ownerRef: null,
          trigger: 'rework', status: 'shipped', model: run.model,
          accountSlot: 1, acpSessionId: `session-${run.runId}`, costCny: null, error: null,
          startedAt: new Date(start).toISOString(), endedAt: new Date(start + 60_000).toISOString(),
        });
        const prompt = store.promptLedger.start(id, `session-${run.runId}`, 'worker', start, run.runId);
        store.promptLedger.post(prompt, { turns: run.turns, cny: run.cny }, { end: start + 60_000, estimate: null });
        if (run.runId === 'run-2') {
          const rev = store.promptLedger.start(id, 'session-review', 'review', start + 70_000, run.runId);
          store.promptLedger.post(rev, { turns: 1, cny: 0.8 }, { end: start + 80_000, estimate: null });
        }
        if (run.runId === 'run-3') {
          store.promptLedger.start(id, 'session-unbilled', 'repair', start + 70_000, run.runId);
        }
      }
      store.upsertWorkOrder({
        ...store.getWorkOrder(id)!,
        status: 'shipped',
        activeRunId: null,
      });
    } finally {
      store.close();
    }

    const snap = buildCostRetroSnapshot({ since: '24h', homeDir: ctx.homeDir, dbPath, nowMs });
    expect(snap.summary.totalWorkerCny).toBe(183.2);
    expect(snap.summary.byModel).toEqual([
      { model: 'heavy-model', orders: 1, turns: 95, totalCny: 172.5, cnyPerTurn: 1.816 },
      { model: 'eco-model', orders: 1, turns: 20, totalCny: 9.9, cnyPerTurn: 0.495 },
      { model: 'review', orders: 1, turns: 1, totalCny: 0.8, cnyPerTurn: 0.8 },
    ]);
    expect(snap.summary.byTier).toEqual([
      { tier: 'heavy', orders: 1, totalCny: 172.5, avgCny: 172.5 },
      { tier: 'economy', orders: 1, totalCny: 9.9, avgCny: 9.9 },
      { tier: 'review', orders: 1, totalCny: 0.8, avgCny: 0.8 },
    ]);
    expect(snap.orders[0]?.clues).toContain('followup_heavy_cost');
    expect(snap.orders[0]?.clues).not.toContain('small_diff_expensive_model');
    expect(snap.orders[0]?.rounds.find(rd => rd.phase === 'repair')?.costCny).toBeNull();

    const promptText = formatCostRetroPrompt(snap);
    const jsonMatch = /```json\n([\s\S]+?)\n```/.exec(promptText);
    const embedded = JSON.parse(jsonMatch![1]!) as { orders: { rounds: { phase: string; model?: string; tier?: string; costCny: number | null }[] }[] };
    expect(embedded.orders[0]?.rounds[0]).toMatchObject({ phase: 'worker', model: 'heavy-model', tier: 'heavy', costCny: 98.6 });
    expect(embedded.orders[0]?.rounds[1]).toMatchObject({ phase: 'worker', model: 'heavy-model', tier: 'heavy', costCny: 73.9 });
    expect(embedded.orders[0]?.rounds[2]).toMatchObject({ phase: 'review', model: null, tier: 'review', costCny: 0.8 });
    expect(embedded.orders[0]?.rounds[3]).toMatchObject({ phase: 'worker', costCny: 9.9 });
    expect(embedded.orders[0]?.rounds[3]?.model).toBeUndefined();
    expect(embedded.orders[0]?.rounds[4]).toMatchObject({ phase: 'repair', costCny: null });
  } finally {
    if (prevCfgEnv === undefined) delete process.env.SHIPBOX_DAEMON_CONFIG_PATH;
    else process.env.SHIPBOX_DAEMON_CONFIG_PATH = prevCfgEnv;
  }
});

test('cost retro bills strictly in-window prompts, exposes priorCostCny, sorts by window cost, and preserves fileCount', () => {
  using ctx = project();
  const dbPath = path.join(ctx.homeDir, 'daemon.db');
  const prevCfgEnv = process.env.SHIPBOX_DAEMON_CONFIG_PATH;
  delete process.env.SHIPBOX_DAEMON_CONFIG_PATH;
  try {
    const configPath = resolveDaemonConfigPath(ctx.homeDir);
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      dispatch: {
        economyWorkerModel: 'eco-model',
        heavyWorkerModel: 'heavy-model',
        workerModelByTrack: { A: 'std-model', B: 'std-model', C: 'std-model' },
      },
    }));
    const store = new DaemonStore(dbPath);
    const oldCreatedAt = '2026-12-10T01:00:00Z';
    const inWindowIso = '2026-12-13T02:00:00Z';
    const priorStart = nowMs - 48 * 3_600_000;
    const inWinStart = nowMs - 60 * 60_000;
    try {
      const reopenedId = 'wo_prior_heavy_today_eco';
      store.upsertWorkOrder({
        id: reopenedId, appId: 'demo', title: 'Prior heavy order reopened with small eco fix',
        status: 'in_progress', track: 'B', workerTier: 'heavy', workerModel: 'heavy-model',
        activeRunId: 'run-old', triageRoute: 'auto_acp', triageCostCny: 2.5,
        deliveryGit: 'merge=abc | files=["a.ts","b.ts","c.ts","d.ts","e.ts"] | fileCount=9',
        createdAt: oldCreatedAt, updatedAt: inWindowIso,
      });
      store.runs.save({
        runId: 'run-old', workOrderId: reopenedId, epoch: 1, ownerKind: 'acp', ownerRef: null,
        trigger: 'initial', status: 'shipped', model: 'heavy-model', accountSlot: 1,
        acpSessionId: 'sess-old', costCny: null, error: null,
        startedAt: new Date(priorStart).toISOString(), endedAt: new Date(priorStart + 120_000).toISOString(),
      });
      const pOld = store.promptLedger.start(reopenedId, 'sess-old', 'worker', priorStart, 'run-old');
      store.promptLedger.post(pOld, { turns: 120, cny: 351 }, { end: priorStart + 120_000, estimate: null });

      store.upsertWorkOrder({
        ...store.getWorkOrder(reopenedId)!,
        workerTier: 'economy', workerModel: 'eco-model', activeRunId: 'run-today', updatedAt: inWindowIso,
      });
      store.runs.save({
        runId: 'run-today', workOrderId: reopenedId, epoch: 2, ownerKind: 'acp', ownerRef: null,
        trigger: 'rework', status: 'shipped', model: 'eco-model', accountSlot: 1,
        acpSessionId: 'sess-today', costCny: null, error: null,
        startedAt: new Date(inWinStart).toISOString(), endedAt: new Date(inWinStart + 60_000).toISOString(),
      });
      const pToday = store.promptLedger.start(reopenedId, 'sess-today', 'worker', inWinStart, 'run-today');
      store.promptLedger.post(pToday, { turns: 12, cny: 5.01 }, { end: inWinStart + 60_000, estimate: null });
      store.upsertWorkOrder({
        ...store.getWorkOrder(reopenedId)!, status: 'shipped', activeRunId: null, updatedAt: inWindowIso,
      });

      const touchedOldId = 'wo_prior_only_touched';
      store.upsertWorkOrder({
        id: touchedOldId, appId: 'demo', title: 'Old order status updated today',
        status: 'in_progress', track: 'B', workerTier: 'heavy', workerModel: 'heavy-model',
        activeRunId: 'run-prior-only', triageRoute: 'auto_acp', triageCostCny: 1.5,
        createdAt: oldCreatedAt, updatedAt: inWindowIso,
      });
      store.runs.save({
        runId: 'run-prior-only', workOrderId: touchedOldId, epoch: 1, ownerKind: 'acp', ownerRef: null,
        trigger: 'initial', status: 'shipped', model: 'heavy-model', accountSlot: 1,
        acpSessionId: 'sess-prior-only', costCny: null, error: null,
        startedAt: new Date(priorStart).toISOString(), endedAt: new Date(priorStart + 60_000).toISOString(),
      });
      const pPriorOnly = store.promptLedger.start(touchedOldId, 'sess-prior-only', 'worker', priorStart, 'run-prior-only');
      store.promptLedger.post(pPriorOnly, { turns: 80, cny: 180 }, { end: priorStart + 60_000, estimate: null });
      store.upsertWorkOrder({
        ...store.getWorkOrder(touchedOldId)!, status: 'shipped', activeRunId: null, updatedAt: inWindowIso,
      });

      const todayStdId = 'wo_today_std';
      store.upsertWorkOrder({
        id: todayStdId, appId: 'demo', title: 'Today standard order',
        status: 'shipped', track: 'B', workerTier: 'standard', workerModel: 'std-model',
        triageRoute: 'auto_acp', triageCostCny: 0.6,
        deliveryGit: 'merge=def | files=["x.ts","y.ts"] | fileCount=6',
        createdAt: inWindowIso, updatedAt: inWindowIso,
      });
      bill(store, todayStdId, 'worker', 30, 25, 22.5);
    } finally {
      store.close();
    }

    const snap = buildCostRetroSnapshot({ since: '24h', homeDir: ctx.homeDir, dbPath, nowMs });
    expect(snap.summary).toMatchObject({
      billedOrdersCount: 2,
      totalTriageCny: 0.6,
      totalWorkerCny: 27.51,
      maxWorkerCny: 22.5,
      economyCount: 1,
      economySharePct: 50,
    });
    expect(snap.summary.byModel.map(m => m.model)).toEqual(['std-model', 'eco-model']);
    expect(snap.summary.byTier.map(t => t.tier)).toEqual(['standard', 'economy']);
    expect(snap.orders.map(o => o.id)).toEqual(['wo_today_std', 'wo_prior_heavy_today_eco', 'wo_prior_only_touched']);

    const todayStd = snap.orders[0]!;
    expect(todayStd.changedFileCount).toBe(6);
    expect(todayStd.clues).not.toContain('small_diff_expensive_model');

    const reopened = snap.orders[1]!;
    expect(reopened).toMatchObject({
      workerCostCny: 5.01,
      priorCostCny: 351,
      turns: 12,
      changedFileCount: 9,
      triageCostCny: null,
    });
    expect(reopened.rounds).toHaveLength(1);
    expect(reopened.clues).not.toContain('high_cost_order');
    expect(reopened.clues).not.toContain('high_turns_snowball');

    const touchedOld = snap.orders[2]!;
    expect(touchedOld).toMatchObject({ workerCostCny: null, priorCostCny: 180, turns: 0 });
    expect(touchedOld.clues).toEqual([]);

    const promptText = formatCostRetroPrompt(snap);
    const jsonMatch = /```json\n([\s\S]+?)\n```/.exec(promptText);
    const embedded = JSON.parse(jsonMatch![1]!) as { orders: { id: string; priorCostCny?: number; fileCount?: number }[] };
    expect(embedded.orders.find(o => o.id === 'wo_prior_heavy_today_eco')).toMatchObject({ priorCostCny: 351, fileCount: 9 });
    expect(embedded.orders.find(o => o.id === 'wo_today_std')?.priorCostCny).toBeUndefined();
  } finally {
    if (prevCfgEnv === undefined) delete process.env.SHIPBOX_DAEMON_CONFIG_PATH;
    else process.env.SHIPBOX_DAEMON_CONFIG_PATH = prevCfgEnv;
  }
});

test('needs_human preserves triage workerTier, PromptLedger.runTurns sums active run turns, and unmetered Rex remainder credits takeoverCny', () => {
  const verdict = readTriageVerdict(JSON.stringify({
    route: 'needs_human', track: 'B', workerTier: 'economy', title: '小改动待确认', reason: '需确认展示文案',
  }), 'fallback');
  expect(typeof verdict).toBe('object');
  if (typeof verdict === 'object') expect(verdict.workerTier).toBe('economy');

  using ctx = project();
  const dbPath = path.join(ctx.homeDir, 'daemon.db');
  const store = new DaemonStore(dbPath);
  const startedAt = new Date(nowMs - 120_000).toISOString();
  try {
    store.upsertWorkOrder({
      id: 'wo_unmetered_rex', appId: 'demo', title: 'Manual takeover', status: 'shipped', track: 'B',
      createdAt: startedAt, updatedAt: new Date(nowMs - 30_000).toISOString(), activeRunId: 'run_1', workerCostCny: 50,
    });
    store.runs.save({
      workOrderId: 'wo_unmetered_rex', runId: 'run_1', epoch: 1, ownerKind: 'sidecar', trigger: 'manual',
      status: 'shipped', model: 'std-model', accountSlot: 1, acpSessionId: 's1', ownerRef: null,
      costCny: null, error: null, startedAt, endedAt: new Date(nowMs - 30_000).toISOString(),
    });
    const p1 = store.promptLedger.start('wo_unmetered_rex', 's1', 'worker', nowMs - 100_000, 'run_1');
    store.promptLedger.post(p1, { turns: 26, cny: 2.5 }, { end: nowMs - 60_000, estimate: null });
    expect(store.promptLedger.runTurns('wo_unmetered_rex', 'run_1')).toBe(26);
    store.recordWorkOrderEvent({
      workOrderId: 'wo_unmetered_rex', runId: 'run_1', kind: 'rex_attached', fromStatus: 'in_progress', toStatus: 'in_progress',
      model: 'std-model', accountSlot: null, acpSessionId: 's1', summary: null, error: null, costCny: null,
    });
  } finally {
    store.close();
  }

  const snap = buildCostRetroSnapshot({ homeDir: ctx.homeDir, dbPath, nowMs });
  expect(snap.summary).toMatchObject({ automaticCny: 2.5, takeoverCny: 50, unassignedCny: 0 });
});

test('Rex rounds backfill transcript model into runs/retro and flag rex_context_bloat when turns or unit cost spike', () => {
  using ctx = project();
  const dbPath = path.join(ctx.homeDir, 'daemon.db');
  const store = new DaemonStore(dbPath);
  const startedAt = new Date(nowMs - 300_000).toISOString();
  try {
    store.upsertWorkOrder({
      id: 'wo_rex_bloat', appId: 'demo', title: 'Workbench polish', status: 'in_progress', track: 'B',
      createdAt: startedAt, updatedAt: startedAt, manualControl: true, acpSessionId: 'rex-s1',
    });
    store.runs.save({
      workOrderId: 'wo_rex_bloat', runId: 'rex_run_1', epoch: 1, ownerKind: 'rex', trigger: 'rex',
      status: 'open', model: null, accountSlot: null, acpSessionId: 'rex-s1', ownerRef: 'block:1',
      costCny: null, error: null, startedAt, endedAt: null,
    });
    store.recordWorkOrderEvent({
      workOrderId: 'wo_rex_bloat', runId: 'rex_run_1', kind: 'rex_attached', fromStatus: 'in_progress', toStatus: 'in_progress',
      model: null, accountSlot: null, acpSessionId: 'rex-s1', summary: null, error: null, costCny: null,
    });
    store.promptLedger.trackRexResume('rex_run_1');
    const [prompt] = store.promptLedger.recent(0, nowMs);
    store.promptLedger.post(prompt!.id, { turns: 14, cny: 42.37, model: 'flagship-high' });
    expect(store.runs.list('wo_rex_bloat')[0]?.model).toBe('flagship-high');
    expect(store.promptLedger.liveRexUsage('wo_rex_bloat')).toEqual({ turns: 14, cny: 42.37 });
  } finally {
    store.close();
  }

  const snap = buildCostRetroSnapshot({ homeDir: ctx.homeDir, dbPath, nowMs });
  expect(snap.summary.byModel.map(m => m.model)).toEqual(['flagship-high']);
  expect(snap.orders[0]?.rounds[0]).toMatchObject({ phase: 'rex', model: 'flagship-high', tier: 'takeover', turns: 14, costCny: 42.37 });
  expect(snap.orders[0]?.clues).toContain('rex_context_bloat');
});

test('Pi round-tier attribution strips only the first provider segment when unambiguous and preserves non-Pi exact matching', () => {
  using ctx = project();
  const dbPath = path.join(ctx.homeDir, 'daemon.db');
  const prevCfgEnv = process.env.SHIPBOX_DAEMON_CONFIG_PATH;
  delete process.env.SHIPBOX_DAEMON_CONFIG_PATH;
  try {
    const configPath = resolveDaemonConfigPath(ctx.homeDir);
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      dispatch: {
        runner: 'agy-acp',
        runnerProfiles: {
          'agy-acp': {
            economyWorkerModel: 'gemini-helium-high',
            heavyWorkerModel: 'gemini-4-neon-high',
            workerModelByTrack: { A: 'gemini-4-neon-medium', B: 'gemini-4-neon-medium', C: 'gemini-4-neon-medium' },
          },
          pi: {
            economyWorkerModel: 'railway/auto/deepseek-v4.1-flash-1214',
            heavyWorkerModel: 'railway/codex/gpt-6.3-astra',
            workerModelByTrack: { A: 'railway/codex/gpt-6.2-sol', B: 'railway/codex/gpt-6.2-sol', C: 'railway/auto/deepseek-v4.1-flash-1214' },
          },
        },
      },
      perApp: {
        'pi-app': {
          dispatch: { runner: 'pi' },
        },
        'ambig-app': {
          dispatch: {
            runner: 'pi',
            runnerProfiles: {
              pi: {
                economyWorkerModel: 'magpie/codex/gpt-6.2-sol',
                workerModelByTrack: { A: 'railway/codex/gpt-6.2-sol', B: 'magpie/codex/gpt-6.2-sol', C: '' },
              },
            },
          },
        },
      },
    }));

    const store = new DaemonStore(dbPath);
    const createdAt = new Date(nowMs - 30 * 60_000).toISOString();
    const startMs = nowMs - 20 * 60_000;
    try {
      // 1. Pi order whose prompt.model stripped "railway/" while run.model holds the full model.
      store.upsertWorkOrder({
        id: 'wo_pi_std', appId: 'pi-app', title: 'Pi standard run', status: 'shipped', track: 'A',
        workerRunner: 'pi', workerTier: 'standard', workerModel: 'railway/codex/gpt-6.2-sol',
        activeRunId: 'run_pi_std', createdAt, updatedAt: createdAt,
      });
      store.runs.save({
        runId: 'run_pi_std', workOrderId: 'wo_pi_std', epoch: 1, ownerKind: 'sidecar', ownerRef: null,
        trigger: 'initial', status: 'shipped', model: 'railway/codex/gpt-6.2-sol', accountSlot: null,
        acpSessionId: 'sess-pi-std', costCny: null, error: null,
        startedAt: createdAt, endedAt: new Date(nowMs - 5 * 60_000).toISOString(),
      });
      const p1 = store.promptLedger.start('wo_pi_std', 'sess-pi-std', 'worker', startMs, 'run_pi_std');
      store.promptLedger.post(p1, { turns: 50, cny: 18.0536, model: 'codex/gpt-6.2-sol' }, { end: startMs + 60_000, estimate: null });
      const p1r = store.promptLedger.start('wo_pi_std', 'sess-pi-std', 'repair', startMs + 70_000, 'run_pi_std');
      store.promptLedger.post(p1r, { turns: 5, cny: 2.1003, model: 'codex/gpt-6.2-sol' }, { end: startMs + 120_000, estimate: null });

      // 2. Pi order with no run.model, resolved unambiguously via app policy.
      store.upsertWorkOrder({
        id: 'wo_pi_eco', appId: 'pi-app', title: 'Pi economy policy match', status: 'shipped', track: 'B',
        workerRunner: 'pi', workerTier: 'economy', workerModel: null, createdAt, updatedAt: createdAt,
      });
      const p2 = store.promptLedger.start('wo_pi_eco', 'sess-pi-eco', 'worker', startMs);
      store.promptLedger.post(p2, { turns: 12, cny: 1.5, model: 'auto/deepseek-v4.1-flash-1214' }, { end: startMs + 60_000, estimate: null });

      // 3. Pi order with ambiguous providers in policy and no matching run.model -> stays unknown.
      store.upsertWorkOrder({
        id: 'wo_pi_ambig', appId: 'ambig-app', title: 'Pi ambiguous provider', status: 'shipped', track: 'A',
        workerRunner: 'pi', workerTier: 'standard', workerModel: null, createdAt, updatedAt: createdAt,
      });
      const p3 = store.promptLedger.start('wo_pi_ambig', 'sess-pi-ambig', 'worker', startMs);
      store.promptLedger.post(p3, { turns: 10, cny: 4.2, model: 'codex/gpt-6.2-sol' }, { end: startMs + 60_000, estimate: null });

      // 4. Pi order whose prompt.model does not match run.model -> never overwrite prompt.model.
      store.upsertWorkOrder({
        id: 'wo_pi_mismatch', appId: 'pi-app', title: 'Pi mismatched prompt model', status: 'shipped', track: 'A',
        workerRunner: 'pi', workerTier: 'standard', workerModel: 'railway/codex/gpt-6.2-sol',
        activeRunId: 'run_pi_mm', createdAt, updatedAt: createdAt,
      });
      store.runs.save({
        runId: 'run_pi_mm', workOrderId: 'wo_pi_mismatch', epoch: 1, ownerKind: 'sidecar', ownerRef: null,
        trigger: 'initial', status: 'shipped', model: 'railway/codex/gpt-6.2-sol', accountSlot: null,
        acpSessionId: 'sess-pi-mm', costCny: null, error: null,
        startedAt: createdAt, endedAt: new Date(nowMs - 5 * 60_000).toISOString(),
      });
      const p4 = store.promptLedger.start('wo_pi_mismatch', 'sess-pi-mm', 'worker', startMs, 'run_pi_mm');
      store.promptLedger.post(p4, { turns: 8, cny: 3.1, model: 'other/custom-model' }, { end: startMs + 60_000, estimate: null });

      // 5. Non-Pi order must NOT strip provider prefix and must keep exact matching intact.
      store.upsertWorkOrder({
        id: 'wo_non_pi', appId: 'agy-app', title: 'Non-Pi runner exact match only', status: 'shipped', track: 'A',
        workerRunner: 'agy-acp', workerTier: 'standard', workerModel: 'gemini-4-neon-medium',
        activeRunId: 'run_non_pi_1', createdAt, updatedAt: createdAt,
      });
      store.runs.save({
        runId: 'run_non_pi_1', workOrderId: 'wo_non_pi', epoch: 1, ownerKind: 'acp', ownerRef: null,
        trigger: 'initial', status: 'shipped', model: 'railway/codex/gpt-6.2-sol', accountSlot: 1,
        acpSessionId: 'sess-non-pi', costCny: null, error: null,
        startedAt: createdAt, endedAt: new Date(nowMs - 5 * 60_000).toISOString(),
      });
      const p5a = store.promptLedger.start('wo_non_pi', 'sess-non-pi', 'worker', startMs, 'run_non_pi_1');
      store.promptLedger.post(p5a, { turns: 6, cny: 2.0, model: 'codex/gpt-6.2-sol' }, { end: startMs + 30_000, estimate: null });
      store.upsertWorkOrder({ ...store.getWorkOrder('wo_non_pi')!, activeRunId: 'run_non_pi_2' });
      store.runs.save({
        runId: 'run_non_pi_2', workOrderId: 'wo_non_pi', epoch: 2, ownerKind: 'acp', ownerRef: null,
        trigger: 'rework', status: 'shipped', model: 'gemini-4-neon-medium', accountSlot: 1,
        acpSessionId: 'sess-non-pi-2', costCny: null, error: null,
        startedAt: createdAt, endedAt: new Date(nowMs - 2 * 60_000).toISOString(),
      });
      const p5b = store.promptLedger.start('wo_non_pi', 'sess-non-pi-2', 'worker', startMs + 40_000, 'run_non_pi_2');
      store.promptLedger.post(p5b, { turns: 9, cny: 5.0, model: 'gemini-4-neon-medium' }, { end: startMs + 80_000, estimate: null });
    } finally {
      store.close();
    }

    const snap = buildCostRetroSnapshot({ since: '24h', homeDir: ctx.homeDir, dbPath, nowMs });
    expect(snap.summary.totalWorkerCny).toBe(35.9539);

    const piStd = snap.orders.find(o => o.id === 'wo_pi_std')!;
    expect(piStd.rounds.map(r => [r.phase, r.model, r.tier])).toEqual([
      ['worker', 'railway/codex/gpt-6.2-sol', 'standard'],
      ['repair', 'railway/codex/gpt-6.2-sol', 'standard'],
    ]);

    const piEco = snap.orders.find(o => o.id === 'wo_pi_eco')!;
    expect(piEco.rounds[0]).toMatchObject({ model: 'railway/auto/deepseek-v4.1-flash-1214', tier: 'economy' });

    const piAmbig = snap.orders.find(o => o.id === 'wo_pi_ambig')!;
    expect(piAmbig.rounds[0]).toMatchObject({ model: 'codex/gpt-6.2-sol', tier: 'unknown' });

    const piMismatch = snap.orders.find(o => o.id === 'wo_pi_mismatch')!;
    expect(piMismatch.rounds[0]).toMatchObject({ model: 'other/custom-model', tier: 'unknown' });

    const nonPi = snap.orders.find(o => o.id === 'wo_non_pi')!;
    expect(nonPi.rounds.map(r => [r.model, r.tier])).toEqual([
      ['codex/gpt-6.2-sol', 'unknown'],
      ['gemini-4-neon-medium', 'standard'],
    ]);

    expect(snap.summary.byTier).toEqual([
      { tier: 'standard', orders: 2, totalCny: 25.1539, avgCny: 12.58 },
      { tier: 'unknown', orders: 3, totalCny: 9.3, avgCny: 3.1 },
      { tier: 'economy', orders: 1, totalCny: 1.5, avgCny: 1.5 },
    ]);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.SHIPBOX_DAEMON_CONFIG_PATH;
    else process.env.SHIPBOX_DAEMON_CONFIG_PATH = prevCfgEnv;
  }
});

test('cost retro splits non-worker spend by event timestamp, isolates failed checks, and ignores out-of-window events', () => {
  using ctx = project();
  const dbPath = path.join(ctx.homeDir, 'daemon.db');
  const store = new DaemonStore(dbPath);
  const preIso = new Date(nowMs - 48 * 3_600_000).toISOString();
  const inIso1 = new Date(nowMs - 6 * 3_600_000).toISOString();
  const inIso2 = new Date(nowMs - 4 * 3_600_000).toISOString();
  const inIso3 = new Date(nowMs - 2 * 3_600_000).toISOString();
  const postIso = new Date(nowMs + 3_600_000).toISOString();

  let d1Id = 0;
  let dLegacyId = 0;
  try {
    // 1. Pre-window order updated after window, with one pre-window triage, one in-window discussion (+ matching row), and one post-window check.
    store.upsertWorkOrder({
      id: 'wo_cross_window', appId: 'demo', title: 'Cross-window order', status: 'needs_human', track: 'B',
      triageCostCny: 4.5, createdAt: preIso, updatedAt: postIso,
    });
    store.recordWorkOrderEvent({
      workOrderId: 'wo_cross_window', kind: 'triage_completed', fromStatus: null, toStatus: 'needs_human',
      model: 'm', accountSlot: 1, costCny: 1.5, acpSessionId: null, summary: 'pre-window triage', error: null, createdAt: preIso,
    });
    const d1 = store.discussions.ask({ workOrderId: 'wo_cross_window', question: 'Why?' });
    d1Id = d1.id;
    store.discussions.answer(d1.id, { answer: 'Because.', model: 'm', accountSlot: 1, costCny: 0.85, headSha: 'abc' });
    store.recordWorkOrderEvent({
      workOrderId: 'wo_cross_window', kind: 'discussion_completed', fromStatus: 'needs_human', toStatus: 'needs_human',
      model: 'm', accountSlot: 1, costCny: 0.85, acpSessionId: null, summary: '问 AI 完成', error: null, createdAt: inIso2,
    });
    store.recordWorkOrderEvent({
      workOrderId: 'wo_cross_window', kind: 'check_completed', fromStatus: 'needs_human', toStatus: 'needs_human',
      model: 'm', accountSlot: 1, costCny: 1.2, acpSessionId: null, summary: '[核查] 属实', error: null, createdAt: postIso,
    });

    // 2. Wholly in-window order with triage, intakeCheck, failed intake check (not in triageCostCny), and an un-evented residual.
    store.upsertWorkOrder({
      id: 'wo_in_window_check', appId: 'demo', title: 'Intake check & failed check', status: 'queued', track: 'B',
      triageCostCny: 3.25, createdAt: inIso1, updatedAt: inIso3,
    });
    store.recordWorkOrderEvent({
      workOrderId: 'wo_in_window_check', kind: 'triage_completed', fromStatus: null, toStatus: 'needs_human',
      model: 'm', accountSlot: 1, costCny: 0.75, acpSessionId: null, summary: 'triage', error: null, createdAt: inIso1,
    });
    store.recordWorkOrderEvent({
      workOrderId: 'wo_in_window_check', kind: 'check_completed', fromStatus: 'needs_human', toStatus: 'queued',
      model: 'm', accountSlot: 1, costCny: 2.1, acpSessionId: null, summary: '[核查] 属实', error: null, createdAt: inIso2,
    });
    store.recordWorkOrderEvent({
      workOrderId: 'wo_in_window_check', kind: 'check_failed', fromStatus: 'needs_human', toStatus: 'needs_human',
      model: 'm', accountSlot: 1, costCny: 1.9, acpSessionId: null, summary: null, error: '核查期间工单或对话有更新，结论作废', createdAt: inIso3,
    });
    store.recordWorkOrderEvent({
      workOrderId: 'wo_in_window_check', kind: 'check_cancelled', fromStatus: 'needs_human', toStatus: 'needs_human',
      model: 'm', accountSlot: 1, costCny: 0.45, acpSessionId: null, summary: '核查期间工单或对话有更新，结论作废', error: null, createdAt: inIso3,
    });

    // 3. Wholly in-window order with releaseReview check_completed, failed releaseReview check_failed (which IS in triageCostCny), and discussion_failed.
    store.upsertWorkOrder({
      id: 'wo_release_and_disc', appId: 'demo', title: 'Release review and failed discussion', status: 'shipped', track: 'B',
      triageCostCny: 3.35, createdAt: inIso1, updatedAt: inIso3,
    });
    store.recordWorkOrderEvent({
      workOrderId: 'wo_release_and_disc', runId: 'run-rel-1', kind: 'check_completed', fromStatus: 'ready_review', toStatus: 'ready_review',
      model: 'm', accountSlot: 1, costCny: 2.4, acpSessionId: null, summary: 'live=abcdef123456\nsrc/app.ts:1', error: null, createdAt: inIso2,
    });
    store.recordWorkOrderEvent({
      workOrderId: 'wo_release_and_disc', runId: 'run-rel-2', kind: 'check_failed', fromStatus: 'ready_review', toStatus: 'ready_review',
      model: 'm', accountSlot: 1, costCny: 0.6, acpSessionId: null, summary: 'live=fedcba654321', error: '未能确认原需求仍然生效', createdAt: inIso2,
    });
    store.recordWorkOrderEvent({
      workOrderId: 'wo_release_and_disc', kind: 'discussion_failed', fromStatus: 'ready_review', toStatus: 'ready_review',
      model: 'm', accountSlot: 1, costCny: 0.35, acpSessionId: null, summary: '问 AI 失败', error: 'empty reply', createdAt: inIso3,
    });

    // 4. Legacy order with a work_order_discussions cost row and no discussion_completed event.
    store.upsertWorkOrder({
      id: 'wo_legacy_disc', appId: 'demo', title: 'Legacy discussion without event', status: 'needs_human', track: 'B',
      triageCostCny: 0.5, createdAt: inIso1, updatedAt: inIso2,
    });
    const dLegacy = store.discussions.ask({ workOrderId: 'wo_legacy_disc', question: 'Legacy?' });
    dLegacyId = dLegacy.id;
    store.discussions.answer(dLegacy.id, { answer: 'Yes.', model: 'm', accountSlot: 1, costCny: 0.5, headSha: 'abc' });
  } finally {
    store.close();
  }
  const rawDb = new Database(dbPath);
  try {
    rawDb.run('UPDATE work_order_discussions SET created_at = ? WHERE id = ?', [inIso1, d1Id]);
    rawDb.run('UPDATE work_order_discussions SET created_at = ? WHERE id = ?', [inIso2, dLegacyId]);
  } finally {
    rawDb.close();
  }

  const snap = buildCostRetroSnapshot({ since: '24h', homeDir: ctx.homeDir, dbPath, nowMs });
  expect(snap.summary.nonWorkerByPhase).toEqual({
    triage: 0.75,
    intakeCheck: 2.1,
    releaseReview: 2.4,
    discussion: 1.7,
    failedCheck: 2.95,
    unclassified: 0.4,
  });
  expect(snap.summary.totalTriageCny).toBe(10.3);
  expect(snap.orders.find(o => o.id === 'wo_cross_window')?.triageCostCny).toBe(0.85);
  expect(snap.orders.find(o => o.id === 'wo_in_window_check')?.triageCostCny).toBe(5.6);
  expect(snap.orders.find(o => o.id === 'wo_release_and_disc')?.triageCostCny).toBe(3.35);
  expect(snap.orders.find(o => o.id === 'wo_legacy_disc')?.triageCostCny).toBe(0.5);
});
