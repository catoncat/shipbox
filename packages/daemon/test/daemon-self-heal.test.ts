import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import type { ExecCmdFn } from '../src/plugin-rex';
import { DEFAULT_SELF_HEAL_POLICY, DEFAULT_TRIAGE_POLICY } from '../src/policy';
import { ShipboxSelfHealer } from '../src/self-heal';
import { focusSelfHealSession, readSelfHealStatus } from '../src/self-heal-status';
import type { AgentRunnerKind, SelfHealIncident } from '../src/types';
import { transitionWorkOrder } from '../src/work-order-transitions';
import { resolveSidecarLogPath } from '../src/worker-sidecar';
import { probeWorkerActivity } from '../src/worker-activity';
import { createTestHarness } from './helpers';
import { mockAcp } from './mock-acp';
import { git, initGitRepo, silentLogger, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

function writeTranscript(slotHome: string, convId: string, content: string, mtimeSec: number): string {
  const filePath = path.join(slotHome, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  utimesSync(filePath, mtimeSec, mtimeSec);
  return filePath;
}

test('a hot session does not adopt a previous prompt’s children or unclosed tasks', async () => {
  const slotHome = harness.makeTempDir('probe-turn');
  const now = Math.floor(Date.now() / 1000);
  const at = (sec: number) => new Date((now + sec) * 1000).toISOString();
  const old = writeTranscript(slotHome, 'old-agent', '{}\n', now);
  const current = writeTranscript(slotHome, 'new-agent', '{}\n', now - 2);
  const root = writeTranscript(slotHome, 'shared-session', [
    JSON.stringify({ created_at: at(-40), content: old }),
    JSON.stringify({ ...background('shared-session', 42), created_at: at(-39) }),
    JSON.stringify({ created_at: at(-8), content: current }),
    JSON.stringify({ created_at: at(-5), type: 'PLANNER_RESPONSE', status: 'DONE', content: 'USER_SUMMARY: 完成本轮。' }),
  ].join('\n'), now - 5);
  const probe = (sessionId = 'shared-session') => probeWorkerActivity({
    runner: 'agy-acp', slotHome, sessionId, promptStartedAtMs: (now - 10) * 1000,
  });
  const result = await probe();
  expect(result?.activity).toContain('new-agen');
  expect(result?.orphanedTaskCompletion).toBeUndefined();
  await Bun.write(path.join(path.dirname(root), '../tasks/task-42.log'), 'late output');
  expect((await probe())?.activity).toContain('new-agen');

  const nested = writeTranscript(slotHome, 'grandchild', '{}\n', now + 1);
  writeTranscript(slotHome, 'new-agent', JSON.stringify({ content: nested }), now);
  expect((await probe())?.activity).toContain('grandchi');
  expect(await probe('../escape')).toBeNull();
});

function background(session: string, id: number) {
  return {
    created_at: new Date().toISOString(), step_index: id, type: 'GENERIC', status: 'RUNNING',
    content: `Tool is running as a background task with task id: ${session}/task-${id}`,
  };
}

function response(content: string) {
  return { created_at: new Date().toISOString(), step_index: 101, type: 'PLANNER_RESPONSE', status: 'DONE', content };
}

function transcript(...steps: object[]) {
  return steps.map(step => JSON.stringify(step)).join('\n') + '\n';
}

test('a truncated final answer must match the same step and have a genuinely unclosed task', async () => {
  const home = harness.makeTempDir('orphan');
  const sid = 'orphan-session';
  const promptStartedAtMs = Date.now() - 2000;
  const transcriptPath = writeTranscript(home, sid, '', Date.now() / 1000);
  const fullTranscriptPath = path.join(path.dirname(transcriptPath), 'transcript_full.jsonl');
  const inspect = async () => (await probeWorkerActivity({
    runner: 'agy-acp', slotHome: home, sessionId: sid, promptStartedAtMs,
  }))?.orphanedTaskCompletion;
  const finished = { ...response('sender=orphan-session/task-67 finished'), type: 'SYSTEM_MESSAGE' };
  const tail = { ...response('截断摘要'), truncated_fields: ['content'] };
  writeFileSync(transcriptPath, transcript(background(sid, 67), finished, background(sid, 84), tail));
  const final = response('已提交修复。\nUSER_SUMMARY: 支持纯文字改图。');
  writeFileSync(fullTranscriptPath, transcript({ ...final, step_index: 99 }));
  expect(await inspect()).toBeUndefined();
  writeFileSync(fullTranscriptPath, transcript(final));
  expect(await inspect()).toMatchObject({ text: final.content, unclosedTaskIds: [sid + '/task-84'] });

  const killed = { ...response(''), tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: sid + '/task-84' } }] };
  writeFileSync(transcriptPath, transcript(background(sid, 84), killed, final));
  expect(await inspect()).toBeUndefined();
});

