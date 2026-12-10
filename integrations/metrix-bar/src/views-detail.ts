import { openOverviewView, syncInbox } from './actions';
import { fetchDetail, openWorkOrder, selectBucket } from './api';
import {
  compactOrderRef,
  computeLeadSec,
  computeWorkOrderCostBreakdown,
  describeState,
  dotToTone,
  formatCloudStatusNote,
  formatCost,
  formatDuration,
  formatTimeRange,
  isRequirementOrder,
  parseIsoMs,
  parseWorkerSummary,
  resolveDetailWorkOrder,
} from './formatters';
import { Card, Hairline, MetricTile, NoticeBar, SectionTitle, StateView, TonePill, chip, h, icon, statusDot, toolbarBtn, tx } from './primitives';
import { bucketCount, copyText, findSummaryById, setSelectedWorkOrderId, store, ui } from './state';
import type { CloudThread, DetailTabKey, ScreenshotItem, VNode, WorkOrderFields, WorkOrderMetrics, WorkOrderRound } from './types';
import { DetailHeaderActions } from './views-detail-actions';
import { ConversationSection } from './views-conversation';
import {
  AlertBanners,
  ChangesCard,
  DeliverySummaryCard,
  DiagnosticsSection,
  LinkedThreadsCard,
  ScreenshotViewer,
  TechnicalMetaCard,
  TriageCard,
} from './views-detail-cards';
import { LiveProgressLine } from './views-list';
import { RequirementDigestCard, RequirementMetricsStrip } from './views-requirement-card';
import { LifecycleBar, RoundsPreviewCard, RoundsTimelineView } from './views-rounds';
import { ActivityTimelineCard } from './views-timeline';

function DeliveryMetricsStrip(
  wo: WorkOrderFields,
  metrics: WorkOrderMetrics | null | undefined,
  rounds: readonly WorkOrderRound[],
  isSplit: boolean,
  nowMs: number,
): VNode {
  const isShipped = wo.status === 'shipped';
  const isDropped = wo.status === 'dropped';
  const leadSec = computeLeadSec(wo, nowMs);
  const firstShipSec = metrics?.firstShipSec ?? null;
  const roundCount = Math.max(rounds.length, Number(metrics?.roundCount) || 1);
  const reworkCount = Number(metrics?.reworkCount) || 0;
  const retryCount = Number(metrics?.retryCount) || 0;
  const followupCount = Number(metrics?.followupCount) || 0;

  const leadVal = isDropped ? '已忽略' : leadSec !== null ? formatDuration(leadSec) : '—';
  const leadSub = isDropped
    ? formatTimeRange(metrics?.reportedAt || wo.createdAt, null)
    : reworkCount > 0 && firstShipSec !== null
      ? `首轮 ${formatDuration(firstShipSec, true)}${isShipped ? ' · 已返工上线' : ' · 返工中'}`
      : isShipped
        ? formatTimeRange(metrics?.reportedAt || wo.createdAt, metrics?.shippedAt || wo.updatedAt)
        : formatTimeRange(metrics?.reportedAt || wo.createdAt, null);

  const roundVal = `${roundCount} 轮`;
  const roundSub = reworkCount > 0
    ? `上线后返工 ${reworkCount} 次`
    : retryCount > 0
      ? `失败重试 ${retryCount} 次`
      : followupCount > 0
        ? `含 ${followupCount} 次用户补充`
        : isShipped
          ? '一次修好'
          : isDropped
            ? '分诊归档'
            : '首轮进行中';
  const roundSubTone = reworkCount > 0 ? 'warning' : retryCount > 0 ? 'danger' : isShipped && roundCount === 1 ? 'success' : 'textMuted';

  let activeSec = typeof metrics?.activeWorkSec === 'number' ? metrics.activeWorkSec : null;
  const liveLast = rounds[rounds.length - 1];
  if (liveLast && liveLast.durationSec === null && (liveLast.outcome === 'running' || liveLast.outcome === 'queued')) {
    const startMs = parseIsoMs(liveLast.startedAt);
    if (startMs > 0) activeSec = (activeSec ?? 0) + Math.max(0, Math.round((nowMs - startMs) / 1000));
  }
  const waitSec = typeof metrics?.userWaitSec === 'number' ? metrics.userWaitSec : null;
  const activeVal = activeSec !== null ? formatDuration(activeSec) : leadSec !== null && !isDropped ? formatDuration(leadSec) : '—';
  const activeSub = waitSec !== null && waitSec >= 60 ? `等待用户 ${formatDuration(waitSec, true)}` : isDropped ? '未派发执行' : '无等待间隔';

  const { triage, worker, total } = computeWorkOrderCostBreakdown(wo);
  const costVal = total > 0 ? formatCost(total) : '—';
  const costSub = worker > 0
    ? triage > 0
      ? `分诊 ${formatCost(triage)} + 执行 ${formatCost(worker)}`
      : `执行 ${formatCost(worker)}`
    : triage > 0
      ? `仅分诊 ${formatCost(triage)}`
      : '暂无费用记录';

  return h(
    'Grid',
    { key: 'wo-metrics-strip', columns: isSplit ? 4 : 2, gap: 10, fillWidth: true },
    MetricTile(isShipped ? '端到端总耗时' : '已持续耗时', leadVal, leadSub, {
      key: 'metric-lead',
      valueTone: !isShipped && !isDropped && (wo.status === 'in_progress' || wo.status === 'verifying') ? 'accent' : 'text',
    }),
    MetricTile('交付轮次', roundVal, roundSub, { key: 'metric-rounds', subTone: roundSubTone }),
    MetricTile('纯处理耗时', activeVal, activeSub, { key: 'metric-active' }),
    MetricTile('开发成本', costVal, costSub, { key: 'metric-cost' }),
  );
}

