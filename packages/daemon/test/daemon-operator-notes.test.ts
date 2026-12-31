import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AcpRpcClient } from '../src/acp-client';
import { startOperatorNotePump } from '../src/operator-note-pump';
import { saveDaemonLocalConfig } from '../src/policy';
import { attachWorkOrderRex, forwardOperatorNoteToRex } from '../src/runner';
import { startAnsweredOrders } from '../src/work-order-actions';
import { prepareWorkerPromptContext } from '../src/worker-prompt';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import type { AcpWorkerManager } from '../src/plugin-acp-worker';
import type { InboxStatusUpdateInput } from '../src/inbox-client';
import type { WorkOrderRecord } from '../src/types';
import type { ExecCmdFn } from '../src/exec';
import { createTestHarness } from './helpers';
import { mockAcp } from './mock-acp';
import { controlApi, inbox, silentLogger, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

test('a fresh worker sees complete decisions in order and only queues undelivered notes', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('notes-history');
  const wo = store.seed('decisions', 'queued');
  const notes = store.operatorNotes;
  const long = '背景'.repeat(470) + '\n每户只计一次，原先按周统计。';
  const earlier = '2026-01-01T00:00:00.000Z';
  const later = '2026-01-01T00:01:00.000Z';
  notes.markDelivered(notes.add(wo.id, long, earlier).id, 'next_round');
  for (let i = 0; i < 7; i++) notes.markDelivered(notes.add(wo.id, '范围' + i, earlier).id, 'live');
  notes.markDelivered(notes.add(wo.id, '提报人猜测', earlier, 'fb').id, 'live');
  notes.markDelivered(notes.add(wo.id, '自动合并说明', earlier, undefined, [], 'merge').id, 'live');
  store.recordWorkOrderEvent({
    workOrderId: wo.id, kind: 'owner_asked', summary: '改成按月统计吗？', createdAt: later,
    fromStatus: null, toStatus: null, model: null, accountSlot: null, costCny: null, acpSessionId: null, error: null,
  });
  const pending = notes.add(wo.id, '是，改成按月。', '2026-01-01T00:02:00.000Z');
  const other = store.seed('private', 'queued', { appId: 'another' });
  notes.markDelivered(notes.add(other.id, '不同客户的资料').id, 'live');
  const read = () => prepareWorkerPromptContext({
    wo, homeDir, store, repoRoot: homeDir, worktreePath: homeDir, branchName: 'test', allowAutoShip: false, catalog: [], inbox: null,
  });
  const first = await read();
  expect(first.noteIds).toEqual([pending.id]);
  notes.markDelivered(pending.id, 'next_round');
  const next = await read();
  expect(next.noteIds).toEqual([]);
  for (const { promptText } of [first, next]) {
    expect(promptText).toContain(JSON.stringify(long));
    expect(promptText).toContain('改成按月统计吗？');
    expect(promptText.indexOf('每户只计一次')).toBeLessThan(promptText.indexOf('改成按月统计吗？'));
    expect(promptText.indexOf('改成按月统计吗？')).toBeLessThan(promptText.indexOf(pending.body));
    expect(promptText.split(pending.body)).toHaveLength(2);
    expect(promptText).not.toMatch(/提报人猜测|自动合并说明|不同客户的资料/);
  }
});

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
  store.seed('parked', 'needs_human');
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
  expect(await note('req', '按推荐做')).toMatchObject({ delivery: 'dispatched', workOrder: { status: 'queued' } });
  expect(await note('parked', '按推荐做')).toMatchObject({ delivery: 'dispatched' });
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
  expect(dispatched).toEqual(['idle', 'req', 'parked']);
});

test('a late terminal receipt after handback cannot confirm delivery to a new worker', async () => {
  using store = new TestStore();
  store.seed('race', 'in_progress', { manualControl: true, sessionRef: 'block:old' });
  using api = controlApi(store, {
    onForwardOperatorNoteToRex: async id => {
      const prior = store.getWorkOrder(id)!;
      store.seed(id, 'needs_human', { manualControl: false, sessionRef: null });
      return { delivered: true, workOrder: prior };
    },
  });
  const reply = await api.post('work-orders/race/notes', { body: 'Use the revised schedule' });
  expect(reply.data).toMatchObject({ delivery: 'queued', note: { unconfirmed: true } });
  expect(store.operatorNotes.pending('race')).toHaveLength(1);
});