test('a stuck ACP call can finish from its transcript only after a genuine final answer', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('orphan-worker');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const incidents: SelfHealIncident[] = [];
  const final = '已完成开发与验收。\nUSER_SUMMARY: 新增纯文字改图能力。';
  const fake = mockAcp(({ sessionId, cwd, sendUpdate, turn }) => {
    if (turn === 1) {
      writeFileSync(path.join(cwd, 'feature.ts'), 'export const textEdit = true;\n');
      git(cwd, 'add', 'feature.ts');
      git(cwd, 'commit', '-m', 'feat: text edit');
    }
    const text = turn === 1 ? final : '```text\nUSER_SUMMARY: 仅示例\n```\n等待后台构建。';
    writeTranscript(homeDir, sessionId, transcript(background(sessionId, 84), response(text)), Date.now() / 1000);
    sendUpdate(text);
    return new Promise<never>(() => {});
  });
  const mgr = new AcpWorkerManager({
    homeDir, agyBin: '/mock/agy', spawnImpl: fake.spawnImpl, logger: silentLogger,
    idleTimeoutMs: 200, orphanedTaskSettleMs: 30, killGraceMs: 10, allowAutoShip: false,
    onIncident: incident => { incidents.push(incident); },
  });
  const run = (id: string) => mgr.runWorkOrder(store.seed(id, 'queued'), { store, repoRoot, homeDir, logger: silentLogger });
  const settled = await run('settled');
  expect(settled.workOrder).toMatchObject({ status: 'ready_review', workerError: null });
  expect(settled.workOrder.workerSummary).toContain('USER_SUMMARY: 新增纯文字改图能力。');
  expect(incidents).toEqual([]);
  const stalled = await run('stalled');
  expect(stalled.error).toMatch(/ACP prompt stalled/i);
  expect(incidents).toMatchObject([{ kind: 'worker_stalled', workOrderId: 'stalled' }]);
  await mgr.dispose();
});

function healing(store: TestStore, enabled: boolean, runner: AgentRunnerKind = 'agy-acp') {
  const homeDir = harness.makeTempDir('healer');
  const shipboxRepo = path.join(homeDir, 'shipbox');
  const daemon = path.join(shipboxRepo, 'packages/daemon');
  mkdirSync(daemon, { recursive: true });
  writeFileSync(path.join(daemon, 'package.json'), '{"name":"@shipbox/daemon"}');
  const alive = new Set<string>();
  let seq = 0;
  const calls: Array<{ args: readonly string[]; cwd?: string }> = [];
  const execCmd: ExecCmdFn = async (_, args, opts) => {
    calls.push({ args, cwd: opts?.cwd });
    const session = { session_id: 'session:main', label: 'shipbox' };
    const ok = (result: object) => ({ exitCode: 0, stdout: JSON.stringify(result), stderr: '' });
    if (args[0] === 'ls') return ok({ sessions: [session] });
    if (args[0] === 'block' && args[1] === 'ls') {
      return ok({ blocks: [...alive].map(block_id => ({ block_id, window_id: 'win:1' })) });
    }
    if (args[0] === 'window' && args[1] === 'new') {
      await Bun.sleep(5);
      const block_id = `block:heal-${++seq}`;
      alive.add(block_id);
      return ok({ ...session, block_id, window_id: 'win:1' });
    }
    return ok({});
  };
  const rex = { homeDir, rexBin: '/mock/rex', execCmd };
  const policy = {
    ...DEFAULT_SELF_HEAL_POLICY, enabled, shipboxRepoPath: shipboxRepo,
    cooldownMs: 60_000, reuseWindowMs: 300_000, maxLaunchesPerHour: 2,
  };
  const start = () => new ShipboxSelfHealer({
    ...rex, store, logger: silentLogger, ...(runner === 'pi' ? {} : { agentBin: '/mock/agent' }), rexLabelBin: '/mock/rex-label',
    getPolicy: () => policy, getRunner: () => runner, nowFn: () => 1_700_000_000_000,
  });
  return { start, rex, calls, alive, shipboxRepo };
}