function DetailTabBar(roundCount: number, msgCount: number, hasDiag: boolean): VNode {
  const tabs: ReadonlyArray<{ readonly key: DetailTabKey; readonly label: string; readonly count?: number; readonly alert?: boolean }> = [
    { key: 'overview', label: '概览' },
    { key: 'rounds', label: '返工历程', count: roundCount },
    { key: 'chat', label: '对话', count: msgCount },
    { key: 'trace', label: '执行详情', alert: hasDiag },
  ];
  return h(
    'Column',
    { key: 'detail-tabs', gap: 0, fillWidth: true },
    h(
      'Row',
      { gap: 4, alignItems: 'center', fillWidth: true },
      ...tabs.map(t => {
        const active = ui.detailTab === t.key;
        return h(
          'ButtonBase',
          {
            key: 'dtab-' + t.key,
            label: t.label,
            padding: [7, 12, 0, 12],
            cursor: 'pointer',
            onClick: () => {
              ui.detailTab = t.key;
              $metrix.invalidate();
            },
          },
          h(
            'Column',
            { gap: 5, alignItems: 'center' },
            h(
              'Row',
              { gap: 5, alignItems: 'center' },
              tx(t.label, { fontSize: 12.5, fontWeight: active ? 600 : 500, textColor: active ? 'text' : 'textMuted' }),
              typeof t.count === 'number' && t.count > 0
                ? h(
                    'Box',
                    { padding: [0.5, 5.5], radius: 99, background: active ? 'accent/18' : 'surfaceHover' },
                    tx(String(t.count), {
                      fontSize: 10,
                      fontWeight: 600,
                      textColor: active ? 'accent' : 'textMuted',
                      fontFeatures: 'tnum',
                    }),
                  )
                : null,
              t.alert ? statusDot('warning', 5) : null,
            ),
            h('Box', { width: '100%', height: 2, radius: 1, background: active ? 'accent' : 'transparent' }),
          ),
        );
      }),
    ),
    Hairline('border/55'),
  );
}

