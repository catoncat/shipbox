import check from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { DaemonStore } from '../../src/store';
import { DaemonReconciler } from '../../src/reconciler';
import { AcpWorkerManager } from '../../src/plugin-acp-worker';
import { WorkerSlots } from '../../src/worker-slots';
import { normalizeScopePath, parseSplitProposal, proposeSplit, SplitError } from '../../src/work-order-split';
import { applyReportedStatus } from '../../src/work-order-state';
import { claimWorkOrderExecution, transitionWorkOrder } from '../../src/work-order-transitions';
import { sanitizeWorktreeBranch } from '../../src/worktree';
import type { WorkOrderRecord } from '../../src/types';
import { mockAcp } from '../mock-acp';
import { initGitRepo, silentLogger } from '../worker-fixture';
import { splitSuites } from './split';
import { checkOwnership, checkTransitionBoundaries } from './ownership';

export function stateSuites(args: { runs: number; seed: number }) {
  return [
    { name: 'transition-boundaries', run: checkTransitionBoundaries },
    { name: 'single-order-ownership-and-ledger', run: () => checkOwnership(args) },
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
                const id = 'wo_' + ++seq;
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
            const probeId = 'wo_probe';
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
        const running = Promise.withResolvers<void>();
        const spawned: string[] = [];
        const fake = mockAcp(async ({ cwd }) => {
          const id = path.basename(cwd);
          spawned.push(id);
          if (id === 'w1') { running.resolve(); await gate.promise; }
          return { text: 'Done.' };
        });
        const mgr = new AcpWorkerManager({ homeDir, store, logger: silentLogger, maxConcurrentWorkers: 1, spawnImpl: fake.spawnImpl, agyBin: '/mock/agy' });
        try {
          for (const id of ['w1', 'w2', 'w3']) transitionWorkOrder(store, { id, appId: 'alpha', title: id, track: 'A', status: 'queued' });
          const jobs = ['w1', 'w2', 'w3'].map(id => mgr.runWorkOrder(store.getWorkOrder(id)!, { repoRoot, store, logger: silentLogger, homeDir }));
          await Promise.race([running.promise, jobs[0]!.then(() => { throw new Error('first worker never started'); })]);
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
        // Arbitrary JSON probes rejection. Generate valid plans separately so round trips actually run.
        fc.assert(fc.property(fc.anything({ maxDepth: 4 }), raw => {
          try { parseSplitProposal(raw); } catch (e) { check(e instanceof SplitError, String(e)); }
        }), { numRuns: args.runs, seed: args.seed });
        const paths = fc.array(fc.stringMatching(/^[a-z][a-z0-9_-]{0,9}$/), { minLength: 1, maxLength: 4 });
        fc.assert(fc.property(paths, paths, fc.boolean(), (a, b, reverse) => {
          const ticket = (key: string, dirs: string[], dependsOn?: string[]) => ({
            localKey: key, action: 'spawn_ticket', title: key, acceptance: 'test', mergeRejectionReason: 'separate step',
            scopePaths: ['./src/' + dirs.join('/')], dependsOn,
          });
          const items = [ticket('first', a), ticket('second', b, ['first'])];
          const plan = parseSplitProposal(reverse ? items.reverse() : items);
          check.deepEqual(parseSplitProposal(plan), plan, 'round trip changed a valid split plan');
          items[0]!.dependsOn = [items[1]!.localKey];
          items[1]!.dependsOn = [items[0]!.localKey];
          check.throws(() => parseSplitProposal(items), { code: 'dependency_cycle' });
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
            const t1 = 'fb_existing', t2 = 'fb_parent';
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
        }), { numRuns: Math.min(args.runs, 50), seed: args.seed });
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
        const git = (...cmd: string[]) => execFileSync('git', cmd, { cwd: repoRoot, env, encoding: 'utf8', stdio: 'pipe' }).trim();
        git('init', '-b', 'main');
        git('config', 'user.email', 'test@example.com');
        git('config', 'user.name', 'T');
        writeFileSync(path.join(repoRoot, 'f.txt'), 'v1\n');
        git('add', '.');
        git('commit', '-m', 'init');
        const tid = 'fb_rex';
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
          }), { numRuns: Math.min(args.runs, 40), seed: args.seed });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
  ];
}
