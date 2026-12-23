import { afterAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { resolveWorkOrderProofsDir } from '../src/proof-gate';
import { shipWorkOrder } from '../src/ship';
import { isRepoShipLockHeld } from '../src/ship-isolated';
import { DaemonStore } from '../src/store';
import { buildTriageUserPrompt } from '../src/triage-prompt';
import { finalizeWorkerRun } from '../src/worker-result';
import { resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness, REAL_PNG_BYTES } from './helpers';

const harness = createTestHarness();
const stores: DaemonStore[] = [];
afterAll(() => {
  for (const store of stores) store.close();
  harness.cleanupAll();
});

const uiFile = 'web/src/Schedule.tsx';
const proofCommand = 'capture-schedule';
const shipCommand = 'deploy-schedule';
const threadId = 'fb_schedule';
const deliver = (userSummary: string, proofTarget?: object) => [
  '```shipbox-worker', JSON.stringify({ version: 1, action: 'deliver', userSummary, proofTarget }), '```',
].join('\n');

function fixture(status: 'ready_review' | 'in_progress') {
  const homeDir = harness.makeTempDir('lifecycle');
  const repoRoot = path.join(homeDir, 'repo');
  const env = { HOME: homeDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: 'pipe',
  }).trim();
  const execGit: ExecCmdFn = async (cmd, args, opts) => {
    if (cmd !== 'git') throw new Error(`Unexpected command: ${cmd}`);
    return defaultExecCmd(cmd, args, { ...opts, env });
  };
  const commitUI = (cwd: string, version: string) => {
    writeFileSync(path.join(cwd, uiFile), `export const Schedule = () => <h1>排档 ${version}</h1>;\n`);
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', `schedule ${version}`);
  };
  mkdirSync(path.dirname(path.join(repoRoot, uiFile)), { recursive: true });
  git(repoRoot, 'init', '-b', 'main');
  git(repoRoot, 'config', 'user.email', 'test@example.com');
  git(repoRoot, 'config', 'user.name', 'Test');
  const appId = 'demo';
  writeFileSync(path.join(repoRoot, '.shipbox.json'), JSON.stringify({
    appId, proof: { command: proofCommand, uiPaths: ['web/src'] },
  }));
  commitUI(repoRoot, 'v1');
  const baseMainHead = git(repoRoot, 'rev-parse', 'HEAD');
  const id = 'wo_schedule';
  const branchName = sanitizeWorktreeBranch(id);
  const worktreePath = resolveWorktreePath(homeDir, appId, id);
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repoRoot, 'worktree', 'add', '-b', branchName, worktreePath, 'main');
  commitUI(worktreePath, 'v2');
  const store = new DaemonStore(':memory:');
  stores.push(store);
  const wo = store.upsertWorkOrder({
    id, appId, status, title: '更新排档页', track: 'A', worktreePath,
    primaryThreadId: threadId, threadIds: [threadId],
  });
  return { wo, repoRoot, homeDir, store, branchName, worktreePath, baseMainHead, git, execGit, commitUI };
}

test('local merge without deployment leaves the reporter and follow-up triage an honest receipt', async () => {
  const { wo, repoRoot, homeDir, store, execGit } = fixture('ready_review');
  const result = await shipWorkOrder({ workOrder: wo, repoRoot, homeDir, store, execCmd: execGit });
  expect(result).toMatchObject({ ok: true, merged: true, deployed: false, deployCommand: null });
  const existingWorkOrder = store.getWorkOrder(wo.id)!;
  expect(existingWorkOrder.resolutionKind).toBe('merged_only');
  expect(existingWorkOrder.workerSummary).toContain('[已合入主分支（未配置部署命令）]');
  const note = store.listOutbox()[0]!.payload.resolutionNote;
  expect(String(note)).not.toMatch(/已部署|已上线/);
  expect(store.deliveries.list(wo.id)).toMatchObject([{ status: 'succeeded', merged: true, deployed: false }]);
  const prompt = buildTriageUserPrompt({
    repoRoot, feedback: null, existingWorkOrder,
    event: {
      id: 1, eventType: 'feedback.replied', appId: wo.appId, threadId,
      createdAt: new Date().toISOString(), payload: { bodyPreview: '在哪能看到？' },
    },
  });
  expect(prompt).toContain(wo.id);
  expect(prompt).toContain('Merged, deployment unconfirmed');
  expect(prompt).not.toMatch(/already live/i);
});

for (const edit of [false, true]) {
  test(`manual approval ${edit ? 'drops stale' : 'keeps matching'} release text`, async () => {
    const { wo, repoRoot, homeDir, store, worktreePath, branchName, baseMainHead, commitUI, execGit } = fixture('in_progress');
    const { workOrder } = await finalizeWorkerRun({
      wo, repoRoot, homeDir, store, worktreePath, branchName, baseMainHead, primaryThreadId: threadId,
      acpSessionId: null, activeAccountSlot: null, activeModel: null, costCny: null, inbox: null,
      modelText: 'USER_SUMMARY: 已在排档页增加快捷筛选。', execCmd: execGit,
      allowAutoShip: false, canAutoShipNow: false, shipCommand,
    });
    expect(workOrder.status).toBe('ready_review');
    if (edit) commitUI(worktreePath, 'v3');
    const result = await shipWorkOrder({
      workOrder, repoRoot, homeDir, store, shipCommand,
      execCmd: async (cmd, args, opts) => cmd === 'sh' && args[1] === shipCommand
        ? { exitCode: 0, stdout: 'ok', stderr: '' } : execGit(cmd, args, opts),
    });
    expect(result.deployed).toBe(true);
    expect(String(store.listOutbox()[0]!.payload.resolutionNote).includes('快捷筛选')).toBe(!edit);
    expect(result.workOrder.workerSummary?.includes('快捷筛选')).toBe(!edit);
  });
}

