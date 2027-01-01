import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runDeliveryPipeline, type DeliveryPipelineInput } from '../src/delivery-pipeline';
import { runDeployGateSelfRepair, type DeployGateRepairRunner } from '../src/deploy-repair';
import { deliveryScope } from '../src/delivery-scope';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { shipWorkOrder } from '../src/ship';
import { resolveWorkOrderProofsDir } from '../src/proof-gate';
import { DaemonStore } from '../src/store';
import type { WorkOrderProofRecord } from '../src/types';
import { claimWorkOrderExecution, ExecutionOwnershipError, transitionWorkOrder } from '../src/work-order-transitions';
import { resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness, REAL_PNG_BYTES } from './helpers';

const harness = createTestHarness();
const stores: DaemonStore[] = [];
afterEach(() => {
  while (stores.length) stores.pop()!.close();
  harness.cleanupAll();
});

const ui = 'web/src/auth/Profile.tsx';
const release = 'release-notes/2026-01-02-profile.json';
const deliver = (userSummary: string, proofTarget?: object, reviewRisk?: string) => [
  '```shipbox-worker', JSON.stringify({ version: 1, action: 'deliver', userSummary, proofTarget, reviewRisk }), '```',
].join('\n');

function fixture(initialFile = ui, onCapture?: () => void) {
  const homeDir = harness.makeTempDir('delivery');
  const repoRoot = path.join(homeDir, 'repo');
  const id = 'wo_profile';
  const appId = 'demo';
  const branchName = sanitizeWorktreeBranch(id);
  const worktreePath = resolveWorktreePath(homeDir, appId, id);
  const env = { HOME: homeDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: 'pipe',
  }).trim();
  const commit = (file: string, content: string, cwd = worktreePath) => {
    const fullPath = path.join(cwd, file);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content + '\n');
    git(cwd, 'add', '.');
    git(cwd, 'commit', '-m', 'update ' + file);
    return git(cwd, 'rev-parse', 'HEAD');
  };

  mkdirSync(repoRoot);
  git(repoRoot, 'init', '-b', 'main');
  git(repoRoot, 'config', 'user.name', 'Test');
  git(repoRoot, 'config', 'user.email', 'test@example.com');
  writeFileSync(path.join(repoRoot, '.shipbox.json'), JSON.stringify({
    appId, proof: { command: 'capture', uiPaths: ['web/src'], defaultRole: 'sales' },
  }));
  const baseMainHead = commit(ui, 'v1', repoRoot);
  mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repoRoot, 'worktree', 'add', '-b', branchName, worktreePath, 'main');
  const candidate = commit(initialFile, 'v2');

  const store = new DaemonStore(':memory:');
  stores.push(store);
  const order = transitionWorkOrder(store, {
    id, appId, title: '更新个人资料页', track: 'A', status: 'queued', worktreePath,
    primaryThreadId: 'thread', threadIds: ['thread'], workerCostCny: 4,
  });
  const wo = claimWorkOrderExecution(store, id, {
    ownerKind: 'acp', trigger: 'retry', status: 'in_progress', expectedEpoch: order.executionEpoch,
  });
  const events: string[] = [];
  const captures: string[] = [];
  const deployErrors: string[] = [];
  const proofsAtDeploy: Array<WorkOrderProofRecord | null> = [];
  const ok = (data: unknown) => ({ exitCode: 0, stdout: JSON.stringify(data), stderr: '' });
  const execCmd: ExecCmdFn = async (cmd, args, options) => {
    if (cmd === 'git') return defaultExecCmd(cmd, args, { ...options, env });
    const version = readFileSync(path.join(options!.cwd!, ui), 'utf8').trim();
    if (cmd === 'shipbox') {
      events.push('preflight:' + version);
      return ok({ ok: true });
    }
    if (cmd === '/bin/sh' && args[1]?.startsWith('capture ')) {
      events.push('proof:' + version);
      onCapture?.();
      captures.push(args[1]);
      const tag = /'--name'\s+'([^']+)'/.exec(args[1])![1];
      const screenshotPath = path.join(resolveWorkOrderProofsDir(homeDir, id), tag + '-' + version + '.png');
      writeFileSync(screenshotPath, REAL_PNG_BYTES);
      return ok({ ok: true, captures: [{ screenshotPath, viewport: '1280x800', overflowX: 0 }] });
    }
    if (cmd === 'sh' && args[1] === 'publish') {
      events.push('deploy:' + version);
      proofsAtDeploy.push(store.getWorkOrder(id)!.proof ?? null);
      const error = deployErrors.shift();
      return error ? { exitCode: 1, stdout: '', stderr: error } : ok('published');
    }
    throw new Error('Unexpected external command: ' + cmd);
  };
  const run = (overrides: Partial<DeliveryPipelineInput> = {}) => runDeliveryPipeline({
    wo, store, expectedEpoch: wo.executionEpoch, homeDir, repoRoot, branchName, worktreePath, baseMainHead,
    modelText: deliver('已调整资料页 v2。', { route: '/profile', clicks: ['资料'], expectTexts: ['旧版'] }),
    rawSummary: 'USER_SUMMARY: 已调整资料页 v2。', costCny: 1,
    activeAccountSlot: 1, acpSessionId: 'test-session', activeModel: 'test-model',
    allowAutoShip: true, canAutoShipNow: true, shipCommand: 'publish', primaryThreadId: 'thread',
    inbox: null, execCmd, ...overrides,
  });
  const repair = (runRepair: DeployGateRepairRunner) => runDeployGateSelfRepair({
    workOrderId: id, worktreePath, branchName, execCmd, runRepair,
    shipRes: { mainBranch: 'main', merged: false, deployCommand: 'publish', message: 'fail', outputTail: 'error TS2339' },
  });
  const addOrigin = () => {
    const origin = path.join(homeDir, 'origin.git');
    git(homeDir, 'init', '--bare', '-b', 'main', origin);
    git(repoRoot, 'remote', 'add', 'origin', origin);
    git(repoRoot, 'push', '-u', 'origin', 'main');
  };
  const expectRollback = (head = candidate) => {
    expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(worktreePath, 'status', '--porcelain')).toBe('');
  };
  return {
    wo, store, homeDir, repoRoot, worktreePath, candidate, commit, events, captures, deployErrors, proofsAtDeploy,
    env, git, addOrigin, execCmd, run, repair, expectRollback,
  };
}

