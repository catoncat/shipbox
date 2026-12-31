import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { handoffProbe } from '../src/handoff-host';
import { terminalHost, terminalState, terminalTakeover } from '../src/handoff-terminal';
import { takesMessages, type HandoffHost, type HandoffTarget } from '../src/handoff-window';
import { orderCustomerPath } from '../src/order-customer';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { PluginBus } from '../src/plugin-bus';
import { createRexAgyCodexPlugin } from '../src/plugin-rex';
import { DEFAULT_SELF_HEAL_POLICY, saveDaemonLocalConfig } from '../src/policy';
import { isPidAlive } from '../src/process-lock';
import { DaemonReconciler } from '../src/reconciler';
import { analyzeRequirementsInRex, attachWorkOrderRex, forwardOperatorNoteToRex, triggerWorkOrderAcpWorker } from '../src/runner';
import { ShipboxSelfHealer } from '../src/self-heal';
import { focusSelfHealSession, readSelfHealStatus } from '../src/self-heal-status';
import type { DaemonLocalConfig } from '../src/types';
import { workOrderTakeover } from '../src/work-order-eligibility';
import { claimWorkOrderExecution } from '../src/work-order-transitions';
import { cleanupWorktreeIfSafe, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { mockAcp } from './mock-acp';
import { git, initGitRepo, silentLogger, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

/** Only the required operations: no list of places to join and no reading of the screen. */
function webTerminals() {
  const open = new Map<string, HandoffTarget & { readonly cwd?: string; readonly command: readonly string[]; readonly lines: string[] }>();
  const focused: string[] = [];
  let opened = 0;
  const host: HandoffHost = {
    name: '网页终端',
    connect: cwd => ({
      open: async (label, command) => {
        const blockId = `handoff:web:${++opened}`;
        const terminal = { sessionId: 'web', sessionLabel: 'web', windowId: null, blockId, label, cwd, command, lines: [] };
        open.set(blockId, terminal);
        return terminal;
      },
      find: async ref => ({ target: open.get(ref), complete: true }),
      send: async (target, line) => { open.get(target.blockId)?.lines.push(line); return { ok: open.has(target.blockId) }; },
      focus: async target => { focused.push(target.blockId); return { ok: true }; },
    }),
    probe: () => async (sessionRef, ownerRef) => open.has(sessionRef ?? '') || open.has(ownerRef ?? '') ? 'open' : 'closed',
  };
  return { host, open, focused };
}

function setup() {
  const homeDir = harness.makeTempDir('handoff-host');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  // Rex is installed, answers, and has no window open. Nothing may ask it about another program's window.
  const rex = path.join(homeDir, '.local/bin/rex');
  mkdirSync(path.dirname(rex), { recursive: true });
  writeFileSync(rex, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const rexCalls: string[][] = [];
  const execCmd: ExecCmdFn = async (bin, args, opts) => {
    if (bin !== rex) return defaultExecCmd(bin, args, opts);
    rexCalls.push([...args]);
    return { exitCode: 0, stdout: args[0] === 'window' ? '' : JSON.stringify({ sessions: [], blocks: [] }), stderr: '' };
  };
  const cfg: DaemonLocalConfig = { mode: 'acp-triage', autoWakeRex: true, repoPaths: { demo: repoRoot }, dispatch: { runner: 'agy-acp' } };
  saveDaemonLocalConfig(cfg, path.join(homeDir, '.config/shipbox/daemon.json'));
  return { homeDir, repoRoot, execCmd, rexCalls, cfg };
}

test('another program can hold a takeover from opening to handback, and Rex cannot declare its window closed', async () => {
  using store = new TestStore();
  const { homeDir, repoRoot, execCmd, rexCalls, cfg } = setup();
  const { host, open, focused } = webTerminals();
  const mock = mockAcp(async () => ({ text: 'NO_CODE_CHANGE: true\nUSER_SUMMARY: done' }));
  const workerManager = new AcpWorkerManager({ homeDir, spawnImpl: mock.spawnImpl, agyBin: '/mock/agy' });
  const id = store.seed('wo_web', 'needs_human', { appId: 'demo', threadIds: ['fb_web'], primaryThreadId: 'fb_web' }).id;
  const elsewhere = { workOrderId: id, store, homeDir, execCmd, workerManager, logger: silentLogger };
  const opts = { ...elsewhere, handoffHost: host };
  try {
    expect((await attachWorkOrderRex(opts)).outcome).toBe('spawned_new');
    const terminal = open.get('handoff:web:1')!;
    expect(terminal.cwd).toBe(repoRoot);
    expect(terminal.command.at(-1)).toContain('workOrder=wo_web');
    const held = store.getWorkOrder(id)!;
    expect(held).toMatchObject({ sessionRef: 'handoff:web:1', manualControl: true, status: 'in_progress' });
    expect(workOrderTakeover(held)).toBe('open');

    expect((await forwardOperatorNoteToRex({ ...opts, body: '先别改接口' })).delivered).toBe(true);
    const bus = new PluginBus({ store, logger: silentLogger, plugins: [createRexAgyCodexPlugin({
      homeDir, execCmd, handoffHost: host, loadGlobalConfig: createDefaultGlobalConfig, loadDaemonConfig: () => cfg,
    })] });
    await bus.enqueue({
      id: 1, eventType: 'feedback.replied', threadId: 'fb_web', appId: 'demo',
      payload: { role: 'reporter', bodyPreview: '还有一张截图' }, createdAt: new Date().toISOString(),
    });
    expect(terminal.lines).toEqual([expect.stringContaining('先别改接口'), expect.stringContaining('还有一张截图')]);
    expect((await attachWorkOrderRex(opts)).outcome).toBe('woke_existing');
    expect(focused).toEqual(['handoff:web:1']);

    const reconcile = (extra: object) => new DaemonReconciler({
      store, homeDir, execCmd, rexGraceMs: 0, inbox: null, resolveRepoRoot: () => repoRoot, ...extra,
    }).reconcileRexWorkOrders();
    expect(await reconcile({ handoffHost: host })).toBe(0);
    await expect(triggerWorkOrderAcpWorker({ ...opts, handback: true })).rejects.toThrow('请先关闭');
    // A process without this host only knows Rex, where no window is open.
    expect(await reconcile({})).toBe(0);
    await expect(triggerWorkOrderAcpWorker({ ...elsewhere, handback: true })).rejects.toThrow('无法确认');
    expect((await cleanupWorktreeIfSafe({
      homeDir, repoRoot, execCmd, sessionRef: 'handoff:web:1', worktreePath: resolveWorktreePath(homeDir, 'demo', id),
    })).reason).toBe('kept_in_use');
    expect(rexCalls).toEqual([]);
    // Only a reference that is no window at all is left to the `onHandoffStatus` hook.
    expect(await handoffProbe(null)('handoff:web:1', null)).toBe('unknown');
    expect(await handoffProbe(host)('tmux:1', 'saved-session')).toBeUndefined();
    expect(takesMessages('rex-window:1')).toBe(false);

    open.clear();
    expect(await reconcile({ handoffHost: host })).toBe(1);
    const closed = store.getWorkOrder(id)!;
    expect(closed).toMatchObject({ status: 'needs_human', manualControl: true });
    expect(closed.workerError).toContain('网页终端 接管窗口已关闭');
    expect(workOrderTakeover(closed)).toBe('closed');
    expect((await triggerWorkOrderAcpWorker({ ...opts, handback: true })).result?.outcome).toBe('completed');
    expect(store.getWorkOrder(id)?.manualControl).toBe(false);
  } finally {
    await workerManager.dispose();
  }
});

test('a missing worktree never redirects a takeover into the project checkout', async () => {
  using store = new TestStore();
  const { homeDir } = setup();
  const { host, open } = webTerminals();
  const id = 'wo_missing';
  const order = store.seed(id, 'needs_human', {
    appId: 'demo', workerRunner: 'codex', acpSessionId: 'local-session', worktreePath: resolveWorktreePath(homeDir, 'demo', id),
  });
  await expect(attachWorkOrderRex({ workOrderId: id, store, homeDir, handoffHost: host, logger: silentLogger })).rejects.toThrow('工作区');
  expect(open.size).toBe(0);
  expect(store.getWorkOrder(id)).toEqual(order);
});

test('a handback keeps both drafts and refuses another checkout even with the same customer identity', async () => {
  using store = new TestStore();
  const { homeDir, repoRoot, cfg } = setup();
  const { host, open } = webTerminals();
  const id = 'wo_pair', appId = 'demo', product = 'checkout', customer = 'north';
  const source = path.join(homeDir, 'north');
  const paired = orderCustomerPath(homeDir, appId, id);
  const worktree = resolveWorktreePath(homeDir, appId, id);
  const receipt = path.join(homeDir, 'received');
  initGitRepo(source);
  writeFileSync(path.join(source, 'customer.json'), JSON.stringify({ appId, id: customer, product, name: 'North' }));
  writeFileSync(path.join(repoRoot, 'product.json'), JSON.stringify({ id: product, shipbox: { requireCustomer: true } }));
  writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ scripts: { 'agent:find': 'bun lookup.ts' } }));
  writeFileSync(path.join(repoRoot, 'lookup.ts'), `
    const workspace = process.argv[process.argv.indexOf('--workspace') + 1];
    const identity = await Bun.file(workspace + '/customer.json').json();
    console.log(JSON.stringify({ metadata: { root: process.cwd() }, customer: { ...identity, title: identity.name, workspace, cases: [] } }));
  `);
  for (const root of [repoRoot, source]) {
    git(root, 'add', '-A');
    git(root, 'commit', '-m', 'identity');
  }
  const bind = (workspace: string) => saveDaemonLocalConfig({
    ...cfg, agentFind: { demo: { workspace, customer, product } },
    dispatch: { runner: 'command', runnerCommand: `cat >/dev/null &&
      test "$SHIPBOX_APP_ID" = demo && cat draft "$SHIPBOX_CUSTOMER_WORKSPACE/draft" > '${receipt}' &&
      echo '{"text":"Read the drafts"}'` },
  }, path.join(homeDir, '.config/shipbox/daemon.json'));
  bind(source);
  store.seed(id, 'needs_human', { appId, workerRunner: 'codex' });
  const workerManager = new AcpWorkerManager({ homeDir });
  const opts = { workOrderId: id, store, homeDir, handoffHost: host, logger: silentLogger, workerManager };
  try {
    await attachWorkOrderRex(opts);
    const held = store.getWorkOrder(id)!;
    expect(held.worktreePath).toBe(worktree);
    open.clear();
    const handback = () => triggerWorkOrderAcpWorker({ ...opts, handback: true, runner: 'command' });
    await expect(triggerWorkOrderAcpWorker({ ...opts, handback: true, runner: 'amp-orb' })).rejects.toThrow('分户');
    writeFileSync(path.join(worktree, 'draft'), 'product ');
    writeFileSync(path.join(paired, 'draft'), 'north');
    const other = path.join(homeDir, 'other');
    git(homeDir, 'clone', source, other);
    bind(other);
    await expect(handback()).rejects.toThrow('客户工作树');
    bind(source);
    git(worktree, 'switch', '--detach');
    await expect(handback()).rejects.toThrow('工单分支');
    expect(store.getWorkOrder(id)).toEqual(held);
    expect(existsSync(receipt)).toBe(false);
    git(worktree, 'switch', sanitizeWorktreeBranch(id));
    const resumed = await handback();
    expect(resumed.workOrder.manualControl).toBe(false);
    expect(readFileSync(receipt, 'utf8')).toBe('product north');
    expect(store.runs.get(held.activeRunId!)?.status).toBe('cancelled');
  } finally {
    await workerManager.dispose();
  }
}, 15000);

