import { analyzeRequirementsRex, convertWorkOrderKind, deferWorkOrder, runWorkOrderAction, triggerRequirementDigest, triggerRequirementResearch } from './actions';
import { openWorkOrder } from './api';
import { REQUIREMENT_PRIORITY_META } from './constants';
import {
  ago,
  compactOrderRef,
  computeLeadSec,
  computeWorkOrderCostBreakdown,
  formatClock,
  formatCost,
  formatDuration,
  formatTimeRange,
  isInProgressRequirement,
  isOpenOrder,
  isRequirementOrder,
  isRexOwned,
  offer,
  truncateOneLine,
} from './formatters';
import { Hairline, MetricTile, TonePill, chip, h, icon, tx } from './primitives';
import { copyText, focusWorkOrderReply, resolveRelatedWorkOrder, showToast, ui } from './state';
import type { CloudThread, MenuItemSpec, ParsedWorkerSummary, VNode, WorkOrderFields, WorkOrderSummary } from './types';

export function buildRequirementRowContextMenu(item: WorkOrderSummary): MenuItemSpec[] {
  const woId = item.workOrderId;
  const enc = encodeURIComponent(woId);
  const rexLive = isRexOwned(item);
  const reqInProgress = isInProgressRequirement(item);
  const resolveReplyItem: MenuItemSpec = {
    label: '回复并结单',
    onClick: () => {
      void openWorkOrder(woId, false).then(() => {
        if (focusWorkOrderReply(woId, 'resolved')) showToast('发送回复后将自动结单');
      });
    },
  };
  const replyFirst = !rexLive && reqInProgress;
  const followUp = offer(item, 'follow_up', {
    label: replyFirst ? '在 Rex 新开跟进' : rexLive ? '切到 Rex' : '在 Rex 跟进',
    onClick: () => analyzeRequirementsRex({ appId: item.appId, workOrderId: woId, ...(replyFirst ? { forceNew: true } : {}) }),
  });
  const reply = offer(item, 'reply', resolveReplyItem);
  return [
    ...(replyFirst ? reply : followUp),
    ...offer(item, 'develop', { label: '转为开发', onClick: () => convertWorkOrderKind(woId, 'feedback', true) }),
    ...offer(item, 'research', { label: '只读预研方案', onClick: () => triggerRequirementResearch(woId) }),
    ...offer(item, 'digest', { label: '重新整理摘要', onClick: () => triggerRequirementDigest(woId) }),
    ...offer(item, 'defer', { label: '标记搁置', onClick: () => deferWorkOrder(woId) }),
    ...(replyFirst ? followUp : []),
    { label: '复制工单 ID', onClick: () => copyText(woId, '已复制工单 ID') },
    { separator: true },
    ...(replyFirst ? [] : reply),
    ...offer(item, 'close', {
      label: '人工结单（不发回复）',
      onClick: () =>
        runWorkOrderAction(woId, 'status', `/api/work-orders/${enc}/status`, { status: 'shipped', syncCloudStatus: 'resolved' }, '已人工结单，未执行部署'),
    }),
    ...offer(item, 'drop', {
      label: '暂缓 / 不采纳',
      danger: true,
      onClick: () =>
        runWorkOrderAction(woId, 'status', `/api/work-orders/${enc}/status`, { status: 'dropped', syncCloudStatus: 'wontfix' }, '已暂缓并归档'),
    }),
  ];
}

export function getDistinctContributors(
  wo: WorkOrderFields | null | undefined,
  thread?: CloudThread | null,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown) => {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name || seen.has(name)) return;
    seen.add(name);
    out.push(name);
  };
  if (Array.isArray(wo?.contributors)) {
    for (const c of wo.contributors) add(c);
  }
  if (!out.length && Array.isArray(thread?.contributors)) {
    for (const c of thread.contributors) add(c);
  }
  if (!out.length && Array.isArray(thread?.messages)) {
    for (const m of thread.messages) {
      if (m && (m.role === 'reporter' || m.role === 'user')) add(m.author);
    }
  }
  if (!out.length) add(thread?.author || wo?.author);
  return out;
}

export function formatRequirementRowMeta(item: WorkOrderFields, showApp: boolean): string {
  const contributors = getDistinctContributors(item);
  let who = '';
  if (contributors.length >= 3) {
    who = `${contributors.length}人`;
  } else if (contributors.length === 2) {
    const pair = `${contributors[0]}, ${contributors[1]}`;
    who = pair.length <= 14 ? pair : `${contributors.length}人`;
  } else if (contributors.length === 1) {
    who = contributors[0]!;
  } else if (!showApp && item.appId) {
    who = item.appId;
  }
  const msgPart = typeof item.messageCount === 'number' && item.messageCount > 0 ? `${item.messageCount}条` : '';
  const evPart = typeof item.evidenceCount === 'number' && item.evidenceCount > 0 ? `${item.evidenceCount}附件` : '';
  return [who, msgPart, evPart, showApp ? item.appId : ''].filter(Boolean).join(' · ');
}