/** Calm Delivery Pulse shown on the right pane when the active filter bucket is empty. */
function EmptyDetailPulse(): VNode {
  const ov = store.overview;
  if (!ov || ov.totalCount === 0) {
    return StateView('inbox', '选择一条反馈查看详情', '点击左侧工单查看端到端耗时、多轮返工记录、截图与对话。');
  }
  const activeCnt = bucketCount('active');
  const archivedCnt = bucketCount('archived');
  const p50 = ov.medianLeadSec !== null ? formatDuration(ov.medianLeadSec) : '—';
  const oneShot = ov.oneShotRate !== null ? `${Math.round(ov.oneShotRate * 100)}%` : '—';
  const recent = ov.highlights.slice(0, 4);

  return h(
    'Scroll',
    { grow: 1, minHeight: 0, fillWidth: true },
    h(
      'Column',
      { fillWidth: true, alignItems: 'center', justify: 'center', padding: [48, 32, 32, 32] },
      h(
        'Column',
        { gap: 18, fillWidth: true, maxWidth: 560 },
        h(
          'Column',
          { gap: 5, fillWidth: true },
          tx('当前分组已清空', { fontSize: 18, fontWeight: 650, textColor: 'text' }),
          tx(
            activeCnt > 0
              ? `现在有 ${activeCnt} 条反馈正在后台自动修复，累计已上线 ${ov.shippedCount} 条。`
              : `累计已上线 ${ov.shippedCount} 条反馈，平均无需人工介入即可自动交付。`,
            { fontSize: 12.5, textColor: 'textMuted', singleLine: false, wrap: true, lineHeight: 1.45 },
          ),
          h(
            'Row',
            { gap: 8, paddingTop: 6 },
            activeCnt > 0
              ? h('PrimaryButton', { key: 'ep-active', text: `查看进行中 (${activeCnt})`, onClick: () => selectBucket('active') })
              : archivedCnt > 0
                ? h('PrimaryButton', { key: 'ep-archived', text: `查看已交付 (${archivedCnt})`, onClick: () => selectBucket('archived') })
                : h('PrimaryButton', { key: 'ep-sync', text: '同步云端反馈', onClick: () => syncInbox() }),
            h('Button', { key: 'ep-overview', text: '打开交付概览', onClick: () => openOverviewView() }),
          ),
        ),
        h(
          'Grid',
          { columns: 3, gap: 10, fillWidth: true },
          MetricTile('中位交付耗时', p50, ov.p90LeadSec !== null ? `P90 ${formatDuration(ov.p90LeadSec, true)}` : '用户发出→上线'),
          MetricTile('一次修好率', oneShot, `${ov.oneShotCount}/${ov.shippedCount} 单首轮上线`, { subTone: 'success' }),
          MetricTile('多轮返工单', `${ov.reworkOrders} 单`, `累计 ${ov.totalRounds} 轮`),
        ),
        recent.length > 0
          ? Card(
              { gap: 4, padding: [12, 10, 8, 10] },
              h('Box', { padding: [0, 6, 4, 6] }, SectionTitle('近期多轮 / 长耗时工单')),
              ...recent.map((it, idx) =>
                h(
                  'Column',
                  { key: 'ep-r-' + it.workOrderId, fillWidth: true },
                  h(
                    'ButtonBase',
                    {
                      label: it.title,
                      fillWidth: true,
                      padding: [8, 8],
                      radius: 7,
                      cursor: 'pointer',
                      hover: { background: 'surfaceHover' },
                      onClick: () => openWorkOrder(it.workOrderId, false, 'all', 'rounds'),
                    },
                    h(
                      'Row',
                      { gap: 8, alignItems: 'center', fillWidth: true },
                      statusDot(describeState({ status: it.status }).dot, 6),
                      tx(it.title, { fontSize: 12.5, fontWeight: 500, grow: 1, maxLines: 1 }),
                      it.reworkCount > 0 ? TonePill(`返工×${it.reworkCount}`, 'warning', { fontSize: 10 }) : null,
                      tx(it.totalLeadSec !== null ? formatDuration(it.totalLeadSec, true) : '进行中', {
                        fontSize: 11.5,
                        fontWeight: 600,
                        textColor: it.totalLeadSec !== null ? 'text' : 'accent',
                        fontFeatures: 'tnum',
                        shrink: 0,
                      }),
                      icon('chevR', 12, 'textMuted'),
                    ),
                  ),
                  idx < recent.length - 1 ? h('Box', { padding: [0, 8] }, Hairline('border/35')) : null,
                ),
              ),
            )
          : null,
      ),
    ),
  );
}

