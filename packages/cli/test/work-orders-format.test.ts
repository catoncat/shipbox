import { expect, test } from 'bun:test';
import type { WorkOrderRecord } from '@shipbox/daemon';
import { filterAndPaginateWorkOrders, formatWorkOrderDetailLines, formatWorkOrderListLines } from '../src/work-orders-format';

const order: WorkOrderRecord = {
  id: 'wo_filter', appId: 'demo', title: '筛选项', status: 'shipped', kind: 'feedback', track: 'A',
  resolutionKind: 'merged_only', activeRunId: null, executionEpoch: 1, primaryThreadId: null, threadIds: [],
  worktreePath: null, sessionRef: null, acpSessionId: null, accountSlot: null, injectedSkills: [],
  triageRoute: null, triageModel: null, triageCostCny: null, triageReason: null, triageSummary: null,
  workerModel: null, workerSummary: null, workerError: null,
  createdAt: '2026-12-01T01:00:00Z', updatedAt: '2026-12-01T01:01:00Z',
};

test('compact lists and full detail preserve closure status without guessing a deployment', () => {
  const items: WorkOrderRecord[] = [
    order, { ...order, resolutionKind: null }, { ...order, resolutionKind: 'deployed' },
    { ...order, status: 'in_progress', resolutionKind: null },
  ];
  const page = filterAndPaginateWorkOrders(items);
  expect(page.items[0]?.resolutionKind).toBe('merged_only');
  const list = formatWorkOrderListLines(page);
  expect(list).toContain('shipped (已合入未部署)');
  expect(list).toContain('shipped (已结单)');
  expect(list.match(/已上线/g)).toHaveLength(1);
  expect(list).toContain('in_progress  track:A');
  expect(formatWorkOrderDetailLines(order)).toContain('status: shipped (已合入未部署)');
});

test('proof version is independent of the last candidate and stays unknown on unbound screenshots', () => {
  const proof = {
    tier: 'L1', outcome: 'passed', role: 'staff', route: '/filters', commitSha: '778899001122',
    screenshots: [], verifiedAt: order.updatedAt,
  } as const;
  const attempt = {
    status: 'succeeded', candidateSha: 'abcdefabcdef', proofCommitSha: proof.commitSha, proofOutcome: 'passed',
    merged: true, pushed: false, deployed: false,
  } as const;
  const detail = formatWorkOrderDetailLines({ ...order, proof }, attempt);
  expect(formatWorkOrderDetailLines(order, { ...attempt, pushed: true, status: 'failed' })).toContain('已推送，部署未确认');
  expect(detail).toContain('proof: passed | commitSha: 77889900');
  expect(detail).toContain('上次交付尝试: succeeded | candidateSha: abcdefab | proofCommitSha: 77889900');
  const reopened = formatWorkOrderDetailLines({
    ...order, status: 'in_progress', resolutionKind: null, proof: { ...proof, commitSha: null },
  }, attempt);
  expect(reopened).toContain('proof: passed | commitSha: 未记录');
  expect(reopened).not.toContain('已合入');
});
