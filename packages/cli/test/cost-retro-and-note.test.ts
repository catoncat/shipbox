import { expect, test } from 'bun:test';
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