test('automatic recovery is opt-in, manual recovery records a brief and focuses the selected session', async () => {
  expect(DEFAULT_TRIAGE_POLICY.autoAppendRex).toBe(false);
  expect(DEFAULT_SELF_HEAL_POLICY.enabled).toBe(false);
  using store = new TestStore();
  const { start, rex, calls } = healing(store, false);
  const healer = start();
  const incident: SelfHealIncident = {
    kind: 'auto_ship_failed', appId: 'demo', workOrderId: 'wo_demo', shipCode: 'shipbox_bug', error: 'receipt write failed',
  };
  const auto = await healer.reportIncident(incident);
  expect(auto.outcome).toBe('skipped_disabled');
  expect(existsSync(auto.briefPath!)).toBe(true);
  expect(calls).toHaveLength(0);

  const manual = await healer.reportIncident(incident, { manual: true, focus: true });
  expect(manual.outcome).toBe('spawned_new');
  const snap = await readSelfHealStatus({ ...rex, enabled: false });
  expect(snap.activeSession).toMatchObject({ blockId: manual.blockId, alive: true, workOrderIds: ['wo_demo'] });
  expect(new Set(snap.recentIncidents.map(i => i.briefPath))).toEqual(new Set([auto.briefPath!, manual.briefPath!]));
  expect(snap.recentIncidentCount).toBe(2);
  expect((await focusSelfHealSession(rex)).ok).toBe(true);
  expect(calls.findLast(c => c.args[1] === 'focus')?.args).toContain(manual.blockId!);
});

test('self-heal launches the configured pi runner and its local default model', async () => {
  using store = new TestStore();
  const { start, calls } = healing(store, false, 'pi');
  const res = await start().reportIncident({
    kind: 'auto_ship_failed', appId: 'demo', workOrderId: 'wo_pi', shipCode: 'shipbox_bug', error: 'receipt write failed',
  }, { manual: true });
  expect(res.outcome).toBe('spawned_new');
  const window = calls.find(c => c.args[0] === 'window' && c.args[1] === 'new')!;
  expect(window.args).toContain('pi');
  expect(window.args).not.toContain('--model');
  expect(window.args[window.args.indexOf('--thinking') + 1]).toBe('high');
  expect(window.args).toContain('--approve');
  expect(window.args).toContain('--');
  expect(window.args).not.toContain('-i');
  expect(window.args).not.toContain('/mock/agent');
});

