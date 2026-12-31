import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { previousHint } from '../src/previous-conversation';
import { DaemonStore, resolveDaemonDbPath } from '../src/store';
import { claimWorkOrderExecution } from '../src/work-order-transitions';
import { resolveWorktreePath } from '../src/worktree';
import { createTestHarness, runBin, SHIPBOX_BIN } from './helpers';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

function setup(ownerKind: 'sidecar' | 'acp') {
  const homeDir = harness.makeTempDir('conversation');
  const appId = 'demo', id = 'apples', sid = '11111111-2222-7333-8444-555555555555';
  const cwd = resolveWorktreePath(homeDir, appId, id);
  const customerWorkspace = path.join(homeDir, 'paired');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(customerWorkspace);
  const store = new DaemonStore(resolveDaemonDbPath(homeDir));
  const order = store.upsertWorkOrder({ id, appId, worktreePath: cwd, title: id, track: 'B', status: 'in_progress' });
  const worker = claimWorkOrderExecution(store, id, {
    ownerKind: 'sidecar', trigger: 'initial', expectedEpoch: order.executionEpoch, acpSessionId: sid,
  });
  const details = { cwd, customerWorkspace, mode: 'worker', model: 'auto', requested: 'auto', transport: 'cli' as const,
    accountRef: null, continuity: 'new' as const, inputHash: 'test' };
  store.runs.recordExecution(worker.activeRunId!, { ...details, runner: 'pi' });
  const human = claimWorkOrderExecution(store, id, {
    ownerKind: 'rex', trigger: 'rex', expectedEpoch: worker.executionEpoch, acpSessionId: sid, sessionRef: 'terminal',
  });
  const timestamp = store.runs.get(human.activeRunId!)!.startedAt;
  const current = claimWorkOrderExecution(store, id, {
    ownerKind, trigger: 'retry', expectedEpoch: human.executionEpoch, manualControl: false, acpSessionId: null,
  });
  const execution = { ...details, runner: 'codex' };
  store.runs.recordExecution(current.activeRunId!, execution);
  const dir = path.join(homeDir, '.pi/agent/sessions/demo');
  mkdirSync(dir, { recursive: true });
  const message = (role: string, content: unknown) => ({ type: 'message', timestamp, message: { role, content } });
  const transcript = [
    { type: 'session', id: sid, cwd },
    message('user', '[Shipbox ACP Worker] hidden task packet'),
    message('user', 'retain the mark from takeover'),
    message('toolResult', 'hidden shell output'),
    message('assistant', [{ type: 'thinking', thinking: 'hidden scratch' }, { type: 'text', text: 'noted' }]),
    { ...message('user', 'hidden later turn'), timestamp: new Date(Date.parse(timestamp) + 86_400_000).toISOString() },
  ];
  writeFileSync(path.join(dir, sid + '.jsonl'), transcript.map(value => JSON.stringify(value)).join('\n'));
  const read = (extra: Record<string, string> = {}, where = cwd, args: string[] = []) =>
    runBin(SHIPBOX_BIN, ['daemon', 'previous', ...args], {
      homeDir, cwd: where, extraEnv: { SHIPBOX_LEDGER_DB: store.dbPath, SHIPBOX_WORK_ORDER_ID: id,
        SHIPBOX_WORKER_RUN_ID: current.activeRunId!, SHIPBOX_CUSTOMER_WORKSPACE: customerWorkspace, ...extra },
    });
  return { store, read, sid, current, cwd, customerWorkspace, execution };
}

for (const kind of ['sidecar', 'acp'] as const) {
  test('daemon previous follows a native takeover into a new ' + kind + ' worker and expires on the next takeover', async () => {
    const { store, read, sid, current, cwd, customerWorkspace } = setup(kind);
    try {
      const hint = previousHint(store, current, cwd, customerWorkspace);
      expect(hint).toContain('pi run #2');
      expect(hint).toContain('shipbox daemon previous');
      expect(hint).not.toContain(sid);
      const page = await read();
      expect(page.stderr).toBe('');
      expect(page.exitCode).toBe(0);
      expect(page.stdout).not.toContain('hidden');
      const result = JSON.parse(page.stdout);
      expect(result.source).toBe('pi');
      expect(result.items.map((m: { text: string }) => m.text)).toEqual(['retain the mark from takeover', 'noted']);
      claimWorkOrderExecution(store, current.id, {
        expectedEpoch: current.executionEpoch, ownerKind: 'rex', trigger: 'rex', sessionRef: 'terminal',
      });
      const stale = await read();
      expect(stale.exitCode).not.toBe(0);
      expect(stale.stdout).toBe('');
    } finally { store.close(); }
  });
}

test('daemon previous refuses other workspaces, arbitrary selectors and sessions shared across orders', async () => {
  const { store, read, sid, current, customerWorkspace, execution } = setup('sidecar');
  try {
    for (const denied of [
      await read({}, customerWorkspace),
      await read({ SHIPBOX_CUSTOMER_WORKSPACE: customerWorkspace + '-other' }),
      await read({ SHIPBOX_WORK_ORDER_ID: current.id + '-other' }),
      await read({}, undefined, ['--session', sid]),
    ]) {
      expect(denied.exitCode).not.toBe(0);
      expect(denied.stdout).toBe('');
    }
    const changed = customerWorkspace + '-other';
    store.runs.recordExecution(current.activeRunId!, { ...execution, customerWorkspace: changed });
    const switched = await read({ SHIPBOX_CUSTOMER_WORKSPACE: changed });
    expect(switched.exitCode).not.toBe(0);
    expect(switched.stdout).toBe('');
    store.runs.recordExecution(current.activeRunId!, execution);
    store.upsertWorkOrder({ id: 'other', appId: 'different', title: 'other', track: 'B', status: 'needs_human', acpSessionId: sid });
    const shared = await read();
    expect(shared.exitCode).not.toBe(0);
    expect(shared.stderr).toContain('多张工单');
    expect(shared.stdout).toBe('');
  } finally { store.close(); }
});
