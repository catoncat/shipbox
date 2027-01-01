import { expect, test } from 'bun:test';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { controlApi, TestStore } from './worker-fixture';

import { deliveryScope } from '../src/delivery-scope';

test('merges multiple eligible work orders into primary, transfers threads and notes, and drops sources without wontfix cloud sync', async () => {
  using store = new TestStore();
  const primary = store.seed('wo_primary', 'needs_human', {
    appId: 'app-a',
    title: '主工单：优化列表筛选',
    primaryThreadId: 'fb_p',
    threadIds: ['fb_p'],
    triageSummary: '主工单摘要',
    acceptance: '主验收标准',
  });
  const src1 = store.seed('wo_src1', 'needs_human', {
    appId: 'app-a',
    title: '补充筛选项',
    primaryThreadId: 'fb_s1',
    threadIds: ['fb_s1'],
    triageSummary: '补充摘要 1',
    acceptance: '验收 1',
  });
  const src2 = store.seed('wo_src2', 'needs_info', {
    appId: 'app-a',
    title: '筛选后记住排序',
    primaryThreadId: 'fb_s2',
    threadIds: ['fb_s2'],
    triageReason: '记住排序原因',
  });
  store.recordThreadMessage(src1.id, 'fb_s1', 'msg_101');
  const original = store.operatorNotes.add(src1.id, '请一并支持移动端', '2025-04-07T09:00:00.000Z');

  const closedIds: string[] = [];
  const cloudUpdates: Array<{ threadId: string; status?: string }> = [];
  let dispatchedId = '';
  using api = controlApi(store, {
    onWorkOrderClosed: async (wo) => { closedIds.push(wo.id); return wo; },
    updateCloudFeedbackStatus: async (threadId, input) => { cloudUpdates.push({ threadId, status: input.status }); return true; },
    onRunAcpWorker: async (id) => {
      dispatchedId = id;
      const cur = store.getWorkOrder(id)!;
      const next = transitionWorkOrder(store, {
        id: cur.id, appId: cur.appId, title: cur.title, track: cur.track, status: 'queued',
      }, { expectedEpoch: cur.executionEpoch });
      return { started: true, workOrder: next };
    },
  });

  const res = await api.post(`work-orders/${primary.id}/merge`, {
    sourceIds: [src1.id, src2.id],
    dispatch: true,
  });
  expect(res.status).toBe(200);
  expect(res.data).toMatchObject({
    ok: true,
    mergedIds: [src1.id, src2.id],
    dispatched: true,
  });
  expect(dispatchedId).toBe(primary.id);
  expect(closedIds).toEqual([src1.id, src2.id]);

  // Primary absorbed threads, last message id, summary, acceptance, and operator note
  const updatedPrimary = store.getWorkOrder(primary.id)!;
  expect(updatedPrimary.status).toBe('queued');
  expect(updatedPrimary.threadIds).toEqual(['fb_p', 'fb_s1', 'fb_s2']);
  expect(store.lastThreadMessageId(primary.id, 'fb_s1')).toBe('msg_101');
  expect(updatedPrimary.triageSummary).toContain('主工单摘要');
  expect(updatedPrimary.triageSummary).toContain('[已合并工单 wo_src1] 补充筛选项');
  expect(updatedPrimary.triageSummary).toContain('[已合并工单 wo_src2] 筛选后记住排序');
  expect(updatedPrimary.acceptance).toContain('主验收标准');
  expect(updatedPrimary.acceptance).toContain('验收 1');
  const notes = store.operatorNotes.list(primary.id);
  expect(notes.length).toBe(2);
  const summary = notes.find(note => note.origin === 'merge')!;
  expect(summary.body).toContain('补充筛选项');
  expect(summary.body).toContain('筛选后记住排序');
  const instruction = notes.find(note => note.origin !== 'merge')!;
  expect(instruction.createdAt).toBe(original.createdAt);
  expect(instruction.body).toBe('请一并支持移动端');
  expect(store.operatorNotes.pendingInstructions(primary.id).map(note => note.body)).toContain('请一并支持移动端');

  // Sources are dropped with clear pointer to primary, and open-thread lookup routes to primary
  const closed1 = store.getWorkOrder(src1.id)!;
  const closed2 = store.getWorkOrder(src2.id)!;
  expect(closed1.status).toBe('dropped');
  expect(closed2.status).toBe('dropped');
  expect(closed1.workerSummary).toContain(primary.id);
  expect(store.findOpenWorkOrderForThread('app-a', 'fb_s1')?.id).toBe(primary.id);
  expect(store.findOpenWorkOrderForThread('app-a', 'fb_s2')?.id).toBe(primary.id);

  // Cloud sync did NOT mark merged threads as wontfix; instead notified in_progress for newly linked threads
  expect(cloudUpdates.every(u => u.status !== 'wontfix')).toBe(true);
  expect(cloudUpdates.map(u => u.threadId).sort()).toEqual(['fb_s1', 'fb_s2']);
});

