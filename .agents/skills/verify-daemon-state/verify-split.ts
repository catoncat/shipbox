import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type FcModule = typeof import('fast-check');
type SplitProposalItem = import('../../../../packages/daemon/src/types').SplitProposalItem;

export interface VerifySplitDeps {
  readonly fc: FcModule;
  readonly runs: number;
  readonly seed: number;
  readonly createDefaultGlobalConfig: typeof import('../../../../packages/core/src/index').createDefaultGlobalConfig;
  readonly DaemonStore: typeof import('../../../../packages/daemon/src/store').DaemonStore;
  readonly DaemonReconciler: typeof import('../../../../packages/daemon/src/reconciler').DaemonReconciler;
  readonly AcpWorkerManager: typeof import('../../../../packages/daemon/src/plugin-acp-worker').AcpWorkerManager;
  readonly createAcpTriagePlugin: typeof import('../../../../packages/daemon/src/plugin-acp-triage').createAcpTriagePlugin;
  readonly attachWorkOrderRex: typeof import('../../../../packages/daemon/src/work-order-actions').attachWorkOrderRex;
  readonly splitWorkOrderAction: typeof import('../../../../packages/daemon/src/work-order-actions').splitWorkOrderAction;
  readonly triggerWorkOrderAcpWorker: typeof import('../../../../packages/daemon/src/work-order-actions').triggerWorkOrderAcpWorker;
  readonly parseSplitProposal: typeof import('../../../../packages/daemon/src/work-order-split').parseSplitProposal;
  readonly proposeSplit: typeof import('../../../../packages/daemon/src/work-order-split').proposeSplit;
  readonly SplitError: typeof import('../../../../packages/daemon/src/work-order-split').SplitError;
  readonly isTerminalWorkOrderStatus: typeof import('../../../../packages/daemon/src/work-order-transitions').isTerminalWorkOrderStatus;
  readonly transitionWorkOrder: typeof import('../../../../packages/daemon/src/work-order-transitions').transitionWorkOrder;
  readonly mockAcp: typeof import('../../../../packages/daemon/test/mock-acp').mockAcp;
  readonly initGitRepo: typeof import('../../../../packages/daemon/test/worker-fixture').initGitRepo;
  readonly makeEvent: typeof import('../../../../packages/daemon/test/worker-fixture').makeEvent;
  readonly silentLogger: typeof import('../../../../packages/daemon/test/worker-fixture').silentLogger;
}

const fbId = () => `fb_${Date.now().toString(36)}_${randomBytes(6).toString('hex')}`;

function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

