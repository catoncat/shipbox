/**
 * Top of the work-order detail page: the three facts people open a work order for
 * (cost, time, rounds), the delivery conclusion, and the triage verdict.
 */
import { resolutionLabel } from '@shipbox/daemon/client';
import {
  describeState,
  computeLeadSec,
  computeWorkOrderCostBreakdown,
  formatCost,
  formatCostPair,
  formatDuration,
  parseIsoMs,
  parseTriageSections,
  shortModelName,
} from './formatters';
import { Group, VHairline, h, tx } from './primitives';
import type { CloudThread, ParsedWorkerSummary, VNode, WorkOrderFields, WorkOrderMetrics, WorkOrderRound } from './types';

/** Plain-language verdict for each triage route. */
const TRIAGE_VERDICT: Readonly<Record<string, string>> = {
  auto_acp: '交给 AI 自动修复',
  needs_human: '需要人工判断',
  append_rex: '追加到已有的 Rex 会话',
  escalate_rex: '升级到 Rex 人工会话',
  reply_user: '先向用户追问',
  ignore: '判定为噪音，不处理',
  merge: '与已有工单合并',
};

function Fact(key: string, label: string, value: string, sub: string, valueTone = 'text'): VNode {
  return h(
    'Column',
    { key, gap: 3, grow: 1, basis: '0%', minWidth: 0, padding: [2, 4] },
    tx(label, { fontSize: 11.5, textColor: 'textMuted' }),
    tx(value, { fontSize: 20, fontWeight: 600, textColor: valueTone, fontFeatures: 'tnum', letterSpacing: -0.3 }),
    sub ? tx(sub, { fontSize: 11.5, textColor: 'textMuted', fontFeatures: 'tnum', singleLine: false, wrap: true, lineHeight: 1.4 }) : null,
  );
}

/** Cost · time · rounds in one quiet grouped row. */
export function DetailFacts(
  wo: WorkOrderFields,
  metrics: WorkOrderMetrics | null | undefined,
  rounds: readonly WorkOrderRound[],
  realRunCount: number,
  nowMs: number,
): VNode {
  const isShipped = wo.status === 'shipped';
  const isDropped = wo.status === 'dropped';
  const isLive = !isShipped && !isDropped && (wo.status === 'in_progress' || wo.status === 'verifying');

  const { triage, worker, total, own } = computeWorkOrderCostBreakdown(wo);
  const costBreakdown = worker > 0
    ? triage > 0
      ? `分诊 ${formatCost(triage)} + 执行 ${formatCost(worker)}`
      : `执行 ${formatCost(worker)}`
    : triage > 0
      ? `仅分诊 ${formatCost(triage)}`
      : '';
  const costPair = formatCostPair(own, total);
  const unknown = rounds.filter(r => r.endedAt && r.costCny == null && r.ownerKind && r.ownerKind !== 'manual').length;
  const costSub = !costBreakdown ? '暂无费用记录'
    : [Math.abs(own - total) >= 0.005 ? costPair : '', costBreakdown, unknown ? `另有 ${unknown} 轮未记录` : ''].filter(Boolean).join(' · ');

  const leadSec = computeLeadSec(wo, nowMs);
  let activeSec = typeof metrics?.activeWorkSec === 'number' ? metrics.activeWorkSec : null;
  const last = rounds[rounds.length - 1];
  if (last && last.durationSec === null && (last.outcome === 'running' || last.outcome === 'queued')) {
    const startMs = parseIsoMs(last.startedAt);
    if (startMs > 0) activeSec = (activeSec ?? 0) + Math.max(0, Math.round((nowMs - startMs) / 1000));
  }
  const waitSec = typeof metrics?.userWaitSec === 'number' ? metrics.userWaitSec : null;
  const timeVal = isDropped ? '—' : leadSec !== null ? formatDuration(leadSec, true) : '—';
  const timeSub = isDropped
    ? '未派发执行'
    : [
        activeSec !== null ? `处理 ${formatDuration(activeSec, true)}` : '',
        waitSec !== null && waitSec >= 60 ? `等用户 ${formatDuration(waitSec, true)}` : '',
      ].filter(Boolean).join(' · ');

  const runs = realRunCount || metrics?.roundCount || 0;
  const runSub = [
    metrics?.reworkCount ? `返工 ${metrics.reworkCount} 次` : '',
    metrics?.retryCount ? `重试 ${metrics.retryCount} 次` : '',
    isShipped && metrics?.oneShot ? '一次上线' : '',
  ].filter(Boolean).join(' · ');

  return h(
    'Row',
    {
      key: 'wo-facts',
      gap: 14,
      padding: [12, 14],
      radius: 10,
      background: 'surface',
      border: [1, 'border/55'],
      alignItems: 'center',
      fillWidth: true,
    },
    Fact('metric-cost', '花费', total > 0 ? formatCost(total) : '—', costSub),
    VHairline(36, 'border/60'),
    Fact('metric-lead', isShipped ? '结单耗时' : '已用时', timeVal, timeSub, isLive ? 'accent' : 'text'),
    VHairline(36, 'border/60'),
    Fact('metric-rounds', '处理轮次', runs > 0 ? `${runs} 轮` : '—', runSub),
  );
}