export function renderRequirementRowTags(item: WorkOrderFields): VNode | null {
  const topicText = String(item.topic || '').trim();
  const relatedCount = Array.isArray(item.relatedIds) ? item.relatedIds.filter(Boolean).length : 0;
  if (!topicText && relatedCount === 0) return null;
  return h(
    'Row',
    { gap: 5, alignItems: 'center', wrap: true, fillWidth: true },
    topicText ? chip(truncateOneLine(topicText, 18), { padding: [1, 5.5], radius: 4 }) : null,
    relatedCount > 0
      ? tx(`关联 ${relatedCount}`, {
          fontSize: 10.5,
          textColor: 'textMuted',
          fontFeatures: 'tnum',
          shrink: 0,
          tooltip: `关联 ${relatedCount} 条历史或进行中线索`,
        })
      : null,
  );
}

export function resolveRequirementSummaryText(
  wo: WorkOrderFields,
  parsedSummary?: ParsedWorkerSummary | null,
): string {
  const ai = String(wo.aiSummary || '').trim();
  if (ai) return ai;
  const workerBrief = String(parsedSummary?.userSummary || '').trim();
  if (workerBrief) return workerBrief;
  const triage = String(wo.triageSummary || '').trim();
  if (triage) return triage;
  return String(wo.triageReason || '').trim();
}

/** Calm 4-tile telemetry strip used instead of ticket SLA metrics when a requirement is in `collected`. */
export function RequirementMetricsStrip(
  wo: WorkOrderFields,
  thread: CloudThread | null,
  isSplit: boolean,
  nowMs: number,
): VNode {
  const leadSec = computeLeadSec(wo, nowMs);
  const contributors = getDistinctContributors(wo, thread);
  const threadMsgs = Array.isArray(thread?.messages) ? thread.messages.length : thread?.message ? 1 : 0;
  const msgTotal = Math.max(Number(wo.messageCount) || 0, threadMsgs);
  const evTotal = Number(wo.evidenceCount) || 0;
  const { total } = computeWorkOrderCostBreakdown(wo);
  const costVal = total > 0 ? formatCost(total) : '—';
  const digestHint = wo.digestUpdatedAt ? `整理于 ${ago(wo.digestUpdatedAt)}` : wo.needsDigest ? '待生成摘要' : '尚未整理';

  return h(
    'Grid',
    { key: 'wo-metrics-strip', columns: isSplit ? 4 : 2, gap: 10, fillWidth: true },
    MetricTile(
      '已收录时长',
      leadSec !== null ? formatDuration(leadSec, true) : '—',
      formatTimeRange(wo.createdAt, null) || '持续收集中',
      { key: 'metric-lead' },
    ),
    MetricTile(
      '参与人数',
      contributors.length > 0 ? `${contributors.length} 人` : '—',
      contributors.length > 0 ? truncateOneLine(contributors.join('、'), 22) : '等待成员补充',
      { key: 'metric-contributors' },
    ),
    MetricTile(
      '补充与附件',
      msgTotal > 0 ? `${msgTotal} 条` : '0 条',
      evTotal > 0 ? `含 ${evTotal} 个附件` : '可随时继续补充',
      { key: 'metric-appends' },
    ),
    MetricTile('整理成本', costVal, digestHint, {
      key: 'metric-cost',
      subTone: wo.needsDigest ? 'accent' : 'textMuted',
    }),
  );
}