export function DetailPane(isSplit: boolean): VNode {
  if (!ui.selectedId) return EmptyDetailPulse();
  const summary = findSummaryById(ui.selectedId);
  const entry = store.details.get(ui.selectedId);
  const rawData = entry?.data;
  const rawWoId = rawData?.workOrder ? String(rawData.workOrder.id || rawData.workOrder.workOrderId || '') : '';
  const data = rawData && (!rawWoId || rawWoId === String(ui.selectedId)) ? rawData : null;
  const wo = resolveDetailWorkOrder(ui.selectedId, summary, data ? entry : null, store.loadedAt);
  const woId = wo.id || wo.workOrderId || ui.selectedId;
  const thread = data?.primaryThread || null;
  const linkedThreads: readonly CloudThread[] = Array.isArray(data?.linkedThreads) ? data!.linkedThreads : [];
  const linkedThreadCount = Array.isArray(wo.threadIds) ? wo.threadIds.length : 0;
  const metrics = data?.metrics ?? wo.metrics ?? summary?.metrics ?? null;
  const rounds: readonly WorkOrderRound[] = Array.isArray(data?.rounds) ? data!.rounds : [];
  const shots: readonly ScreenshotItem[] =
    Array.isArray(data?.screenshotUrls) && data!.screenshotUrls.length
      ? data!.screenshotUrls
      : summary?.screenshotUrl
        ? [{ label: '反馈截图', url: summary.screenshotUrl, note: '', route: summary.route || '' }]
        : [];
  const isReq = isRequirementOrder(wo);
  const cloudStatus = wo.cloudStatus || thread?.status || summary?.cloudStatus || null;
  const st = describeState(wo, cloudStatus);
  const cloudProgressNote = (wo.cloudProgressNote || thread?.progressNote || summary?.cloudProgressNote || '').trim();
  const cloudStatusNote = formatCloudStatusNote(wo.status, cloudStatus, wo.kind);
  const parsedSummary = parseWorkerSummary(wo.workerSummary);
  const routeStr = String(wo.route || thread?.route || '').trim();
  const authorStr = String(wo.author || thread?.author || '').trim();
  const isRunning = wo.status === 'in_progress' || wo.status === 'verifying' || Boolean(wo.liveProgress);

  const msgCount = Array.isArray(thread?.messages) ? thread!.messages.length : thread?.message ? 1 : 0;
  const roundCount = Math.max(rounds.length, Number(metrics?.roundCount) || 0);
  const reworkCount = Number(metrics?.reworkCount) || 0;
  const diag = thread?.diagnostics || {};
  const hasDiag = Boolean(
    (Array.isArray(diag.consoleErrors) && diag.consoleErrors.length > 0) ||
      (Array.isArray(diag.failedRequests) && diag.failedRequests.length > 0),
  );
  const nowMs = Date.now();

  let tabBody: VNode;
  if (ui.detailTab === 'rounds') {
    tabBody = RoundsTimelineView(wo, rounds, authorStr, nowMs);
  } else if (ui.detailTab === 'chat') {
    tabBody = ConversationSection(woId, thread, wo);
  } else if (ui.detailTab === 'trace') {
    tabBody = h(
      'Column',
      { key: 'tab-trace', gap: 12, fillWidth: true },
      ActivityTimelineCard(wo, entry?.activity, { alwaysExpanded: true }),
      parsedSummary.verificationMarkdown
        ? Card(
            { key: 'trace-verify', gap: 8, padding: [13, 15] },
            SectionTitle('验证与门禁记录'),
            h('Markdown', { content: parsedSummary.verificationMarkdown, wrapCode: true, fillWidth: true, fontSize: 12 }),
          )
        : null,
      TechnicalMetaCard(wo, thread),
      DiagnosticsSection(thread, { alwaysExpanded: true }),
    );
  } else {
    tabBody = h(
      'Column',
      { key: 'tab-overview', gap: 13, fillWidth: true },
      RequirementDigestCard(wo, woId, thread, parsedSummary),
      DeliverySummaryCard(wo, parsedSummary, thread, cloudStatus, cloudProgressNote),
      RoundsPreviewCard(
        rounds,
        () => {
          ui.detailTab = 'rounds';
          $metrix.invalidate();
        },
        nowMs,
      ),
      isRunning ? ActivityTimelineCard(wo, entry?.activity) : null,
      ScreenshotViewer(shots, isSplit),
      TriageCard(wo, thread),
      LinkedThreadsCard(wo, linkedThreads),
      ChangesCard(wo, parsedSummary),
      !isRunning ? ActivityTimelineCard(wo, entry?.activity) : null,
    );
  }

  return h(
    'Column',
    { grow: 1, minWidth: 0, minHeight: 0, fillHeight: true },
    h(
      'Row',
      { key: 'detail-topbar', gap: 8, padding: isSplit ? [9, 20] : [8, 12], alignItems: 'center', fillWidth: true, shrink: 0 },
      !isSplit
        ? toolbarBtn(
            'back-list',
            '返回',
            'back',
            () => {
              setSelectedWorkOrderId(null);
              $metrix.invalidate();
            },
            { tooltip: '返回列表 (Esc)' },
          )
        : null,
      h(
        'ButtonBase',
        {
          key: 'copy-wo-id',
          label: '复制工单 ID',
          tooltip: `点击复制完整工单 ID：${woId}`,
          padding: [3, 6],
          radius: 6,
          cursor: 'pointer',
          hover: { background: 'surfaceHover' },
          onClick: () => copyText(woId, '已复制工单 ID'),
        },
        h(
          'Row',
          { gap: 5, alignItems: 'center' },
          tx(wo.appId ? `${wo.appId} / #${compactOrderRef(woId)}` : `#${compactOrderRef(woId)}`, {
            fontSize: 12,
            fontWeight: 500,
            textColor: 'textMuted',
            fontFeatures: 'tnum',
          }),
          icon('copy', 11, 'textMuted'),
        ),
      ),
      isSplit && authorStr ? tx('· ' + authorStr, { fontSize: 12, textColor: 'textMuted', shrink: 0 }) : null,
      isSplit && routeStr ? chip(routeStr) : null,
      h('Spacer'),
      DetailHeaderActions(wo, woId, isSplit, cloudStatus),
    ),
    Hairline('border/55'),
    h(
      'Scroll',
      { grow: 1, minHeight: 0, fillWidth: true },
      h(
        'Column',
        { fillWidth: true, alignItems: 'center', padding: isSplit ? [20, 26, 28, 26] : [13, 14, 20, 14] },
        h(
          'Column',
          { gap: 14, fillWidth: true, maxWidth: 820 },
          h(
            'Column',
            { gap: 8, fillWidth: true },
            h(
              'Row',
              { gap: 7, wrap: true, alignItems: 'center', fillWidth: true },
              TonePill(st.label, dotToTone(st.dot), { dot: true, fontSize: 11.5 }),
              linkedThreadCount > 1 ? chip(`聚合 ${linkedThreadCount} 条`) : null,
              isReq && wo.status !== 'collected' ? chip('需求资料') : null,
              !isReq && reworkCount > 0
                ? TonePill(`返工 ${reworkCount} 次 · 共 ${roundCount} 轮`, 'warning', { fontSize: 11 })
                : !isReq && roundCount > 1
                  ? TonePill(`共 ${roundCount} 轮`, 'neutral', { fontSize: 11 })
                  : !isReq && wo.status === 'shipped'
                    ? tx('一次修好', { fontSize: 11.5, textColor: 'success', fontWeight: 500 })
                    : null,
              cloudStatusNote ? chip(cloudStatusNote) : null,
              !isSplit && authorStr ? tx(authorStr, { fontSize: 11.5, textColor: 'textMuted' }) : null,
              h('Spacer'),
              isSplit
                ? tx(
                    formatTimeRange(
                      metrics?.reportedAt || wo.createdAt,
                      wo.status === 'shipped' ? metrics?.shippedAt || wo.updatedAt : null,
                    ),
                    { fontSize: 11.5, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 },
                  )
                : null,
            ),
            tx(wo.title || '(无标题反馈)', {
              fontSize: isSplit ? 19 : 16,
              fontWeight: 650,
              textColor: 'text',
              singleLine: false,
              wrap: true,
              lineHeight: 1.32,
              letterSpacing: -0.2,
            }),
          ),
          wo.status === 'collected'
            ? RequirementMetricsStrip(wo, thread, isSplit, nowMs)
            : DeliveryMetricsStrip(wo, metrics, rounds, isSplit, nowMs),
          wo.status === 'collected' ? null : LifecycleBar(rounds, metrics, wo, nowMs),
          LiveProgressLine(wo, entry?.activity),
          AlertBanners(wo, woId),
          entry?.loading && !data
            ? h('Row', { gap: 8, alignItems: 'center', paddingY: 2 }, h('Spinner', { width: 13, height: 13 }), tx('正在加载详情、返工历程与截图…', { fontSize: 12, textColor: 'textMuted' }))
            : null,
          entry?.error
            ? NoticeBar('danger', entry.error, '', h('Button', { text: '重试', onClick: () => fetchDetail(woId, false) }))
            : null,
          DetailTabBar(roundCount, msgCount, hasDiag),
          tabBody,
        ),
      ),
    ),
  );
}
