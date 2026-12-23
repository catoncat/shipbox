import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSplitSuites } from './verify-split';

type FcModule = typeof import('fast-check');

function parseArgs(argv: string[]) {
  let repo = path.resolve(import.meta.dir, '../../..');
  let runs = 250;
  let seed = 20261219;
  let only: Set<string> | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--repo' && argv[i + 1]) repo = path.resolve(argv[++i]!);
    else if (arg === '--runs' && argv[i + 1]) runs = Math.max(10, Math.trunc(Number(argv[++i])));
    else if (arg === '--seed' && argv[i + 1]) seed = Math.trunc(Number(argv[++i]));
    else if (arg === '--only' && argv[i + 1]) only = new Set(argv[++i]!.split(',').map(s => s.trim()).filter(Boolean));
  }
  return { repo, runs, seed, only };
}

async function loadFastCheck(): Promise<FcModule> {
  if (process.env.FAST_CHECK_PATH && existsSync(process.env.FAST_CHECK_PATH)) {
    const mod = await import(process.env.FAST_CHECK_PATH);
    return (mod.default ?? mod) as FcModule;
  }
  const cacheDir = path.join(os.tmpdir(), 'shipbox-fc-3.23.2');
  const entry = path.join(cacheDir, 'node_modules/fast-check/lib/fast-check.js');
  if (!existsSync(entry)) {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(path.join(cacheDir, 'package.json'), '{"name":"shipbox-fc-cache","private":true}\n');
    const res = spawnSync('bun', ['add', '--exact', 'fast-check@3.23.2'], { cwd: cacheDir, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`Failed to install fast-check@3.23.2 in ${cacheDir}: ${res.stderr}`);
  }
  const mod = await import(entry);
  return (mod.default ?? mod) as FcModule;
}

function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const args = parseArgs(process.argv.slice(2));
const fc = await loadFastCheck();
const daemonSrc = (f: string) => path.join(args.repo, 'packages/daemon/src', f);
const daemonTest = (f: string) => path.join(args.repo, 'packages/daemon/test', f);

const [
  { createDefaultGlobalConfig }, { DaemonStore }, { DaemonReconciler }, { AcpWorkerManager },
  { createAcpTriagePlugin }, { WorkerSlots }, { attachWorkOrderRex, splitWorkOrderAction, triggerWorkOrderAcpWorker },
  { normalizeScopePath, parseSplitProposal, proposeSplit, SplitError },
  { applyReportedStatus, canCloudStatusOverwriteLocal, readWorkOrderCycleHistory },
  { claimWorkOrderExecution, ExecutionOwnershipError, isTerminalWorkOrderStatus, transitionWorkOrder },
  { sanitizeWorktreeBranch }, { mockAcp }, { initGitRepo, makeEvent, silentLogger },
] = await Promise.all([
  import(path.join(args.repo, 'packages/core/src/index.ts')),
  import(daemonSrc('store.ts')), import(daemonSrc('reconciler.ts')), import(daemonSrc('plugin-acp-worker.ts')),
  import(daemonSrc('plugin-acp-triage.ts')), import(daemonSrc('worker-slots.ts')), import(daemonSrc('work-order-actions.ts')),
  import(daemonSrc('work-order-split.ts')), import(daemonSrc('work-order-state.ts')), import(daemonSrc('work-order-transitions.ts')),
  import(daemonSrc('worktree.ts')), import(daemonTest('mock-acp.ts')), import(daemonTest('worker-fixture.ts')),
]);

type Status = import('../../../../packages/daemon/src/types').WorkOrderStatus;
type Resolution = import('../../../../packages/daemon/src/types').ResolutionKind;
type Owner = import('../../../../packages/daemon/src/types').RunOwnerKind;
type WorkOrderRecord = import('../../../../packages/daemon/src/types').WorkOrderRecord;

const STATUSES: Status[] = ['queued', 'triaging', 'in_progress', 'verifying', 'coordinating', 'needs_info', 'needs_human', 'ready_review', 'collected', 'shipped', 'dropped'];
const RESOLUTIONS: Resolution[] = ['deployed', 'merged_only', 'answered_no_code', 'cloud_resolved', 'manual_closed'];
const OWNERS: Owner[] = ['acp', 'sidecar', 'rex', 'manual'];
const fbId = () => `fb_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;

function assertOrderInvariants(store: InstanceType<typeof DaemonStore>, id: string, prevEpoch: Map<string, number>) {
  const wo = store.getWorkOrder(id);
  if (!wo) return;
  const prev = prevEpoch.get(id) ?? 0;
  check(wo.executionEpoch >= prev, `${id} executionEpoch regressed ${prev} -> ${wo.executionEpoch}`);
  prevEpoch.set(id, wo.executionEpoch);
  const runs = store.runs.list(id);
  const openRuns = runs.filter(r => r.endedAt === null);
  if (wo.activeRunId !== null) {
    const run = store.runs.get(wo.activeRunId);
    check(run !== null && run.workOrderId === id && run.epoch === wo.executionEpoch && run.endedAt === null, `${id} activeRunId ownership broken`);
    check(openRuns.length === 1, `${id} has ${openRuns.length} open runs`);
    check(!isTerminalWorkOrderStatus(wo.status) && wo.status !== 'coordinating', `${id} illegal active status ${wo.status}`);
  } else {
    check(openRuns.length === 0, `${id} has ${openRuns.length} dangling open runs`);
  }
  if (wo.status === 'shipped') {
    check(wo.resolutionKind !== null && RESOLUTIONS.includes(wo.resolutionKind) && !wo.manualControl, `${id} invalid shipped state`);
  } else {
    check(wo.resolutionKind === null, `${id} non-shipped status ${wo.status} kept resolutionKind=${wo.resolutionKind}`);
    if (wo.status === 'dropped') check(!wo.manualControl, `${id} dropped kept manualControl`);
  }
  if (runs.length > 0 && wo.workerCostCny !== null) {
    const sum = Math.round(runs.reduce((a, r) => a + (r.costCny ?? 0), 0) * 10_000) / 10_000;
    check(Math.abs(wo.workerCostCny - sum) <= 0.001, `${id} workerCostCny=${wo.workerCostCny} != run sum=${sum}`);
  }
  if (wo.parentId) {
    check(wo.primaryThreadId === null && wo.threadIds.length === 0 && store.listOutbox({ workOrderId: id }).length === 0, `${id} child leaked thread or outbox`);
  }
}

const splitSuites = buildSplitSuites({
  fc, runs: args.runs, seed: args.seed, createDefaultGlobalConfig, DaemonStore, DaemonReconciler,
  AcpWorkerManager, createAcpTriagePlugin, attachWorkOrderRex, splitWorkOrderAction, triggerWorkOrderAcpWorker,
  parseSplitProposal, proposeSplit, SplitError, isTerminalWorkOrderStatus, transitionWorkOrder,
  mockAcp, initGitRepo, makeEvent, silentLogger,
});

const suites: Array<{ name: string; run: () => Promise<void> | void }> = [
  {
    name: 'single-order-ownership-and-ledger',
    run: async () => {
      const stepArb = fc.oneof(
        fc.record({ op: fc.constant('claim' as const), ownerKind: fc.constantFrom(...OWNERS), status: fc.option(fc.constantFrom(...STATUSES), { nil: undefined }), manualControl: fc.option(fc.boolean(), { nil: undefined }), stale: fc.boolean() }),
        fc.record({
          op: fc.constant('transition' as const), status: fc.constantFrom(...STATUSES),
          resolutionKind: fc.option(fc.constantFrom(...RESOLUTIONS), { nil: undefined }),
          reopen: fc.boolean(), correctClosure: fc.boolean(), cancelled: fc.boolean(),
          eventKind: fc.option(fc.constantFrom('run_failed' as const, 'ship_failed' as const, 'rex_attached' as const), { nil: undefined }),
          manualControl: fc.option(fc.boolean(), { nil: undefined }),
          costDelta: fc.option(fc.integer({ min: 0, max: 400 }).map(n => n / 100), { nil: undefined }),
          stale: fc.boolean(),
        }),
        fc.record({ op: fc.constant('deliver' as const), sameTs: fc.boolean() }),
        fc.record({ op: fc.constant('reported' as const), status: fc.constantFrom('shipped' as const, 'dropped' as const, 'needs_info' as const), source: fc.constantFrom('manual_closed' as const, 'cloud_resolved' as const) }),
        fc.record({ op: fc.constant('cloudReconcile' as const), cloudStatus: fc.constantFrom('open' as const, 'needs_info' as const, 'resolved' as const, 'wontfix' as const), cloudKind: fc.constantFrom('feedback' as const, 'requirement' as const), pendingOutbox: fc.boolean() }),
      );
      await fc.assert(fc.asyncProperty(fc.array(stepArb, { minLength: 2, maxLength: 25 }), async steps => {
        const store = new DaemonStore(':memory:');
        const tid = fbId();
        const id = `wo_${tid}`;
        const prevEpoch = new Map<string, number>();
        const retiredEpochs: number[] = [];
        let curDeliveries = new Set<string>();
        const priorShas = new Set<string>();
        let shaSeq = 0;
        const fixedTs = '2026-12-19T00:00:00.000Z';
        try {
          transitionWorkOrder(store, { id, appId: 'demo', title: 'Order', track: 'A', status: 'queued', primaryThreadId: tid, threadIds: [tid], createdAt: fixedTs, updatedAt: fixedTs });
          assertOrderInvariants(store, id, prevEpoch);
          for (const step of steps) {
            const cur = store.getWorkOrder(id)!;
            const before = JSON.stringify(cur);
            if (step.op === 'claim') {
              const expectedEpoch = step.stale && retiredEpochs.length ? retiredEpochs[0]! : cur.executionEpoch;
              try {
                claimWorkOrderExecution(store, id, { ownerKind: step.ownerKind, trigger: 'manual', expectedEpoch, status: step.status, manualControl: step.manualControl, sessionRef: step.ownerKind === 'rex' ? 'block:1' : undefined });
                check(expectedEpoch === cur.executionEpoch, 'stale claim succeeded');
                retiredEpochs.push(cur.executionEpoch);
              } catch (err) {
                if (expectedEpoch !== cur.executionEpoch) {
                  check(err instanceof ExecutionOwnershipError && JSON.stringify(store.getWorkOrder(id)) === before, 'stale claim mutated state');
                }
              }
            } else if (step.op === 'transition') {
              const expectedEpoch = step.stale && retiredEpochs.length ? retiredEpochs[0]! : cur.activeRunId ? cur.executionEpoch : undefined;
              const runCostCny = cur.activeRunId && step.costDelta !== undefined ? (store.runs.get(cur.activeRunId)?.costCny ?? 0) + step.costDelta : undefined;
              try {
                const wasTerminal = isTerminalWorkOrderStatus(cur.status);
                const saved = transitionWorkOrder(store, { id, appId: 'demo', title: cur.title, track: cur.track, status: step.status, resolutionKind: step.resolutionKind, manualControl: step.manualControl, runCostCny, updatedAt: fixedTs }, { expectedEpoch, reopen: step.reopen, correctClosure: step.correctClosure, cancelled: step.cancelled, eventKind: step.eventKind });
                check(expectedEpoch === undefined || expectedEpoch === cur.executionEpoch, 'stale transition succeeded');
                if (saved.executionEpoch !== cur.executionEpoch) retiredEpochs.push(cur.executionEpoch);
                if (wasTerminal && step.reopen && !isTerminalWorkOrderStatus(saved.status)) {
                  for (const d of store.deliveries.list(id)) if (d.candidateSha && (d.merged || d.status === 'succeeded')) priorShas.add(d.candidateSha);
                  curDeliveries = new Set();
                }
              } catch (err) {
                if (expectedEpoch !== undefined && expectedEpoch !== cur.executionEpoch) {
                  check(err instanceof ExecutionOwnershipError && JSON.stringify(store.getWorkOrder(id)) === before, 'stale transition mutated state');
                }
              }
            } else if (step.op === 'deliver') {
              if (!isTerminalWorkOrderStatus(cur.status)) {
                const owner = cur.activeRunId ? cur : claimWorkOrderExecution(store, id, { ownerKind: 'acp', trigger: 'initial', expectedEpoch: cur.executionEpoch, status: 'in_progress' });
                if (owner.executionEpoch !== cur.executionEpoch) retiredEpochs.push(cur.executionEpoch);
                const deliveryId = randomUUID();
                const stamp = step.sameTs ? fixedTs : new Date().toISOString();
                store.deliveries.save({ deliveryId, workOrderId: id, runId: owner.activeRunId!, candidateSha: `sha_${++shaSeq}`, baseRef: 'main', requiredChecks: [], proofCommitSha: null, proofOutcome: null, merged: true, pushed: false, deployed: false, deployCommand: null, receipt: null, status: 'succeeded', error: null, startedAt: stamp, endedAt: stamp });
                curDeliveries.add(deliveryId);
              }
            } else if (step.op === 'reported') {
              try {
                const after = applyReportedStatus(store, cur, step.status, step.source, 'note');
                if (cur.status === step.status) check(after.executionEpoch === cur.executionEpoch && after.resolutionKind === cur.resolutionKind, 'same-status report mutated order');
                else if (after.executionEpoch !== cur.executionEpoch) retiredEpochs.push(cur.executionEpoch);
              } catch {}
            } else {
              if (step.pendingOutbox && !isTerminalWorkOrderStatus(cur.status)) {
                store.enqueueOutbox({ workOrderId: id, threadId: tid, action: 'update_status', payload: { status: 'in_progress' } });
              }
              const item = { id: tid, appId: 'demo', status: step.cloudStatus, kind: step.cloudKind };
              const reconciler = new DaemonReconciler({
                store, inbox: null, homeDir: '/tmp/shipbox-verify-none', appId: 'demo', isWorkerActive: () => Boolean(cur.activeRunId),
                listCloudFeedback: async f => ((f?.kind === 'requirement' && step.cloudKind === 'requirement') || f?.status === step.cloudStatus) ? [item] : [],
              });
              const pre = store.getWorkOrder(id)!;
              const hadPending = store.listOutbox({ status: 'pending', workOrderId: id }).some(r => r.payload.status);
              await reconciler.reconcileCloudClosedStatus();
              const post = store.getWorkOrder(id)!;
              if (hadPending && !isTerminalWorkOrderStatus(pre.status)) check(post.status === pre.status && post.kind === pre.kind, 'cloud reconcile bypassed pending outbox');
              if (post.status !== pre.status && !isTerminalWorkOrderStatus(post.status)) {
                check(canCloudStatusOverwriteLocal(pre.status, post.status, pre.kind), `cloud reconcile violated canCloudStatusOverwriteLocal(${pre.status} -> ${post.status})`);
              }
              if (post.executionEpoch !== pre.executionEpoch) retiredEpochs.push(pre.executionEpoch);
              const second = await reconciler.reconcileCloudClosedStatus();
              check(second === 0, 'reconcileCloudClosedStatus was not idempotent');
            }
            assertOrderInvariants(store, id, prevEpoch);
            const history = readWorkOrderCycleHistory(store, id);
            check(history.currentCycleDeliveries.every(d => curDeliveries.has(d.deliveryId)), 'prior-cycle delivery leaked into currentCycleDeliveries');
            for (const sha of priorShas) check(history.priorShippedShas.has(sha), `prior shipped SHA ${sha} missing from priorShippedShas`);
          }
        } finally {
          store.close();
        }
      }), { numRuns: args.runs, seed: args.seed });
    },
  },
  {
    name: 'worker-slots-and-manager-caps',
    run: async () => {
      const apps = ['alpha', 'beta', 'gamma'] as const;
      const cmdArb = fc.oneof(
        fc.record({ op: fc.constant('acquire' as const), appId: fc.constantFrom(...apps) }),
        fc.record({ op: fc.constant('release' as const), idx: fc.integer({ min: 0, max: 10 }) }),
        fc.record({ op: fc.constant('abort' as const), idx: fc.integer({ min: 0, max: 10 }) }),
        fc.record({ op: fc.constant('configure' as const), total: fc.integer({ min: 1, max: 5 }), alpha: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }), beta: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }) }),
      );
      await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 3 }), fc.array(cmdArb, { minLength: 2, maxLength: 30 }), async (initTotal, steps) => {
        const store = new DaemonStore(':memory:');
        try {
          const slots = new WorkerSlots(initTotal);
          let curTotal = initTotal;
          let curLimits = new Map<string, number>();
          let seq = 0;
          type Entry = { wo: WorkOrderRecord; controller: AbortController; state: 'waiting' | 'granted' | 'done'; promise: Promise<void> | null };
          const entries: Entry[] = [];
          const verifyCaps = (prev: Set<Entry>, ctx: string) => {
            const granted = entries.filter(e => e.state === 'granted');
            const newly = granted.filter(e => !prev.has(e));
            if (newly.length) {
              check(granted.length <= curTotal, `${ctx} exceeded global cap ${granted.length} > ${curTotal}`);
              for (const n of newly) {
                const cap = curLimits.get(n.wo.appId);
                if (cap !== undefined) check(granted.filter(e => e.wo.appId === n.wo.appId).length <= cap, `${ctx} exceeded per-app cap for ${n.wo.appId}`);
              }
            } else {
              check(granted.length <= prev.size, `${ctx} grew granted count without grant`);
            }
          };
          for (const step of steps) {
            const prev = new Set(entries.filter(e => e.state === 'granted'));
            if (step.op === 'acquire') {
              const id = `wo_${fbId()}_${++seq}`;
              transitionWorkOrder(store, { id, appId: step.appId, title: id, track: 'A', status: 'queued' });
              const wo = claimWorkOrderExecution(store, id, { ownerKind: 'acp', trigger: 'initial', expectedEpoch: 0, status: 'queued' });
              const controller = new AbortController();
              const e: Entry = { wo, controller, state: 'waiting', promise: null };
              entries.push(e);
              const r = slots.acquire(wo, store, controller.signal);
              if (r === null) e.state = 'granted';
              else e.promise = r.then(() => { if (e.state === 'waiting') e.state = 'granted'; }, () => { if (e.state === 'waiting') e.state = 'done'; });
              verifyCaps(prev, 'acquire');
            } else if (step.op === 'release') {
              const g = entries.filter(e => e.state === 'granted');
              if (!g.length) continue;
              const t = g[step.idx % g.length]!;
              t.state = 'done';
              slots.release(t.wo);
              slots.release(t.wo);
              await Promise.resolve(); await Promise.resolve();
              verifyCaps(prev, 'release');
            } else if (step.op === 'abort') {
              const w = entries.filter(e => e.state === 'waiting');
              if (!w.length) continue;
              const t = w[step.idx % w.length]!;
              t.controller.abort(new Error('cancelled'));
              t.state = 'done';
              await t.promise?.catch(() => {});
              verifyCaps(prev, 'abort');
            } else {
              curTotal = step.total;
              const perApp: Record<string, { dispatch: { maxConcurrentWorkers: number } }> = {};
              const next = new Map<string, number>();
              if (step.alpha !== undefined) { perApp.alpha = { dispatch: { maxConcurrentWorkers: step.alpha } }; next.set('alpha', step.alpha); }
              if (step.beta !== undefined) { perApp.beta = { dispatch: { maxConcurrentWorkers: step.beta } }; next.set('beta', step.beta); }
              curLimits = next;
              slots.configure(step.total, perApp);
              await Promise.resolve(); await Promise.resolve();
              verifyCaps(prev, 'configure');
            }
          }
          for (const e of entries) if (e.state === 'waiting') { e.controller.abort(new Error('drain')); e.state = 'done'; }
          await Promise.allSettled(entries.map(e => e.promise).filter(Boolean));
          for (const e of entries) if (e.state === 'granted') { slots.release(e.wo); e.state = 'done'; }
          const probeId = `wo_${fbId()}_probe`;
          transitionWorkOrder(store, { id: probeId, appId: 'alpha', title: 'probe', track: 'A', status: 'queued' });
          const probe = claimWorkOrderExecution(store, probeId, { ownerKind: 'acp', trigger: 'initial', expectedEpoch: 0, status: 'queued' });
          check(slots.acquire(probe, store, new AbortController().signal) === null, 'slot leaked after drain');
          slots.release(probe);
        } finally {
          store.close();
        }
      }), { numRuns: args.runs, seed: args.seed });

      const homeDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-verify-mgr-'));
      const repoRoot = path.join(homeDir, 'repo');
      initGitRepo(repoRoot);
      const store = new DaemonStore(':memory:');
      const gate = Promise.withResolvers<void>();
      const spawned: string[] = [];
      const fake = mockAcp(async ({ cwd }) => {
        const id = path.basename(cwd);
        spawned.push(id);
        if (id === 'w1') await gate.promise;
        return { text: 'Done.' };
      });
      const mgr = new AcpWorkerManager({ homeDir, store, logger: silentLogger, maxConcurrentWorkers: 1, spawnImpl: fake.spawnImpl, agyBin: '/mock/agy' });
      try {
        for (const id of ['w1', 'w2', 'w3']) transitionWorkOrder(store, { id, appId: 'alpha', title: id, track: 'A', status: 'queued' });
        const jobs = ['w1', 'w2', 'w3'].map(id => mgr.runWorkOrder(store.getWorkOrder(id)!, { repoRoot, store, logger: silentLogger, homeDir }));
        await Bun.sleep(15);
        applyReportedStatus(store, store.getWorkOrder('w2')!, 'shipped', 'cloud_resolved');
        gate.resolve();
        await Promise.all(jobs);
        check(spawned.join(',') === 'w1,w3', `expected spawned=w1,w3 after DB revocation of w2, got ${spawned.join(',')}`);
      } finally {
        gate.resolve();
        await mgr.dispose();
        store.close();
        rmSync(homeDir, { recursive: true, force: true });
      }
    },
  },
  ...splitSuites,
  {
    name: 'split-proposal-parser-and-paths',
    run: () => {
      fc.assert(fc.property(fc.anything({ maxDepth: 4 }), raw => {
        let p1;
        try { p1 = parseSplitProposal(raw); }
        catch (e) { check(e instanceof SplitError, `non-SplitError thrown: ${(e as Error)?.message}`); return; }
        const p2 = parseSplitProposal(p1);
        check(p1.planHash === p2.planHash && JSON.stringify(p1.items) === JSON.stringify(p2.items), 'parseSplitProposal round-trip mismatch');
      }), { numRuns: args.runs, seed: args.seed });

      fc.assert(fc.property(fc.string({ maxLength: 60 }), raw => {
        let n1: string;
        try { n1 = normalizeScopePath(raw); }
        catch (e) { check(e instanceof SplitError, `non-SplitError thrown for ${JSON.stringify(raw)}: ${(e as Error)?.message}`); return; }
        check(n1.length > 0 && !n1.startsWith('/') && !n1.includes('\\') && !n1.split('/').includes('..'), `unsafe scope path ${n1}`);
        const n2 = normalizeScopePath(n1);
        check(n1 === n2, `normalizeScopePath not idempotent: ${JSON.stringify(n1)} -> ${JSON.stringify(n2)}`);
      }), { numRuns: Math.max(args.runs, 1500), seed: args.seed });
    },
  },
  {
    name: 'split-store-title-case-dedupe',
    run: () => {
      fc.assert(fc.property(fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{2,16}$/), baseTitle => {
        const upper = baseTitle.trim().toUpperCase();
        const lower = baseTitle.trim().toLowerCase();
        if (upper === lower) return;
        const store = new DaemonStore(':memory:');
        try {
          const t1 = fbId(), t2 = fbId();
          transitionWorkOrder(store, { id: `wo_${t1}`, appId: 'demo', title: upper, track: 'A', status: 'queued', primaryThreadId: t1, threadIds: [t1] });
          transitionWorkOrder(store, { id: `wo_${t2}`, appId: 'demo', title: 'Parent', track: 'A', status: 'needs_human', primaryThreadId: t2, threadIds: [t2] });
          const plan = parseSplitProposal({ items: [
            { localKey: 'c1', action: 'spawn_ticket', title: lower, acceptance: 'a', scopePaths: ['a'], mergeRejectionReason: 'r' },
            { localKey: 'c2', action: 'spawn_ticket', title: `${lower} extra`, acceptance: 'b', scopePaths: ['b'], mergeRejectionReason: 'r' },
          ] });
          let rejected = false;
          try { proposeSplit(store, { workOrderId: `wo_${t2}`, plan }); } catch (e) { rejected = e instanceof SplitError; }
          check(rejected, `proposeSplit accepted case-variant duplicate title "${lower}" against active "${upper}"`);
        } finally {
          store.close();
        }
      }), { numRuns: 50, seed: args.seed });
    },
  },
  {
    name: 'rex-reconciler-reopen-window',
    run: async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-verify-rex-'));
      const repoRoot = path.join(dir, 'repo');
      const homeDir = path.join(dir, 'home');
      mkdirSync(repoRoot, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      const env = { ...process.env, HOME: homeDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
      const git = (...cmd: string[]) => execFileSync('git', cmd, { cwd: repoRoot, env, encoding: 'utf8' }).trim();
      git('init', '-b', 'main');
      git('config', 'user.email', 't@e.com');
      git('config', 'user.name', 'T');
      writeFileSync(path.join(repoRoot, 'f.txt'), 'v1\n');
      git('add', '.');
      git('commit', '-m', 'init');
      const tid = fbId();
      const id = `wo_${tid}`;
      const branch = sanitizeWorktreeBranch(id);
      git('checkout', '-b', branch);
      writeFileSync(path.join(repoRoot, 'f.txt'), 'v2\n');
      git('add', '.');
      git('commit', '-m', 'work');
      git('checkout', 'main');
      git('merge', '--no-ff', branch, '-m', `merge ${branch}`);
      const commitSec = Number(git('show', '-s', '--format=%ct', 'HEAD'));

      try {
        await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 2500 }), async deltaMs => {
          const store = new DaemonStore(':memory:');
          try {
            const closeIso = new Date((commitSec - 5) * 1000).toISOString();
            const reopenIso = new Date(commitSec * 1000 + deltaMs).toISOString();
            transitionWorkOrder(store, { id, appId: 'demo', title: 'Rex', track: 'A', status: 'shipped', resolutionKind: 'manual_closed', primaryThreadId: tid, threadIds: [tid], createdAt: closeIso, updatedAt: closeIso });
            transitionWorkOrder(store, { id, appId: 'demo', title: 'Rex', track: 'A', status: 'queued', updatedAt: reopenIso }, { reopen: true });
            claimWorkOrderExecution(store, id, { ownerKind: 'rex', trigger: 'rework', expectedEpoch: store.getWorkOrder(id)!.executionEpoch, status: 'in_progress', manualControl: true, sessionRef: 'block:1' });
            const reconciler = new DaemonReconciler({ store, inbox: null, homeDir, appId: 'demo', resolveRepoRoot: () => repoRoot, rexBin: '/nonexistent-rex', nowFn: () => commitSec * 1000 + deltaMs + 100 });
            await reconciler.reconcileRexWorkOrders();
            check(store.getWorkOrder(id)!.status !== 'shipped', `reopened order (+${deltaMs}ms after merge commitSec) was falsely re-shipped`);
          } finally {
            store.close();
          }
        }), { numRuns: 40, seed: args.seed });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
];

let failed = 0;
for (const s of suites) {
  if (args.only && !args.only.has(s.name)) continue;
  try {
    await s.run();
    console.log(`[PASS] ${s.name}`);
  } catch (err) {
    failed++;
    const lines = (err as Error).message.split('\n').slice(0, 5).join(' | ');
    console.log(`[FAIL] ${s.name}: ${lines}`);
  }
}
process.exit(failed > 0 ? 1 : 0);