test('owner instructions restrict the destination without authorizing a push through a question', () => {
  const { store, wo } = fixture('README.md');
  for (const [i, [text, expected]] of ([
    ['仅推送分支', 'preview'], ['Push to a branch for review', 'preview'], ['Do not push', 'local'],
    ['如果做个分支，然后推到 GitHub？', 'local'], ['/ship', 'ship'], ['/preview', 'preview'], ['/local', 'local'],
  ] as const).entries()) {
    store.operatorNotes.add(wo.id, text, new Date(1000 * i).toISOString());
    expect(deliveryScope(store, wo.id)).toBe(expected);
  }
});

test('an owner discussion can limit automatic delivery to a verified remote branch until a later explicit release', async () => {
  const f = fixture('README.md');
  const git = f.git.bind(null, f.repoRoot);
  f.addOrigin();
  const main = git('rev-parse', 'main');
  const asked = f.store.discussions.ask({ workOrderId: f.wo.id, question: '你先写一个分支。然后推到 GitHub 上面去，然后给给这个 readme 的链接我' });
  f.store.discussions.answer(asked.id, { answer: '允许合入主干' });
  const { workOrder } = await f.run();
  expect(workOrder).toMatchObject({ status: 'ready_review', workerError: null });
  const branch = sanitizeWorktreeBranch(f.wo.id);
  expect(workOrder.workerSummary).toContain(branch);
  expect(git('ls-remote', 'origin', 'refs/heads/' + branch)).toStartWith(f.candidate);
  expect(f.store.deliveries.list(f.wo.id).at(-1)).toMatchObject({
    status: 'succeeded', candidateSha: f.candidate, deployed: false, merged: false,
    receipt: expect.stringContaining('shipbox-preview-v1'),
  });
  const reporter = f.store.operatorNotes.add(f.wo.id, '/ship', undefined, 'thread');
  f.store.operatorNotes.markDelivered(reporter.id, 'live');
  const manual = { ...f, workOrder, execCmd: defaultExecCmd, shipCommand: 'git push origin main' };
  for (const trigger of ['manual', 'recover'] as const) expect((await shipWorkOrder({ ...manual, trigger })).ok).toBe(false);
  expect(git('ls-remote', 'origin', 'refs/heads/main')).toStartWith(main);
  expect(git('rev-parse', 'main')).toBe(main);
  expect(f.events.join(',')).not.toContain('deploy');
  const allow = f.store.operatorNotes.request(f.wo.id, '允许合入主干');
  f.store.operatorNotes.markDelivered(allow.id, 'next_round');
  const result = await shipWorkOrder(manual);
  expect(result.ok, result.message).toBe(true);
  expect(git('ls-remote', 'origin', 'refs/heads/main')).not.toStartWith(main);
});

test('a local preview cannot publish even if a reporter asks for a push', async () => {
  const f = fixture('README.md');
  f.store.discussions.ask({ workOrderId: f.wo.id, question: '先给我看这个分支，不要推到 GitHub，别合入主干。' });
  const request = f.store.operatorNotes.add(f.wo.id, '/preview', undefined, 'thread', [], 'reporter');
  f.store.operatorNotes.markDelivered(request.id, 'live');
  const { workOrder } = await f.run();
  expect(workOrder.status).toBe('ready_review');
  expect(workOrder.workerSummary).toContain('保留在本机');
  expect(workOrder.workerError).toBeNull();
  expect(f.events).not.toContain('deploy:v1');
  expect(f.store.deliveries.list(f.wo.id).at(-1)).toMatchObject({ merged: false, pushed: false, deployed: false });
});

test('a new instruction before merge pauses delivery without a failure or automatic repair', async () => {
  const f = fixture();
  const { workOrder } = await f.run({
    onPhaseChange(phase) {
      if (phase === 'shipping') f.store.operatorNotes.add(f.wo.id, '先确认门店范围');
    },
  });
  expect(workOrder.status).toBe('ready_review');
  expect(workOrder.workerError).toContain('新补充');
  expect(f.store.runs.list(f.wo.id)).toMatchObject([{ status: 'ready_review' }]);
  expect(f.store.deliveries.list(f.wo.id)).toMatchObject([{ status: 'cancelled', merged: false, deployed: false }]);
  expect(f.store.listWorkOrderEvents(f.wo.id).some(e => e.kind === 'ship_failed')).toBe(false);
  expect(f.events.some(e => e.startsWith('deploy:'))).toBe(false);
});

test('a worker without the shipbox-worker result protocol cannot auto-deliver commits', async () => {
  const f = fixture();
  const { workOrder } = await f.run({ modelText: 'USER_SUMMARY: 已调整资料页 v2。' });
  expect(workOrder.status).toBe('ready_review');
  expect(workOrder.workerError).toContain('shipbox-worker');
  expect(f.events.some(e => e.startsWith('deploy:'))).toBe(false);
  expect(f.store.deliveries.list(f.wo.id)).toEqual([]);
});

