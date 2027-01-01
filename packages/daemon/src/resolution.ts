import { issueLabels } from './issue-labels';
import type { DeliverySnapshot, ResolutionKind } from './types';

/** The error of an order whose run a person stopped. */
export const CANCELLED_ERROR_TEXT = '已手动中止运行';

const labels: Record<ResolutionKind, string> = {
  deployed: '已上线',
  merged_only: '已合入未部署',
  answered_no_code: '已回复，无需改代码',
  cloud_resolved: '云端已结单',
  manual_closed: '人工已结单',
  undone: '已撤回',
};

export function resolutionLabel(kind?: ResolutionKind | null): string {
  return (kind && labels[kind]) || '已结单';
}

export function deliveryLabel(attempt: DeliverySnapshot): string {
  if (attempt.deployed) return '已上线';
  if (attempt.status === 'deployment_unknown') return attempt.pushed ? '已推送，上线待核实' : '上线待核实';
  if (attempt.status === 'deploying') return '正在部署';
  if (attempt.pushed) return '已推送，部署未确认';
  if (attempt.issueCode) return issueLabels.zh[attempt.issueCode];
  if (attempt.merged) return attempt.status === 'succeeded' ? labels.merged_only : '已合入，推送未确认';
  switch (attempt.status) {
    case 'checking': return '正在检查';
    case 'blocked': return '检查未通过';
    case 'merging': return '正在合入';
    case 'cancelled': return '已中止';
    default: return '交付未完成';
  }
}
