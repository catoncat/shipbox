import { expect, test } from 'bun:test';
import type { ErrorGroupDetail } from '@shipbox/core';
import type { WorkOrderActionInfo } from '../src/client';
import { isTerminalWorkOrderStatus, WORK_ORDER_STATUSES, type DaemonLocalConfig, type WorkOrderRecord } from '../src/types';
import { parseSplitProposal } from '../src/work-order-split';
import { splitWorkOrderAction } from '../src/work-order-actions';
import { controlApi, silentLogger, TestStore } from './worker-fixture';

const relations = ['standalone', 'open_child', 'closed_parent', 'waiting_child', 'planned'] as const;

// Every order gets its own row per action so one request cannot affect the next.
function seedOrder(store: TestStore, id: string, status: WorkOrderRecord['status'], relation: typeof relations[number], fields: Partial<WorkOrderRecord>) {
  if (relation === 'closed_parent') store.seed(id + '-parent', 'shipped', { resolutionKind: 'deployed' });
  if (relation === 'waiting_child') {
    store.seed(id + '-parent', 'coordinating');
    store.seed(id + '-sibling', 'in_progress', { parentId: id + '-parent' });
  }
  const child = relation === 'closed_parent' || relation === 'waiting_child';
  store.seed(id, status, {
    threadIds: child ? [] : [id + '-thread'], parentId: child ? id + '-parent' : null,
    resolutionKind: status === 'shipped' ? 'deployed' : null, ...fields,
    ...(relation === 'planned' && { splitPlan: parseSplitProposal(['a', 'b'].map(key => ({
      localKey: key, action: 'spawn_ticket', title: id + key, acceptance: key, scopePaths: [key], mergeRejectionReason: key,
    }))) }),
  });
  if (relation === 'open_child') store.seed(id + '-child', 'queued', { parentId: id });
  if (status !== 'shipped') return;
  const at = '2026-12-06T00:00:00Z';
  store.runs.save({
    runId: id, workOrderId: id, epoch: 0, ownerKind: 'acp', ownerRef: null, trigger: 'initial', status: 'shipped', startedAt: at, endedAt: at,
    model: null, accountSlot: null, acpSessionId: null, costCny: null, error: null,
  });
  store.deliveries.save({
    deliveryId: id, workOrderId: id, runId: id, candidateSha: id, baseRef: 'main', requiredChecks: [], proofCommitSha: null, proofOutcome: null,
    merged: true, pushed: true, deployed: true, deployCommand: null, receipt: null, status: 'succeeded', error: null, startedAt: at, endedAt: at,
  });
}

test('every published action gets the answer the order advertised', async () => {
  using store = new TestStore();
  let draining = false;
  const active = new Set<string>();
  const order = (id: string) => store.getWorkOrder(id)!;
  const config: DaemonLocalConfig = {
    mode: 'acp-triage', triage: { enabled: true, engine: 'agy-acp', intakeMode: 'live', autoReplyNeedsInfo: true },
  };
  using api = controlApi(store, {
    getRuntimeState: () => ({ sseConnected: true, startedAtMs: 0, lastEventAt: null, draining }),
    isWorkerActive: id => active.has(id), loadConfig: () => config,
    onTriageWorkOrder: async id => ({ workOrder: order(id), verdict: { route: 'auto_acp', track: 'A', title: id, reason: 'ok' }, costCny: null }),
    onRunAcpWorker: async id => ({ started: true, workOrder: order(id) }),
    onCancelAcpWorker: async id => ({ cancelled: true, workOrder: order(id) }),
    onAttachRex: async () => ({ outcome: 'spawned_new', rexBlockId: null, rexWindowId: null, acpSessionId: null }),
    onShipWorkOrder: async id => ({
      ok: true, code: 'shipped', message: 'Shipped', workOrder: order(id), merged: true, deployed: true,
      deployCommand: null, worktreeCleaned: false, mainBranch: 'main', outputTail: null,
    }),
    onUndoWorkOrder: () => {},
    onSplitWorkOrder: (id, opts) => splitWorkOrderAction({ ...opts, workOrderId: id, store, logger: silentLogger }),
    onDigestWorkOrder: async id => ({ workOrder: order(id), digest: null, costCny: null }),
    onResearchWorkOrder: async id => ({ workOrder: order(id), researchPath: null, summary: '', costCny: null }),
    onDiscussWorkOrder: async (id, opts) => ({
      discussion: store.discussions.answer(store.discussions.ask({ workOrderId: id, question: opts.body }).id, { answer: 'ok' }),
      workOrder: order(id),
    }),
    replyCloudFeedback: async () => true, updateCloudFeedbackStatus: async () => true,
  });

  const outcomes = new Map<string, Set<string>>();
  const mismatches: unknown[] = [];
  let seq = 0;
  for (const status of WORK_ORDER_STATUSES) for (const relation of relations) for (const kind of ['feedback', 'requirement'] as const) {
    for (const owner of ['idle', 'worker', 'person'] as const) for (draining of [false, true]) {
      if (status === 'coordinating' && relation !== 'open_child') continue;
      if (kind === 'requirement' && relation !== 'standalone') continue;
      if (owner === 'worker' && !['queued', 'in_progress', 'verifying'].includes(status)) continue;
      if (owner === 'person' && (isTerminalWorkOrderStatus(status) || status === 'coordinating')) continue;
      const seed = () => {
        const id = 'wo-' + ++seq;
        const runId = owner === 'idle' ? null : 'run-' + id;
        seedOrder(store, id, status, relation, { kind, manualControl: owner === 'person', activeRunId: runId });
        if (runId) store.runs.save({
          runId, workOrderId: id, epoch: order(id).executionEpoch, ownerKind: owner === 'person' ? 'rex' : 'acp', ownerRef: null,
          trigger: 'initial', status: 'running', startedAt: '2026-12-06T00:00:00Z', endedAt: null, model: null, accountSlot: null,
          acpSessionId: null, costCny: null, error: null,
        });
        if (owner === 'worker') active.add(id);
        return id;
      };
      const published = (await api.get('work-orders/' + seed())).data.actions as WorkOrderActionInfo[];
      for (const { action } of published) {
        // Following up opens a terminal window. It calls the same rule directly.
        if (action === 'follow_up') continue;
        const id = seed();
        const info = ((await api.get('work-orders/' + id)).data.actions as WorkOrderActionInfo[]).find(a => a.action === action)!;
        const input = Object.fromEntries((info.input ?? []).map(field => [field, 'Example']));
        const res = await api.post(info.path.slice('/api/'.length), { ...info.body, ...input });
        const refused = info.blocked && info.blocked.code !== 'not_applicable' ? info.blocked.code : null;
        const agrees = refused ? res.status === 409 && res.data.code === refused : res.status === 200;
        if (!agrees) mismatches.push({ status, relation, kind, owner, draining, action, advertised: refused, got: res.data.code ?? res.status, error: res.data.error });
        (outcomes.get(action) ?? outcomes.set(action, new Set()).get(action)!).add(refused ?? 'accepted');
      }
    }
  }
  expect(mismatches).toEqual([]);
  for (const [action, seen] of outcomes) expect([action, seen.has('accepted')]).toEqual([action, true]);
  expect([...outcomes.get('run')!].sort()).toEqual([
    'accepted', 'child_concurrency', 'daemon_draining', 'manual_control', 'parent_closed', 'split_parent',
  ]);
}, 60_000);