test('a worker can flag a material change outside watched paths without deciding the verdict', async () => {
  const f = fixture('src/lookup.ts');
  const risk = '按手机号查客档的次数上限从每小时 20 次提高到 100 次。';
  const { workOrder } = await f.run({
    modelText: deliver('已调整查询次数。', undefined, risk),
    reviewHighRisk: async ({ promptText }) => {
      f.events.push('review');
      expect(promptText).toContain(risk);
      expect(promptText).toContain('src/lookup.ts');
      return { text: '{"verdict":"pass"}', costCny: 0.25 };
    },
  });
  expect(f.events).toEqual(['review', 'deploy:v1']);
  expect(workOrder.workerCostCny).toBe(5.25);
  expect(workOrder.workerSummary).toContain(risk);
  expect(f.store.listOutbox()[0]!.payload.resolutionNote).toBe('已调整查询次数。');
});

test('a compiler failure in project verification is fixed before review in the same session', async () => {
  const f = fixture();
  const verification = 'grep -q v3 web/src/auth/Profile.tsx || { echo "error TS2339: missing field" >&2; exit 1; }';
  let fixed = '';
  const { workOrder } = await f.run({
    verifyCommand: verification,
    execCmd: (cmd, args, opts) => args[1] === verification ? defaultExecCmd(cmd, args, opts) : f.execCmd(cmd, args, opts),
    repairDeployGate: async ({ promptText }) => {
      expect(promptText).toContain('TS2339');
      fixed = f.commit(ui, 'v3');
      return { text: deliver('已补齐字段。'), costCny: 0.5 };
    },
  });
  expect(workOrder.resolutionKind).toBe('deployed');
  expect(f.store.listOutbox()[0]!.payload.resolutionNote).toBe('已补齐字段。');
  expect(f.events).toEqual(['preflight:v2', 'preflight:v3', 'proof:v3', 'deploy:v3']);
  expect(f.store.deliveries.list(f.wo.id)).toMatchObject([
    { status: 'blocked', candidateSha: f.candidate }, { status: 'succeeded', candidateSha: fixed },
  ]);
  expect(f.store.runs.list(f.wo.id)).toMatchObject([{ status: 'shipped', costCny: 1.5 }]);
});

test('a repair can read the cause above long output, and an unchanged commit gets one more run', async () => {
  const cause = 'FAIL: page stayed empty for 30s';
  const output = `${cause}\n${'    at wrapper (node:events:639:12)\n'.repeat(60)}error: script "check:strict" exited with code 1`;
  for (const failures of [1, 5]) {
    const f = fixture();
    f.deployErrors.push(...Array(failures).fill(output));
    const seen: string[] = [];
    const { workOrder } = await f.run({
      repairDeployGate: async ({ promptText }) => {
        expect(promptText).not.toContain(cause);
        seen.push(readFileSync(/\S+\.log/.exec(promptText)![0], 'utf8'));
        return { text: deliver('已调整资料页 v2。'), costCny: 0.1 };
      },
    });
    expect(seen.every(text => text.includes(cause))).toBe(true);
    expect(workOrder.status).toBe(failures === 1 ? 'shipped' : 'ready_review');
    expect(f.events.filter(event => event === 'deploy:v2')).toHaveLength(2);
    expect(workOrder.workerError ?? '').not.toContain('.log');
  }
});

test('a repair without a worker block can update its own build script and keep the deliver decision', async () => {
  const script = 'scripts/publish-nas-release.ts';
  const f = fixture(script);
  f.deployErrors.push(`${script}(5,1): error TS2322: bad arg`);
  const { workOrder } = await f.run({
    repairDeployGate: async () => {
      f.commit(script, 'export const rule = "eslint-disable";');
      return { text: '已补齐字段并通过检查。', costCny: 0.5 };
    },
  });
  expect(workOrder.status).toBe('shipped');
  expect(workOrder.workerError).toBeNull();
  expect(f.events.filter(e => e.startsWith('deploy:'))).toHaveLength(2);
  expect(f.store.listOutbox()[0]!.payload.resolutionNote).toBe('已调整资料页 v2。');
});

test('unconfirmed activation stays in review without a customer reply or agent-driven redeployment', async () => {
  const f = fixture();
  const deploymentCheckCommand = '/test/observe-deployment';
  f.deployErrors.push('FAIL: missing release note');
  let repairs = 0;
  const { workOrder } = await f.run({
    deploymentCheckCommand,
    execCmd: (cmd, args, opts) => cmd === deploymentCheckCommand
      ? Promise.resolve({ exitCode: 0, stdout: f.candidate.slice(0, 7), stderr: '' })
      : f.execCmd(cmd, args, opts),
    repairDeployGate: async () => { repairs++; return { text: '', costCny: null }; },
  });
  expect(workOrder.status).toBe('ready_review');
  expect(workOrder.workerError).toContain('上线待核实');
  expect(repairs).toBe(0);
  expect(f.events.filter(e => e.startsWith('deploy:'))).toEqual(['deploy:v2']);
  expect(f.store.deliveries.list(f.wo.id)).toMatchObject([{ status: 'deployment_unknown', deployed: false }]);
  expect(f.store.listOutbox()).toEqual([]);
});

