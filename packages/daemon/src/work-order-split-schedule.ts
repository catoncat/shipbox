import { isTerminalWorkOrderStatus, type DaemonStoreApi, type WorkOrderRecord, type WorkOrderStatus } from './types';

export type SplitChildScheduleState =
  | 'terminal'
  | 'running'
  | 'ready'
  | 'waiting_dependency'
  | 'dependency_dropped'
  | 'waiting_info'
  | 'blocked_human';

export interface SplitChildEvaluation {
  readonly child: WorkOrderRecord;
  readonly localKey: string | null;
  readonly topoOrder: number;
  readonly state: SplitChildScheduleState;
  readonly blockingDepKey?: string;
  readonly blockingDepId?: string | null;
  readonly blockingDepStatus?: WorkOrderStatus | 'missing';
}

export interface SplitSchedule {
  readonly orderedChildren: readonly WorkOrderRecord[];
  readonly evaluations: ReadonlyMap<string, SplitChildEvaluation>;
}

export type Blocker<Code extends string> = { code: Code; message: string };

export function isSplitParent(store: DaemonStoreApi, wo: WorkOrderRecord, children?: readonly WorkOrderRecord[]): boolean {
  return wo.status === 'coordinating' || !!wo.splitPlan?.appliedKey || (children ?? store.listChildWorkOrders(wo.id)).length > 0;
}

export function deferBlocker(store: DaemonStoreApi, wo: WorkOrderRecord, workerActive: boolean): Blocker<'worker_active' | 'split_parent'> | null {
  if (workerActive) return { code: 'worker_active', message: '该工单正在后台执行，请先中止后再搁置' };
  // A routing-only plan creates no children and can still be deferred.
  if (wo.status === 'coordinating' || store.listChildWorkOrders(wo.id).length > 0) {
    return { code: 'split_parent', message: '拆分工单不能直接搁置，请先等待子单完成或回滚拆分' };
  }
  return null;
}

export function openSplitChildren(store: DaemonStoreApi, wo: WorkOrderRecord) {
  return store.listChildWorkOrders(wo.id).filter(child => !isTerminalWorkOrderStatus(child.status));
}

export function splitClosureBlocker(store: DaemonStoreApi, wo: WorkOrderRecord): Blocker<'open_children'> | null {
  const open = openSplitChildren(store, wo);
  return open.length ? { code: 'open_children', message: `母工单仍有未结束子单，不能直接结单：${open.map(child => child.id).join(', ')}` } : null;
}

export function closedParentBlocker(store: DaemonStoreApi, wo: WorkOrderRecord): Blocker<'parent_closed'> | null {
  const parent = wo.parentId ? store.getWorkOrder(wo.parentId) : null;
  return parent && isTerminalWorkOrderStatus(parent.status)
    ? { code: 'parent_closed', message: '母工单已结单，不能重新打开或变更子单' } : null;
}

const isRunningChild = (child: WorkOrderRecord): boolean =>
  !isTerminalWorkOrderStatus(child.status) && (Boolean(child.activeRunId) || child.status === 'in_progress' || child.status === 'verifying');