test('deploy repair checks the repaired UI and ties both receipts to the commits actually seen', async () => {
  const events: string[] = [];
  const proofSHAs: string[] = [];
  const { wo, repoRoot, homeDir, store, worktreePath, branchName, baseMainHead, commitUI, execGit, git } = fixture('in_progress');
  const versionAt = (cwd: string) => readFileSync(path.join(cwd, uiFile), 'utf8').match(/v\d+/)![0];
  let repairPrompt = '';
  await finalizeWorkerRun({
    wo, repoRoot, homeDir, store, worktreePath, branchName, baseMainHead, primaryThreadId: threadId,
    acpSessionId: 'session', activeAccountSlot: null, activeModel: null, costCny: null, inbox: null,
    modelText: deliver('已更新排档 v2。', { route: '/schedule' }),
    allowAutoShip: true, canAutoShipNow: true, shipCommand,
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'shipbox') return { exitCode: 0, stdout: '{"ok":true}', stderr: '' };
      if (cmd === '/bin/sh' && args[1]?.startsWith(proofCommand)) {
        const version = versionAt(opts!.cwd!);
        proofSHAs.push(git(opts!.cwd!, 'rev-parse', 'HEAD'));
        events.push(`proof:${version}`);
        const tag = /'--name'\s+'([^']+)'/.exec(args[1])![1];
        const screenshotPath = path.join(resolveWorkOrderProofsDir(homeDir, wo.id), `${tag}-${version}.png`);
        writeFileSync(screenshotPath, REAL_PNG_BYTES);
        const captures = [{ screenshotPath, viewport: '1280x800', overflowX: 0 }];
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, captures }), stderr: '' };
      }
      if (cmd === 'sh' && args[1] === shipCommand) {
        const version = versionAt(opts!.cwd!);
        events.push(`deploy:${version}`);
        return version === 'v2'
          ? { exitCode: 1, stdout: '', stderr: 'Schedule.tsx: error TS2339: missing label' }
          : { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      return execGit(cmd, args, opts);
    },
    repairDeployGate: async input => {
      repairPrompt = input.promptText;
      commitUI(worktreePath, 'v3');
      events.push('repair:v3');
      return { text: deliver('已更新排档 v3。', { route: '/schedule' }), costCny: null };
    },
  });
  expect(repairPrompt).toContain('error TS2339');
  const saved = store.getWorkOrder(wo.id)!;
  const resolutionNote = store.listOutbox().find(row => row.action === 'update_status')?.payload.resolutionNote;
  expect(saved.resolutionKind).toBe('deployed');
  expect(saved.proof?.commitSha).toBe(proofSHAs[1]!);
  expect(proofSHAs[0]).not.toBe(proofSHAs[1]);
  const [run] = store.runs.list(wo.id);
  expect(run?.status).toBe('shipped');
  expect(store.deliveries.list(wo.id)).toMatchObject([
    { runId: run!.runId, candidateSha: proofSHAs[0], proofCommitSha: proofSHAs[0], status: 'failed', deployed: false },
    { runId: run!.runId, candidateSha: proofSHAs[1], proofCommitSha: proofSHAs[1], status: 'succeeded', deployed: true },
  ]);
  expect(store.listWorkOrderEvents(wo.id).filter(e => e.kind === 'shipped')).toHaveLength(1);
  const summaries = (text: unknown) => String(text).match(/已更新排档 v\d+。/g);
  expect({
    events, status: saved.status, proof: saved.proof?.outcome,
    screenshots: saved.proof?.screenshots.map(shot => shot.file),
    workerSummary: summaries(saved.workerSummary), resolutionNote: summaries(resolutionNote),
  }).toEqual({
    events: ['proof:v2', 'deploy:v2', 'repair:v3', 'proof:v3', 'deploy:v3'],
    status: 'shipped', proof: 'passed', screenshots: [expect.stringMatching(/-v3\.png$/)],
    workerSummary: ['已更新排档 v3。'], resolutionNote: ['已更新排档 v3。'],
  });
});

test('cancellation after taking the ship lock prevents merge and deployment', async () => {
  const effects: string[] = [];
  const { wo, repoRoot, homeDir, store, execGit, git, baseMainHead } = fixture('ready_review');
  const controller = new AbortController();
  let cancelledUnderLock = false;
  const result = await shipWorkOrder({
    workOrder: wo, repoRoot, homeDir, store, shipCommand,
    isAborted: () => controller.signal.aborted,
    execCmd: async (cmd, args, opts) => {
      if (cmd === 'git' && args[0] === 'rev-parse' && !controller.signal.aborted) {
        cancelledUnderLock = isRepoShipLockHeld(repoRoot, homeDir);
        controller.abort();
      }
      if (cmd === 'git' && args[0] === 'merge') effects.push('merge');
      if (cmd === 'sh' && args[1] === shipCommand) {
        effects.push('deploy');
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      }
      return execGit(cmd, args, opts);
    },
  });
  expect(cancelledUnderLock).toBe(true);
  expect(git(repoRoot, 'rev-parse', 'main')).toBe(baseMainHead);
  expect(effects).toEqual([]);
  expect(result).toMatchObject({ code: 'work_order_closed', merged: false, deployed: false });
  expect(store.listOutbox()).toEqual([]);
  expect(store.getWorkOrder(wo.id)?.resolutionKind).toBeNull();
});
