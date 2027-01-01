import type { WorkOrderIssue, WorkOrderIssueCode, WorkOrderStage } from './client';
import { deploymentIssue, deploymentToReconcile } from './deployment-receipt';
import { workOrderIssue } from './work-order-eligibility';
import { workOrderCycleHistory } from './work-order-state';
import type { WorkerLivePhase, WorkOrderDelivery, WorkOrderEventRecord, WorkOrderRecord, WorkOrderRun } from './types';

export function deliveryIssue(
  wo: WorkOrderRecord, run: WorkOrderRun | undefined, deliveries: readonly WorkOrderDelivery[], events: readonly WorkOrderEventRecord[],
): WorkOrderIssue | null {
  const issue = workOrderIssue(wo);
  if (wo.activeRunId || (wo.status !== 'ready_review' && wo.status !== 'needs_human')) return issue;
  const { currentCycleDeliveries } = workOrderCycleHistory(events, deliveries);
  const pending = deploymentToReconcile(currentCycleDeliveries);
  if (pending) {
    const { receipt, delivery } = pending;
    const message = issue?.message ?? delivery.error ?? '上线结果待核实';
    const code = deploymentIssue(delivery, receipt) ?? 'deploy_unknown';
    const retry = code === 'deploy_busy' || receipt.pageDecision;
    return { code, message, deliveryAction: receipt.batch ? 'batch' : retry ? 'retry' : 'verify' };
  }
  const last = currentCycleDeliveries.at(-1);
  if (!issue || issue.code === 'deploy_unknown' || issue.code === 'reverted') return issue;
  if (last && last.runId === run?.runId && deploymentIssue(last) === 'deploy_failed') {
    return { code: 'deploy_failed', message: issue.message, deliveryAction: 'retry' };
  }
  return issue;
}

const DELIVERY_STAGE = {
  checking: 'check', blocked: 'check', cancelled: 'check', failed: 'check',
  merging: 'merge', deploying: 'deploy', deployment_unknown: 'deploy', succeeded: 'deploy',
} as const satisfies Record<WorkOrderDelivery['status'], WorkOrderStage>;

const ISSUE_STAGE: Partial<Record<WorkOrderIssueCode, WorkOrderStage>> = {
  review_blocked: 'check', review_incomplete: 'check', merge_conflict: 'merge', main_broken: 'merge',
  deploy_failed: 'deploy', deploy_busy: 'deploy', deploy_unknown: 'deploy', reverted: 'deploy', install_failed: 'work',
};

/** Where an order is in the pipeline, or where it stopped. Runs and deliveries come in the order they were made. */
export function workOrderStage(
  wo: WorkOrderRecord, phase: WorkerLivePhase | null, issue: WorkOrderIssueCode | null,
  runs: readonly WorkOrderRun[], deliveries: readonly WorkOrderDelivery[],
): WorkOrderStage {
  const run = runs.at(-1);
  if (!run) {
    if (wo.nextStep?.kind === 'verify') return 'verify';
    if (wo.status === 'queued' || wo.status === 'in_progress') return 'work';
    return wo.triageRoute || wo.workerError || wo.status === 'triaging' ? 'triage' : 'intake';
  }
  const last = deliveries.findLast(d => d.runId === run.runId);
  const delivery = last && (last.pushed || last.merged ? 'deploy' : DELIVERY_STAGE[last.status]);
  if (phase === 'resolving_conflict') return 'merge';
  // The worker also runs while it repairs a rejected candidate. Only an open check means that a reviewer is reading.
  if (phase && phase !== 'shipping') return last?.status === 'checking' ? 'check' : 'work';
  // Finished work that nothing has tried to deliver waits at the first step that `allowAutoShip` controls.
  if (wo.status === 'ready_review' && !issue && !last) return 'merge';
  return (issue && ISSUE_STAGE[issue]) ?? delivery ?? (phase ? 'check' : 'work');
}