test('release-note repair keeps the actual proof commit, timestamp and cost', async () => {
  const f = fixture();
  f.deployErrors.push(`FAIL: without a release note\nChanged watched files:\n  - ${ui}`);
  let repaired = '';
  const { workOrder, costCny } = await f.run({
    repairDeployGate: async () => {
      repaired = f.commit(release, '{}');
      return { text: deliver('已补充发布说明。'), costCny: 0.35 };
    },
  });
  expect(f.events).toEqual(['preflight:v2', 'proof:v2', 'deploy:v2', 'preflight:v2', 'deploy:v2']);
  expect(workOrder.status).toBe('shipped');
  expect(workOrder.proof?.commitSha).toBe(f.candidate);
  expect(f.proofsAtDeploy).toEqual([workOrder.proof!, workOrder.proof!]);
  expect(f.store.deliveries.list(f.wo.id)).toMatchObject([
    { status: 'failed', candidateSha: f.candidate, proofCommitSha: f.candidate, proofOutcome: 'passed' },
    { status: 'succeeded', candidateSha: repaired, proofCommitSha: f.candidate, proofOutcome: 'passed' },
  ]);
  expect(costCny).toBe(1.35);
  expect(f.store.runs.get(f.wo.activeRunId!)?.costCny).toBe(1.35);
  expect(workOrder.workerCostCny).toBe(5.35);
  expect(workOrder.workerSummary).not.toContain('沙箱验图');
});

test('a note-only repair does not repeat a failed capture or feed its output back to workers', async () => {
  const f = fixture(ui, () => { throw new Error('sandbox unavailable'); });
  const captured = f.commit(release, '{"title":"profile"}');
  f.deployErrors.push([
    `FAIL: Release note missing required L1 structured decision fields (${release}).`,
    'Next step: re-run `shipbox release write --append --why "fix"`.',
  ].join('\n'));
  const { workOrder } = await f.run({
    repairDeployGate: async () => {
      f.commit(release, '{"title":"profile","why":"fix"}');
      return { text: deliver('已补充发布说明。'), costCny: 0.35 };
    },
  });
  expect(f.events).toEqual(['preflight:v2', 'proof:v2', 'deploy:v2', 'preflight:v2', 'deploy:v2']);
  expect(workOrder.status).toBe('shipped');
  expect(workOrder.proof).toMatchObject({ commitSha: captured, reason: 'sandbox unavailable' });
  expect(workOrder.workerSummary).not.toContain('sandbox unavailable');
});

test('Rex takeover during proof prevents any subsequent write or deployment by the old worker', async () => {
  const f = fixture(ui, () => {
    claimWorkOrderExecution(f.store, f.wo.id, {
      ownerKind: 'rex', ownerRef: 'block:rex', trigger: 'rex', expectedEpoch: f.wo.executionEpoch,
    });
  });
  await expect(f.run()).rejects.toThrow(ExecutionOwnershipError);
  expect(f.events).toEqual(['proof:v2']);
  expect(f.store.getWorkOrder(f.wo.id)).toMatchObject({ manualControl: true, sessionRef: 'block:rex', workerCostCny: 5 });
  expect(f.store.deliveries.list(f.wo.id)[0]).toMatchObject({ status: 'cancelled', proofOutcome: null });
  expect(f.store.listOutbox()).toHaveLength(0);
});

test('a missing sandbox label stays internal and delivery still runs the independent review', async () => {
  const f = fixture();
  const { workOrder, costCny } = await f.run({
    execCmd: async (cmd, args, options) => {
      const result = await f.execCmd(cmd, args, options);
      if (cmd !== '/bin/sh') return result;
      const report = JSON.parse(result.stdout);
      report.ok = false;
      report.captures[0].assertionErrors = ['缺少门店客服'];
      return { ...result, exitCode: 1, stdout: JSON.stringify(report) };
    },
    reviewHighRisk: async () => { f.events.push('review'); return { text: 'RISK_REVIEW_VERDICT: PASS', costCny: 1 }; },
    repairDeployGate: async () => { f.events.push('edit'); return { text: deliver('改写验收目标', { expectTexts: [] }), costCny: 1 }; },
  });
  expect(f.events).toEqual(['preflight:v2', 'proof:v2', 'review', 'deploy:v2']);
  expect(workOrder.status).toBe('shipped');
  expect(workOrder.workerError).toBeNull();
  expect(workOrder.proof?.reason).toContain('缺少门店客服');
  expect(costCny).toBe(2);
  expect(workOrder.proof?.screenshots).toHaveLength(1);
  expect(f.store.deliveries.list(f.wo.id)).toMatchObject([
    { status: 'succeeded', requiredChecks: ['release_note', 'high_risk'], proofOutcome: 'failed_dom', proofCommitSha: f.candidate },
  ]);
});

test('a capture outage neither blocks shipping nor overrides an independent review finding', async () => {
  for (const blocked of [false, true]) {
    const f = fixture(ui, () => { throw new Error('sandbox offline'); });
    const { workOrder } = await f.run({
      reviewHighRisk: blocked ? async () => ({ text: 'RISK_REVIEW_VERDICT: BLOCK: 缺少权限校验', costCny: 0.25 }) : undefined,
    });
    expect(workOrder.proof).toMatchObject({ outcome: 'error_bypassed', reason: 'sandbox offline', screenshots: [] });
    expect(workOrder.status).toBe(blocked ? 'ready_review' : 'shipped');
    if (blocked) expect(workOrder.workerError).toContain('缺少权限校验');
  }
});

test('a real code repair gets fresh evidence and high-risk review before another deployment', async () => {
  const f = fixture();
  f.deployErrors.push('error TS2339: missing field');
  let repaired = '';
  const { workOrder } = await f.run({
    reviewHighRisk: async ({ promptText }) => {
      f.events.push('review');
      const text = promptText.includes('+v3') ? 'RISK_REVIEW_VERDICT: BLOCK: 新版本缺少权限校验' : 'RISK_REVIEW_VERDICT: PASS';
      return { text, costCny: 0.25 };
    },
    repairDeployGate: async () => {
      repaired = f.commit(ui, 'v3');
      return { text: deliver('已调整资料页 v3。', { expectTexts: [] }, '未登录时也能访问资料页'), costCny: 0.4 };
    },
  });
  expect(f.events).toEqual(['preflight:v2', 'proof:v2', 'review', 'deploy:v2', 'preflight:v3', 'proof:v3', 'review']);
  expect(f.captures.every(cmd => cmd.includes('旧版'))).toBe(true);
  expect(workOrder.status).toBe('ready_review');
  expect(workOrder.workerCostCny).toBe(5.9);
  expect(workOrder.workerSummary).toContain('未登录时也能访问资料页');
  expect(workOrder.workerError).toContain('新版本缺少权限校验');
  expect(workOrder.workerSummary).not.toMatch(/资料页 v2|审查通过/);
  expect(f.store.deliveries.list(f.wo.id)).toMatchObject([
    { status: 'failed', proofOutcome: 'passed', proofCommitSha: f.candidate },
    { status: 'blocked', candidateSha: repaired, proofOutcome: 'passed', proofCommitSha: repaired },
  ]);
});