test('a release in progress cannot be replaced by another takeover or handback', async () => {
  using store = new TestStore();
  const { homeDir } = setup();
  const { host, open } = webTerminals();
  const id = store.seed('wo_ship', 'ready_review', { appId: 'demo' }).id;
  const workerManager = new AcpWorkerManager({ homeDir, spawnImpl: () => { throw new Error('unexpected agent'); } });
  const opts = { workOrderId: id, store, homeDir, handoffHost: host, logger: silentLogger, workerManager };
  try {
    await attachWorkOrderRex(opts);
    open.clear();
    const shipping = claimWorkOrderExecution(store, id, {
      ownerKind: 'manual', trigger: 'manual', expectedEpoch: store.getWorkOrder(id)!.executionEpoch,
    });
    await expect(attachWorkOrderRex(opts)).rejects.toThrow('发布');
    await expect(triggerWorkOrderAcpWorker({ ...opts, handback: true })).rejects.toThrow('发布');
    expect(store.getWorkOrder(id)).toEqual(shipping);
    expect(open.size).toBe(0);
  } finally {
    await workerManager.dispose();
  }
});

test('handback to an orb cannot discard local edits or commits', async () => {
  using store = new TestStore();
  const { homeDir, repoRoot } = setup();
  const { host, open } = webTerminals();
  const id = 'wo_local';
  const worktreePath = resolveWorktreePath(homeDir, 'demo', id);
  git(repoRoot, 'worktree', 'add', '-b', sanitizeWorktreeBranch(id), worktreePath, 'main');
  store.seed(id, 'needs_human', { appId: 'demo', worktreePath, workerRunner: 'codex', acpSessionId: 'local-session' });
  const workerManager = new AcpWorkerManager({ homeDir, spawnImpl: () => { throw new Error('unexpected agent'); } });
  const opts = { workOrderId: id, store, homeDir, handoffHost: host, logger: silentLogger, workerManager };
  try {
    await attachWorkOrderRex(opts);
    open.clear();
    const held = store.getWorkOrder(id);
    const transfer = () => triggerWorkOrderAcpWorker({ ...opts, handback: true, runner: 'amp-orb' });
    writeFileSync(path.join(worktreePath, 'draft'), 'local work');
    await expect(transfer()).rejects.toThrow('本地');
    git(worktreePath, 'add', 'draft');
    git(worktreePath, 'commit', '-m', 'keep');
    await expect(transfer()).rejects.toThrow('本地');
    expect(store.getWorkOrder(id)).toEqual(held);
    expect(git(worktreePath, 'show', 'HEAD:draft')).toBe('local work');
  } finally {
    await workerManager.dispose();
  }
});

