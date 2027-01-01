import { expect, test } from 'bun:test';
import { startDelivery } from '../src/delivery-attempt';
import { newDeploymentReceipt } from '../src/deployment-receipt';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { controlApi, TestStore } from './worker-fixture';

const order = (id: string) => ({ id, appId: 'shop-web', title: id, track: 'A' } as const);

test('list and detail agree on the next delivery step even when the command reports a generic error', async () => {
  using store = new TestStore();
  using api = controlApi(store);
  const head = 'a'.repeat(40);
  const receipt = newDeploymentReceipt(head);
  const customer = { revision: head, customerRevision: head, runtimeRevision: 'b'.repeat(64), appId: 'shop-web', product: 'product', customerId: 'shop' };
  const batch = { id: 'group', orders: [{ id: 'batch', product: head, customer: head }] };
  const cases = [
    ['unknown', receipt, 'verify'],
    ['customer', { ...receipt, customer }, 'verify'],
    ['busy', { ...receipt, customer, busyBeforeSwitch: true, previousReleaseId: 'd'.repeat(64) }, 'retry'],
    ['batch', { ...receipt, customer, batch }, 'batch'],
    ['refused', null, 'retry'],
    ['check', null, null],
  ] as const;
  for (const [id, proof, action] of cases) {
    const initial = store.seed(id, 'ready_review');
    const run = claimWorkOrderExecution(store, id, { ownerKind: 'manual', trigger: 'manual', expectedEpoch: initial.executionEpoch });
    const error = 'connection lost';
    store.deliveries.save({
      ...startDelivery(store, run, head, 'main', []), status: action && action !== 'retry' ? 'deployment_unknown' : 'failed',
      receipt: proof ? JSON.stringify(proof) : null, deployCommand: action ? 'private command' : null,
      endedAt: new Date().toISOString(), error,
    });
    transitionWorkOrder(store, { ...order(id), status: 'ready_review', workerError: error }, { expectedEpoch: run.executionEpoch, eventKind: 'ship_failed' });
  }
  const list = (await api.get('inbox')).data.items as { workOrderId: string }[];
  for (const [id, , action] of cases) {
    const { data } = await api.get('work-orders/' + id);
    for (const order of [list.find(item => item.workOrderId === id), data.workOrder]) {
      if (action) expect(order).toMatchObject({ stage: 'deploy', issue: { code: id === 'busy' ? 'deploy_busy' : action === 'retry' ? 'deploy_failed' : 'deploy_unknown', deliveryAction: action } });
      else expect(order).toMatchObject({ stage: 'check', issue: { code: 'failed' } });
      expect(JSON.stringify(order)).not.toContain('private command');
    }
  }
  transitionWorkOrder(store, { ...order('unknown'), status: 'shipped', resolutionKind: 'deployed', workerError: null });
  transitionWorkOrder(store, { ...order('unknown'), status: 'needs_human', workerError: 'new error' }, { reopen: true });
  expect((await api.get('work-orders/unknown')).data.workOrder).toMatchObject({ issue: { code: 'failed' } });
});

test('a recovered order keeps its failure history without reporting the old pause as the outcome', async () => {
  using store = new TestStore();
  using api = controlApi(store);
  const wo = store.seed('done', 'ready_review');
  const run = claimWorkOrderExecution(store, wo.id, { ownerKind: 'manual', trigger: 'manual', expectedEpoch: wo.executionEpoch });
  const workerSummary = 'USER_SUMMARY: Fixed.\n\n[自动交付暂停：产品主干已更新。]';
  transitionWorkOrder(store, { ...order(wo.id), status: 'shipped', resolutionKind: 'deployed', workerSummary }, { expectedEpoch: run.executionEpoch });
  const { data } = await api.get('work-orders/done');
  expect(data.workOrder).toMatchObject({ workerSummary: 'USER_SUMMARY: Fixed.', issue: null });
  expect(data.rounds).toMatchObject([{ resultNote: 'Fixed.' }]);
  expect(store.getWorkOrder('done')?.workerSummary).toBe(workerSummary);
});
