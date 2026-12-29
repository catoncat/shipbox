import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { DaemonStore } from '../../src/store';
import { DaemonReconciler } from '../../src/reconciler';
import { AcpWorkerManager } from '../../src/plugin-acp-worker';
import { createAcpTriagePlugin } from '../../src/plugin-acp-triage';
import { attachWorkOrderRex, splitWorkOrderAction, triggerWorkOrderAcpWorker } from '../../src/work-order-actions';
import { parseSplitProposal, proposeSplit, SplitError } from '../../src/work-order-split';
import { isTerminalWorkOrderStatus, transitionWorkOrder } from '../../src/work-order-transitions';
import type { SplitProposalItem } from '../../src/types';
import { mockAcp } from '../mock-acp';
import { initGitRepo, makeEvent, silentLogger } from '../worker-fixture';

function makeSplitEnv(rootDir: string, depShape: 'none' | 'forward' | 'reverse', c1Outcome: 'deliver' | 'question' | 'fail') {
  const homeDir = mkdtempSync(path.join(rootDir, 'case-'));
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  mkdirSync(path.join(homeDir, '.config/shipbox'), { recursive: true });
  const hooksPath = path.join(homeDir, 'hooks.ts');
  writeFileSync(hooksPath, 'export default { onHandoff: async () => ({ handled: true, targetRef: "block:rex1" }) };\n');
  writeFileSync(path.join(homeDir, '.config/shipbox/daemon.json'), JSON.stringify({
    mode: 'acp-triage', repoPaths: { demo: repoRoot }, hooksModule: hooksPath,
    dispatch: { runner: 'agy-acp', allowAutoShip: false, maxConcurrentWorkers: 2 },
    triage: { enabled: true, engine: 'heuristic', autoRunBugfix: true, autonomousDefault: true },
  }));
  const store = new DaemonStore(':memory:');
  const tid = 'fb_split';
  const parentId = `wo_${tid}`;
  transitionWorkOrder(store, {
    id: parentId, appId: 'demo', title: '复合需求', track: 'A', status: 'needs_human',
    primaryThreadId: tid, threadIds: [tid], triageRoute: 'auto_acp',
  });
  const items: SplitProposalItem[] = [
    { localKey: 'c1', action: 'spawn_ticket', title: '子单 A', acceptance: 'A', scopePaths: ['src/a'], mergeRejectionReason: '独立', ...(depShape === 'reverse' ? { dependsOn: ['c2'] } : {}) },
    { localKey: 'c2', action: 'spawn_ticket', title: '子单 B', acceptance: 'B', scopePaths: depShape === 'none' ? ['src/b'] : ['src/a'], mergeRejectionReason: '独立', ...(depShape === 'forward' ? { dependsOn: ['c1'] } : {}) },
  ];
  const proposed = proposeSplit(store, { workOrderId: parentId, plan: parseSplitProposal({ items }) });
  const started: string[] = [];
  const fake = mockAcp(async ({ cwd }) => {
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
    execFileSync('git', ['commit', '-m', id], { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 'test@example.com' } });
    return { text: '```shipbox-worker\n{"version":1,"action":"deliver","userSummary":"已完成"}\n```' };
  });
  const mgr = new AcpWorkerManager({
    homeDir, store, logger: silentLogger, spawnImpl: fake.spawnImpl, agyBin: '/mock/agy', allowAutoShip: false,
  });
  return { homeDir, repoRoot, store, tid, parentId, planHash: proposed.splitPlan!.planHash!, started, mgr };
}