test('an uncommitted change during capture invalidates the evidence and blocks deployment', async () => {
  const f = fixture(ui, () => writeFileSync(path.join(f.worktreePath, ui), 'local changes'));
  const { workOrder } = await f.run();
  expect(workOrder).toMatchObject({ status: 'ready_review', proof: null });
  expect(workOrder.workerError).toContain('工作区或候选提交已变更');
  expect(f.store.deliveries.list(f.wo.id)[0]).toMatchObject({ status: 'blocked', proofCommitSha: null, proofOutcome: null });
  expect(f.events).toEqual(['proof:v2']);
});

test('a disconnected high-risk reviewer pauses delivery while a low-risk change continues', async () => {
  const reviewHighRisk = async () => { throw new Error('ACP provider unavailable'); };
  const risky = fixture('migrations/42.sql');
  const reviewed = await risky.run({
    reviewHighRisk, repairDeployGate: async () => { throw new Error('review failure is not a code change'); },
  });
  expect(reviewed.workOrder.status).toBe('ready_review');
  expect(reviewed.workOrder.workerError).toContain('高风险语义审查未完成，已暂停自动交付');
  expect(risky.store.deliveries.list()).toMatchObject([{ status: 'blocked', merged: false, deployed: false }]);
  expect(risky.events.filter(e => e.startsWith('deploy:'))).toHaveLength(0);
  expect(reviewed.workOrder.workerSummary).toContain('ACP provider unavailable');
  expect(reviewed.workOrder.workerSummary).not.toContain('审查通过');
  const other = fixture('src/index.ts');
  const safe = await other.run({ reviewHighRisk });
  expect(safe.workOrder.status).toBe('shipped');
  expect(safe.workOrder.workerSummary).not.toContain('ACP provider unavailable');
});

test('a new instruction before merge is consumed in the same warm session and ships updated code', async () => {
  const f = fixture();
  let injected = false;
  let updatedSha = '';
  const { workOrder } = await f.run({
    onPhaseChange(phase) {
      if (phase === 'shipping' && !injected) {
        injected = true;
        f.store.operatorNotes.add(f.wo.id, '按钮文案改成保存并提交');
      }
    },
    consumePendingNotes: async ({ promptText }) => {
      expect(promptText).toContain('按钮文案改成保存并提交');
      updatedSha = f.commit(ui, 'v3');
      return { text: deliver('已更新资料页并修改按钮文案。'), costCny: 0.4 };
    },
  });
  expect(workOrder.status).toBe('shipped');
  expect(workOrder.resolutionKind).toBe('deployed');
  expect(workOrder.workerCostCny).toBe(5.4);
  expect(f.store.operatorNotes.pending(f.wo.id)).toHaveLength(0);
  expect(f.store.operatorNotes.list(f.wo.id)[0]?.delivery).toBe('live');
  expect(f.events).toEqual(['proof:v2', 'proof:v3', 'deploy:v3']);
  expect(f.store.deliveries.list(f.wo.id)).toMatchObject([
    { status: 'cancelled', candidateSha: f.candidate, deployed: false },
    { status: 'succeeded', candidateSha: updatedSha, deployed: true },
  ]);
});

test('a note arriving during deployment finishes the active deploy honestly, then continues in the same session', async () => {
  for (const needsFollowupCommit of [false, true]) {
    const f = fixture();
    let injected = false;
    let followupSha = '';
    const { workOrder } = await f.run({
      execCmd: async (cmd, args, options) => {
        if (cmd === 'sh' && args[1] === 'publish' && !injected) {
          injected = true;
          f.store.operatorNotes.add(f.wo.id, needsFollowupCommit ? '再补一个返回按钮' : '收到，谢谢', undefined, 'fb_follow');
        }
        return f.execCmd(cmd, args, options);
      },
      consumePendingNotes: async ({ promptText }) => {
        expect(promptText).toContain('上一轮修改已部署上线');
        if (needsFollowupCommit) {
          followupSha = f.commit(ui, 'v3');
          return { text: deliver('已补充返回按钮。'), costCny: 0.3 };
        }
        return { text: deliver('已确认此前修改满足需求，无需再改。'), costCny: 0.1 };
      },
    });
    expect(workOrder.status).toBe('shipped');
    expect(workOrder.resolutionKind).toBe('deployed');
    expect(f.store.operatorNotes.pending(f.wo.id)).toHaveLength(0);
    if (needsFollowupCommit) {
      expect(f.events.filter(e => e.startsWith('deploy:'))).toEqual(['deploy:v2', 'deploy:v3']);
      expect(f.store.deliveries.list(f.wo.id)).toMatchObject([
        { status: 'succeeded', candidateSha: f.candidate, merged: true, deployed: true },
        { status: 'succeeded', candidateSha: followupSha, merged: true, deployed: true },
      ]);
    } else {
      expect(f.events.filter(e => e.startsWith('deploy:'))).toEqual(['deploy:v2']);
      expect(f.store.deliveries.list(f.wo.id)).toMatchObject([
        { status: 'succeeded', candidateSha: f.candidate, merged: true, deployed: true },
      ]);
    }
  }
});