test('handing back closes the window when its program can', async () => {
  using store = new TestStore();
  const { homeDir, execCmd } = setup();
  const { host, open } = webTerminals();
  const closing: HandoffHost = { ...host, connect: (...args) => ({
    ...host.connect(...args), close: async target => ({ ok: open.delete(target.blockId) }),
  }) };
  const mock = mockAcp(async () => ({ text: 'NO_CODE_CHANGE: true\nUSER_SUMMARY: done' }));
  const workerManager = new AcpWorkerManager({ homeDir, spawnImpl: mock.spawnImpl, agyBin: '/mock/agy' });
  const id = store.seed('wo_web', 'needs_human', { appId: 'demo', threadIds: ['fb_web'], primaryThreadId: 'fb_web' }).id;
  const opts = { workOrderId: id, store, homeDir, execCmd, workerManager, logger: silentLogger, handoffHost: closing };
  try {
    await attachWorkOrderRex(opts);
    expect(open.size).toBe(1);
    expect((await triggerWorkOrderAcpWorker({ ...opts, handback: true })).result?.outcome).toBe('completed');
    expect(open.size).toBe(0);
    expect(store.getWorkOrder(id)?.manualControl).toBe(false);
  } finally {
    await workerManager.dispose();
  }
});

test('without a terminal program, a person continues a Claude order with one command', async () => {
  using store = new TestStore();
  const { homeDir, repoRoot } = setup();
  const log = path.join(homeDir, 'claude.log');
  const claude = path.join(homeDir, 'claude');
  writeFileSync(claude, `#!/bin/sh\npwd > '${log}'\nprintf '%s\\n' "$@" >> '${log}'\nexec sleep 30\n`, { mode: 0o755 });
  const savedBin = process.env.SHIPBOX_CLAUDE_BIN;
  process.env.SHIPBOX_CLAUDE_BIN = claude;
  const mock = mockAcp(async () => ({ text: 'NO_CODE_CHANGE: true\nUSER_SUMMARY: done' }));
  const workerManager = new AcpWorkerManager({ homeDir, spawnImpl: mock.spawnImpl, agyBin: '/mock/agy' });
  const [unused, id] = ['wo_unused', 'wo_cli'].map(name => store.seed(name, 'needs_human', {
    appId: 'demo', workerRunner: 'claude', workerModel: 'claude-opus-5-5', acpSessionId: 'session-1', workerError: "can't parse",
  }).id) as [string, string];
  const opts = { store, homeDir, workerManager, logger: silentLogger, handoffHost: null };
  const attach = async (workOrderId: string) => (await attachWorkOrderRex({ ...opts, workOrderId })).terminal!;
  const handback = (workOrderId: string) => triggerWorkOrderAcpWorker({ ...opts, workOrderId, runner: 'agy-acp', handback: true });
  const reconcile = () => new DaemonReconciler({
    store, homeDir, rexGraceMs: 0, inbox: null, handoffHost: null, resolveRepoRoot: () => repoRoot,
  }).reconcileRexWorkOrders();
  const run = (command: string) => Bun.spawn(['sh', '-c', `exec ${command}`], { stdout: 'pipe', stderr: 'pipe' });
  try {
    store.operatorNotes.add(unused, 'Keep existing edits');
    const first = await attach(unused);
    expect(first.started).toBe(false);
    expect(store.operatorNotes.pending(unused)).toMatchObject([{ unconfirmed: true }]);
    expect(store.getWorkOrder(unused)).toMatchObject({ manualControl: true, status: 'in_progress', acpSessionId: 'session-1', workerRunner: 'claude' });
    expect(await attach(unused)).toEqual(first);
    expect(await reconcile()).toBe(0);
    // Handing back an unused command withdraws it, so it cannot start a second writer later.
    expect((await handback(unused)).result?.outcome).toBe('completed');
    expect(store.operatorNotes.pending(unused)).toHaveLength(0);
    const stale = run(first.command);
    expect(await stale.exited).not.toBe(0);
    expect(existsSync(log)).toBe(false);

    const { command } = await attach(id);
    const shell = run(command);
    while (!existsSync(log) || !readFileSync(log, 'utf8').includes('\n--\n')) await Bun.sleep(10);
    const seen = readFileSync(log, 'utf8').split('\n');
    expect(realpathSync(seen[0]!)).toBe(realpathSync(repoRoot));
    expect(seen.slice(1, 6)).toEqual(['--model', 'claude-opus-5-5', '--resume', 'session-1', '--']);
    expect(await attach(id)).toEqual({ command, started: true });
    await expect(handback(id)).rejects.toThrow('请先关闭');
    expect(await reconcile()).toBe(0);

    // A closed terminal leaves no exit code behind. The missing process is the proof.
    shell.kill('SIGKILL');
    await shell.exited;
    expect(await reconcile()).toBe(1);
    expect(workOrderTakeover(store.getWorkOrder(id)!)).toBe('closed');
    expect((await handback(id)).result?.outcome).toBe('completed');
    expect(store.getWorkOrder(id)?.manualControl).toBe(false);
  } finally {
    if (savedBin === undefined) delete process.env.SHIPBOX_CLAUDE_BIN;
    else process.env.SHIPBOX_CLAUDE_BIN = savedBin;
    await workerManager.dispose();
  }
});

