import type { DaemonStoreApi, WorkOrderRecord, WorkOrderStatus } from './types';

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

const isTerminalChild = (child: WorkOrderRecord): boolean =>
  child.status === 'shipped' || child.status === 'dropped';

const isRunningChild = (child: WorkOrderRecord): boolean =>
  !isTerminalChild(child) && (Boolean(child.activeRunId) || child.status === 'in_progress' || child.status === 'verifying');

export function evaluateSplitSchedule(store: DaemonStoreApi, parent: WorkOrderRecord): SplitSchedule {
  const children = store.listChildWorkOrders(parent.id);
  const plan = parent.splitPlan;
  const applied = plan?.applied ?? [];
  const appliedMap = new Map(applied.map(entry => [entry.localKey, entry.workOrderId]));
  const keyByChild = new Map(applied.map(entry => [entry.workOrderId, entry.localKey]));
  const itemByKey = new Map((plan?.items ?? []).map(item => [item.localKey, item]));
  const childById = new Map(children.map(child => [child.id, child]));

  const orderedChildren: WorkOrderRecord[] = [];
  const visitedKeys = new Set<string>();
  const visitedIds = new Set<string>();
  const visitKey = (localKey: string): void => {
    if (visitedKeys.has(localKey)) return;
    visitedKeys.add(localKey);
    for (const depKey of itemByKey.get(localKey)?.dependsOn ?? []) visitKey(depKey);
    const childId = appliedMap.get(localKey);
    const child = childId ? childById.get(childId) : undefined;
    if (child && !visitedIds.has(child.id)) {
      visitedIds.add(child.id);
      orderedChildren.push(child);
    }
  };
  for (const child of children) {
    if (visitedIds.has(child.id)) continue;
    const localKey = keyByChild.get(child.id);
    if (localKey) visitKey(localKey);
    if (!visitedIds.has(child.id)) {
      visitedIds.add(child.id);
      orderedChildren.push(child);
    }
  }

  const hasRunningSibling = orderedChildren.some(isRunningChild);
  const evaluations = new Map<string, SplitChildEvaluation>();
  let allEarlierTerminal = true;
  for (let idx = 0; idx < orderedChildren.length; idx++) {
    const child = orderedChildren[idx]!;
    const localKey = keyByChild.get(child.id) ?? null;
    const base = { child, localKey, topoOrder: idx };
    if (isTerminalChild(child)) {
      evaluations.set(child.id, { ...base, state: 'terminal' });
      continue;
    }
    const earlierTerminal = allEarlierTerminal;
    allEarlierTerminal = false;
    if (isRunningChild(child)) {
      evaluations.set(child.id, { ...base, state: 'running' });
      continue;
    }
    if (child.status === 'needs_info') {
      evaluations.set(child.id, { ...base, state: 'waiting_info' });
      continue;
    }
    if (child.status !== 'queued') {
      evaluations.set(child.id, { ...base, state: 'blocked_human' });
      continue;
    }
    const deps = localKey ? itemByKey.get(localKey)?.dependsOn ?? [] : [];
    let droppedDep: { key: string; id: string | null; status: WorkOrderStatus | 'missing' } | null = null;
    let waitingDep: { key: string; id: string | null; status: WorkOrderStatus } | null = null;
    for (const depKey of deps) {
      const depId = appliedMap.get(depKey) ?? null;
      const dep = depId ? (childById.get(depId) ?? store.getWorkOrder(depId)) : null;
      if (!dep || dep.status === 'dropped') {
        droppedDep = { key: depKey, id: depId, status: dep?.status ?? 'missing' };
        break;
      }
      if (dep.status !== 'shipped' && !waitingDep) {
        waitingDep = { key: depKey, id: depId, status: dep.status };
      }
    }
    if (droppedDep) {
      evaluations.set(child.id, {
        ...base, state: 'dependency_dropped',
        blockingDepKey: droppedDep.key, blockingDepId: droppedDep.id, blockingDepStatus: droppedDep.status,
      });
      continue;
    }
    if (waitingDep) {
      evaluations.set(child.id, {
        ...base, state: 'waiting_dependency',
        blockingDepKey: waitingDep.key, blockingDepId: waitingDep.id, blockingDepStatus: waitingDep.status,
      });
      continue;
    }
    if (parent.splitMode !== 'parallel' && (hasRunningSibling || !earlierTerminal)) {
      evaluations.set(child.id, { ...base, state: 'waiting_dependency' });
      continue;
    }
    evaluations.set(child.id, { ...base, state: 'ready' });
  }
  return { orderedChildren, evaluations };
}
