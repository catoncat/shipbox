import { expect, test } from 'bun:test';
import type { FeedbackDetailRecord, RequirementsDigestResponse } from '@shipbox/core';
import { appId, json, openInbox } from './helpers';

test('a signed team can add files and reopen a shared requirement without creating an engineering task', async () => {
  using inbox = openInbox();
  const { reporter, upload, create, patch, request, get } = inbox;
  const staff = reporter('staff', { name: '小美' });
  const boss = reporter('boss', { name: 'Wu', viewScope: 'all' });
  const zip = new Uint8Array([80, 75, 3, 4, 20, 0, 6, 0, 8, 0]);
  const items = [];
  for (const ext of ['docx', 'pptx', 'md']) {
    const file = new File([ext === 'md' ? '# 需求说明' : zip], '说明.' + ext);
    const { asset } = await json<{ asset: { id: string; ext: string } }>(upload(file, staff), 201);
    expect(asset.ext).toBe(ext);
    items.push({ kind: 'file', assetId: asset.id });
  }
  expect((await upload(new File(['<html>'], 'fake.docx'), staff)).status).toBe(400);
  const { id, thread } = await create('月度看板', { kind: 'requirement', items }, staff);
  expect(thread).toMatchObject({ kind: 'requirement', status: 'open' });
  await create('导出报错', {}, staff);
  for (const status of ['needs_info', 'in_progress', 'resolved', 'wontfix']) {
    await json(patch(id, { status, progressNote: '整理中' }));
    const headers = status === 'needs_info' ? boss : staff;
    const result = await json(request('POST', `me/feedback/${id}/messages`, { appId, body: '补充门店清单' }, headers), 201);
    expect(result).toMatchObject({ thread: { status: status === 'in_progress' ? 'in_progress' : 'open' } });
  }
  const list = `me/feedback?appId=${appId}&kind=`;
  expect(await json(get(list + 'requirement', staff))).toMatchObject({ items: [{ id, contributors: ['小美', 'Wu'] }] });
  expect(await json(get(list + 'feedback', staff))).toMatchObject({ items: [{ kind: 'feedback' }] });
  expect((await get(list + 'wish', staff)).status).toBe(400);
  expect(await json(get('admin/feedback/count?kind=requirement'))).toMatchObject({ count: 1 });
  expect(await json(get('admin/feedback/count?q=导出'))).toMatchObject({ count: 1 });
});

test('changing kind records a single system message and admin-only curation stays private', async () => {
  using inbox = openInbox();
  const { create, patch, get, store } = inbox;
  const staff = inbox.reporter('staff');
  const { id } = await create('批量导出', {}, staff);
  const other = await create('导出超时', {}, staff);
  for (const kind of ['requirement', 'requirement', 'feedback', 'requirement']) {
    await json(patch(id, { kind }));
  }
  const current = store.getFeedback(id)!;
  expect(current.unreadByReporter).toBe(true);
  expect(current.messages?.filter(m => m.role === 'system')).toHaveLength(3);
  expect(store.listEventsSince(0).filter(e => e.eventType === 'feedback.updated').map(e => e.payload.previousKind))
    .toEqual(['feedback', 'requirement', 'feedback']);

  const curation = { priority: 'high', topic: 'Billing_Export', aiSummary: '核销明细', relatedIds: [other.id] };
  const { feedback } = await json<{ feedback: FeedbackDetailRecord }>(patch(id, {
    ...curation, relatedIds: [` ${other.id} `, other.id],
  }));
  expect(feedback).toMatchObject({ ...curation, digestUpdatedAt: expect.any(String) });
  for (const q of ['billing_export', '核销明细']) expect(await json(get('admin/feedback?q=' + q))).toMatchObject({ items: [{ id }] });
  expect(await json(get('admin/feedback?q=billingXexport'))).toMatchObject({ items: [] });
  for (const body of [{ priority: 'p0' }, { relatedIds: ['bad!'] }, { digestUpdatedAt: 'not-a-date' }]) {
    expect((await patch(id, body)).status).toBe(400);
  }
  const userList = await json<{ items: { id: string }[] }>(get('me/feedback?appId=' + appId, staff));
  const detail = await json<{ thread: object }>(get(`me/feedback/${id}?appId=${appId}`, staff));
  const item = userList.items.find(row => row.id === id)!;
  for (const key of [...Object.keys(curation), 'digestUpdatedAt']) {
    expect(Object.hasOwn(item, key) || Object.hasOwn(detail.thread, key)).toBe(false);
  }
  const cleared = { topic: null, priority: null, aiSummary: null, relatedIds: null, digestUpdatedAt: null };
  expect(await json(patch(id, cleared))).toMatchObject({ feedback: { ...cleared, relatedIds: [] } });
});

test('the digest ranks active requests separately from fixes and bounded release history', async () => {
  using inbox = openInbox();
  const { create, patch, get } = inbox;
  for (const priority of [null, 'medium', 'low', 'high']) {
    const { id } = await create('优先级 ' + priority, { kind: 'requirement' });
    if (priority) await json(patch(id, { priority }));
  }
  const active = await create('进行中');
  const done = await create('已解决');
  const deferred = await create('暂缓需求', { kind: 'requirement' });
  await json(patch(active.id, { status: 'in_progress' }));
  await json(patch(done.id, { status: 'resolved', resolvedCommit: 'abc1234', resolutionNote: '说明'.repeat(200) }));
  await json(patch(deferred.id, { status: 'wontfix' }));
  const digest = (query: string) => get('admin/requirements/digest?' + query);
  const rows = await json<RequirementsDigestResponse>(digest('appId=' + appId));
  expect(rows.requirements.map(r => r.priority)).toEqual(['high', 'medium', 'low', null]);
  expect(rows.inFlight.map(r => r.id)).toEqual([active.id]);
  expect(rows.recentHistory.map(r => r.id).sort()).toEqual([done.id, deferred.id].sort());
  const receipt = rows.recentHistory.find(r => r.id === done.id)!;
  expect(receipt.resolvedCommit).toBe('abc1234');
  expect(receipt.resolutionNotePreview!.length).toBeLessThanOrEqual(200);
  expect(receipt.resolutionNotePreview).toEndWith('…');
  const capped = await json<RequirementsDigestResponse>(digest('limit=2&historyLimit=1'));
  expect([capped.requirements.length, capped.recentHistory.length]).toEqual([2, 1]);
  expect((await digest('historyLimit=101')).status).toBe(400);
});