test('withdrawing an unused Pi command drops a reserved ID, keeps a real ID and rejects a different one', async () => {
  using store = new TestStore();
  const { homeDir, cfg } = setup();
  saveDaemonLocalConfig({ ...cfg, dispatch: { runner: 'pi' } }, path.join(homeDir, '.config/shipbox/daemon.json'));
  const workOrderId = store.seed('pi-unused', 'needs_human', { appId: 'demo' }).id;
  const pi = path.join(homeDir, 'pi');
  const log = path.join(homeDir, 'args');
  const savedBin = process.env.SHIPBOX_PI_BIN;
  const workerManager = new AcpWorkerManager({ homeDir });
  const opts = { store, homeDir, workOrderId, workerManager, logger: silentLogger, handoffHost: null };
  try {
    process.env.SHIPBOX_PI_BIN = pi;
    const run = async (id: string) => {
      const text = ['```shipbox-worker', JSON.stringify({ version: 1, action: 'needs_info', needsInfo: { audience: 'owner', body: 'Confirm scope' } }), '```'].join('\n');
      const response = { type: 'message_end', message: { role: 'assistant', provider: 'sample', model: 'local', content: [{ type: 'text', text }] } };
      writeFileSync(pi, `#!/bin/sh\ncat >/dev/null\necho "$@" > '${log}'\necho '{"type":"session","id":"${id}"}'\nprintf '%s\\n' '${JSON.stringify(response)}'\n`, { mode: 0o755 });
      return triggerWorkOrderAcpWorker({ ...opts, handback: true });
    };
    const fresh = await attachWorkOrderRex(opts);
    expect(fresh.terminal?.started).toBeFalse();
    expect(fresh.acpSessionId).toBeTruthy();
    const first = await run('recorded');
    expect(readFileSync(log, 'utf8')).not.toContain('--session');
    expect(first.workOrder.acpSessionId).toBe('recorded');
    expect(store.runs.executionForSession(workOrderId, 'recorded')).toMatchObject({ model: 'sample/local', continuity: 'new' });
    const held = await attachWorkOrderRex(opts);
    expect(held.acpSessionId).toBe('recorded');
    const rejected = await run('different');
    expect(readFileSync(log, 'utf8')).toContain('--session recorded');
    expect(rejected.workOrder.workerError).toContain('Pi 未确认恢复原会话');
    expect(store.runs.executionForSession(workOrderId, 'different')).toBeNull();
  } finally {
    if (savedBin === undefined) delete process.env.SHIPBOX_PI_BIN;
    else process.env.SHIPBOX_PI_BIN = savedBin;
    await workerManager.dispose();
  }
});

