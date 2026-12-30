import { isClosedFeedbackStatus } from '@shipbox/core';
import { flushCloudOutbox } from './cloud-outbox';
import { QUOTA_ERR_RE } from './execution';
import { loadDaemonHooks } from './hooks';
import { enqueueStep, intakeEnabled, intakeEngine, safeDraft, triageTimedOut } from './intake-step';
import { runSingleFeedbackTriage, type AcpTriagePluginOptions } from './plugin-acp-triage';
import { resolvePolicyForApp } from './policy';
import type { FeedbackDetail } from './triage-prompt';
import type { DaemonLogger, DaemonStoreApi, IntakeStep, WorkOrderRecord } from './types';
import { resolvePrimaryThreadId } from './work-order-state';
import { updateWorkOrderMetadata } from './work-order-transitions';

export interface CheckResult {
  readonly kind: 'answer' | 'question' | 'review' | 'owner';
  readonly evidence: string;
  readonly body?: string;
  readonly quickReplies?: readonly string[];
}

interface Followup extends AcpTriagePluginOptions {
  store: DaemonStoreApi;
  logger: DaemonLogger;
  appId?: string;
  resumeQueuedWorkOrder: (order: WorkOrderRecord) => Promise<boolean>;
}

function current(store: DaemonStoreApi, order: WorkOrderRecord, step: IntakeStep) {
  const wo = store.getWorkOrder(order.id);
  if (!wo || wo.executionEpoch !== order.executionEpoch || wo.status !== order.status ||
    !['needs_human','collected'].includes(wo.status) || wo.activeRunId || wo.parentId || wo.manualControl ||
    wo.splitPlan || store.listChildWorkOrders(wo.id).length ||
    store.operatorNotes.pendingInstructions(wo.id).length || wo.nextStep?.since !== step.since ||
    wo.nextStep?.claimedAt !== step.claimedAt || wo.nextStep?.kind !== step.kind) return;
  const threadId = resolvePrimaryThreadId(wo);
  if (!threadId || store.lastThreadMessageId(wo.id, threadId) !== (step.receipt ?? step.messageId)) return;
  return wo;
}

function sameThread(f: FeedbackDetail | null, wo: WorkOrderRecord, step: IntakeStep) {
  const threadId = resolvePrimaryThreadId(wo);
  const last = f?.messages?.findLast(m => m.role !== 'system');
  return !!f && f.id === threadId && f.appId === wo.appId && !isClosedFeedbackStatus(f.status)
    && (f.source === 'user' || (step.kind === 'retry' && f.source === 'delegated')) && last?.id === (step.receipt ?? step.messageId)
    && last.role === (step.receipt ? 'agent' : 'reporter');
}