test('lists reject filters they do not know instead of returning every order', async () => {
  using store = new TestStore();
  store.seed('open', 'needs_human');
  store.seed('closed', 'dropped');
  using api = controlApi(store);
  const ids = async (route: string) => ((await api.get(route)).data.items as { id?: string; workOrderId?: string }[]).map(item => item.workOrderId ?? item.id);
  expect(await ids('inbox?bucket=archived')).toEqual(['closed']);
  expect(await ids('work-orders?bucket=archived')).toEqual(['closed']);
  expect((await ids('work-orders')).sort()).toEqual(['closed', 'open']);
  for (const route of ['inbox?bucket=done', 'work-orders?bucket=done']) {
    expect(await api.get(route)).toMatchObject({ status: 400, data: { code: 'invalid_bucket' } });
  }
  expect(await api.get('work-orders?status=done')).toMatchObject({ status: 400, data: { code: 'invalid_status' } });
});

test('error orders omit feedback triage and error families can be promoted idempotently', async () => {
  using store = new TestStore();
  const group: ErrorGroupDetail = {
    fingerprint: 'fp-1', appId: 'app', source: 'backend', kind: 'http_5xx', status: 'open',
    errorName: 'HTTP 500', route: '/api/orders', messageTemplate: 'POST /api/orders failed with HTTP 500',
    topFrame: null, countTotal: 2, count15m: 2, uniqueSessions15m: 1, workOrderId: null, linkedThreadIds: [],
    firstSeenAt: '2026-12-28T00:00:00Z', lastSeenAt: '2026-12-28T01:00:00Z',
    firstRelease: 'v1', lastRelease: 'v1', resolvedInRelease: null, samples: [],
  };
  using api = controlApi(store, {
    errorInbox: {
      listErrors: async () => [group],
      getError: async fp => fp === group.fingerprint ? group : null,
      resolveError: async () => {},
    },
  });
  const first = await api.post('errors/fp-1/promote', {});
  expect(first.status).toBe(200);
  expect(first.data).toMatchObject({ ok: true, existing: false });
  const id = String(first.data.workOrderId);
  expect(id.startsWith('wo_err_')).toBe(true);

  const second = await api.post('errors/fp-1/promote', {});
  expect(second.status).toBe(200);
  expect(second.data).toMatchObject({ ok: true, workOrderId: id, existing: true });

  const detail = await api.get(`work-orders/${id}`);
  const actions = detail.data.actions as WorkOrderActionInfo[];
  expect(actions.find(a => a.action === 'run')?.blocked).toBeNull();
  expect(actions.find(a => a.action === 'triage')?.blocked?.code).toBe('not_applicable');
});

test('terminal orders omit cross-terminal closure, takeover, and shipped-to-requirement actions', async () => {
  using store = new TestStore();
  store.seed('deployed', 'shipped', { resolutionKind: 'deployed', threadIds: ['t1'] });
  store.seed('merged', 'shipped', { resolutionKind: 'merged_only', threadIds: ['t2'] });
  store.seed('closed', 'dropped', { threadIds: ['t3'] });
  using api = controlApi(store);
  const available = async (id: string) =>
    ((await api.get(`work-orders/${id}`)).data.actions as WorkOrderActionInfo[])
      .filter(a => !a.blocked)
      .map(a => a.action);

  expect(await available('deployed')).toEqual(expect.arrayContaining(['run']));
  expect(await available('deployed')).not.toContain('drop');
  expect(await available('deployed')).not.toContain('close');
  expect(await available('deployed')).not.toContain('to_requirement');
  expect(await available('deployed')).not.toContain('takeover');

  expect(await available('merged')).toEqual(expect.arrayContaining(['run', 'ship']));
  expect(await available('merged')).not.toContain('drop');
  expect(await available('merged')).not.toContain('close');

  expect(await available('closed')).toEqual(expect.arrayContaining(['run', 'to_requirement']));
  expect(await available('closed')).not.toContain('close');
  expect(await available('closed')).not.toContain('drop');
  expect(await available('closed')).not.toContain('takeover');
});