test('allows merging an idle source into an actively running primary without breaking executionEpoch', async () => {
  using store = new TestStore();
  const primary = store.seed('wo_run', 'needs_human', { appId: 'app-a', primaryThreadId: 'fb_run', threadIds: ['fb_run'] });
  const running = claimWorkOrderExecution(store, primary.id, {
    ownerKind: 'acp', trigger: 'manual', expectedEpoch: primary.executionEpoch, status: 'in_progress',
  });
  const src = store.seed('wo_idle', 'needs_human', { appId: 'app-a', title: '顺便修一下间距', primaryThreadId: 'fb_idle', threadIds: ['fb_idle'] });
  using api = controlApi(store, {
    isWorkerActive: id => id === running.id,
  });

  const res = await api.post(`work-orders/${running.id}/merge`, { sourceIds: [src.id] });
  expect(res.status).toBe(200);
  const after = store.getWorkOrder(running.id)!;
  expect(after.executionEpoch).toBe(running.executionEpoch);
  expect(after.activeRunId).toBe(running.activeRunId);
  expect(after.threadIds).toEqual(['fb_run', 'fb_idle']);
  expect(store.operatorNotes.pending(running.id).some(n => n.body.includes('顺便修一下间距'))).toBe(true);
  expect(store.getWorkOrder(src.id)!.status).toBe('dropped');
});

test('takes ideas along and only quotes finished orders', async () => {
  using store = new TestStore();
  const open = store.seed('wo_open', 'needs_human', { appId: 'app-a', title: '翻页后筛选没了', primaryThreadId: 'fb_o', threadIds: ['fb_o'] });
  const idea = store.seed('wo_idea', 'collected', { appId: 'app-a', kind: 'requirement', title: '回访记录导出表格', primaryThreadId: 'fb_i', threadIds: ['fb_i'] });
  const done = store.seed('wo_done', 'shipped', { appId: 'app-a', title: '回访记录按日期查', resolutionKind: 'deployed', primaryThreadId: 'fb_d', threadIds: ['fb_d'] });
  store.discussions.answer(store.discussions.ask({ workOrderId: idea.id, question: '能导出哪些列？' }).id, { answer: '页面上的列都能导出。' });
  const before = store.getWorkOrder(done.id);
  const cloud: Array<{ threadId: string; kind?: string; status?: string }> = [];
  using api = controlApi(store, {
    updateCloudFeedbackStatus: async (threadId, { kind, status }) => { cloud.push({ threadId, kind, status }); return true; },
  });

  const res = await api.post(`work-orders/${open.id}/merge`, { sourceIds: [done.id, idea.id], body: '这几条一起改' });
  expect(res).toMatchObject({ status: 200, data: { mergedIds: [idea.id], relatedIds: [done.id] } });
  expect(store.getWorkOrder(done.id)).toEqual(before);
  expect(store.getWorkOrder(idea.id)!.status).toBe('dropped');
  // The reporter of the finished order already has an answer, so that thread stays where it is.
  expect(store.getWorkOrder(open.id)!.threadIds).toEqual(['fb_o', 'fb_i']);
  const notes = store.operatorNotes.pending(open.id).map(note => note.body);
  expect(notes).toContain('这几条一起改');
  for (const text of ['回访记录导出表格', '能导出哪些列？', '页面上的列都能导出。', '回访记录按日期查']) expect(notes.join('\n')).toContain(text);
  expect(store.operatorNotes.pending(open.id).map(note => note.origin)).toEqual(['merge', undefined]);
  expect(store.operatorNotes.pendingInstructions(open.id).map(note => note.body)).toEqual(['这几条一起改']);
  expect(cloud).toEqual([{ threadId: 'fb_i', kind: 'feedback', status: undefined }]);
});

test('a merged selection cannot inherit permission to publish a different order’s preview', async () => {
  using store = new TestStore();
  const primary = store.seed('wo_primary', 'needs_human', { appId: 'app-a' });
  const source = store.seed('wo_source', 'needs_human', { appId: 'app-a' });
  store.discussions.ask({ workOrderId: source.id, question: '/preview' });
  using api = controlApi(store);
  expect(await api.post(`work-orders/${primary.id}/merge`, { sourceIds: [source.id] })).toMatchObject({ status: 200 });
  expect(deliveryScope(store, primary.id)).toBe('local');
});

