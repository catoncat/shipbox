import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildLaunchAgentPlist, plistHasAbandonProcessGroup, resolveLaunchAgentPaths } from '../src/launchd';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { DaemonReconciler } from '../src/reconciler';
import { shipWorkOrder } from '../src/ship';
import { acquireCrossProcessRepoShipLock, isPidAlive, resolveIsolatedDeployCommand } from '../src/ship-isolated';
import { DaemonStore } from '../src/store';
import {
  createTrackedIncidentHandler, listLiveSidecarWorkers, signalSidecarWorker, writeSidecarWorkerRecord,
} from '../src/worker-sidecar';
import { resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
const spawnedPids: number[] = [];
afterEach(() => {
  for (const pid of spawnedPids.splice(0, spawnedPids.length)) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  harness.cleanupAll();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('Phase 2: isolated dirty-main ship, cross-process lock, needs_info sync, and detached worker sidecars', () => {
  test('ships via isolated temporary worktree when main checkout is dirty, rewrites package sync push to HEAD:main, keeps dirty edits intact, and cleans worker worktree', async () => {
    const homeDir = harness.makeTempDir('iso-ship-home');
    const bareOrigin = path.join(homeDir, 'origin.git');
    const repoRoot = path.join(homeDir, 'repo');
    mkdirSync(bareOrigin, { recursive: true });
    mkdirSync(repoRoot, { recursive: true });
    git(bareOrigin, 'init', '--bare', '-b', 'main');
    git(repoRoot, 'init', '-b', 'main');
    git(repoRoot, 'config', 'user.email', 'test@example.com');
    git(repoRoot, 'config', 'user.name', 'Test');
    writeFileSync(path.join(repoRoot, 'app.ts'), 'export const v = 1;\n', 'utf8');
    writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({
      name: 'demo',
      scripts: { sync: 'git push origin main && echo DEPLOYED_OK' },
    }), 'utf8');
    git(repoRoot, 'add', '.');
    git(repoRoot, 'commit', '-m', 'init');
    git(repoRoot, 'remote', 'add', 'origin', bareOrigin);
    git(repoRoot, 'push', '-u', 'origin', 'main');

    expect(resolveIsolatedDeployCommand(repoRoot, 'bun run sync', 'package_sync', 'main'))
      .toBe('git push origin HEAD:main && echo DEPLOYED_OK');

    const woId = 'wo_iso_1';
    const branch = sanitizeWorktreeBranch(woId);
    const wtPath = resolveWorktreePath(homeDir, 'demo', woId);
    mkdirSync(path.dirname(wtPath), { recursive: true });
    git(repoRoot, 'worktree', 'add', '-b', branch, wtPath, 'main');
    writeFileSync(path.join(wtPath, 'feature.ts'), 'export const feature = true;\n', 'utf8');
    git(wtPath, 'add', 'feature.ts');
    git(wtPath, 'commit', '-m', 'feat: add feature');

    // Dirty the main checkout like a parallel developer/agent session
    writeFileSync(path.join(repoRoot, 'app.ts'), 'export const v = 999; // uncommitted wip\n', 'utf8');
    writeFileSync(path.join(repoRoot, 'untracked.txt'), 'keep me\n', 'utf8');

    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: woId, appId: 'demo', title: 'Add isolated feature', status: 'ready_review', track: 'A',
        worktreePath: wtPath, primaryThreadId: 'fb_iso_1', threadIds: ['fb_iso_1'],
      });
      const res = await shipWorkOrder({ workOrder: wo, repoRoot, store, homeDir });
      expect(res.ok).toBe(true);
      expect(res.code).toBe('shipped');
      expect(res.merged).toBe(true);
      expect(res.deployed).toBe(true);
      expect(res.worktreeCleaned).toBe(true);
      expect(res.outputTail).toContain('DEPLOYED_OK');
      expect(existsSync(wtPath)).toBe(false);

      // Origin received the merged commit while dirty main checkout stayed completely untouched
      const remoteLog = git(bareOrigin, 'log', '--oneline', 'main');
      expect(remoteLog).toContain('merge(shipbox): Add isolated feature (wo_iso_1)');
      expect(readFileSync(path.join(repoRoot, 'app.ts'), 'utf8')).toBe('export const v = 999; // uncommitted wip\n');
      expect(readFileSync(path.join(repoRoot, 'untracked.txt'), 'utf8')).toBe('keep me\n');

      // Temporary ship worktree directory is empty
      const tmpRoot = path.join(homeDir, '.local', 'state', 'shipbox', 'ship-tmp');
      expect(existsSync(tmpRoot) ? readdirSync(tmpRoot) : []).toEqual([]);
    } finally {
      store.close();
    }
  });

  test('cross-process ship lock blocks concurrent caller and reclaims stale dead-PID lockfile', async () => {
    const homeDir = harness.makeTempDir('ship-lock-home');
    const repoKey = path.join(homeDir, 'repo');
    const hash = createHash('sha1').update(path.resolve(repoKey)).digest('hex').slice(0, 12);
    const lockPath = path.join(homeDir, '.local', 'state', 'shipbox', 'locks', `ship-${hash}.lock`);
    mkdirSync(path.dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, '99999999\n1000\n', 'utf8');

    const rel1 = await acquireCrossProcessRepoShipLock(repoKey, homeDir, false);
    expect(rel1).not.toBeNull();
    const rel2 = await acquireCrossProcessRepoShipLock(repoKey, homeDir, false);
    expect(rel2).toBeNull();
    rel1!();
    expect(existsSync(lockPath)).toBe(false);
  });

  test('reconcileCloudClosedStatus converges idle open WorkOrder to needs_info while skipping active worker', async () => {
    const homeDir = harness.makeTempDir('reconcile-ni');
    const store = new DaemonStore(':memory:');
    store.upsertWorkOrder({ id: 'wo_idle', appId: 'app', title: 'Idle', status: 'in_progress', track: 'B', primaryThreadId: 'fb_idle', threadIds: ['fb_idle'] });
    store.upsertWorkOrder({ id: 'wo_busy', appId: 'app', title: 'Busy', status: 'in_progress', track: 'B', primaryThreadId: 'fb_busy', threadIds: ['fb_busy'] });
    const rec = new DaemonReconciler({
      store, inbox: null, homeDir, enableCostSync: false,
      isWorkerActive: id => id === 'wo_busy',
      listCloudFeedback: async f => (f?.status === 'needs_info'
        ? [{ id: 'fb_idle', appId: 'app', status: 'needs_info' }, { id: 'fb_busy', appId: 'app', status: 'needs_info' }]
        : []),
    });
    expect(await rec.reconcileCloudClosedStatus()).toBe(1);
    expect(store.getWorkOrder('wo_idle')?.status).toBe('needs_info');
    expect(store.getWorkOrder('wo_busy')?.status).toBe('in_progress');
    store.close();
  });

  test('LaunchAgent plist enables AbandonProcessGroup and detached sidecar survives manager.dispose() until signaled', async () => {
    const homeDir = harness.makeTempDir('sidecar-home');
    const plist = buildLaunchAgentPlist({ homeDir });
    expect(plist).toContain('<key>AbandonProcessGroup</key>');
    expect(plist).toContain('<true/>');
    expect(plistHasAbandonProcessGroup(homeDir)).toBe(false);
    const { plistPath } = resolveLaunchAgentPaths(homeDir);
    mkdirSync(path.dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, plist, 'utf8');
    expect(plistHasAbandonProcessGroup(homeDir)).toBe(true);

    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { detached: true, stdio: 'ignore' });
    child.unref();
    const pid = child.pid!;
    spawnedPids.push(pid);

    const nowIso = new Date().toISOString();
    writeSidecarWorkerRecord(homeDir, {
      workOrderId: 'wo_live_sc', pid, startedAt: nowIso, updatedAt: nowIso, heartbeatAtMs: Date.now(),
      phase: 'running', accountSlot: 11, model: 'gemini-3.1-pro', lastActivity: 'Editing files',
    });
    writeSidecarWorkerRecord(homeDir, {
      workOrderId: 'wo_dead_sc', pid: 99999999, startedAt: nowIso, updatedAt: nowIso, heartbeatAtMs: Date.now(),
      phase: 'running', accountSlot: 1, model: 'gemini-3.1-pro', lastActivity: 'Stale',
    });

    const live = listLiveSidecarWorkers(homeDir);
    expect([...live.keys()]).toEqual(['wo_live_sc']);

    const mgr = new AcpWorkerManager({
      homeDir,
      detachedWorkers: { enabled: true, dbPath: path.join(homeDir, 'daemon.db') },
    });
    expect(mgr.isRunning('wo_live_sc')).toBe(true);
    expect(mgr.getInProcessActiveWorkOrderIds()).toEqual([]);
    expect(mgr.getLiveSidecarWorkOrderIds()).toEqual(['wo_live_sc']);
    expect(mgr.getProgress('wo_live_sc')).toMatchObject({ workOrderId: 'wo_live_sc', phase: 'running', accountSlot: 11, lastActivity: 'Editing files' });

    // Hot-restart disposes manager WITHOUT killing the detached worker sidecar
    await mgr.dispose();
    expect(isPidAlive(pid)).toBe(true);

    // Explicit cancel signal terminates sidecar and clears its state file
    const sig = await signalSidecarWorker(homeDir, 'wo_live_sc', 'SIGTERM', 3000);
    expect(sig.signaled).toBe(true);
    expect(sig.exited).toBe(true);
    expect(isPidAlive(pid)).toBe(false);
    expect(listLiveSidecarWorkers(homeDir).size).toBe(0);
  });

  test('createTrackedIncidentHandler awaits in-flight async incident handlers before flush resolves and DaemonStore uses IMMEDIATE writes across connections', async () => {
    let finished = false;
    const tracker = createTrackedIncidentHandler(async () => {
      await Bun.sleep(40);
      finished = true;
    });
    void tracker.onIncident?.({ kind: 'auto_ship_failed', appId: 'demo-hub', error: 'deploy failed' });
    expect(finished).toBe(false);
    await tracker.flush(2000);
    expect(finished).toBe(true);

    // Timeout cap prevents a wedged handler from blocking sidecar exit forever
    const slowTracker = createTrackedIncidentHandler(async () => { await Bun.sleep(500); });
    void slowTracker.onIncident?.({ kind: 'worker_failed', appId: 'demo-hub', error: 'err' });
    const t0 = Date.now();
    await slowTracker.flush(35);
    expect(Date.now() - t0).toBeLessThan(300);

    // Concurrent multi-connection writes with BEGIN IMMEDIATE succeed without SQLITE_BUSY
    const dir = harness.makeTempDir('store-immediate');
    const dbPath = path.join(dir, 'daemon.db');
    const s1 = new DaemonStore(dbPath);
    const s2 = new DaemonStore(dbPath);
    try {
      for (let i = 0; i < 20; i += 1) {
        s1.upsertWorkOrder({ id: `wo_c_${i}`, appId: 'app', title: `A${i}`, status: 'queued', track: 'A' });
        s2.upsertWorkOrder({ id: `wo_c_${i}`, appId: 'app', title: `B${i}`, status: 'in_progress', track: 'A' });
      }
      expect(s1.getWorkOrder('wo_c_19')?.status).toBe('in_progress');
    } finally {
      s1.close();
      s2.close();
    }
  });
});