function makeSplitEnv(rootDir: string, deps: VerifySplitDeps, depShape: 'none' | 'forward' | 'reverse', c1Outcome: 'deliver' | 'question' | 'fail') {
  const homeDir = mkdtempSync(path.join(rootDir, 'case-'));
  const repoRoot = path.join(homeDir, 'repo');
  deps.initGitRepo(repoRoot);
  mkdirSync(path.join(homeDir, '.config/shipbox'), { recursive: true });
  const hooksPath = path.join(homeDir, 'hooks.ts');
  writeFileSync(hooksPath, 'export default { onHandoff: async () => ({ handled: true, targetRef: "block:rex1" }) };\n');
  writeFileSync(path.join(homeDir, '.config/shipbox/daemon.json'), JSON.stringify({
    mode: 'acp-triage', repoPaths: { demo: repoRoot }, hooksModule: hooksPath,
    dispatch: { runner: 'agy-acp', allowAutoShip: false, maxConcurrentWorkers: 2 },
    triage: { enabled: true, engine: 'heuristic', autoRunBugfix: true, autonomousDefault: true },
  }));
  const store = new deps.DaemonStore(':memory:');
  const tid = fbId();
  const parentId = `wo_${tid}`;
  deps.transitionWorkOrder(store, {
    id: parentId, appId: 'demo', title: '复合需求', track: 'A', status: 'needs_human',
    primaryThreadId: tid, threadIds: [tid], triageRoute: 'auto_acp',
  });
  const items: SplitProposalItem[] = [
    { localKey: 'c1', action: 'spawn_ticket', title: '子单 A', acceptance: 'A', scopePaths: ['src/a'], mergeRejectionReason: '独立', ...(depShape === 'reverse' ? { dependsOn: ['c2'] } : {}) },
    { localKey: 'c2', action: 'spawn_ticket', title: '子单 B', acceptance: 'B', scopePaths: depShape === 'none' ? ['src/b'] : ['src/a'], mergeRejectionReason: '独立', ...(depShape === 'forward' ? { dependsOn: ['c1'] } : {}) },
  ];
  const proposed = deps.proposeSplit(store, { workOrderId: parentId, plan: deps.parseSplitProposal({ items }) });
  const started: string[] = [];
  const fake = deps.mockAcp(async ({ cwd }) => {
    const id = path.basename(cwd);
    started.push(id);
    const targetSuffix = depShape === 'reverse' ? '_c2' : '_c1';
    if (id.endsWith(targetSuffix) && c1Outcome === 'question') {
      return { text: '追问。\n```shipbox-worker\n{"version":1,"action":"needs_info","needsInfo":{"body":"包含停用账号吗？","quickReplies":["是","否"]}}\n```' };
    }
    if (id.endsWith(targetSuffix) && c1Outcome === 'fail') {
      return { text: '```shipbox-worker\n{"version":1,"action":"unknown_bad"}\n```' };
    }
    writeFileSync(path.join(cwd, `${id}.txt`), `${id}\n`);
    execFileSync('git', ['add', '.'], { cwd });
    execFileSync('git', ['commit', '-m', id], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@e.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@e.com' } });
    return { text: '```shipbox-worker\n{"version":1,"action":"deliver","userSummary":"已完成"}\n```' };
  });
  const mgr = new deps.AcpWorkerManager({
    homeDir, store, logger: deps.silentLogger, spawnImpl: fake.spawnImpl, agyBin: '/mock/agy', allowAutoShip: false,
  });
  return { homeDir, repoRoot, store, tid, parentId, planHash: proposed.splitPlan!.planHash!, started, mgr };
}

export function buildSplitSuites(deps: VerifySplitDeps): Array<{ name: string; run: () => Promise<void> }> {
  const { fc } = deps;
  const trials = Math.min(deps.runs, 40);

  return [
    {
      name: 'split-dispatch-order-and-deps',
      run: async () => {
        const arb = fc.record({
          depShape: fc.constantFrom('none' as const, 'forward' as const),
          c1Outcome: fc.constantFrom('deliver' as const, 'question' as const, 'fail' as const),
        });
        const rootDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-verify-sp1-'));
        try {
          await fc.assert(fc.asyncProperty(arb, async sc => {
            const env = makeSplitEnv(rootDir, deps, sc.depShape, sc.c1Outcome);
            try {
              const applied = await deps.splitWorkOrderAction({
                workOrderId: env.parentId, store: env.store, logger: deps.silentLogger, homeDir: env.homeDir,
                action: 'apply', mode: 'sequential', dispatch: true, background: false,
                expectedPlanHash: env.planHash, workerManager: env.mgr,
              });
              const [c1, c2] = applied.children.map(c => env.store.getWorkOrder(c.id)!);
              if (sc.depShape === 'forward' && (c1!.status === 'ready_review' || c1!.status === 'needs_info')) {
                check(c2!.status === 'queued', `dependent c2 poisoned to ${c2!.status} (${c2!.workerError}) while c1=${c1!.status}`);
              }
              if (sc.depShape === 'none' && !deps.isTerminalWorkOrderStatus(c1!.status)) {
                check(env.started.length <= 1 && c2!.status === 'queued', `sequential dispatch ran c2 after c1 stopped at ${c1!.status}`);
              }
            } finally {
              await env.mgr.dispose();
              env.store.close();
            }
          }), { numRuns: trials, seed: deps.seed });
        } finally {
          rmSync(rootDir, { recursive: true, force: true });
        }
      },
    },
    {
      name: 'split-questions-replies-and-dag-resume',
      run: async () => {
        const arb = fc.record({
          depShape: fc.constantFrom('none' as const, 'reverse' as const),
          mode: fc.constantFrom('sequential' as const, 'parallel' as const),
          autoDispatch: fc.boolean(),
        });
        const rootDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-verify-sp2-'));
        try {
          await fc.assert(fc.asyncProperty(arb, async sc => {
            if (sc.mode === 'parallel' && sc.depShape !== 'none') return;
            const env = makeSplitEnv(rootDir, deps, sc.depShape, 'question');
            try {
              const applied = await deps.splitWorkOrderAction({
                workOrderId: env.parentId, store: env.store, logger: deps.silentLogger, homeDir: env.homeDir,
                action: 'apply', mode: sc.mode, dispatch: false, background: false,
                expectedPlanHash: env.planHash, workerManager: env.mgr,
              });
              if (sc.autoDispatch) {
                const p0 = env.store.getWorkOrder(env.parentId)!;
                deps.transitionWorkOrder(env.store, {
                  id: env.parentId, appId: 'demo', title: p0.title, track: p0.track, status: p0.status,
                  splitPlan: { ...p0.splitPlan!, autoDispatch: true },
                }, { expectedEpoch: p0.executionEpoch });
              }
              const [c1, c2] = applied.children.map(c => env.store.getWorkOrder(c.id)!);
              const asking = sc.depShape === 'reverse' ? c2! : c1!;
              await deps.triggerWorkOrderAcpWorker({
                workOrderId: asking.id, store: env.store, logger: deps.silentLogger, homeDir: env.homeDir,
                workerManager: env.mgr, background: false,
              });
              if (sc.depShape === 'none' && sc.mode === 'sequential') {
                const p = env.store.getWorkOrder(env.parentId)!;
                check(p.coordinationReason === 'clarification_ready' && (p.outboundDraft ?? '').includes('包含停用账号吗'),
                  `sequential parent hid needs_info draft (reason=${p.coordinationReason}, err=${p.workerError})`);
              }
              const triage = deps.createAcpTriagePlugin({
                homeDir: env.homeDir, loadGlobalConfig: deps.createDefaultGlobalConfig,
                loadDaemonConfig: () => ({ mode: 'acp-triage', repoPaths: { demo: env.repoRoot } }),
              });
              const res = await triage.triage!(deps.makeEvent(1, {
                appId: 'demo', threadId: env.tid, eventType: 'feedback.replied', payload: { bodyPreview: 'Q1 包含' },
              }), { store: env.store, logger: deps.silentLogger, dryRun: false });
              const resumed: string[] = [];
              const reconciler = new deps.DaemonReconciler({
                store: env.store, inbox: null, homeDir: env.homeDir, appId: 'demo',
                isWorkerActive: id => env.mgr.isRunning(id, env.store),
                resumeQueuedWorkOrder: wo => {
                  const p = env.store.getWorkOrder(wo.parentId!);
                  if (!p || p.status !== 'coordinating' || !p.splitPlan?.autoDispatch) return false;
                  resumed.push(wo.id);
                  return true;
                },
              });
              await reconciler.reconcileOrphanedWorkers(true);
              const pAfter = env.store.getWorkOrder(env.parentId)!;
              if (sc.autoDispatch) {
                check(pAfter.status === 'coordinating' && resumed.length > 0,
                  `autoDispatch=true failed to keep coordinating and resume child (depShape=${sc.depShape}, status=${pAfter.status}, err=${pAfter.workerError}, resumed=${JSON.stringify(resumed)})`);
              } else {
                check(pAfter.status === 'needs_human' && res?.action !== 'dispatch' && resumed.length === 0,
                  `autoDispatch=false left parent in ${pAfter.status} after reporter reply instead of needs_human (resumed=${JSON.stringify(resumed)})`);
              }
            } finally {
              await env.mgr.dispose();
              env.store.close();
            }
          }), { numRuns: trials, seed: deps.seed });
        } finally {
          rmSync(rootDir, { recursive: true, force: true });
        }
      },
    },
    {
      name: 'split-rollback-and-rex-parent-sync',
      run: async () => {
        const arb = fc.constantFrom('rollback_after_reply' as const, 'attach_rex_on_parked_child' as const);
        const rootDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-verify-sp3-'));
        try {
          await fc.assert(fc.asyncProperty(arb, async action => {
            const env = makeSplitEnv(rootDir, deps, 'none', 'question');
            try {
              const applied = await deps.splitWorkOrderAction({
                workOrderId: env.parentId, store: env.store, logger: deps.silentLogger, homeDir: env.homeDir,
                action: 'apply', mode: 'sequential', dispatch: false, background: false,
                expectedPlanHash: env.planHash, workerManager: env.mgr,
              });
              const c1 = applied.children[0]!;
              if (action === 'rollback_after_reply') {
                deps.transitionWorkOrder(env.store, {
                  id: c1.id, appId: 'demo', title: c1.title, track: c1.track, status: 'needs_info',
                  pendingQuestion: { body: '请补充截图', quickReplies: [] },
                }, { expectedEpoch: c1.executionEpoch });
                const triage = deps.createAcpTriagePlugin({
                  homeDir: env.homeDir, loadGlobalConfig: deps.createDefaultGlobalConfig,
                  loadDaemonConfig: () => ({ mode: 'acp-triage', repoPaths: { demo: env.repoRoot } }),
                });
                await triage.triage!(deps.makeEvent(2, {
                  appId: 'demo', threadId: env.tid, eventType: 'feedback.replied', payload: { bodyPreview: 'Q1 已补充' },
                }), { store: env.store, logger: deps.silentLogger, dryRun: false });
                let blocked = false;
                try {
                  await deps.splitWorkOrderAction({ workOrderId: env.parentId, store: env.store, logger: deps.silentLogger, homeDir: env.homeDir, action: 'rollback' });
                } catch (e) {
                  blocked = e instanceof deps.SplitError && e.code === 'rollback_blocked';
                }
                check(blocked, 'rollbackSplit deleted child containing pending reporter reply note');
              } else {
                deps.transitionWorkOrder(env.store, {
                  id: c1.id, appId: 'demo', title: c1.title, track: c1.track, status: 'needs_human', workerError: 'failed',
                }, { expectedEpoch: c1.executionEpoch });
                await deps.attachWorkOrderRex({
                  workOrderId: c1.id, store: env.store, logger: deps.silentLogger, homeDir: env.homeDir, workerManager: env.mgr,
                });
                const p = env.store.getWorkOrder(env.parentId)!;
                check(p.status === 'coordinating', `attachWorkOrderRex left parent in ${p.status} (${p.workerError}) while child is in_progress`);
              }
            } finally {
              await env.mgr.dispose();
              env.store.close();
            }
          }), { numRuns: 20, seed: deps.seed });
        } finally {
          rmSync(rootDir, { recursive: true, force: true });
        }
      },
    },
  ];
}
