import { afterEach, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildLaunchAgentPlist, plistHasAbandonProcessGroup, resolveLaunchAgentPaths } from '../src/launchd';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { shipWorkOrder } from '../src/ship';
import { acquireCrossProcessRepoShipLock } from '../src/ship-isolated';
import { isPidAlive } from '../src/process-lock';
import {
  listLiveSidecarWorkers, signalSidecarWorker, writeSidecarWorkerRecord,
} from '../src/worker-sidecar';
import { resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { git, initGitRepo, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

test('isolated ship preserves dirty and stale main, and checks that the sync script actually pushed', async () => {
  const homeDir = harness.makeTempDir('iso-sync-script-home');
  const bareOrigin = path.join(homeDir, 'origin.git');
  const repoRoot = path.join(homeDir, 'repo');
  const peerDir = path.join(homeDir, 'peer');
  mkdirSync(bareOrigin, { recursive: true });
  git(bareOrigin, 'init', '--bare', '-b', 'main');
  initGitRepo(repoRoot);
  mkdirSync(path.join(repoRoot, 'scripts'), { recursive: true });
  const syncScript = [
    '#!/usr/bin/env sh',
    'set -eu',
    'test "$(git branch --show-current)" = "main"',
    'git push origin main',
    'sha="$(git rev-parse refs/heads/main)"',
    'test "$sha" = "$(git rev-parse HEAD)"',
    'echo "SYNC_SCRIPT_DEPLOYED:$sha"',
  ].join('\n');
  writeFileSync(path.join(repoRoot, 'scripts', 'sync.sh'), `${syncScript}\n`, 'utf8');
  chmodSync(path.join(repoRoot, 'scripts', 'sync.sh'), 0o755);
  writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({
    name: 'demo-sync-script',
    scripts: { sync: './scripts/sync.sh' },
  }), 'utf8');
  writeFileSync(path.join(repoRoot, 'app.ts'), 'export const v = 1;\n', 'utf8');
  git(repoRoot, 'add', '.');
  git(repoRoot, 'commit', '-m', 'init');
  git(repoRoot, 'remote', 'add', 'origin', bareOrigin);
  git(repoRoot, 'push', '-u', 'origin', 'main');
  const staleLocalMain = git(repoRoot, 'rev-parse', 'HEAD');

  // Peer advances origin/main while local main stays behind and dirty
  git(homeDir, 'clone', bareOrigin, peerDir);
  git(peerDir, 'config', 'user.email', 'peer@example.com');
  git(peerDir, 'config', 'user.name', 'Peer');
  writeFileSync(path.join(peerDir, 'peer.ts'), 'export const peer = 1;\n', 'utf8');
  git(peerDir, 'add', 'peer.ts');
  git(peerDir, 'commit', '-m', 'feat: peer ahead on origin');
  git(peerDir, 'push', 'origin', 'main');
  const originAhead = git(peerDir, 'rev-parse', 'HEAD');

  git(repoRoot, 'fetch', 'origin', 'main');
  writeFileSync(path.join(repoRoot, 'app.ts'), 'export const v = 42; // dirty local wip\n', 'utf8');

  using store = new TestStore();
  function ready(id: string, file: string) {
    const worktreePath = resolveWorktreePath(homeDir, 'demo', id);
    git(repoRoot, 'worktree', 'add', '-b', sanitizeWorktreeBranch(id), worktreePath, 'origin/main');
    writeFileSync(path.join(worktreePath, file), 'export const fixed = true;\n');
    git(worktreePath, 'add', file);
    git(worktreePath, 'commit', '-m', 'fix: ' + file);
    return store.seed(id, 'ready_review', { appId: 'demo', worktreePath });
  }
  const options = { repoRoot, store, homeDir };
  const result = await shipWorkOrder({ ...options, workOrder: ready('ship', 'fix.ts') });
  expect(result).toMatchObject({ ok: true, merged: true, deployed: true, worktreeCleaned: true });
  const remoteHead = git(bareOrigin, 'rev-parse', 'refs/heads/main');
  expect(remoteHead).not.toBe(originAhead);
  expect(git(bareOrigin, 'ls-tree', '--name-only', 'main')).toContain('peer.ts');
  expect(result.outputTail).toContain(`SYNC_SCRIPT_DEPLOYED:${remoteHead}`);
  expect(git(repoRoot, 'rev-parse', 'refs/heads/main')).toBe(staleLocalMain);
  expect(readFileSync(path.join(repoRoot, 'app.ts'), 'utf8')).toContain('dirty local wip');

  const workOrder = ready('no_push', 'unpushed.ts');
  const failed = await shipWorkOrder({ ...options, workOrder, shipCommand: 'echo noop-exit-zero' });
  expect(failed).toMatchObject({ ok: false, code: 'deploy_failed', merged: false });
  expect(failed.message).toContain('未推送至 origin/main');
  expect(existsSync(workOrder.worktreePath!)).toBe(true);
  expect(store.getWorkOrder(workOrder.id)?.status).toBe('ready_review');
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
  try {
    const nowIso = new Date().toISOString();
    writeSidecarWorkerRecord(homeDir, {
      workOrderId: 'wo_live_sc', pid, startedAt: nowIso, updatedAt: nowIso, executionEpoch: 1, runId: 'running',
      phase: 'running', accountSlot: 11, model: 'gemini-3.1-pro', lastActivity: 'Editing files',
    });
    writeSidecarWorkerRecord(homeDir, {
      workOrderId: 'wo_dead_sc', pid: 99999999, startedAt: nowIso, updatedAt: nowIso, executionEpoch: 1, runId: 'running',
      phase: 'running', accountSlot: 1, model: 'gemini-3.1-pro', lastActivity: 'Stale',
    });

    const live = listLiveSidecarWorkers(homeDir);
    expect([...live.keys()]).toEqual(['wo_live_sc']);

    const local = new AcpWorkerManager({ homeDir, detachedWorkers: false });
    expect(local.isRunning('wo_live_sc')).toBe(false);
    await local.dispose();
    const mgr = new AcpWorkerManager({
      homeDir,
      detachedWorkers: { dbPath: path.join(homeDir, 'daemon.db') },
    });
    expect(mgr.isRunning('wo_live_sc')).toBe(true);
    expect(mgr.getInProcessActiveWorkOrderIds()).toEqual([]);
    expect(mgr.getLiveSidecarWorkOrderIds()).toEqual(['wo_live_sc']);
    expect(mgr.getProgress('wo_live_sc')).toMatchObject({
      workOrderId: 'wo_live_sc', phase: 'running', accountSlot: 11, lastActivity: 'Editing files',
    });

    // Hot-restart disposes manager WITHOUT killing the detached worker sidecar
    await mgr.dispose();
    expect(isPidAlive(pid)).toBe(true);

    // Explicit cancel signal terminates sidecar and clears its state file
    expect(await signalSidecarWorker(homeDir, live.get('wo_live_sc')!, 'SIGTERM')).toBe(true);
    expect(isPidAlive(pid)).toBe(false);
    expect(listLiveSidecarWorkers(homeDir).size).toBe(0);
  } finally {
    child.kill('SIGKILL');
  }
});