// Manual dispatch, worker claims and automatic scheduling use the same dependency snapshot.
function splitGraph(store: DaemonStoreApi, parent: WorkOrderRecord) {
  const children = store.listChildWorkOrders(parent.id);
  const applied = parent.splitPlan?.applied ?? [];
  const idByKey = new Map(applied.map(entry => [entry.localKey, entry.workOrderId]));
  const keyById = new Map(applied.map(entry => [entry.workOrderId, entry.localKey]));
  const depsById = new Map((parent.splitPlan?.items ?? []).map(item => [idByKey.get(item.localKey), item.dependsOn]));
  const childByKey = new Map(children.map(child => [keyById.get(child.id), child]));
  const deps = (child: WorkOrderRecord) => depsById.get(child.id) ?? [];
  const siblingRunning = (child: WorkOrderRecord) => parent.splitMode !== 'parallel'
    && children.some(other => other.id !== child.id && isRunningChild(other));

  function blockingDependency(child: WorkOrderRecord) {
    let waiting: Pick<SplitChildEvaluation, 'blockingDepKey' | 'blockingDepId' | 'blockingDepStatus'> | undefined;
    for (const key of deps(child)) {
      const status = childByKey.get(key)?.status;
      if (status === 'shipped') continue;
      const block = { blockingDepKey: key, blockingDepId: idByKey.get(key) ?? null, blockingDepStatus: status ?? 'missing' } as const;
      // Surface dropped or missing work even when another prerequisite is still running.
      if (!status || status === 'dropped') return { ...block, state: 'dependency_dropped' as const };
      waiting ??= block;
    }
    return waiting && { ...waiting, state: 'waiting_dependency' as const };
  }

  return { children, keyById, deps, childByKey, siblingRunning, blockingDependency };
}

export function splitExecutionBlocker(
  store: DaemonStoreApi, wo: WorkOrderRecord,
): Blocker<'split_parent' | 'parent_closed' | 'dependency_not_shipped' | 'child_concurrency'> | null {
  if (!wo.parentId) return isSplitParent(store, wo) ? { code: 'split_parent', message: '母工单已拆分，不能直接派发执行' } : null;
  const parent = store.getWorkOrder(wo.parentId);
  if (!parent || isTerminalWorkOrderStatus(parent.status)) return { code: 'parent_closed', message: '母工单已结单或不存在，不能执行子单' };
  const graph = splitGraph(store, parent);
  const dep = graph.blockingDependency(wo);
  if (dep) return {
    code: 'dependency_not_shipped', message: `前置子单 ${dep.blockingDepId ?? dep.blockingDepKey} 未交付（${dep.blockingDepStatus}），不能执行`,
  };
  return graph.siblingRunning(wo) ? { code: 'child_concurrency', message: '顺序拆分子单需等待前一个子单结束' } : null;
}

export function evaluateSplitSchedule(store: DaemonStoreApi, parent: WorkOrderRecord): SplitSchedule {
  const graph = splitGraph(store, parent);
  const orderedChildren: WorkOrderRecord[] = [];
  const visited = new Set<string>();
  function visit(child: WorkOrderRecord) {
    if (visited.has(child.id)) return;
    visited.add(child.id);
    for (const key of graph.deps(child)) {
      const dependency = graph.childByKey.get(key);
      if (dependency) visit(dependency);
    }
    orderedChildren.push(child);
  }
  for (const child of graph.children) visit(child);

  const evaluations = new Map<string, SplitChildEvaluation>();
  let allEarlierTerminal = true;
  for (const [topoOrder, child] of orderedChildren.entries()) {
    const base = { child, localKey: graph.keyById.get(child.id) ?? null, topoOrder };
    if (isTerminalWorkOrderStatus(child.status)) {
      evaluations.set(child.id, { ...base, state: 'terminal' });
      continue;
    }
    const earlierTerminal = allEarlierTerminal;
    allEarlierTerminal = false;
    if (isRunningChild(child)) {
      evaluations.set(child.id, { ...base, state: 'running' });
    } else if (child.status === 'needs_info') {
      evaluations.set(child.id, { ...base, state: 'waiting_info' });
    } else if (child.status !== 'queued') {
      evaluations.set(child.id, { ...base, state: 'blocked_human' });
    } else {
      // Automatic sequential dispatch also waits for earlier reviews and questions.
      const wait = graph.siblingRunning(child) || (parent.splitMode !== 'parallel' && !earlierTerminal);
      const dependency = graph.blockingDependency(child);
      evaluations.set(child.id, dependency ? { ...base, ...dependency } : { ...base, state: wait ? 'waiting_dependency' : 'ready' });
    }
  }
  return { orderedChildren, evaluations };
}
