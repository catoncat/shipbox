import { expect, test } from 'bun:test';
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
    onSplitWorkOrder: (id, opts) => splitWorkOrderAction({ ...opts, workOrderId: id, store, logger: silentLogger }),
    onDigestWorkOrder: async id => ({ workOrder: order(id), digest: null, costCny: null }),
    onResearchWorkOrder: async id => ({ workOrder: order(id), researchPath: null, summary: '', costCny: null }),
    onDiscussWorkOrder: async (id, opts) => ({
      discussion: store.discussions.add({ workOrderId: id, question: opts.body, answer: 'ok' }),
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