// Every supported combination is small enough to exercise once against a real worktree.
export const splitSuites = [
  {
    name: 'split-dispatch-order-and-deps',
    run: async () => {
      const rootDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-verify-sp1-'));
      try {
        for (const depShape of ['none', 'forward'] as const) for (const c1Outcome of ['deliver', 'question', 'fail'] as const) {
          const env = makeSplitEnv(rootDir, depShape, c1Outcome);
          try {
            const applied = await splitWorkOrderAction({
              workOrderId: env.parentId, store: env.store, logger: silentLogger, homeDir: env.homeDir,
              action: 'apply', mode: 'sequential', dispatch: true, background: false,
              expectedPlanHash: env.planHash, workerManager: env.mgr,
            });
            const [c1, c2] = applied.children.map(c => env.store.getWorkOrder(c.id)!);
            for (const child of [c1!, c2!]) {
              assert(!child.primaryThreadId && !child.threadIds.length && !env.store.listOutbox({ workOrderId: child.id }).length,
                'child must not own a reporter thread or send a reply');
            }
            if (depShape === 'forward' && (c1!.status === 'ready_review' || c1!.status === 'needs_info')) {
              assert(c2!.status === 'queued', `dependent c2 poisoned to ${c2!.status} (${c2!.workerError}) while c1=${c1!.status}`);
            }
            if (depShape === 'none' && !isTerminalWorkOrderStatus(c1!.status)) {
              assert(!env.started.includes(c2!.id) && c2!.status === 'queued', `sequential dispatch ran c2 after c1 stopped at ${c1!.status}`);
            }
          } finally {
            await env.mgr.dispose();
            env.store.close();
          }
        }
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  },
  {
    name: 'split-questions-replies-and-dag-resume',
    run: async () => {
      const rootDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-verify-sp2-'));
      try {
        for (const [depShape, mode] of [['none', 'sequential'], ['none', 'parallel'], ['reverse', 'sequential']] as const) for (const autoDispatch of [true, false]) {
          const env = makeSplitEnv(rootDir, depShape, 'question');
          try {
            const applied = await splitWorkOrderAction({
              workOrderId: env.parentId, store: env.store, logger: silentLogger, homeDir: env.homeDir,
              action: 'apply', mode, dispatch: false, background: false,
              expectedPlanHash: env.planHash, workerManager: env.mgr,
            });
            if (autoDispatch) {
              const p0 = env.store.getWorkOrder(env.parentId)!;
              transitionWorkOrder(env.store, {
                id: env.parentId, appId: 'demo', title: p0.title, track: p0.track, status: p0.status,
                splitPlan: { ...p0.splitPlan!, autoDispatch: true },
              }, { expectedEpoch: p0.executionEpoch });
            }
            const [c1, c2] = applied.children.map(c => env.store.getWorkOrder(c.id)!);
            const asking = depShape === 'reverse' ? c2! : c1!;
            await triggerWorkOrderAcpWorker({
              workOrderId: asking.id, store: env.store, logger: silentLogger, homeDir: env.homeDir,
              workerManager: env.mgr, background: false,
            });
            if (depShape === 'none' && mode === 'sequential') {
              const p = env.store.getWorkOrder(env.parentId)!;
              assert(p.coordinationReason === 'clarification_ready' && (p.outboundDraft ?? '').includes('包含停用账号吗'),
                `sequential parent hid needs_info draft (reason=${p.coordinationReason}, err=${p.workerError})`);
            }
            const triage = createAcpTriagePlugin({
              homeDir: env.homeDir, loadGlobalConfig: createDefaultGlobalConfig,
              loadDaemonConfig: () => ({ mode: 'acp-triage', repoPaths: { demo: env.repoRoot } }),
            });
            const res = await triage.triage!(makeEvent(1, {
              appId: 'demo', threadId: env.tid, eventType: 'feedback.replied', payload: { bodyPreview: 'Q1 包含' },
            }), { store: env.store, logger: silentLogger, dryRun: false });
            const resumed: string[] = [];
            const reconciler = new DaemonReconciler({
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
            if (autoDispatch) {
              assert(pAfter.status === 'coordinating' && resumed.length > 0,
                `autoDispatch=true failed to keep coordinating and resume child (depShape=${depShape}, status=${pAfter.status}, err=${pAfter.workerError}, resumed=${JSON.stringify(resumed)})`);
            } else {
              assert(pAfter.status === 'needs_human' && res?.action !== 'dispatch' && resumed.length === 0,
                `autoDispatch=false left parent in ${pAfter.status} after reporter reply instead of needs_human (resumed=${JSON.stringify(resumed)})`);
            }
          } finally {
            await env.mgr.dispose();
            env.store.close();
          }
        }
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  },
  {
    name: 'split-rollback-and-rex-parent-sync',
    run: async () => {
      const rootDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-verify-sp3-'));
      try {
        for (const action of ['rollback_after_reply', 'attach_rex_on_parked_child']) {
          const env = makeSplitEnv(rootDir, 'none', 'question');
          try {
            const applied = await splitWorkOrderAction({
              workOrderId: env.parentId, store: env.store, logger: silentLogger, homeDir: env.homeDir,
              action: 'apply', mode: 'sequential', dispatch: false, background: false,
              expectedPlanHash: env.planHash, workerManager: env.mgr,
            });
            const c1 = applied.children[0]!;
            if (action === 'rollback_after_reply') {
              transitionWorkOrder(env.store, {
                id: c1.id, appId: 'demo', title: c1.title, track: c1.track, status: 'needs_info',
                pendingQuestion: { body: '请补充截图', quickReplies: [] },
              }, { expectedEpoch: c1.executionEpoch });
              const triage = createAcpTriagePlugin({
                homeDir: env.homeDir, loadGlobalConfig: createDefaultGlobalConfig,
                loadDaemonConfig: () => ({ mode: 'acp-triage', repoPaths: { demo: env.repoRoot } }),
              });
              await triage.triage!(makeEvent(2, {
                appId: 'demo', threadId: env.tid, eventType: 'feedback.replied', payload: { bodyPreview: 'Q1 已补充' },
              }), { store: env.store, logger: silentLogger, dryRun: false });
              let blocked = false;
              try {
                await splitWorkOrderAction({ workOrderId: env.parentId, store: env.store, logger: silentLogger, homeDir: env.homeDir, action: 'rollback' });
              } catch (e) {
                blocked = e instanceof SplitError && e.code === 'rollback_blocked';
              }
              assert(blocked, 'rollbackSplit deleted child containing pending reporter reply note');
            } else {
              transitionWorkOrder(env.store, {
                id: c1.id, appId: 'demo', title: c1.title, track: c1.track, status: 'needs_human', workerError: 'failed',
              }, { expectedEpoch: c1.executionEpoch });
              await attachWorkOrderRex({
                workOrderId: c1.id, store: env.store, logger: silentLogger, homeDir: env.homeDir, workerManager: env.mgr,
              });
              const p = env.store.getWorkOrder(env.parentId)!;
              assert(p.status === 'coordinating', `attachWorkOrderRex left parent in ${p.status} (${p.workerError}) while child is in_progress`);
            }
          } finally {
            await env.mgr.dispose();
            env.store.close();
          }
        }
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  },
];