test('an answer given while the daemon drains starts the order once afterwards, as ordinary work', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('answered');
  const configPath = path.join(homeDir, '.config/shipbox/daemon.json');
  saveDaemonLocalConfig({ repoPaths: { 'shop-web': homeDir } }, configPath);
  let draining = true;
  using api = controlApi(store, { getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now(), lastEventAt: null, draining }) });
  store.seed('answered', 'collected', { kind: 'requirement', track: 'C', threadIds: ['fb'], primaryThreadId: 'fb' });
  store.seed('silent', 'needs_human');
  store.seed('fault', 'needs_human', { workerError: '上线待核实' });
  for (const id of ['follow_up', 'closed', 'old_note']) store.seed(id, 'shipped', { resolutionKind: 'deployed' });
  store.operatorNotes.add('old_note', '之前没读到的说明');
  for (const id of ['follow_up', 'closed']) await api.post(`work-orders/${id}/notes`, { body: '还有一处要改' });
  expect((await api.post('work-orders/closed/status', { status: 'dropped' })).data).toMatchObject({ workOrder: { status: 'dropped' } });
  store.seed('converted', 'needs_human');
  await api.post('work-orders/converted/notes', { body: '先不做了' });
  expect((await api.post('work-orders/converted/kind', { kind: 'requirement' })).data).toMatchObject({ workOrder: { status: 'collected' } });
  expect((await api.post('work-orders/answered/notes', { body: '按推荐处理' })).data).toMatchObject({ dispatched: false, startsAfterRestart: true });
  store.operatorNotes.add('silent', '先记一笔');
  // The owner resumed this fault together with others. Recovery has to check the deployment before anything runs.
  store.operatorNotes.add('fault', '之前的说明');
  store.recordWorkOrderEvent({
    workOrderId: 'fault', kind: 'resume_requested', fromStatus: 'needs_human', toStatus: 'needs_human',
    model: null, accountSlot: null, costCny: null, acpSessionId: null, summary: null, error: null,
  });
  const promised = async () => ((await api.get('inbox')).data.items as { workOrderId: string; startsAfterRestart: boolean }[])
    .filter(i => i.startsAfterRestart).map(i => i.workOrderId).sort();
  expect(await promised()).toEqual(['answered', 'follow_up']);
  draining = false;
  expect(await promised()).toEqual([]);

  const changes: InboxStatusUpdateInput[] = [];
  const workerManager = {
    isRunning: () => false,
    runWorkOrder: async (wo: WorkOrderRecord) => ({ outcome: 'started', workOrder: claimWorkOrderExecution(store, wo.id, { ownerKind: 'sidecar', trigger: 'manual', expectedEpoch: wo.executionEpoch }) }),
  } as unknown as AcpWorkerManager;
  const opts = {
    store, homeDir, workerManager, logger: silentLogger,
    inbox: inbox({ updateFeedbackStatus: async (_, input) => { changes.push(input); return true; } }),
  };
  expect((await startAnsweredOrders(opts)).toSorted()).toEqual(['answered', 'follow_up']);
  expect(store.getWorkOrder('answered')).toMatchObject({ kind: 'feedback', track: 'B' });
  expect(changes).toContainEqual({ kind: 'feedback' });
  expect(await startAnsweredOrders(opts)).toEqual([]);
});

test('the week counts each question once without sending the first note as permission to other workers', async () => {
  using store = new TestStore();
  const ask = (id: string, issue: string, at: string, appId = 'shop-web') => transitionWorkOrder(store, {
    id, appId, title: id, track: 'B', status: 'needs_human', updatedAt: at, nextStep: { kind: 'owner', issue, since: at, messageId: '' },
  });
  ask('a', '店员能看成本价吗？推荐不能。', '2026-12-20T01:00:00.000Z');
  ask('a', '店员能看成本价吗？推荐不能。', '2026-12-20T01:05:00.000Z');
  ask('b', '提成按实收算吗？推荐是。', '2026-12-20T02:00:00.000Z');
  ask('c', '还没回答', '2026-12-20T03:00:00.000Z');
  ask('d', '别的项目', '2026-12-20T03:00:00.000Z', 'other');
  store.operatorNotes.add('a', '更早的话', '2026-12-20T00:00:00.000Z');
  store.operatorNotes.add('a', '按推荐处理', '2026-12-20T04:00:00.000Z');
  store.operatorNotes.add('b', '提交人说的', '2026-12-20T04:00:00.000Z', 'fb');
  store.operatorNotes.add('b', '不，按定金算', '2026-12-20T05:00:00.000Z');
  store.operatorNotes.add('d', '按推荐处理', '2026-12-20T05:00:00.000Z');
  expect(store.runs.ownerLoadSince('2026-12-20T00:30:00.000Z', 'shop-web')).toMatchObject({ asked: 3, accepted: 1, decided: 0 });
  expect(store.runs.ownerLoadSince('2026-12-20T01:30:00.000Z')).toMatchObject({ asked: 3, accepted: 1 });
  store.operatorNotes.add('a', '取消上次的选择，暂时不改。', '2026-12-20T06:00:00.000Z');
  const homeDir = harness.makeTempDir('cross-order');
  const { promptText } = await prepareWorkerPromptContext({
    wo: store.getWorkOrder('c')!, homeDir, store, repoRoot: homeDir, worktreePath: homeDir,
    branchName: 'test', allowAutoShip: false, catalog: [], inbox: null,
  });
  expect(promptText).toContain('work-orders --app shop-web --id <orderId> --owner-history');
  expect(promptText).not.toMatch(/ownerAnswers|按推荐处理|按定金算|取消上次的选择/);
});