test('a note arriving during finishShipment git inspection is not lost, and legacy QUESTION continuation pauses safely', async () => {
  const f = fixture();
  let lateInjected = false;
  const { workOrder } = await f.run({
    execCmd: async (cmd, args, options) => {
      if (cmd === 'git' && args[0] === 'diff-tree' && !lateInjected) {
        lateInjected = true;
        f.store.operatorNotes.add(f.wo.id, '还要确认权限口径', undefined, 'fb_late');
      }
      return f.execCmd(cmd, args, options);
    },
    consumePendingNotes: async () => ({ text: 'QUESTION: 请确认是否对所有门店生效？', costCny: 0.1 }),
  });
  expect(workOrder.status).toBe('ready_review');
  expect(workOrder.workerError).toContain('业务追问');
  expect(f.store.operatorNotes.pending(f.wo.id)).toHaveLength(0);
  expect(f.store.deliveries.list(f.wo.id)).toMatchObject([
    { status: 'succeeded', candidateSha: f.candidate, merged: true, deployed: true },
  ]);
  expect(f.store.listOutbox()).toHaveLength(0);
});

test('a timed-out deploy repair with uncommitted trial edits rolls back cleanly so a later sibling deploy converges it', async () => {
  const f = fixture('src/lookup.ts');
  const { git, env } = f;
  f.addOrigin();
  const pushedCandidate = f.commit('.gitignore', '.env');
  writeFileSync(path.join(f.worktreePath, '.env'), 'KEEP_ME=1\n');

  const { workOrder } = await f.run({
    shipCommand: 'git push origin main && echo \'error: script "check:strict" exited with code 1\' >&2 && exit 1',
    execCmd: (cmd, args, opts) => cmd === 'sh' ? defaultExecCmd(cmd, args, { ...opts, env }) : f.execCmd(cmd, args, opts),
    repairDeployGate: async () => {
      writeFileSync(path.join(f.worktreePath, 'src/lookup.ts'), 'broken experiment\n');
      writeFileSync(path.join(f.worktreePath, 'scratch.tmp'), 'temp debug\n');
      throw new Error("ACP request 'session/prompt' timed out after 300000ms");
    },
  });
  expect(workOrder.status).toBe('ready_review');
  expect(workOrder.workerError).toContain("ACP request 'session/prompt' timed out after 300000ms");
  expect(workOrder.workerError).not.toContain('自修后工作区有未提交改动');
  f.expectRollback(pushedCandidate);
  expect(readFileSync(path.join(f.worktreePath, '.env'), 'utf8')).toBe('KEEP_ME=1\n');

  const siblingWt = resolveWorktreePath(f.homeDir, 'demo', 'wo_sibling');
  git(f.repoRoot, 'worktree', 'add', '-b', sanitizeWorktreeBranch('wo_sibling'), siblingWt, 'main');
  f.commit('src/sibling.ts', 'ok', siblingWt);
  const sibling = transitionWorkOrder(f.store, {
    id: 'wo_sibling', appId: 'demo', title: '后续正常上线工单', track: 'B', status: 'ready_review',
    worktreePath: siblingWt, primaryThreadId: 'thread_sib', threadIds: ['thread_sib'],
  });
  const shipped = await shipWorkOrder({
    workOrder: sibling, repoRoot: f.repoRoot, store: f.store, homeDir: f.homeDir,
    shipCommand: 'git push origin main && echo DEPLOYED',
    execCmd: (cmd, args, opts) => defaultExecCmd(cmd, args, { ...opts, env }),
  });
  expect(shipped.ok).toBe(true);
  expect(shipped.convergedWorkOrderIds).toEqual([f.wo.id]);
  expect(f.store.getWorkOrder(f.wo.id)).toMatchObject({ status: 'shipped', resolutionKind: 'deployed', worktreePath: null });
});

test('a failed deploy repair that already created a new commit preserves both the commit and dirty edits', async () => {
  const f = fixture('src/lookup.ts');
  f.deployErrors.push('error TS2339: missing field');
  let repairCommit = '';
  const { workOrder } = await f.run({
    repairDeployGate: async () => {
      repairCommit = f.commit('src/lookup.ts', 'partial commit');
      writeFileSync(path.join(f.worktreePath, 'src/lookup.ts'), 'dirty followup\n');
      throw new Error('ACP disconnected after commit');
    },
  });
  expect(workOrder.status).toBe('ready_review');
  expect(workOrder.workerError).toContain('ACP disconnected after commit');
  expect(workOrder.workerError).toContain('工作区仍有未提交改动');
  expect(f.git(f.worktreePath, 'rev-parse', 'HEAD')).toBe(repairCommit);
  expect(readFileSync(path.join(f.worktreePath, 'src/lookup.ts'), 'utf8')).toBe('dirty followup\n');
});

test('deploy-gate repair that modifies a protected infra script outside branch scope is rejected and rolled back', async () => {
  const f = fixture('server/finance/ledger.ts');
  f.deployErrors.push('server/finance/ledger.ts(10,3): error TS2339: missing field');
  const { workOrder } = await f.run({
    repairDeployGate: async () => {
      f.commit('web/verify-kit.mjs', 'export const hacked = true;');
      return { text: deliver('修改校验脚本绕过报错。'), costCny: 0.4 };
    },
  });
  expect(workOrder.status).toBe('ready_review');
  expect(workOrder.workerError).toContain('自修越界修改了本工单未涉及的公共门禁或构建脚本：web/verify-kit.mjs');
  f.expectRollback();
  expect(f.events.filter(e => e.startsWith('deploy:'))).toHaveLength(1);
});