test.skipIf(process.platform === 'win32')('a foreground agent still owns the terminal after losing its launcher', async () => {
  const home = harness.makeTempDir('terminal-owner');
  const { blockId } = await terminalHost(home).connect(home).open('test', [
    'sh', '-c', 'sleep 15 & echo $! > child.pid; wait',
  ]);
  const { command } = terminalTakeover(home, blockId)!;
  const launcher = Bun.spawn(['sh', '-c', 'exec ' + command], { detached: true });
  const pidFile = path.join(home, 'child.pid');
  try {
    for (let n = 0; n < 200 && !existsSync(pidFile); n++) await Bun.sleep(10);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    launcher.kill('SIGKILL');
    await launcher.exited;
    expect(isPidAlive(pid)).toBe(true);
    expect(terminalState(home, blockId!)).toBe('open');
    process.kill(pid, 'SIGTERM');
    for (let n = 0; n < 200 && isPidAlive(pid); n++) await Bun.sleep(10);
    expect(terminalState(home, blockId!)).toBe('closed');
  } finally {
    if (terminalState(home, blockId!) === 'open') {
      try { process.kill(-launcher.pid, 'SIGKILL'); } catch {}
    }
  }
});

test('requirement talks and self-heal use the same program', async () => {
  using store = new TestStore();
  const { homeDir, repoRoot, execCmd, rexCalls } = setup();
  const { host, open, focused } = webTerminals();
  store.seed('wo_req', 'collected', { appId: 'demo', kind: 'requirement' });
  const talk = () => analyzeRequirementsInRex({ store, homeDir, execCmd, handoffHost: host, workOrderId: 'wo_req' });
  expect(await talk()).toMatchObject({ outcome: 'spawned_new', workOrder: { sessionRef: 'handoff:web:1' } });
  expect(await talk()).toMatchObject({ outcome: 'woke_existing', blockId: 'handoff:web:1' });

  const heal = { homeDir, execCmd, handoffHost: host };
  const healer = new ShipboxSelfHealer({
    ...heal, store, logger: silentLogger, getPolicy: () => ({ ...DEFAULT_SELF_HEAL_POLICY, shipboxRepoPath: repoRoot }),
  });
  const report = () => healer.reportIncident({ kind: 'worker_failed', appId: 'demo', workOrderId: 'wo_x', error: 'exit 1' }, { manual: true });
  expect(await report()).toMatchObject({ outcome: 'spawned_new', blockId: 'handoff:web:2' });
  expect((await report()).outcome).toBe('appended_existing');
  expect((await readSelfHealStatus({ ...heal, enabled: true })).activeSession).toMatchObject({ alive: true, state: 'running' });
  expect(await focusSelfHealSession(heal)).toMatchObject({ ok: true, message: '已切到排查 网页终端 窗口' });
  expect(focused).toEqual(['handoff:web:1', 'handoff:web:2']);
  open.clear();
  expect((await readSelfHealStatus({ ...heal, enabled: true })).activeSession?.state).toBe('closed');
  expect(rexCalls).toEqual([]);
});
