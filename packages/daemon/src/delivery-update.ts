import { requirementFrom, type RequirementBrief } from './requirement-handoff';
import { readWorkerDirectives } from './worker-directives';
import type { WorkerProtocolParseResult } from './worker-protocol';

const ABSENT_PROTOCOL_ERROR = 'Worker 未返回 shipbox-worker 结果协议，已暂停自动交付。';

export function deliveryResult(parsed: WorkerProtocolParseResult): { userSummary?: string; reviewRisk?: string; error?: string } {
  if (parsed.kind === 'invalid') return { error: parsed.reason };
  if (parsed.kind === 'absent') return { error: ABSENT_PROTOCOL_ERROR };
  return parsed.result.action === 'deliver'
    ? parsed.result
    : { error: `当前分支有待合入提交，不能执行 ${parsed.result.action}` };
}

export interface DeliveryUpdate {
  readonly parsed: WorkerProtocolParseResult;
  readonly userSummary?: string;
  readonly reviewRisk?: string;
  readonly error?: string;
  readonly need?: RequirementBrief | null;
}

export function validateDeliveryText(text: string): DeliveryUpdate {
  const { protocol: parsed, question, defer, noCode } = readWorkerDirectives(text);
  const need = requirementFrom({ question, defer });
  if (question) return { parsed, need, error: `提出业务追问，已暂停交付：${question.body}` };
  if (defer) return { parsed, need, error: `需要负责人决定，已暂停交付：${defer.brief.slice(0, 160)}` };
  if (noCode && parsed.kind === 'absent') return { parsed, error: '当前分支有待合入提交，不能按无需改代码直接交付' };
  return { parsed, ...deliveryResult(parsed) };
}

/** Repair and note-continuation turns keep the delivery decision already made unless they return new directives. */
export function validateRepairText(text: string): DeliveryUpdate {
  const update = validateDeliveryText(text);
  return update.parsed.kind === 'absent' && update.error === ABSENT_PROTOCOL_ERROR ? { parsed: update.parsed } : update;
}