test('release check failing exclusively on unrelated watched files skips deploy-gate repair with zero calls', async () => {
  const f = fixture('server/finance/ledger.ts');
  f.commit('release-notes/2026-12-17-ledger.json', '{"title":"ledger"}');
  f.deployErrors.push([
    'FAIL: Changed 1 watched file(s) without a release note',
    'Changed watched files:',
    '  - web/src/shell/NotificationBell.tsx',
    'Next step: run `shipbox release write --title "<summary>" --item "<change>"`',
  ].join('\n'));
  let repairCalls = 0;
  const { workOrder } = await f.run({
    repairDeployGate: async () => {
      repairCalls += 1;
      return { text: deliver('不应调用'), costCny: 0.5 };
    },
  });
  expect(repairCalls).toBe(0);
  expect(workOrder.status).toBe('ready_review');
  expect(workOrder.workerError).toContain('web/src/shell/NotificationBell.tsx');
});

test('a repair cannot rewrite the candidate commit', async () => {
  const f = fixture('src/lookup.ts');
  const result = await f.repair(async () => {
    writeFileSync(path.join(f.worktreePath, 'src/lookup.ts'), 'amended\n');
    f.git(f.worktreePath, 'commit', '-am', 'rewrite', '--amend');
    return { text: deliver('已修正提交。'), costCny: 0.2 };
  });
  expect(result.ok).toBe(false);
  expect(result.reason).toContain('自修改写了已有提交历史');
  f.expectRollback();
});

test('an unresolved repair rolls back even after committing', async () => {
  const f = fixture('src/lookup.ts');
  const result = await f.repair(async () => {
    f.commit('src/lookup.ts', 'speculative fix');
    return { text: 'CONFLICT_UNRESOLVED: 需要人工确认业务口径', costCny: 0.2 };
  });
  expect(result.ok).toBe(false);
  expect(result.reason).toContain('需要人工确认业务口径');
  f.expectRollback();
});