/** AI curation card pinned at the top of the Overview tab for requirements or curated work orders. */
export function RequirementDigestCard(
  wo: WorkOrderFields,
  woId: string,
  thread: CloudThread | null,
  parsedSummary: ParsedWorkerSummary,
): VNode | null {
  const isReq = isRequirementOrder(wo);
  const topic = String(wo.topic || '').trim();
  const rawRelated = Array.isArray(wo.relatedIds) ? wo.relatedIds : [];
  const relatedIds = rawRelated.map(id => String(id || '').trim()).filter(Boolean);
  const hasCurationData = Boolean(topic || String(wo.aiSummary || '').trim() || relatedIds.length > 0);
  if (!isReq && !hasCurationData) return null;

  const prioMeta = wo.priority ? REQUIREMENT_PRIORITY_META[wo.priority] : undefined;
  const summaryText = resolveRequirementSummaryText(wo, parsedSummary);
  const looksMarkdown = /(?:^|\n)\s*(?:[-*+]\s+|#{1,3}\s+|\d+\.\s+|```)|`[^`]+`|\*\*[^*]+\*\*/.test(summaryText);
  const contributors = getDistinctContributors(wo, thread);
  const msgCount = Math.max(
    Number(wo.messageCount) || 0,
    Array.isArray(thread?.messages) ? thread.messages.length : thread?.message ? 1 : 0,
  );
  const evCount = Number(wo.evidenceCount) || 0;
  const telemetry = [msgCount > 0 ? `${msgCount} 条` : '', evCount > 0 ? `${evCount} 附件` : ''].filter(Boolean).join(' · ');
  const canRedigest = isReq && isOpenOrder(wo) && Boolean(woId);
  const digestAgo = wo.digestUpdatedAt ? ago(wo.digestUpdatedAt) : '';

  return h(
    'Row',
    {
      key: 'req-digest-card',
      gap: 12,
      padding: [13, 15],
      radius: 11,
      background: 'surface',
      border: [1, 'border/55'],
      alignItems: 'stretch',
      fillWidth: true,
    },
    h(
      'Column',
      { gap: 9, grow: 1, minWidth: 0 },
      h(
        'Row',
        { gap: 6, wrap: true, alignItems: 'center', fillWidth: true },
        icon('spark', 13, 'textMuted'),
        tx('AI 需求整理', { fontSize: 12, fontWeight: 650, textColor: 'text', shrink: 0 }),
        topic ? chip(topic, { key: 'req-topic-chip' }) : null,
        prioMeta ? TonePill(prioMeta.label, prioMeta.tone, { key: 'req-priority-pill', fontSize: 10.5 }) : null,
        wo.needsDigest
          ? TonePill('待整理', 'accent', {
              key: 'req-needs-digest-pill',
              fontSize: 10,
              tooltip: '有新补充内容或尚未生成 AI 摘要',
            })
          : null,
        h('Spacer'),
        digestAgo
          ? tx(`整理于 ${digestAgo}`, {
              fontSize: 10.5,
              textColor: 'textMuted',
              fontFeatures: 'tnum',
              shrink: 0,
              tooltip: formatClock(wo.digestUpdatedAt),
            })
          : null,
        canRedigest
          ? h('Button', {
              key: 'btn-req-redigest',
              text: ui.busy === 'digest' ? '整理中…' : '重新整理',
              disabled: Boolean(ui.busy),
              onClick: () => triggerRequirementDigest(woId),
            })
          : null,
      ),
      summaryText
        ? looksMarkdown
          ? h('Markdown', { content: summaryText, wrapCode: true, fillWidth: true, fontSize: 12.5 })
          : tx(summaryText, {
              fontSize: 12.5,
              textColor: 'text',
              singleLine: false,
              wrap: true,
              lineHeight: 1.55,
            })
        : tx('尚未整理，点击“重新整理”生成摘要与历史关联', {
            fontSize: 12.5,
            textColor: 'textMuted',
            singleLine: false,
            wrap: true,
            lineHeight: 1.5,
          }),
      contributors.length > 0 || telemetry
        ? h(
            'Row',
            { key: 'req-contributors-row', gap: 8, alignItems: 'center', fillWidth: true, wrap: true },
            contributors.length > 0
              ? tx(`参与人：${contributors.join('、')}`, {
                  fontSize: 11.5,
                  textColor: 'textMuted',
                  singleLine: false,
                  wrap: true,
                  grow: 1,
                })
              : h('Spacer'),
            telemetry
              ? tx(telemetry, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 })
              : null,
          )
        : null,
      relatedIds.length > 0
        ? h(
            'Column',
            { key: 'req-related-wrap', gap: 5, fillWidth: true },
            Hairline('border/40'),
            tx(`关联线索 (${relatedIds.length})`, { fontSize: 11, fontWeight: 600, textColor: 'textMuted' }),
            h(
              'Row',
              { gap: 5, wrap: true, fillWidth: true },
              ...relatedIds.map(refId => {
                const target = resolveRelatedWorkOrder(refId);
                const label = target?.title
                  ? `#${compactOrderRef(refId)} ${truncateOneLine(target.title, 18)}`
                  : refId;
                return h(
                  'ButtonBase',
                  {
                    key: 'req-rel-' + refId,
                    label: target ? `打开关联工单 ${refId}` : `复制关联 ID ${refId}`,
                    tooltip: target
                      ? `点击打开关联工单：${target.title || target.workOrderId} (${refId})`
                      : `点击复制关联 ID：${refId}`,
                    padding: [2.5, 7],
                    radius: 6,
                    background: 'surfaceHover',
                    border: [1, 'border/55'],
                    cursor: 'pointer',
                    hover: { background: 'surfacePressed' },
                    shrink: 0,
                    onClick: () =>
                      target
                        ? openWorkOrder(target.workOrderId, false, 'all')
                        : copyText(refId, '已复制关联 ID'),
                  },
                  h(
                    'Row',
                    { gap: 4, alignItems: 'center' },
                    tx(label, {
                      fontSize: 11,
                      fontWeight: 500,
                      textColor: target ? 'accent' : 'textMuted',
                      ...(target ? {} : { tw: 'font-mono' }),
                    }),
                    icon(target ? 'chevR' : 'copy', 10, target ? 'accent' : 'textMuted'),
                  ),
                );
              }),
            ),
          )
        : null,
    ),
  );
}