test('only matching blocked orders start one investigation across workers, with persistent launch limits', async () => {
  using store = new TestStore();
  const { start, calls, alive, shipboxRepo } = healing(store, true);
  const healer = start();
  for (const error of ['已手动中止运行', 'ACP client disposed', 'Third-party quota reached. Please switch to Gemini models.']) {
    expect((await healer.reportIncident({ kind: 'worker_failed', appId: 'demo', error })).outcome).toBe('skipped_excluded');
  }
  const deploy = await healer.reportIncident({
    kind: 'auto_ship_failed', appId: 'demo', shipCode: 'deploy_failed', error: 'exit 1',
  });
  expect(deploy.outcome).toBe('skipped_excluded');
  expect(calls).toHaveLength(0);
  const stalled: SelfHealIncident = {
    kind: 'worker_stalled', appId: 'demo', workOrderId: 'wo_1', acpSessionId: 'sess-aaa-1111',
    accountSlot: 11, error: 'ACP prompt stalled (no activity for 600000ms)',
  };
  const failed: SelfHealIncident = { kind: 'worker_failed', appId: 'demo', workOrderId: 'wo_2', error: 'worker exited 137' };
  const park = (failure: SelfHealIncident, id = failure.workOrderId!) => {
    const { appId, error } = failure;
    transitionWorkOrder(store, { id, appId, status: 'needs_human', title: id, track: 'A', workerError: error }, { eventKind: 'run_failed' });
    return { ...failure, workOrderId: id };
  };
  park(stalled);
  park(failed);
  park({ ...failed, error: 'worker exited 143' }, 'other_exit');
  park({ ...failed, appId: 'another' }, 'other_project');
  park(failed, 'fixed');
  store.seed('fixed', 'shipped', { appId: 'demo', workerError: failed.error });
  park(failed, 'manual');
  store.seed('manual', 'needs_human', { appId: 'demo', workerError: failed.error, manualControl: true });
  for (const incident of [stalled, failed, failed]) {
    expect((await healer.reportIncident(incident)).outcome).toBe('skipped_excluded');
  }
  expect(calls).toEqual([]);
  const pair = park(stalled, 'wo_3');
  const results = await Promise.all([healer.reportIncident(stalled), start().reportIncident(pair)]);
  expect(results.map(r => r.outcome).sort()).toEqual(['skipped_cooldown', 'spawned_new']);
  const one = results.find(r => r.outcome === 'spawned_new')!;
  const window = calls.filter(c => c.args[0] === 'window' && c.args[1] === 'new');
  expect(window).toHaveLength(1);
  expect(window[0].cwd).toBe(shipboxRepo);
  const brief = readFileSync(one.briefPath!, 'utf8');
  expect(brief).toContain('.agy-11/.gemini/antigravity-cli/brain/sess-aaa-1111/');
  expect(brief).toContain('wo_1');
  expect(brief).toContain('wo_3');
  expect(brief).not.toContain('wo_2');
  const two = await healer.reportIncident(park(failed, 'wo_4'));
  expect(two).toMatchObject({ outcome: 'appended_existing', blockId: one.blockId });
  expect((await healer.reportIncident(failed)).outcome).toBe('skipped_cooldown');

  alive.clear();
  const restarted = start();
  const group = (error: string) => {
    const item = { ...failed, error };
    park(item, error + '_1');
    return restarted.reportIncident(park(item, error + '_2'));
  };
  expect((await group('HTTP 401')).outcome).toBe('spawned_new');
  alive.clear();
  expect((await group('HTTP 503')).outcome).toBe('skipped_rate_limit');
});

test('incident brief captures latest background task log tail and worker sidecar log tail', async () => {
  using store = new TestStore();
  const { start, rex } = healing(store, false);
  const slotHome = path.join(rex.homeDir, '.agy-11');
  const tasksDir = path.join(slotHome, '.gemini', 'antigravity-cli', 'brain', 'sess-stall-1', '.system_generated', 'tasks');
  mkdirSync(tasksDir, { recursive: true });
  const olderTask = path.join(tasksDir, 'task-10.log');
  const latestTask = path.join(tasksDir, 'task-354.log');
  writeFileSync(olderTask, 'old output\n', 'utf8');
  utimesSync(olderTask, 1_700_000_000, 1_700_000_000);
  writeFileSync(latestTask, '$ bun scripts/check-repo.ts --strict-450\n→ Module reachability & static cycles ... OK\n', 'utf8');
  utimesSync(latestTask, 1_700_000_120, 1_700_000_120);
  const workerLog = resolveSidecarLogPath(rex.homeDir, 'wo_stalled_diag');
  mkdirSync(path.dirname(workerLog), { recursive: true });
  writeFileSync(workerLog, '{"level":"error","msg":"ACP worker stopped","error":"ACP prompt stalled (no activity for 600000ms)"}\n', 'utf8');

  const res = await start().reportIncident({
    kind: 'worker_stalled', appId: 'demo', workOrderId: 'wo_stalled_diag',
    acpSessionId: 'sess-stall-1', accountSlot: 11,
    error: 'ACP prompt stalled (no activity for 600000ms)',
  });
  expect(res.outcome).toBe('skipped_disabled');
  const brief = readFileSync(res.briefPath!, 'utf8');
  expect(brief).toContain('## Latest Background Task');
  expect(brief).toContain('file: task-354.log');
  expect(brief).toContain('Module reachability & static cycles ... OK');
  expect(brief).toContain('## Worker Log');
  expect(brief).toContain('ACP worker stopped');
});

