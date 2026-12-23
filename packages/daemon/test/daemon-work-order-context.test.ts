import { transitionWorkOrder } from '../src/work-order-transitions';
import { expect, test } from 'bun:test';
import { DaemonStore } from '../src/store';
import { buildWorkOrderContext } from '../src/work-order-context';

test('worker context uses only the two best recent deliveries outside all current threads, even across agent changes', () => {
  const store = new DaemonStore(':memory:');
  try {
    const base = { appId: 'shop', title: 'checkout empty cart', status: 'shipped', track: 'A', deliveryGit: 'foreign' } as const;
    store.upsertWorkOrder({ ...base, id: 'current' });
    store.upsertWorkOrder({ ...base, id: 'same', primaryThreadId: 'primary' });
    store.upsertWorkOrder({ ...base, id: 'shared', threadIds: ['another', 'secondary'] });
    store.upsertWorkOrder({ ...base, id: 'other', appId: 'different' });
    store.upsertWorkOrder({ ...base, id: 'stale', updatedAt: new Date(Date.now() - 15 * 86400_000).toISOString() });
    store.upsertWorkOrder({ ...base, id: 'low', title: 'checkout' });
    store.upsertWorkOrder({ ...base, id: 'unrelated', title: 'schedule', workerSummary: 'USER_SUMMARY: checkout empty cart' });
    store.upsertWorkOrder({ ...base, id: 'open', status: 'queued', workerSummary: 'Tests: unfinished' });
    const code = store.upsertWorkOrder({
      ...base, id: 'code', deliveryGit: 'files=["src/cart.ts"]',
      workerSummary: `\`\`\`\n结论: example\n\`\`\`\n- **Verification**: failed ${'x'.repeat(200)}\ngit status:\n结论: noise`,
    });
    store.upsertWorkOrder({
      ...base, id: 'nocode', title: 'empty cart', deliveryGit: null,
      workerSummary: 'NO_CODE_CHANGE: true\n排查结论：购物车未保存\nUSER_SUMMARY: 请先保存。\nmain HEAD:\ndeadbee foreign',
    });
    const ctx = buildWorkOrderContext({
      store, appId: base.appId, workOrderId: 'current', threadId: 'primary', query: base.title,
      worker: { linkedThreadIds: ['secondary'] },
    });
    expect(ctx.match(/\| shipped/g)).toHaveLength(2);
    expect(ctx).toContain('open | queued');
    expect(ctx).toContain('files=["src/cart.ts"]');
    expect(ctx).toContain('reportedVerification=failed');
    expect(ctx).toContain('reportedFinding=购物车未保存');
    expect(ctx).not.toMatch(/foreign|deadbee|unfinished|example|noise|x{160}/);
    store.upsertWorkOrder({ ...code, title: 'checkout' });
    expect(store.getDeliveryGit(code.appId, code.id)).toBe('files=["src/cart.ts"]');
    transitionWorkOrder(store, {
      id: code.id, appId: code.appId, title: code.title, track: code.track, status: 'queued',
    }, { reopen: true });
    store.upsertWorkOrder({ ...code, workerSummary: 'NO_CODE_CHANGE: true\nUSER_SUMMARY: 没有变化。' });
    expect(store.getDeliveryGit(code.appId, code.id)).toBeNull();
  } finally {
    store.close();
  }
});

test('triage context includes recentFeedback24h across all routes without leaking into worker mode', () => {
  const store = new DaemonStore(':memory:');
  try {
    const nowIso = new Date().toISOString();
    const staleIso = new Date(Date.now() - 25 * 3600_000).toISOString();
    const base = { appId: 'shop', track: 'C' as const, createdAt: nowIso, updatedAt: nowIso };
    store.upsertWorkOrder({ ...base, id: 'cur', status: 'needs_human', primaryThreadId: 't_cur', title: '导出报错' });
    store.upsertWorkOrder({ ...base, id: 'replied', status: 'needs_info', triageRoute: 'reply_user', triageReason: '已引导筛选操作', primaryThreadId: 't_rep', title: '如何按门店导出' });
    store.upsertWorkOrder({ ...base, id: 'ignored', status: 'dropped', triageRoute: 'ignore', triageReason: '测试反馈', primaryThreadId: 't_ign', title: '123测试' });
    store.upsertWorkOrder({ ...base, id: 'human', status: 'needs_human', triageRoute: 'needs_human', track: 'B', primaryThreadId: 't_hum', title: '想改结算规则' });
    store.upsertWorkOrder({ ...base, id: 'old', status: 'dropped', triageRoute: 'ignore', primaryThreadId: 't_old', title: '旧忽略', createdAt: staleIso, updatedAt: nowIso });
    store.upsertWorkOrder({ ...base, id: 'other_app', appId: 'other', status: 'dropped', triageRoute: 'ignore', primaryThreadId: 't_oth', title: '别项目' });
    store.upsertWorkOrder({ ...base, id: 'matched_open', status: 'queued', triageRoute: 'auto_acp', track: 'A', primaryThreadId: 't_open', title: '点击下载没反应' });

    const triageCtx = buildWorkOrderContext({
      store, appId: 'shop', workOrderId: 'cur', threadId: 't_cur', query: '下载没反应',
    });
    expect(triageCtx).toContain('openWorkOrders:');
    expect(triageCtx).toContain('matched_open');
    expect(triageCtx).toContain('recentFeedback24h');
    expect(triageCtx).toContain('reply_user/C | replied | 如何按门店导出 | 已引导筛选操作');
    expect(triageCtx).toContain('ignore/C | ignored | 123测试 | 测试反馈');
    expect(triageCtx).toContain('needs_human/B | human | 想改结算规则');
    expect(triageCtx).not.toContain('old |');
    expect(triageCtx).not.toContain('other_app');
    expect(triageCtx).not.toContain('cur |');
    // Deduplicate orders already shown in openWorkOrders
    const timelinePart = triageCtx.slice(triageCtx.indexOf('recentFeedback24h'));
    expect(timelinePart).not.toContain('matched_open');

    // Empty query still includes recentFeedback24h for triage burst context
    const emptyQueryCtx = buildWorkOrderContext({
      store, appId: 'shop', workOrderId: 'cur', threadId: 't_cur', query: '',
    });
    expect(emptyQueryCtx).toContain('recentFeedback24h');
    expect(emptyQueryCtx).toContain('replied');

    // Worker mode must NOT include recentFeedback24h noise
    const workerCtx = buildWorkOrderContext({
      store, appId: 'shop', workOrderId: 'cur', threadId: 't_cur', query: '下载没反应',
      worker: { linkedThreadIds: ['t_cur'] },
    });
    expect(workerCtx).not.toContain('recentFeedback24h');
    expect(workerCtx).not.toContain('ignored');
  } finally {
    store.close();
  }
});