/** What was delivered, in the user's words. Null when there is nothing to say yet. */
export function ConclusionSection(
  wo: WorkOrderFields,
  parsed: ParsedWorkerSummary,
  thread: CloudThread | null,
): VNode | null {
  const isShipped = wo.status === 'shipped';
  const text =
    (isShipped ? String(thread?.resolutionNote || '').replace(/^已上线[:：]\s*/, '').trim() : '') ||
    parsed.userSummary;
  if (!text) return null;
  const clean = text.replace(/\s*[[［]高风险[^\]］]*[\]］]\s*$/, '').trim();
  const title = isShipped ? (wo.resolutionKind === 'deployed' ? '上线内容' : '结单说明') : '处理说明';
  const badge = isShipped ? resolutionLabel(wo.resolutionKind) : '';
  return Group(
    { key: 'delivery-conclusion', title, right: badge ? tx(badge, { fontSize: 11, textColor: 'textMuted' }) : null },
    tx(clean, { fontSize: 13, textColor: 'text', singleLine: false, wrap: true, lineHeight: 1.55 }),
  );
}

/** Keep the reasoning, drop the quoted original message (the timeline already shows it). */
export function triageReasonText(reason: string): string {
  const raw = String(reason || '').trim();
  const m = /推论[:：]\s*([\s\S]+)$/.exec(raw);
  if (m?.[1]) return m[1].trim();
  return raw.replace(/^原话[:：][\s\S]*?”\s*/, '').trim() || raw;
}

/** How triage decided, in one sentence, plus the acceptance checklist it wrote. */
export function TriageSection(wo: WorkOrderFields, triageSec: number | null): VNode | null {
  const parsed = parseTriageSections(wo);
  const route = String(wo.triageRoute || '').trim();
  const step = wo.nextStep;
  const verdict = step || wo.status === 'needs_human' ? describeState(wo).label : TRIAGE_VERDICT[route] || '';
  const reason = triageReasonText(parsed.reason);
  if (!verdict && !reason && !parsed.acceptanceItems.length) return null;
  const meta = [
    shortModelName(wo.triageModel),
    typeof triageSec === 'number' && triageSec > 0 ? `用时 ${formatDuration(triageSec)}` : '',
    formatCost(wo.triageCostCny),
  ].filter(Boolean).join(' · ');
  return Group(
    { key: 'triage-card', title: '分诊', right: meta ? tx(meta, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum' }) : null },
    verdict ? tx(verdict, { fontSize: 13, fontWeight: 600, textColor: 'text' }) : null,
    step ? tx(step.issue, { fontSize: 13, textColor: 'text', singleLine: false, wrap: true }) : null,
    step ? tx(step.acknowledged ? '已向提交人回复 · ' + step.acknowledged : '尚无具体回复的送达记录',
      { fontSize: 12, textColor: 'textMuted', singleLine: false, wrap: true }) : null,
    reason ? tx(reason, { fontSize: 12.5, textColor: verdict ? 'textMuted' : 'text', singleLine: false, wrap: true, lineHeight: 1.5 }) : null,
    parsed.acceptanceItems.length
      ? h(
          'Column',
          { key: 'triage-acceptance', gap: 5, fillWidth: true, paddingTop: 2 },
          tx('验收标准', { fontSize: 11.5, fontWeight: 600, textColor: 'textMuted' }),
          ...parsed.acceptanceItems.map((item, i) =>
            h(
              'Row',
              { key: 'acc-' + i, gap: 8, alignItems: 'start', fillWidth: true },
              tx(`${i + 1}.`, { fontSize: 12, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0, width: 16 }),
              tx(item, { fontSize: 12.5, textColor: 'text', singleLine: false, wrap: true, lineHeight: 1.5, grow: 1 }),
            ),
          ),
        )
      : null,
  );
}
