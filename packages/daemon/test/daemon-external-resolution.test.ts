import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { verifyExternalCommitResolution } from '../src/external-resolution';
import { createDaemonHttpApp } from '../src/http-api';
import { PluginBus } from '../src/plugin-bus';
import { resolvePolicyForApp } from '../src/policy';
import { DaemonReconciler } from '../src/reconciler';
import { DaemonStore } from '../src/store';
import { buildWorkOrderHistory } from '../src/work-order-history';
import { canUpgradeResolution, transitionWorkOrder } from '../src/work-order-transitions';
import { createTestHarness } from './helpers';

const silentLogger = { info() {}, warn() {}, error() {} };

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeGitFixture() {
  const root = harness.makeTempDir('ext-res');
  const origin = path.join(root, 'origin.git');
  const repo = path.join(root, 'repo');
  execFileSync('git', ['init', '--bare', '-b', 'main', origin], { encoding: 'utf8' });
  execFileSync('git', ['clone', origin, repo], { encoding: 'utf8' });
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'checkout', '-b', 'main');
  writeFileSync(path.join(repo, 'app.txt'), 'v1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  git(repo, 'push', '-u', 'origin', 'main');
  const c1 = git(repo, 'rev-parse', 'HEAD');

  writeFileSync(path.join(repo, 'app.txt'), 'v2\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'feat: v2');
  git(repo, 'push', 'origin', 'main');
  const c2 = git(repo, 'rev-parse', 'HEAD');

  writeFileSync(path.join(repo, 'other.txt'), 'v3\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'feat: v3');
  git(repo, 'push', 'origin', 'main');
  const c3 = git(repo, 'rev-parse', 'HEAD');

  git(repo, 'checkout', '-b', 'feature');
  writeFileSync(path.join(repo, 'feat.txt'), 'wip\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'wip: unmerged');
  const unmerged = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', 'main');

  const probeFile = path.join(root, 'live-sha.txt');
  const probe = path.join(root, 'probe.sh');
  writeFileSync(probe, `#!/bin/sh\ncat "${probeFile}"\n`);
  chmodSync(probe, 0o700);
  const setLive = (sha: string) => writeFileSync(probeFile, `${sha}\n`);
  setLive(c1);

  return { root, repo, probe, setLive, c1, c2, c3, unmerged };
}

describe('verifyExternalCommitResolution', () => {
  test('classifies exact/descendant live, mainline merged_only, unmerged, and missing commits honestly', async () => {
    const f = makeGitFixture();
    // Stale live SHA (c1), but c2 is on origin/main -> merged_only
    expect(await verifyExternalCommitResolution({
      repoRoot: f.repo, resolvedCommit: f.c2.slice(0, 8), deploymentCheckCommand: f.probe, homeDir: f.root, fallback: 'cloud_resolved',
    })).toEqual({ resolutionKind: 'merged_only', commitSha: f.c2, observedSha: f.c1 });

    // Live SHA exact match -> deployed
    f.setLive(f.c2);
    expect(await verifyExternalCommitResolution({
      repoRoot: f.repo, resolvedCommit: f.c2.slice(0, 8), deploymentCheckCommand: f.probe, homeDir: f.root, fallback: 'cloud_resolved',
    })).toEqual({ resolutionKind: 'deployed', commitSha: f.c2, observedSha: f.c2 });

    // Live SHA descendant match -> deployed
    f.setLive(f.c3);
    expect(await verifyExternalCommitResolution({
      repoRoot: f.repo, resolvedCommit: f.c2, deploymentCheckCommand: f.probe, homeDir: f.root, fallback: 'cloud_resolved',
    })).toEqual({ resolutionKind: 'deployed', commitSha: f.c2, observedSha: f.c3 });

    // Unmerged commit -> fallback with resolved commitSha
    expect(await verifyExternalCommitResolution({
      repoRoot: f.repo, resolvedCommit: f.unmerged, deploymentCheckCommand: f.probe, homeDir: f.root, fallback: 'manual_closed',
    })).toEqual({ resolutionKind: 'manual_closed', commitSha: f.unmerged, observedSha: f.c3 });

    // Missing commit -> fallback without commitSha
    expect(await verifyExternalCommitResolution({
      repoRoot: f.repo, resolvedCommit: 'deadbeefdeadbeef', deploymentCheckCommand: f.probe, homeDir: f.root, fallback: 'cloud_resolved',
    })).toEqual({ resolutionKind: 'cloud_resolved', commitSha: null, observedSha: null });

    // No probe configured -> merged_only when on origin/main
    expect(await verifyExternalCommitResolution({
      repoRoot: f.repo, resolvedCommit: f.c2, homeDir: f.root, fallback: 'cloud_resolved',
    })).toEqual({ resolutionKind: 'merged_only', commitSha: f.c2, observedSha: null });

    // An overlapping replacement needs fresh evidence before upgrading the closure.
    writeFileSync(path.join(f.repo, 'app.txt'), 'v4-iterated\n');
    git(f.repo, 'add', '.');
    git(f.repo, 'commit', '-m', 'feat: iterate app.txt');
    git(f.repo, 'push', 'origin', 'main');
    const c4 = git(f.repo, 'rev-parse', 'HEAD');
    f.setLive(c4);
    expect(await verifyExternalCommitResolution({
      repoRoot: f.repo, resolvedCommit: f.c2, deploymentCheckCommand: f.probe, homeDir: f.root, fallback: 'cloud_resolved',
    })).toEqual({ resolutionKind: 'merged_only', commitSha: f.c2, observedSha: c4 });

    // True revert back to v1 keeps resolution at merged_only
    writeFileSync(path.join(f.repo, 'app.txt'), 'v1\n');
    git(f.repo, 'add', '.');
    git(f.repo, 'commit', '-m', 'revert: app.txt back to v1');
    git(f.repo, 'push', 'origin', 'main');
    const c5 = git(f.repo, 'rev-parse', 'HEAD');
    // Use an isolated revert of c3 so reverse-merge reproduces observedTree cleanly
    git(f.repo, 'revert', '--no-edit', f.c3);
    git(f.repo, 'push', 'origin', 'main');
    const cRevert3 = git(f.repo, 'rev-parse', 'HEAD');
    f.setLive(cRevert3);
    expect(c5).not.toBe(cRevert3);
    expect(await verifyExternalCommitResolution({
      repoRoot: f.repo, resolvedCommit: f.c3, deploymentCheckCommand: f.probe, homeDir: f.root, fallback: 'cloud_resolved',
    })).toEqual({ resolutionKind: 'merged_only', commitSha: f.c3, observedSha: cRevert3 });
  });

  test('canUpgradeResolution is strictly monotonic and preserves answered_no_code', () => {
    expect(canUpgradeResolution('cloud_resolved', 'merged_only')).toBe(true);
    expect(canUpgradeResolution('cloud_resolved', 'deployed')).toBe(true);
    expect(canUpgradeResolution('manual_closed', 'deployed')).toBe(true);
    expect(canUpgradeResolution('merged_only', 'deployed')).toBe(true);
    expect(canUpgradeResolution(null, 'deployed')).toBe(true);
    expect(canUpgradeResolution('deployed', 'merged_only')).toBe(false);
    expect(canUpgradeResolution('merged_only', 'cloud_resolved')).toBe(false);
    expect(canUpgradeResolution('answered_no_code', 'deployed')).toBe(false);
    expect(canUpgradeResolution('cloud_resolved', 'manual_closed')).toBe(false);
  });
});

describe('external closure wiring across PluginBus, Reconciler, and HTTP status', () => {
  test('PluginBus verifies resolvedCommit on cloud closure and Reconciler upgrades merged_only -> deployed keeping closedAt', async () => {
    const f = makeGitFixture();
    const store = new DaemonStore(':memory:');
    try {
      const createdAt = new Date(Date.now() - 3600_000).toISOString();
      store.upsertWorkOrder({
        id: 'wo_bus', appId: 'demo', title: 'External fix', kind: 'feedback', track: 'B',
        status: 'needs_human', primaryThreadId: 'fb_bus', threadIds: ['fb_bus'], createdAt, updatedAt: createdAt,
      });
      const bus = new PluginBus({
        store, plugins: [], logger: silentLogger, homeDir: f.root,
        resolveRepoRoot: () => f.repo,
        resolveDeploymentCheck: () => f.probe,
        inbox: {
          getFeedback: async () => ({
            id: 'fb_bus', appId: 'demo', status: 'resolved', resolvedCommit: f.c2.slice(0, 8),
            title: 'External fix', message: 'm', route: null, author: null, messagePreview: 'm',
            hasScreenshot: false, primaryAssetId: null, progressNote: null, createdAt, updatedAt: createdAt,
            messages: [],
          }),
        } as never,
      });
      await bus.enqueue({
        id: 1, eventType: 'feedback.updated', appId: 'demo', threadId: 'fb_bus', createdAt,
        payload: { status: 'resolved', resolvedCommit: f.c2.slice(0, 8) },
      });
      const closed = store.getWorkOrder('wo_bus')!;
      expect(closed.status).toBe('shipped');
      expect(closed.resolutionKind).toBe('merged_only');
      expect(closed.summaryCommitSha).toBe(f.c2);
      const beforeHistory = buildWorkOrderHistory({ workOrder: closed, events: store.listWorkOrderEvents('wo_bus') });
      expect(beforeHistory.metrics.oneShot).toBe(false);

      // Now deploy c3 (descendant of c2) and let reconciler upgrade merged_only -> deployed
      f.setLive(f.c3);
      const reconciler = new DaemonReconciler({
        store, inbox: null, homeDir: f.root,
        resolveRepoRoot: () => f.repo,
        resolveDeploymentCheck: () => f.probe,
        listCloudFeedback: async () => [{ id: 'fb_bus', appId: 'demo', status: 'resolved', kind: 'feedback', resolvedCommit: f.c2 }],
      });
      const upgraded = await reconciler.reconcileCloudClosedStatus();
      expect(upgraded).toBe(1);
      const after = store.getWorkOrder('wo_bus')!;
      expect(after.resolutionKind).toBe('deployed');
      expect(after.summaryCommitSha).toBe(f.c2);
      expect(after.updatedAt).toBe(closed.updatedAt);
      const afterHistory = buildWorkOrderHistory({ workOrder: after, events: store.listWorkOrderEvents('wo_bus') });
      expect(afterHistory.metrics.closedAt).toBe(beforeHistory.metrics.closedAt);
      expect(afterHistory.metrics.oneShot).toBe(false);
    } finally {
      store.close();
    }
  });

  test('POST /api/work-orders/:id/status verifies resolvedCommit and syncs it to cloud outbox', async () => {
    const f = makeGitFixture();
    f.setLive(f.c2);
    const store = new DaemonStore(':memory:');
    try {
      store.upsertWorkOrder({
        id: 'wo_http', appId: 'demo', title: 'Manual close', kind: 'feedback', track: 'B',
        status: 'needs_human', primaryThreadId: 'fb_http', threadIds: ['fb_http'],
      });
      const patched: Array<{ id: string; payload: unknown }> = [];
      const app = createDaemonHttpApp({
        store, port: 4199, homeDir: f.root,
        getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now(), lastEventAt: null }),
        loadConfig: () => ({
          mode: 'notify', autoWakeRex: false, triage: resolvePolicyForApp({}, 'demo').triage,
          dispatch: resolvePolicyForApp({}, 'demo').dispatch, selfHeal: resolvePolicyForApp({}, 'demo').selfHeal,
          repoPaths: { demo: f.repo }, perApp: {},
        }),
        saveConfig: () => {},
        resolveRepoRoot: () => f.repo,
        resolveDeploymentCheck: () => f.probe,
        updateCloudFeedbackStatus: async (id, payload) => { patched.push({ id, payload }); return true; },
        onTriageWorkOrder: async () => { throw new Error('unused'); },
        onRunAcpWorker: async () => { throw new Error('unused'); },
        onAttachRex: async () => { throw new Error('unused'); },
      });
      const res = await app.request('/api/work-orders/wo_http/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'shipped', syncCloudStatus: 'resolved', resolvedCommit: f.c2.slice(0, 8), resolutionNote: 'Shipped manually' }),
      });
      expect(res.status).toBe(200);
      const data = await res.json() as { workOrder: { status: string; resolutionKind: string; summaryCommitSha: string } };
      expect(data.workOrder.status).toBe('shipped');
      expect(data.workOrder.resolutionKind).toBe('deployed');
      expect(data.workOrder.summaryCommitSha).toBe(f.c2);
      expect(patched).toEqual([{ id: 'fb_http', payload: { status: 'resolved', resolutionNote: 'Shipped manually', resolvedCommit: f.c2 } }]);

      // Re-verifying a legacy cloud_resolved order works without throwing
      expect(() => transitionWorkOrder(store, {
        id: 'wo_http', appId: 'demo', title: 'Manual close', track: 'B', status: 'shipped', resolutionKind: 'merged_only',
      }, { verifyClosure: true })).toThrow();
    } finally {
      store.close();
    }
  });

  test('Reconciler upgrades merged_only orders without summaryCommitSha via probe or later deployed sibling', async () => {
    const f = makeGitFixture();
    const store = new DaemonStore(':memory:');
    try {
      const earlierAt = new Date(Date.now() - 3600_000).toISOString();
      const laterAt = new Date(Date.now() - 1800_000).toISOString();

      // Case 1: With probe configured, deliveryGit commit is used even when summaryCommitSha is null.
      store.upsertWorkOrder({
        id: 'wo_probe_merged', appId: 'with-probe', title: 'Merged before deploy', kind: 'feedback', track: 'B',
        status: 'shipped', resolutionKind: 'merged_only', deliveryGit: `merge=${f.c2}`,
        primaryThreadId: 'fb_probe_merged', threadIds: ['fb_probe_merged'], createdAt: earlierAt, updatedAt: earlierAt,
      });
      f.setLive(f.c3);
      const probeReconciler = new DaemonReconciler({
        store, inbox: null, homeDir: f.root, appId: 'with-probe',
        resolveRepoRoot: () => f.repo,
        resolveDeploymentCheck: () => f.probe,
        listCloudFeedback: async () => [],
      });
      expect(await probeReconciler.reconcileCloudClosedStatus()).toBe(1);
      expect(store.getWorkOrder('wo_probe_merged')).toMatchObject({
        resolutionKind: 'deployed', summaryCommitSha: f.c2, updatedAt: earlierAt,
      });

      // Case 2: Without probe, a later deployed order in the same app upgrades earlier merged_only orders.
      store.upsertWorkOrder({
        id: 'wo_no_probe_merged', appId: 'no-probe', title: 'Earlier merged', kind: 'feedback', track: 'B',
        status: 'shipped', resolutionKind: 'merged_only', deliveryGit: `merge=${f.c2}`,
        workerSummary: 'USER_SUMMARY: 已优化展示。\n\n[已合入主分支（未配置部署命令）]',
        primaryThreadId: 'fb_no_probe_merged', threadIds: ['fb_no_probe_merged'], createdAt: earlierAt, updatedAt: earlierAt,
      });
      const noProbeReconciler = new DaemonReconciler({
        store, inbox: null, homeDir: f.root, appId: 'no-probe',
        resolveRepoRoot: () => f.repo,
        resolveDeploymentCheck: () => null,
        listCloudFeedback: async () => [],
      });
      // No deployed sibling yet -> stays merged_only honestly.
      expect(await noProbeReconciler.reconcileCloudClosedStatus()).toBe(0);
      expect(store.getWorkOrder('wo_no_probe_merged')?.resolutionKind).toBe('merged_only');

      // Once a later order deploys c3 (descendant of c2), reconciler upgrades wo_no_probe_merged.
      store.upsertWorkOrder({
        id: 'wo_no_probe_deployed', appId: 'no-probe', title: 'Later deployed', kind: 'feedback', track: 'B',
        status: 'shipped', resolutionKind: 'deployed', deliveryGit: `merge=${f.c3}`,
        primaryThreadId: 'fb_no_probe_deployed', threadIds: ['fb_no_probe_deployed'], createdAt: laterAt, updatedAt: laterAt,
      });
      expect(await noProbeReconciler.reconcileCloudClosedStatus()).toBe(1);
      const upgraded = store.getWorkOrder('wo_no_probe_merged')!;
      expect(upgraded.resolutionKind).toBe('deployed');
      expect(upgraded.updatedAt).toBe(earlierAt);
      expect(upgraded.workerSummary).toContain('[已随同仓后续部署（wo_no_probe_deployed）一并上线]');
      expect(upgraded.workerSummary).not.toContain('[已合入主分支（未配置部署命令）]');
    } finally {
      store.close();
    }
  });
});