// Retry the reporter message, never an interrupted worker.
export async function followIntake(opts: Followup) {
  const { store, inbox, logger } = opts;
  if (opts.dryRun || !inbox) return;
  const policy = (app: string) => resolvePolicyForApp(opts.loadDaemonConfig(),app);
  const enabled = (app: string) => intakeEnabled(policy(app));
  const rows = (['needs_human','collected'] as const).flatMap(status => store.listWorkOrders({status,appId:opts.appId}));
  for (const order of rows) {
    const { id, appId, nextStep: original } = order;
    if (!original || !['verify','retry'].includes(original.kind) || !current(store,order,original)) continue;
    const threadId = resolvePrimaryThreadId(order);
    if (!threadId) continue;
    const p = policy(appId);
    const retry = original.kind === 'retry';
    const timeout = retry && triageTimedOut(order.workerError);
    const mayContinue = () => intakeEnabled(policy(appId), timeout);
    if (!intakeEnabled(p, timeout)) {
      updateWorkOrderMetadata(store,id,{nextStep:null},order.executionEpoch);
      continue;
    }
    let step = original;
    function review(issue: string) {
      if (current(store,order,step)) updateWorkOrderMetadata(store,id,{
        nextStep:{...step, kind:'review',issue:issue + ' · ' + step.issue},
      },order.executionEpoch);
    }
    if (step.claimedAt || step.kind === 'verify' && Date.now() - Date.parse(step.since) > 600_000) {
      if (Date.now() - Date.parse(step.claimedAt ?? step.since) > 600_000) review('核查超时或中断，请复核现场');
      continue;
    }
    if (store.listOutbox({workOrderId:id,status:'pending'}).some(r => r.payload.intake)) continue;
    const followup = retry && store.runs.list(id).length > 0;
    if (retry && (step.attempt || (followup && !timeout) || order.kind === 'requirement')) continue;
    try {
      const hooks = await (opts.hooksLoader ?? loadDaemonHooks)(p.hooksModule);
      if (retry && !timeout && step.engine === intakeEngine(p)) {
        if (!step.engine?.startsWith('agy-acp/') || !QUOTA_ERR_RE.test(order.workerError ?? '') ||
          !hooks?.resolveExecution || Date.now() < Date.parse(step.retryAfter ?? step.since) + 60_000) continue;
        const available = await hooks.resolveExecution({purpose:'triage',homeDir:opts.homeDir ?? '',appId,
          model:p.triage.model,workOrderId:id});
        if (!available?.slot || available.exhausted) {
          if (current(store,order,step)) updateWorkOrderMetadata(store,id,{
            nextStep:{...step,retryAfter:new Date().toISOString()},updatedAt:order.updatedAt,
          },order.executionEpoch);
          continue;
        }
      }
      const bound = !retry && step.query && inbox.getBoundFeedback ? await inbox.getBoundFeedback(threadId)
        : {feedback:await inbox.getFeedback(threadId),subject:null};
      const {feedback,subject} = bound;
      if (!feedback || !sameThread(feedback,order,step)) {
        review('对话或提报来源已变化，请核实');
        continue;
      }
      if (!mayContinue()) continue;
      const claimed = store.atomic(() => {
        if (!current(store,order,step)) return;
        const nextStep = {...step,claimedAt:new Date().toISOString()};
        updateWorkOrderMetadata(store,id,{nextStep},order.executionEpoch);
        return nextStep;
      });
      if (!claimed) continue;
      step = claimed;
      if (retry) {
        const result = await runSingleFeedbackTriage({...opts,feedback,forceWorkOrderId:id,continuation:'retry',
          event:{id:0,eventType:followup?'feedback.replied':'feedback.created',createdAt:step.since,appId,threadId,
            payload:{title:order.title,messageId:step.messageId,role:'reporter'}}});
        if (!followup && result.decision.action === 'dispatch' && result.decision.route === 'auto_acp' && mayContinue())
          await opts.resumeQueuedWorkOrder(result.workOrder);
        return;
      }
      if (!step.query || !hooks?.verifyFeedback) {
        review('请按查证依据复核，缺少可直接核对的数据');
        continue;
      }
      if (!subject) {
        review('无法核实提交人身份，未读取业务数据');
        continue;
      }
      const checked = await hooks.verifyFeedback({appId,subject,query:step.query,feedback});
      if (!checked?.evidence || !['question','owner','answer','review'].includes(checked.kind)) {
        review('没有取得可验证的结果');
        continue;
      }
      if (!enabled(appId) || !sameThread(await inbox.getFeedback(threadId),order,step)) {
        review('查证时对话或配置已变更');
        continue;
      }
      const draft = checked.kind === 'review' ? undefined : safeDraft({
        route:checked.kind === 'owner' ? 'needs_human' : 'reply_user',reason:checked.evidence,
        replyDraft:{body:checked.body ?? '',quickReplies:checked.quickReplies,confirmResolution:checked.kind === 'answer'},
      },feedback);
      const row = store.atomic(() => {
        const latest = current(store,order,step);
        if (!latest) return;
        const nextStep: IntakeStep = {...step,kind:draft || checked.kind === 'owner' ? checked.kind : 'review',
          issue:checked.evidence.slice(0,540),receipt:undefined,since:new Date().toISOString()};
        const saved = updateWorkOrderMetadata(store,id,{
          nextStep,triageSummary:[latest.triageSummary,nextStep.issue].filter(Boolean).join('\n'),
        },order.executionEpoch);
        store.recordWorkOrderEvent({workOrderId:id,kind:'status_changed',fromStatus:order.status,
          toStatus:order.status,summary:'只读核查 · ' + nextStep.issue,costCny:0,error:null,model:null,accountSlot:null,acpSessionId:null});
        if (draft) return enqueueStep(store,saved,threadId,draft,step.receipt ?? step.messageId);
      });
      if (row) await flushCloudOutbox([row],{inbox,store,logger,allowIntake:enabled});
    } catch (error) {
      logger.warn('Follow-up failed',{id,error:String(error)});
      review('跟进未完成，请核对处理记录');
    }
  }
}
