import { expect, test } from 'bun:test';
import type { WorkOrderActionInfo } from '../src/client';
import { startDelivery } from '../src/delivery-attempt';
import { newDeploymentReceipt } from '../src/deployment-receipt';
import { planRecovery } from '../src/recovery-plan';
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
    ['refused', `unlanded=${head} | exitCode=1`, 'retry'],
    ['interrupted', null, null],
    ['check', null, null],
  ] as const;
  for (const [id, proof, action] of cases) {
    const initial = store.seed(id, 'ready_review');
    const run = claimWorkOrderExecution(store, id, { ownerKind: 'manual', trigger: 'manual', expectedEpoch: initial.executionEpoch });
    const error = id === 'interrupted' ? '交付过程中断，请核实合入和部署结果再继续。' : 'connection lost';
    store.deliveries.save({
      ...startDelivery(store, run, head, 'main', []), status: action && action !== 'retry' ? 'deployment_unknown' : 'failed',
      receipt: typeof proof === 'string' ? proof : proof && JSON.stringify(proof),
      deployCommand: action || id === 'interrupted' ? 'private command' : null,
      endedAt: new Date().toISOString(), error,
    });
    transitionWorkOrder(store, { ...order(id), status: 'ready_review', workerError: error }, { expectedEpoch: run.executionEpoch, eventKind: 'ship_failed' });
  }
  const policy = { allowAutoShip: true, autoRecover: true, recoverBudgetCny: 10, deploymentCheckCommand: null };
  expect(planRecovery(store, store.getWorkOrder('refused')!, policy)).toMatchObject({ cause: 'deploy_failed', action: 'ship' });
  expect(planRecovery(store, store.getWorkOrder('interrupted')!, policy)).toMatchObject({ cause: 'deploy_unknown', reason: 'unverifiable' });
  const list = (await api.get('inbox')).data.items as { workOrderId: string }[];
  for (const [id, , action] of cases) {
    const { data } = await api.get('work-orders/' + id);
    const code = id === 'busy' ? 'deploy_busy' : action === 'retry' ? 'deploy_failed' : 'deploy_unknown';
    if (id === 'interrupted') expect(data.rounds).toMatchObject([{ deliveries: [{ issueCode: 'deploy_unknown' }] }]);
    if (action) expect(data.rounds).toMatchObject([{ deliveries: [{ issueCode: code }] }]);
    expect((data.actions as WorkOrderActionInfo[]).find(a => a.action === 'ship')?.body).toEqual(action === 'verify' ? { verifyOnly: true } : {});
    for (const order of [list.find(item => item.workOrderId === id), data.workOrder]) {
      if (action) expect(order).toMatchObject({ stage: 'deploy', issue: { code, deliveryAction: action } });
      else if (id === 'interrupted') expect(order).toMatchObject({ stage: 'deploy', issue: { code: 'deploy_unknown' } });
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
