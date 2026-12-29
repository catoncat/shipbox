import { expect, test } from 'bun:test';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { controlApi, TestStore } from './worker-fixture';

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
  const src2 = store.seed('wo_src2', 'deferred', {
    appId: 'app-a',
    title: '筛选后记住排序',
    primaryThreadId: 'fb_s2',
    threadIds: ['fb_s2'],
    triageReason: '记住排序原因',
  });
  store.recordThreadMessage(src1.id, 'fb_s1', 'msg_101');
  store.operatorNotes.add(src1.id, '请一并支持移动端');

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
  expect(notes.length).toBe(1);
  expect(notes[0]!.body).toContain('补充筛选项');
  expect(notes[0]!.body).toContain('请一并支持移动端');
  expect(notes[0]!.body).toContain('筛选后记住排序');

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

test('rejects invalid merge combinations cleanly without mutating store', async () => {
  using store = new TestStore();
  const a1 = store.seed('wo_a1', 'needs_human', { appId: 'app-a' });
  const a2 = store.seed('wo_a2', 'needs_human', { appId: 'app-a' });
  const otherApp = store.seed('wo_b1', 'needs_human', { appId: 'app-b' });
  const done = store.seed('wo_done', 'shipped', { appId: 'app-a', resolutionKind: 'deployed' });
  const req = store.seed('wo_req', 'collected', { appId: 'app-a', kind: 'requirement' });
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
  expect(await api.post(`work-orders/${a1.id}/merge`, { sourceIds: [done.id] }))
    .toMatchObject({ status: 409, data: { code: 'merge_terminal_order' } });
  expect(await api.post(`work-orders/${done.id}/merge`, { sourceIds: [a1.id] }))
    .toMatchObject({ status: 409, data: { code: 'merge_terminal_order' } });
  expect(await api.post(`work-orders/${a1.id}/merge`, { sourceIds: [req.id] }))
    .toMatchObject({ status: 409, data: { code: 'merge_requirement_order' } });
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
