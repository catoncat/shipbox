import { expect, test } from 'bun:test';
import { readDeliveryGit } from '../src/delivery-git';
import { DaemonStore } from '../src/store';
import { buildWorkOrderContext } from '../src/work-order-context';

test('delivery requires the exact order and branch tip, keeps core files bounded and tolerates missing Git data', async () => {
  const [merge, base, tip, other] = ['a', 'b', 'c', 'd'].map(ch => ch.repeat(40));
  const lines = [
    `${other} ${base} ${tip} merge(shipbox): similar (wo_12)`,
    `${other} ${base} ${tip} merge(shipbox): mentions (wo_1) (wo_2)`,
    `${other} ${base} ${other} merge(shipbox): previous (wo_1)`,
    `${other} ${base} ${tip} custom (wo_1)`,
  ];
  const files = ['bun.lock', 'release-notes/a.json', 'docs/a.md', 'a.test.ts', 'bad\nname', 'x'.repeat(141),
    'src/结算.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts'];
  const read = () => readDeliveryGit('.', 'main', 'wo_1', tip, async (_, args) => ({
    exitCode: 0, stderr: '', stdout: args[0] === 'log' ? lines.join('\n') : files.join('\0'),
  }));
  expect(await read()).toBeNull();
  lines.push(`${merge} ${base} ${tip} merge(shipbox): checkout (wo_1)`);
  expect(await read()).toBe(`merge=${merge} | workerCommit=${tip} | files=["src/结算.ts","src/b.ts","src/c.ts","src/d.ts","src/e.ts"]`);
  expect(await readDeliveryGit('.', 'main', 'wo_1', tip, async () => { throw new Error('missing git'); })).toBeNull();
});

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
    store.upsertWorkOrder({ ...code, status: 'queued' });
    store.upsertWorkOrder({ ...code, workerSummary: 'NO_CODE_CHANGE: true\nUSER_SUMMARY: 没有变化。' });
    expect(store.getDeliveryGit(code.appId, code.id)).toBeNull();
  } finally {
    store.close();
  }
});
