import { requirementFrom, type RequirementBrief } from './requirement-handoff';
import { readWorkerDirectives } from './worker-directives';
import type { WorkerProtocolParseResult } from './worker-protocol';

export function deliveryResult(parsed: WorkerProtocolParseResult): { userSummary?: string; reviewRisk?: string; error?: string } {
  if (parsed.kind === 'invalid') return { error: parsed.reason };
  if (parsed.kind === 'absent') return { error: 'Worker 未返回 shipbox-worker 结果协议，已暂停自动交付。' };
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
  if (defer) return { parsed, need, error: `建议转入需求池，已暂停交付：${defer.brief.slice(0, 160)}` };
  if (noCode && parsed.kind === 'absent') return { parsed, error: '当前分支有待合入提交，不能按无需改代码直接交付' };
  return { parsed, ...deliveryResult(parsed) };
}