test('repairs cannot disable type checks or skip tests', async () => {
  const f = fixture('src/lookup.ts');
  for (const [file, content, label] of [
    ['src/lookup.ts', '// @ts-nocheck\nexport const x = 1;', '@ts-nocheck'],
    ['src/lookup.test.ts', 'test.skip("flaky", () => {});', 'test.skip('],
  ] as const) {
    const result = await f.repair(async () => {
      f.commit(file, content);
      return { text: deliver('已跳过报错。'), costCny: 0.2 };
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain(file);
    expect(result.reason).toContain(label);
    f.expectRollback();
  }
});

test('a failed repair with dirty edits still rolls back a committed suppression', async () => {
  const f = fixture('src/lookup.ts');
  f.deployErrors.push('error TS2339: missing field');
  const { workOrder } = await f.run({
    repairDeployGate: async () => {
      f.commit('src/lookup.ts', '// @ts-ignore\nexport const x = 1;');
      writeFileSync(path.join(f.worktreePath, 'src/lookup.ts'), 'leftover dirty\n');
      throw new Error('ACP failed after bypass commit');
    },
  });
  expect(workOrder.status).toBe('ready_review');
  expect(workOrder.workerError).toContain('自修试图通过禁用类型/Lint 检查或跳过测试绕过门禁：src/lookup.ts: // @ts-ignore');
  f.expectRollback();
});

test('conflict repair may keep a pre-existing @ts-expect-error from main', async () => {
  const f = fixture('src/lookup.ts');
  const legacy = '// @ts-expect-error legacy main line\nexport const m = 1;';
  f.commit('src/lookup.ts', legacy, f.repoRoot);
  const result = await f.repair(async () => {
    writeFileSync(path.join(f.worktreePath, 'src/lookup.ts'), `${legacy}\nexport const fixed = true;\n`);
    f.git(f.worktreePath, 'add', 'src/lookup.ts');
    f.git(f.worktreePath, 'commit', '--no-edit');
    return { text: deliver('已解决冲突并保留主干改动。'), costCny: 0.3 };
  });
  expect(result.ok).toBe(true);
  expect(result.reason).toBeUndefined();
});

test('with recovery on, a review runs again after a dropped connection and its finding is fixed in the same session', async () => {
  const f = fixture();
  let fixed = '';
  let dropped = false;
  const { workOrder } = await f.run({
    autoRecover: true,
    reviewHighRisk: async ({ promptText }) => {
      f.events.push('review');
      if (!dropped) { dropped = true; throw new Error('ACP provider unavailable'); }
      return { text: `RISK_REVIEW_VERDICT: ${promptText.includes('+v3') ? 'PASS' : 'BLOCK: 缺少权限校验'}`, costCny: 0.25 };
    },
    repairDeployGate: async ({ promptText }) => {
      expect(promptText).toContain('缺少权限校验');
      fixed = f.commit(ui, 'v3');
      return { text: deliver('已补上权限校验。'), costCny: 0.4 };
    },
  });
  expect(f.events).toEqual(['preflight:v2', 'proof:v2', 'review', 'review', 'preflight:v3', 'proof:v3', 'review', 'deploy:v3']);
  expect(workOrder.status).toBe('shipped');
  expect(f.store.deliveries.list(f.wo.id)).toMatchObject([{ status: 'blocked' }, { status: 'succeeded', candidateSha: fixed }]);
});

test('a worker may dispute a finding once, and the reviewer has the last word', async () => {
  for (const convinced of [true, false]) {
    const f = fixture();
    let repairs = 0;
    const { workOrder } = await f.run({
      autoRecover: true,
      reviewHighRisk: async ({ promptText }) => ({
        text: convinced && promptText.includes('路由中间件已校验') ? 'RISK_REVIEW_VERDICT: PASS' : 'RISK_REVIEW_VERDICT: BLOCK: 缺少权限校验',
        costCny: 0.1,
      }),
      repairDeployGate: async () => {
        repairs++;
        return { text: deliver('已调整资料页 v2。', undefined, '路由中间件已校验，见 src/router.ts'), costCny: 0.1 };
      },
    });
    expect(repairs).toBe(convinced ? 1 : 2);
    expect(workOrder.status).toBe(convinced ? 'shipped' : 'ready_review');
    expect(f.events.some(e => e.startsWith('deploy:'))).toBe(convinced);
  }
});

test('a decision found during repair waits for the owner and keeps the commits', async () => {
  const defer = ['```shipbox-worker', JSON.stringify({
    version: 1, action: 'defer', userSummary: '需要先确认谁能看到成本价。', deferReason: '店员是否可以看到成本价：可以则保留列，不可以则隐藏。',
  }), '```'].join('\n');
  for (const autoRecover of [true, false]) {
    const f = fixture();
    const { workOrder } = await f.run({
      autoRecover,
      deploymentCheckCommand: null,
      reviewHighRisk: async () => ({ text: 'RISK_REVIEW_VERDICT: BLOCK: 店员能看到成本价', costCny: 0.1 }),
      repairDeployGate: async () => ({ text: defer, costCny: 0.1 }),
    });
    expect(workOrder).toMatchObject(autoRecover
      ? { status: 'needs_human', kind: 'feedback', nextStep: { kind: 'owner', issue: expect.stringContaining('店员是否可以看到成本价') }, worktreePath: f.worktreePath }
      : { status: 'ready_review' });
    expect(f.events.some(e => e.startsWith('deploy:'))).toBe(false);
  }
});

test('reuses passed high-risk review across exempt repairs and re-reviews on production edits or new notes', async () => {
  const f = fixture();
  let reviewCalls = 0;
  f.deployErrors.push('error TS2339: missing test field');
  const res = await f.run({
    reviewHighRisk: async () => {
      reviewCalls += 1;
      return { text: '{"verdict":"pass","reason":"权限未放宽"}', costCny: 0.75 };
    },
    repairDeployGate: async () => {
      f.commit('tests/profile.test.ts', 'export const ok = true;');
      f.commit(release, '{"title":"profile"}');
      return { text: deliver('已补测试和发布说明。'), costCny: 0.25 };
    },
  });
  expect(res.workOrder.status).toBe('shipped');
  expect(reviewCalls).toBe(1);
  // initial costCny (1) + review (0.75) + repair (0.25) = 2 (no double-charged review)
  expect(res.costCny).toBe(2);

  // Repair editing an unmatched production file, matched high-risk file, or new SQL migration must re-review.
  const f2 = fixture();
  let reviewCalls2 = 0;
  f2.deployErrors.push('error TS2339: caller', 'error TS2339: auth', 'error TS2339: sql');
  const res2 = await f2.run({
    reviewHighRisk: async () => {
      reviewCalls2 += 1;
      return { text: '{"verdict":"pass","reason":"已复核"}', costCny: 0.5 };
    },
    repairDeployGate: async () => {
      if (reviewCalls2 === 1) f2.commit('src/routes/orders.ts', 'export const x = 1;');
      else if (reviewCalls2 === 2) f2.commit(ui, 'v3');
      else f2.commit('server/migrations/001_init.sql', 'CREATE TABLE items (id int);');
      return { text: deliver('已修复。'), costCny: 0.1 };
    },
  });
  expect(res2.workOrder.status).toBe('shipped');
  expect(reviewCalls2).toBe(4);
  expect(res2.costCny).toBe(3.3);

  // consumePendingNotes producing a new commit clears previousReview even for an exempt doc edit.
  const f3 = fixture();
  let reviewCalls3 = 0;
  let queuedNote = false;
  const res3 = await f3.run({
    reviewHighRisk: async () => {
      reviewCalls3 += 1;
      if (!queuedNote) {
        queuedNote = true;
        f3.store.operatorNotes.add(f3.wo.id, '补充说明文档');
      }
      return { text: '{"verdict":"pass","reason":"已核验"}', costCny: 0.4 };
    },
    consumePendingNotes: async () => {
      f3.commit('README.md', '# updated');
      return { text: deliver('已补文档。'), costCny: 0.1 };
    },
  });
  expect(res3.workOrder.status).toBe('shipped');
  expect(reviewCalls3).toBe(2);
}, 30_000);

test('checks run on the order merged with main, and a build that breaks there goes to the same session', async () => {
  const f = fixture();
  f.commit('.gitattributes', '*.gen linguist-generated', f.repoRoot);
  f.commit('main.src', 'broken', f.repoRoot);
  const checked: string[] = [];
  const execCmd: ExecCmdFn = async (cmd, args, options) => {
    const read = (file: string) => readFileSync(path.join(options!.cwd!, file), 'utf8').trim();
    if (cmd === 'sh' && args[1] === 'generate') {
      if (read('main.src') === 'broken') return { exitCode: 1, stdout: '', stderr: 'error TS2322: main.src' };
      writeFileSync(path.join(options!.cwd!, 'out.gen'), read(ui) + read('main.src') + '\n');
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'sh' && args[1] === 'verify') {
      checked.push(read('main.src'));
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    return f.execCmd(cmd, args, options);
  };
  const { workOrder } = await f.run({
    execCmd, generateCommand: 'generate', verifyCommand: 'verify',
    repairDeployGate: async ({ promptText }) => {
      expect(promptText).toContain('error TS2322');
      f.commit('main.src', 'fixed');
      return { text: deliver('已调整资料页 v2。'), costCny: 1 };
    },
  });
  expect(checked).toEqual(['fixed']);
  expect(workOrder).toMatchObject({ status: 'shipped', workerError: null });
});
