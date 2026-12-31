import { isClosedFeedbackStatus, reporterNote } from '@shipbox/core';
import type { AcpTriageVerdict, DaemonStoreApi, IntakeStep, ResolvedDaemonPolicy, WorkOrderRecord } from './types';
import type { FeedbackDetail } from './triage-prompt';
import { isLinkedSecondary } from './work-order-state';

export const intakeInstruction = [
  'For unresolved feedback first identify WHO can supply the missing fact.',
  'Only the reporter knows their intent, usage, or which input is missing: reply_user C with ONE concrete question and 2–4 short quickReplies. Never ask a reporter to authorize policy. Read all recent replies before asking. A later correction takes priority. Do not ask what is in an attachment or previously answered.',
  'When the reporter relies on a business standard without stating it (a limit, a range, who qualifies), dispatch auto_acp: the worker looks up what people actually do and asks the reporter to correct what it found.',
  'Check for conflicts between earlier and later statements first. If the reporter requested an exception AND a general approval chain, first ask if the exception is inside that chain. Ask about intent, never ask them to authorize it. Do not combine unrelated policy decisions.',
  'When an enabled lookup below can settle a number discrepancy, choose needs_human B with nextStep={"kind":"verify","issue":"one specific check","query":{…}}. Without a matching lookup, dispatch auto_acp: the worker checks code and records. Never guess dates, amounts or identity.',
  'With needs_human, include replyDraft={"body":"one or two plain sentences on the actual subject and what remains to confirm"}. Use ONLY this reporter’s own visible facts. No internal reasoning, names of other people, IDs, paths, links, personal data, promises, technical details or claims of actions taken. No quickReplies or confirmation request on an informational update.',
].join('\n');

export function triageRunner({ triage, dispatch }: ResolvedDaemonPolicy) {
  return triage.engine === 'agy-acp' ? triage.engine : dispatch.modelRoutes?.triage?.runner ?? dispatch.runner;
}

export function intakeEngine(policy: ResolvedDaemonPolicy) {
  return (policy.triage.engine === 'heuristic' ? 'heuristic' : triageRunner(policy)) + '/' + policy.triage.model;
}

export function triageTimedOut(message?: string | null) {
  return /^(?:Runner (?:idle )?timed out after |ACP request '[^']+' timed out after |ACP prompt stalled \(no activity for )\d+ms\)?(?::|$)/.test(message ?? '');
}

export function intakeEnabled(p: ResolvedDaemonPolicy, timeout = false) {
  if (p.mode !== 'acp-triage' || !p.triage.enabled || p.triage.intakeMode === 'shadow') return false;
  return timeout ? p.triage.engine !== 'heuristic' : p.triage.intakeMode === 'live' && p.triage.autoReplyNeedsInfo;
}

/** Only a new reporter message starts a follow-up by itself. A person may ask for one after our own reply (`asked`). */
export function eligibleIntake(feedback: FeedbackDetail | null | undefined, existing: WorkOrderRecord | null, asked = false) {
  if (!feedback || !['user','delegated'].includes(feedback.source ?? '') || isClosedFeedbackStatus(feedback.status)
    || existing?.activeRunId || existing?.manualControl || existing?.parentId || existing?.splitPlan) return false;
  if (existing && isLinkedSecondary(existing, feedback.id)) return false;
  return asked || feedback.messages?.findLast(m => m.role !== 'system')?.role === 'reporter';
}

export function safeText(body: string | undefined, reason?: string | null) {
  const text = body?.trim();
  if (!text || text.length > 360 || (reason && (reason.includes(text) || (reason.length >= 8 && text.includes(reason)))) || /(?:https?:|file:|\/[\w.-]+\/|\b(?:wo_|fb_|usr_|msg_)|1[3-9]\d{9}|\[\d+\]|内部(?:依据|建议|材料|主管|决策)|(?:^|[\s(])(?:~|[A-Za-z]:)[\\/]|(?:授权|同意|批准)(?:放行|免审)|已(?:查库|核实通过)|已(?:上线|部署|解决|放行|修复)|\b(?:SQL|ACP|worker|triage|token|API)\b)/i.test(text)) return;
  return text;
}

export function makeIntakeStep(verdict: AcpTriageVerdict, messageId: string, failure: boolean,
  policy: ResolvedDaemonPolicy, question: boolean, previous?: IntakeStep | null): IntakeStep {
  const base = { messageId, engine: intakeEngine(policy), since: new Date().toISOString() };
  if (failure) return previous?.kind === 'retry' && previous.messageId === messageId
    ? { ...base, kind:'review', issue:'分诊重试未完成，请人工核对最新消息', attempt:1 }
    : { ...base, kind:'retry', issue:'分诊服务异常，等待恢复后重新判断', attempt:0 };
  if (question) return { ...base, kind:verdict.replyDraft!.confirmResolution ? 'answer' : 'question', issue:verdict.replyDraft!.body };
  if (verdict.route === 'needs_human' && verdict.nextStep) return { ...base, ...verdict.nextStep };
  return { ...base, kind:'review', issue:verdict.reason };
}

export function enqueueStep(store: DaemonStoreApi, order: WorkOrderRecord, threadId: string,
  draft: AcpTriageVerdict['replyDraft'], expectedMessageId: string) {
  const step = order.nextStep!;
  const ask = step.kind === 'question' || step.kind === 'answer';
  const body = step.kind === 'review' || step.kind === 'retry' || draft?.plan ? undefined
    : safeText(draft?.body, order.triageReason);
  const intake = { since: step.since, messageId: step.messageId, epoch: order.executionEpoch };
  const progressNote = step.kind === 'retry' ? reporterNote('intakeRetry')
    : step.kind === 'owner' ? reporterNote('intakeOwner') : reporterNote('intakeReview');
  return store.enqueueOutbox({workOrderId:order.id, threadId, action:body ? 'reply' : 'update_status',
    payload:body ? {body, expectedMessageId, intake, status:ask?'needs_info':'open', progressNote:null,
      ...(ask && {quickReplies:draft?.quickReplies, confirmResolution:draft?.confirmResolution})}
      : {expectedMessageId, intake, status:'open', progressNote} });
}

export function safeDraft(verdict: Pick<AcpTriageVerdict,'replyDraft' | 'reason' | 'route'>,
  feedback?: FeedbackDetail | null) {
  const draft = verdict.replyDraft;
  const text = safeText(draft?.body, verdict.reason);
  if (!draft || !text || draft.plan) return;
  const normalized = (s: string) => s.replace(/[\s\p{P}]/gu,'');
  if (feedback?.messages?.some(m => m.role === 'agent' && normalized(m.body) === normalized(text))) return;
  if (verdict.route === 'needs_human') {
    const known = [feedback?.title, feedback?.message, ...(feedback?.messages ?? []).filter(m => m.role === 'reporter').map(m => m.body)].join(' ');
    if (/[?？]|请(?:您|你)?(?:确认|审批|授权|决定)|已(?:查|确认|核对|安排)|(?:推荐|建议)方案/.test(text)
      || text.match(/\d+(?:\.\d+)?/g)?.some(n => !known.includes(n))) return;
    return { body: text };
  }
  // Poor options do not make a good question the owner's problem. The reporter can still type the answer.
  const options = draft.quickReplies?.filter(option => safeText(option)) ?? [];
  return { ...draft, quickReplies: options.length >= 2 ? options : undefined };
}
