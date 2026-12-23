import type { Intake, RunSingleFeedbackTriageResult } from './plugin-acp-triage';
import type { WorkOrderRecord, AcpTriageVerdict } from './types';
import { transitionWorkOrder } from './work-order-transitions';

export function routeSplitParentReply(
  ctx: Intake, parent: WorkOrderRecord, body: string, expectedMessageId: string | undefined, repoRoot: string | null,
): RunSingleFeedbackTriageResult | null {
  const { store, threadId, dryRun, event, id } = ctx;
  const waiting = store.listChildWorkOrders(parent.id)
    .filter(child => child.status === 'needs_info')
    .sort((a, b) => (a.childSeq ?? 0) - (b.childSeq ?? 0));
  if (!waiting.length) return null;
  const chosen = new Set<number>();
  for (const match of body.matchAll(/[Qq](\d+)/g)) {
    const index = Number(match[1]) - 1;
    if (index >= 0 && index < waiting.length) chosen.add(index);
  }
  if (!chosen.size) waiting.forEach((_, index) => chosen.add(index));
  if (!dryRun) {
    store.atomic(() => {
      for (const index of [...chosen].sort((a, b) => a - b)) {
        const child = store.getWorkOrder(waiting[index]!.id);
        if (!child || child.status !== 'needs_info') continue;
        store.operatorNotes.add(child.id, `提报人回复：${body}`, event.createdAt, threadId);
        transitionWorkOrder(store, {
          id: child.id, appId: child.appId, title: child.title, track: child.track,
          status: 'queued', pendingQuestion: null, workerError: null,
          triageSummary: [child.triageSummary, `提报人回复：${body}`].filter(Boolean).join('\n'),
        }, { expectedEpoch: child.executionEpoch });
      }
      const p = store.getWorkOrder(parent.id);
      if (p && !p.manualControl && p.status === 'coordinating' && !p.splitPlan?.autoDispatch) {
        const hasRunning = store.listChildWorkOrders(p.id).some(c =>
          Boolean(c.activeRunId) || c.status === 'in_progress' || c.status === 'verifying');
        if (!hasRunning) {
          transitionWorkOrder(store, {
            id: p.id, appId: p.appId, title: p.title, track: p.track, status: 'needs_human',
            workerError: '提报人已回复子单追问，待人工启动子单继续执行',
            outboundDraft: null, coordinationReason: null,
          }, { expectedEpoch: p.executionEpoch });
        }
      }
      if (expectedMessageId) store.recordThreadMessage(parent.id, threadId, expectedMessageId);
    });
  }
  const updated = dryRun ? parent : store.getWorkOrder(parent.id) ?? parent;
  const verdict: AcpTriageVerdict = {
    route: 'needs_human', title: updated.title, track: updated.track,
    reason: '提报人回复已路由到对应子单，等待子单继续执行',
  };
  return {
    workOrder: updated, verdict, costCny: null,
    decision: {
      action: 'ignore', workOrderId: id, title: updated.title, track: updated.track, status: updated.status,
      repoRoot, reason: verdict.reason, route: verdict.route, verdict,
    },
  };
}
