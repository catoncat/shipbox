import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AcpRpcClient } from '../src/acp-client';
import { startOperatorNotePump } from '../src/operator-note-pump';
import { saveDaemonLocalConfig } from '../src/policy';
import { attachWorkOrderRex, forwardOperatorNoteToRex } from '../src/runner';
import type { ExecCmdFn } from '../src/exec';
import { createTestHarness } from './helpers';
import { mockAcp } from './mock-acp';
import { controlApi, inbox, silentLogger, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

test('a live note supersedes the original question and does not consume another order’s instructions', async () => {
  using store = new TestStore();
  const notes = store.operatorNotes;
  notes.add('job', '按钮颜色用灰色');
  notes.add('other', '别的工单');
  const first = Promise.withResolvers<void>();
  const fake = mockAcp(async ({ turn, sendUpdate }) => {
    if (turn === 1) {
      sendUpdate('QUESTION: superseded\n');
      await first.promise;
    } else {
      first.resolve();
      await Bun.sleep(0);
      sendUpdate('USER_SUMMARY: FINAL');
    }
    return {};
  });
  const client = new AcpRpcClient({ agyBin: '/mock/agy', spawnImpl: fake.spawnImpl, homeDir: harness.makeTempDir('notes') });
  await client.openSession({ cwd: '/tmp', model: 'gemini-2.5-pro' });
  const result = client.prompt([{ type: 'text', text: 'do the job' }]);
  const stop = startOperatorNotePump({ notes, workOrderId: 'job', steer: blocks => client.steer(blocks), intervalMs: 5 });
  try {
    expect((await result).text).toBe('USER_SUMMARY: FINAL');
    expect(fake.prompts).toHaveLength(2);
    expect(fake.prompts[1]?.promptText).toContain('按钮颜色用灰色');
    expect(notes.list('job')[0]?.delivery).toBe('live');
    expect(notes.pending('other')).toHaveLength(1);
    expect(client.steer([{ type: 'text', text: 'late' }])).toBe(false);
  } finally {
    stop();
    await client.dispose();
  }
});

test('operator notes reopen shipped work once, then reach the owning Rex block without a second worker', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('notes-rex');
  const rex = path.join(homeDir, '.local/bin/rex');
  mkdirSync(path.dirname(rex), { recursive: true });
  writeFileSync(rex, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const configPath = path.join(homeDir, '.config/shipbox/daemon.json');
  const repoPaths = { 'shop-web': homeDir };
  saveDaemonLocalConfig({ repoPaths }, configPath);
  const calls: Array<readonly string[]> = [];
  const execCmd: ExecCmdFn = async (_, args) => {
    calls.push(args);
    const session = { session_id: 'session:1', label: 'shop-web' };
    const block = { block_id: 'block:live', window_id: 'window:9' };
    const result = args[0] === 'ls' ? { sessions: [session] }
      : args[0] === 'block' ? { blocks: [block] } : { ...session, ...block };
    return { exitCode: 0, stdout: JSON.stringify(result), stderr: '' };
  };
  const reopened: string[] = [];
  const client = inbox({
    updateFeedbackStatus: async (id, { status }) => {
      if (status === 'in_progress') reopened.push(id);
      return true;
    },
  });
  const opts = { store, homeDir, execCmd, inbox: client, logger: silentLogger };
  store.seed('manual', 'shipped', { manualControl: true, acpSessionId: 'saved', threadIds: ['fb'], primaryThreadId: 'fb' });
  store.seed('req', 'collected', { kind: 'requirement' });
  store.seed('running', 'in_progress');
  store.seed('idle', 'shipped');
  const dispatched: string[] = [];
  using api = controlApi(store, {
    isWorkerActive: id => id === 'running',
    onRunAcpWorker: async id => {
      dispatched.push(id);
      return { started: true, workOrder: store.seed(id, 'queued') };
    },
    onForwardOperatorNoteToRex: (workOrderId, body) => forwardOperatorNoteToRex({ ...opts, workOrderId, body }),
  });
  const note = async (id: string, body: string) => (await api.post(`work-orders/${id}/notes`, { body })).data;
  expect(await note('idle', '重新核对')).toMatchObject({ delivery: 'dispatched', workOrder: { status: 'queued' } });
  expect(await note('running', '检查权限')).toMatchObject({ delivery: 'queued', running: true });
  expect(await note('req', '收集意见')).toMatchObject({ delivery: 'queued', running: false });
  expect(await note('manual', '单个删除')).toMatchObject({ delivery: 'queued', running: false });

  expect((await attachWorkOrderRex({ ...opts, workOrderId: 'manual' })).outcome).toBe('resumed_acp');
  const spawn = calls.find(c => c[0] === 'window');
  expect(spawn).toContain('saved');
  expect(spawn?.at(-1)).toContain('单个删除');
  expect(spawn?.at(-1)).toContain('询问是否执行');
  expect(store.operatorNotes.pending('manual')).toHaveLength(0);

  saveDaemonLocalConfig({ repoPaths, dispatch: { allowAutoShip: true } }, configPath);
  store.seed('manual', 'shipped', { sessionRef: 'block:live' });
  expect(await note('manual', '二次确认')).toMatchObject({ delivery: 'rex', workOrder: { status: 'in_progress', manualControl: true } });
  const send = calls.find(c => c[0] === 'send');
  expect(send?.at(-1)).toContain('二次确认');
  expect(send?.at(-1)).toContain('直接执行');
  expect(store.operatorNotes.pending('manual')).toHaveLength(0);
  expect(reopened).toEqual(['fb', 'fb']);
  expect(dispatched).toEqual(['idle']);
});