test('readSelfHealStatus marks session resolved once tracked orders reach clean waiting/review/terminal states', async () => {
  using store = new TestStore();
  const { start, rex } = healing(store, true);
  const idleCaptureExec: ExecCmdFn = async (cmd, args, opts) => {
    if (args[0] === 'capture') {
      return { exitCode: 0, stdout: '──────────\n> \n──────────\n', stderr: '' };
    }
    return rex.execCmd!(cmd, args, opts);
  };
  const healer = start();
  const park = (id: string, error = 'worker exited 137') => {
    const incident: SelfHealIncident = { kind: 'worker_failed', appId: 'demo', workOrderId: id, error };
    transitionWorkOrder(store, { id, appId: 'demo', status: 'needs_human', title: id, track: 'A', workerError: error }, { eventKind: 'run_failed' });
    return incident;
  };
  const i1 = park('wo_info');
  const i2 = park('wo_collected');
  const i3 = park('wo_review');
  expect((await healer.reportIncident(i1)).outcome).toBe('spawned_new');
  expect(i2.workOrderId).toBe('wo_collected');
  expect(i3.workOrderId).toBe('wo_review');

  const statusNow = (nowMs: number) => readSelfHealStatus({
    ...rex, execCmd: idleCaptureExec, enabled: true, store, nowFn: () => nowMs,
  });

  // Still failing with workerError -> remains unresolved / idle after grace window.
  const stuck = await statusNow(1_700_000_020_000);
  expect([...(stuck.activeSession?.unresolvedWorkOrderIds ?? [])].sort()).toEqual(['wo_collected', 'wo_info', 'wo_review']);
  expect(stuck.activeSession?.state).toBe('idle');

  // Recover orders to clean non-terminal waiting/backlog/review states (workerError: null).
  store.seed('wo_info', 'needs_info', { appId: 'demo', workerError: null });
  store.seed('wo_collected', 'collected', { appId: 'demo', workerError: null });
  store.seed('wo_review', 'ready_review', { appId: 'demo', workerError: null });
  const recovered = await statusNow(1_700_000_020_000);
  expect(recovered.activeSession?.unresolvedWorkOrderIds).toEqual([]);
  expect(recovered.activeSession?.state).toBe('resolved');

  // Active execution statuses and clean-less errors remain unresolved.
  for (const activeStatus of ['triaging', 'queued', 'in_progress', 'verifying'] as const) {
    store.seed('wo_info', activeStatus, { appId: 'demo', workerError: null });
    const snap = await statusNow(1_700_000_020_000);
    expect(snap.activeSession?.unresolvedWorkOrderIds).toEqual(['wo_info']);
    expect(snap.activeSession?.state).toBe('idle');
  }
  store.seed('wo_info', 'ready_review', { appId: 'demo', workerError: 'deploy exit 1' });
  expect((await statusNow(1_700_000_020_000)).activeSession?.unresolvedWorkOrderIds).toEqual(['wo_info']);

  // Terminal orders are always resolved even if a stale workerError string remains.
  store.seed('wo_info', 'shipped', { appId: 'demo', workerError: 'stale error' });
  const done = await statusNow(1_700_000_020_000);
  expect(done.activeSession?.unresolvedWorkOrderIds).toEqual([]);
  expect(done.activeSession?.state).toBe('resolved');
});