test('starts a merged selection after the restart when the daemon drains', async () => {
  using store = new TestStore();
  const open = store.seed('wo_open', 'needs_human', { appId: 'app-a' });
  const other = store.seed('wo_other', 'needs_human', { appId: 'app-a' });
  using api = controlApi(store, { getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now(), lastEventAt: null, draining: true }) });
  expect(await api.post(`work-orders/${open.id}/merge`, { sourceIds: [other.id], dispatch: true }))
    .toMatchObject({ status: 200, data: { dispatched: false, startsAfterRestart: true } });
  expect((await api.get('inbox')).data.items).toContainEqual(expect.objectContaining({ workOrderId: open.id, startsAfterRestart: true }));
});

test('keeps a merged selection as one idea without starting it', async () => {
  using store = new TestStore();
  const open = store.seed('wo_open', 'needs_human', { appId: 'app-a', primaryThreadId: 'fb_o', threadIds: ['fb_o'] });
  const other = store.seed('wo_other', 'needs_human', { appId: 'app-a', primaryThreadId: 'fb_2', threadIds: ['fb_2'] });
  const busy = store.seed('wo_busy', 'in_progress', { appId: 'app-a', primaryThreadId: 'fb_b', threadIds: ['fb_b'] });
  const kinds: Array<[string, string | undefined]> = [];
  using api = controlApi(store, {
    isWorkerActive: id => id === busy.id,
    updateCloudFeedbackStatus: async (threadId, { kind }) => { kinds.push([threadId, kind]); return true; },
    onRunAcpWorker: async () => { throw new Error('An idea must not start'); },
  });

  expect(await api.post(`work-orders/${open.id}/merge`, { sourceIds: [other.id], later: true, dispatch: true }))
    .toMatchObject({ status: 400, data: { code: 'invalid_dispatch' } });
  expect(await api.post(`work-orders/${busy.id}/merge`, { sourceIds: [other.id], later: true }))
    .toMatchObject({ status: 409, data: { code: 'worker_active' } });
  expect(store.getWorkOrder(other.id)!.status).toBe('needs_human');

  expect(await api.post(`work-orders/${open.id}/merge`, { sourceIds: [other.id], later: true }))
    .toMatchObject({ status: 200, data: { dispatched: false, workOrder: { status: 'collected', kind: 'requirement' } } });
  expect(kinds.sort()).toEqual([['fb_2', 'requirement'], ['fb_o', 'requirement']]);
});

test('rejects invalid merge combinations cleanly without mutating store', async () => {
  using store = new TestStore();
  const a1 = store.seed('wo_a1', 'needs_human', { appId: 'app-a' });
  const a2 = store.seed('wo_a2', 'needs_human', { appId: 'app-a' });
  const otherApp = store.seed('wo_b1', 'needs_human', { appId: 'app-b' });
  const done = store.seed('wo_done', 'shipped', { appId: 'app-a', resolutionKind: 'deployed' });
  const child = store.seed('wo_child', 'needs_human', { appId: 'app-a', parentId: 'wo_parent' });
  const manual = store.seed('wo_hand', 'in_progress', { appId: 'app-a', manualControl: true });
  const active = store.seed('wo_busy', 'in_progress', { appId: 'app-a' });
  using api = controlApi(store, { isWorkerActive: id => id === active.id });

  expect(await api.post(`work-orders/${a1.id}/merge`, { sourceIds: [] }))
    .toMatchObject({ status: 400, data: { code: 'merge_invalid_sources' } });
  expect(await api.post(`work-orders/${a1.id}/merge`, { sourceIds: [a1.id] }))
    .toMatchObject({ status: 400, data: { code: 'merge_invalid_sources' } });
  expect(await api.post(`work-orders/${a1.id}/merge`, { sourceIds: [otherApp.id] }))
    .toMatchObject({ status: 409, data: { code: 'merge_different_apps' } });
  expect(await api.post(`work-orders/${done.id}/merge`, { sourceIds: [a1.id] }))
    .toMatchObject({ status: 409, data: { code: 'merge_terminal_order' } });
  expect(await api.post(`work-orders/${a1.id}/merge`, { sourceIds: [child.id] }))
    .toMatchObject({ status: 409, data: { code: 'merge_split_order' } });
  expect(await api.post(`work-orders/${a1.id}/merge`, { sourceIds: [manual.id] }))
    .toMatchObject({ status: 409, data: { code: 'manual_control' } });
  expect(await api.post(`work-orders/${a1.id}/merge`, { sourceIds: [active.id] }))
    .toMatchObject({ status: 409, data: { code: 'merge_active_order' } });

  // None of the orders were mutated
  expect(store.getWorkOrder(a1.id)!.status).toBe('needs_human');
  expect(store.getWorkOrder(a2.id)!.status).toBe('needs_human');
});
