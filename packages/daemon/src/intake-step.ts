import { isClosedFeedbackStatus, reporterNote } from '@shipbox/core';
import type { AcpTriageVerdict, DaemonStoreApi, IntakeStep, ResolvedDaemonPolicy, WorkOrderRecord } from './types';
import type { FeedbackDetail } from './triage-prompt';

export const intakeInstruction = [
  'For unresolved feedback first identify WHO can supply the missing fact. Do not ask for permission to inspect existing behavior.',
  'Only the reporter knows their intent, usage, or which input is missing: reply_user C with ONE concrete question and 2–4 short quickReplies. Never ask a reporter to authorize policy. Read all recent replies before asking. A later correction takes priority. Do not ask what is in an attachment or previously answered.',
  'Check conflicts between earlier and later statements BEFORE choosing owner. If the reporter requested an exception AND a general approval chain, first ask if the exception is inside that chain. Ask about intent, never ask them to authorize it. Do not combine unrelated policy decisions.',
  'Requests to introduce a spreadsheet/report, reproduce formulas, create a shared approval chain, change scoring or change access need a decision or factual clarification even when the visible change looks like a single entry point. Inspect any document sample before deciding.',
  'Do NOT stop at needs_human just to read code for a bounded bug or UI/workflow fix: choose auto_acp when scope is clear, or include lookup terms for code investigation. Choose needs_human B with nextStep={"kind":"verify","issue":"one specific check"} ONLY when an enabled live-record lookup below matches (and include nextStep.query) or when live database/runtime records cannot be read from code. Never guess dates, amounts or identity.',
  'For an actual shared policy, product, permissions or business tradeoff choose needs_human B with nextStep={"kind":"owner","issue":"负责人要决定的一件事、影响范围和推荐理由，用产品里的说法，不写文件名、字段名和编号"}. A job title does not grant authority. Separate safe checks from changes to policy.',
  'For needs_human with a matching nextStep.query or a clear owner decision, include replyDraft={"body":"one or two plain Chinese sentences on the actual subject and what remains to confirm"}. Use ONLY this reporter’s own visible facts. No internal reasoning, names of other people, IDs, paths, links, personal data, promises, technical details or claims of actions taken. No quickReplies or confirmation request on an informational update.',
].join('\n');

export function intakeEngine(policy: ResolvedDaemonPolicy) {
  return (policy.triage.engine === 'runner' ? policy.dispatch.runner : policy.triage.engine) + '/' + policy.triage.model;
}

export function triageTimedOut(message?: string | null) {
  return /^(?:Runner (?:idle )?timed out after |ACP request '[^']+' timed out after |ACP prompt stalled \(no activity for )\d+ms\)?(?::|$)/.test(message ?? '');
}

export function intakeEnabled(p: ResolvedDaemonPolicy, timeout = false) {
  if (p.mode !== 'acp-triage' || !p.triage.enabled || p.triage.intakeMode === 'shadow') return false;
  return timeout ? p.triage.engine !== 'heuristic' : p.triage.intakeMode === 'live' && p.triage.autoReplyNeedsInfo;
}

export function eligibleIntake(feedback: FeedbackDetail | null | undefined, existing: WorkOrderRecord | null) {
  if (!feedback || !['user','delegated'].includes(feedback.source ?? '') || isClosedFeedbackStatus(feedback.status)
    || existing?.activeRunId || existing?.manualControl || existing?.parentId || existing?.splitPlan
    || (existing && existing.threadIds.length > 1) || existing?.status === 'deferred') return false;
  return feedback.messages?.findLast(m => m.role !== 'system')?.role === 'reporter';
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
  return { ...base, kind:'review', issue:'尚缺可核实的处理依据，请复核原反馈' };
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
  if (draft.quickReplies?.some(option => !safeText(option,verdict.reason))) return;
  if (verdict.route === 'needs_human') {
    const known = [feedback?.title, feedback?.message, ...(feedback?.messages ?? []).filter(m => m.role === 'reporter').map(m => m.body)].join(' ');
    if (/[?？]|请(?:您|你)?(?:确认|审批|授权|决定)|已(?:查|确认|核对|安排)|(?:推荐|建议)方案/.test(text)
      || text.match(/\d+(?:\.\d+)?/g)?.some(n => !known.includes(n))) return;
    return { body: text };
  }
  if (!draft.confirmResolution && ((draft.quickReplies?.length ?? 0) < 2 || (text.match(/[?？]/g)?.length ?? 0) > 1)) return;
  return draft;
}
