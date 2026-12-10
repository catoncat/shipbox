import { dismissSelfHeal, focusSelfHealRex, syncInbox } from './actions';
import { openWorkOrder, refreshAll, selectBucket } from './api';
import {
  ago,
  describeState,
  dotToTone,
  formatCost,
  formatDuration,
  getSelfHealSessionForUi,
  parseIsoMs,
  resolveSelfHealState,
  shortId,
} from './formatters';
import { Card, Hairline, MetricTile, SectionTitle, StateView, TonePill, chip, h, icon, statusDot, tx } from './primitives';
import { actionableCount, activeCount, collectedCount, nav, store, ui } from './state';
import type { InboxOverviewHighlight, VNode } from './types';

function HighlightRow(item: InboxOverviewHighlight, idx: number, total: number, nowMs: number): VNode {
  const st = describeState({ status: item.status });
  const leadSec = item.totalLeadSec !== null && item.totalLeadSec !== undefined
    ? item.totalLeadSec
    : Math.max(0, Math.round((nowMs - parseIsoMs(item.reportedAt)) / 1000));
  const durText = formatDuration(leadSec);
  const firstHint = item.firstShipSec !== null && item.reworkCount > 0 ? `首轮 ${formatDuration(item.firstShipSec, true)}` : '';
  const roundBadge = item.reworkCount > 0
    ? TonePill(`返工×${item.reworkCount}`, 'warning', { fontSize: 10.5 })
    : item.retryCount > 0
      ? TonePill(`重试×${item.retryCount}`, 'danger', { fontSize: 10.5 })
      : item.roundCount > 1
        ? TonePill(`${item.roundCount} 轮`, 'accent', { fontSize: 10.5 })
        : TonePill('1 轮', 'neutral', { fontSize: 10.5 });

  return h(
    'Column',
    { key: 'ov-hl-wrap-' + item.workOrderId, fillWidth: true, gap: 0 },
    h(
      'ButtonBase',
      {
        key: 'ov-hl-' + item.workOrderId,
        label: item.title,
        fillWidth: true,
        padding: [9, 12],
        radius: 8,
        cursor: 'pointer',
        hover: { background: 'surfaceHover' },
        pressed: { background: 'surfacePressed' },
        onClick: () => openWorkOrder(item.workOrderId, false, 'all', 'rounds'),
      },
      h(
        'Row',
        { gap: 10, alignItems: 'center', fillWidth: true },
        statusDot(st.dot, 6.5),
        h(
          'Column',
          { gap: 2, grow: 1, minWidth: 0 },
          h(
            'Row',
            { gap: 6, alignItems: 'center', fillWidth: true },
            !nav.app && store.apps.length > 1 && item.appId ? chip(item.appId, { padding: [1, 5], radius: 4 }) : null,
            tx(item.title || item.workOrderId, { fontSize: 12.5, fontWeight: 500, textColor: 'text', maxLines: 1, grow: 1 }),
          ),
          tx([st.short, firstHint, ago(item.reportedAt)].filter(Boolean).join(' · '), {
            fontSize: 11,
            textColor: 'textMuted',
            fontFeatures: 'tnum',
          }),
        ),
        roundBadge,
        item.costCny > 0
          ? tx(formatCost(item.costCny), { fontSize: 11.5, textColor: 'textMuted', fontFeatures: 'tnum', width: 58, textAlign: 'end', shrink: 0 })
          : null,
        tx(item.status === 'shipped' ? durText : `已 ${durText}`, {
          fontSize: 12,
          fontWeight: 600,
          textColor: item.status === 'shipped' ? 'text' : 'accent',
          fontFeatures: 'tnum',
          width: 62,
          textAlign: 'end',
          shrink: 0,
        }),
        icon('chevR', 13, 'textMuted'),
      ),
    ),
    idx < total - 1 ? h('Box', { padding: [0, 12] }, Hairline('border/40')) : null,
  );
}

export function OverviewView(isSplit: boolean): VNode {
  const ov = store.overview;
  if (!ov) {
    if (!store.loadedAt && ui.loading) {
      return h(
        'Column',
        { grow: 1, minHeight: 0, fillWidth: true, alignItems: 'center', justify: 'center', gap: 10, padding: 24 },
        h('Spinner', { width: 18, height: 18 }),
        tx('正在统计交付耗时与返工数据…', { fontSize: 12, textColor: 'textMuted' }),
      );
    }
    return StateView(
      'chart',
      '暂无交付统计数据',
      store.error || '刷新或重启最新版 shipboxd 后即可查看端到端耗时与多轮返工分布。',
      [
        h('PrimaryButton', { key: 'ov-retry', text: '立即刷新', onClick: () => refreshAll(true) }),
        h('Button', { key: 'ov-go-inbox', text: '返回收件箱', onClick: () => selectBucket(nav.bucket) }),
      ],
    );
  }

  const nowMs = Date.now();
  const buckets = Array.isArray(ov.leadBuckets) ? ov.leadBuckets : [];
  const totalBucketed = buckets.reduce((acc, b) => acc + (Number(b.count) || 0), 0);
  const chartPoints = buckets.map((b, i) => {
    const pct = totalBucketed > 0 ? Math.round((b.count / totalBucketed) * 100) : 0;
    return {
      x: i,
      y: b.count,
      label: b.label,
      valueLabel: `${b.count} 单 (${pct}%)`,
    };
  });

  const p50 = ov.medianLeadSec !== null ? formatDuration(ov.medianLeadSec) : '—';
  const hasDiffFirst = ov.firstShipMedianSec !== null && ov.firstShipMedianSec !== ov.medianLeadSec;
  const p50PartsFull = [
    hasDiffFirst ? `首轮 ${formatDuration(ov.firstShipMedianSec!, true)}` : '',
    ov.p90LeadSec !== null ? `P90 ${formatDuration(ov.p90LeadSec, true)}` : '',
    ov.avgLeadSec !== null ? `均值 ${formatDuration(ov.avgLeadSec, true)}` : '',
  ].filter(Boolean);
  const p50PartsShort = hasDiffFirst
    ? [
        `首轮 ${formatDuration(ov.firstShipMedianSec!, true)}`,
        ov.p90LeadSec !== null ? `P90 ${formatDuration(ov.p90LeadSec, true)}` : '',
      ].filter(Boolean)
    : [
        ov.p90LeadSec !== null ? `P90 ${formatDuration(ov.p90LeadSec, true)}` : '',
        ov.avgLeadSec !== null ? `均值 ${formatDuration(ov.avgLeadSec, true)}` : '',
      ].filter(Boolean);
  const p50Sub = p50PartsShort.join(' · ') || '尚无已上线样本';
  const p50Tooltip = p50PartsFull.length > p50PartsShort.length ? p50PartsFull.join(' · ') : undefined;

  const oneShotPct = ov.oneShotRate !== null ? `${Math.round(ov.oneShotRate * 100)}%` : '—';
  const oneShotSub = ov.shippedCount > 0 ? `${ov.oneShotCount} / ${ov.shippedCount} 单首轮上线` : '暂无上线记录';
  const costTotal = ov.totalCostCny > 0 ? formatCost(ov.totalCostCny) : '¥0.00';
  const costSub = ov.avgCostCny !== null ? `已上线单均 ${formatCost(ov.avgCostCny)}` : '暂无费用统计';

  const rawSh = store.health?.selfHeal?.activeSession ?? null;
  const shUi = getSelfHealSessionForUi(rawSh);
  const shRawState = resolveSelfHealState(rawSh);
  const incidentCount = Number(store.health?.selfHeal?.recentIncidentCount) || 0;
  const sseOk = Boolean(store.health?.sseConnected && !store.error);
  const activeCnt = activeCount();
  const actCnt = actionableCount();

  return h(
    'Scroll',
    { key: 'overview-scroll', grow: 1, minHeight: 0, fillWidth: true },
    h(
      'Column',
      { fillWidth: true, alignItems: 'center', padding: isSplit ? [22, 28, 28, 28] : [14, 14, 20, 14] },
      h(
        'Column',
        { gap: 16, fillWidth: true, maxWidth: 960 },
        h(
          'Row',
          { gap: 12, alignItems: 'center', fillWidth: true },
          h(
            'Column',
            { gap: 2, grow: 1, minWidth: 0 },
            tx(nav.app ? `交付效率与返工概览 · ${nav.app}` : '交付效率与返工概览', { fontSize: 17, fontWeight: 650, textColor: 'text' }),
            tx(`基于 ${ov.totalCount} 条工单（已上线 ${ov.shippedCount} · 进行/待办 ${ov.openCount} · 已忽略 ${ov.droppedCount}）· 统计口径：用户发出 → 部署上线`, {
              fontSize: 11.5,
              textColor: 'textMuted',
              fontFeatures: 'tnum',
            }),
          ),
          h('Button', {
            key: 'ov-sync',
            text: ui.syncing ? '同步中…' : '同步反馈',
            disabled: ui.syncing,
            onClick: () => syncInbox(),
          }),
        ),
        h(
          'Grid',
          { columns: isSplit ? 4 : 2, gap: 12, fillWidth: true },
          MetricTile('中位交付耗时 (P50)', p50, p50Sub, { key: 'kpi-p50', large: true, tooltip: p50Tooltip }),
          MetricTile('一次修好率', oneShotPct, oneShotSub, {
            key: 'kpi-oneshot',
            large: true,
            subTone: ov.oneShotRate !== null && ov.oneShotRate >= 0.8 ? 'success' : 'textMuted',
          }),
          MetricTile('多轮与返工', `${ov.reworkOrders} 单`, `累计 ${ov.totalRounds} 轮执行`, {
            key: 'kpi-rework',
            large: true,
            subTone: ov.reworkOrders > 0 ? 'warning' : 'textMuted',
          }),
          MetricTile('累计开发费用', costTotal, costSub, { key: 'kpi-cost', large: true }),
        ),
        Card(
          { key: 'ov-chart-card', gap: 12, padding: [16, 18] },
          SectionTitle(
            '端到端耗时分布（已上线工单）',
            tx(totalBucketed > 0 ? `${totalBucketed} 单样本` : '暂无样本', { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum' }),
          ),
          totalBucketed > 0
            ? h(
                'Column',
                { gap: 10, fillWidth: true },
                h('Chart', {
                  key: 'ov-lead-chart',
                  type: 'bar',
                  xKind: 'category',
                  labels: buckets.map(b => b.label),
                  height: 168,
                  barRadius: 4,
                  barGap: 0.34,
                  grid: true,
                  gridStyle: 'dashed',
                  axes: true,
                  legend: false,
                  hover: true,
                  label: '已上线工单端到端耗时分布',
                  series: [{ name: '工单数', color: 'accent', points: chartPoints }],
                }),
                h(
                  'Grid',
                  { columns: buckets.length || 5, gap: 8, fillWidth: true },
                  ...buckets.map(b => {
                    const pct = totalBucketed > 0 ? Math.round((b.count / totalBucketed) * 100) : 0;
                    return h(
                      'Column',
                      { key: 'bk-' + b.label, gap: 1, padding: [6, 8], radius: 7, background: 'background', border: [1, 'border/40'], alignItems: 'center' },
                      tx(b.label, { fontSize: 10.5, textColor: 'textMuted', fontFeatures: 'tnum' }),
                      tx(`${b.count} 单`, { fontSize: 12.5, fontWeight: 600, textColor: 'text', fontFeatures: 'tnum' }),
                      tx(`${pct}%`, { fontSize: 10, textColor: 'textMuted', fontFeatures: 'tnum' }),
                    );
                  }),
                ),
              )
            : tx('完成首条工单上线后将自动绘制耗时分布图。', { fontSize: 12, textColor: 'textMuted' }),
        ),
        Card(
          { key: 'ov-highlights-card', gap: 6, padding: [14, 10, 10, 10] },
          h(
            'Box',
            { padding: [0, 8, 4, 8], fillWidth: true },
            SectionTitle(
              '多轮返工与长耗时工单',
              tx('点击直达返工历程', { fontSize: 11, textColor: 'textMuted' }),
            ),
          ),
          ov.highlights.length > 0
            ? h(
                'Column',
                { gap: 1, fillWidth: true },
                ...ov.highlights.map((it, idx) => HighlightRow(it, idx, ov.highlights.length, nowMs)),
              )
            : h('Box', { padding: 12 }, tx('暂无返工或已上线工单记录。', { fontSize: 12, textColor: 'textMuted' })),
        ),
        h(
          'Grid',
          { columns: isSplit ? 2 : 1, gap: 12, fillWidth: true },
          Card(
            { key: 'ov-daemon-card', gap: 8, padding: [13, 16] },
            SectionTitle(
              '守护进程状态',
              TonePill(store.error ? '离线' : sseOk ? 'SSE 实时在线' : '轮询模式', store.error ? 'danger' : sseOk ? 'success' : 'warning', { dot: true, fontSize: 10.5 }),
            ),
            h(
              'Row',
              { gap: 14, alignItems: 'center', wrap: true },
              tx(`待办 ${actCnt}`, { fontSize: 12, textColor: actCnt > 0 ? 'warning' : 'textMuted', fontFeatures: 'tnum' }),
              tx(`进行中 ${activeCnt}`, { fontSize: 12, textColor: activeCnt > 0 ? 'accent' : 'textMuted', fontFeatures: 'tnum' }),
              tx(`等补充 ${store.counts.needsInfo}`, { fontSize: 12, textColor: 'textMuted', fontFeatures: 'tnum' }),
              collectedCount() > 0
                ? tx(`需求池 ${collectedCount()}`, { fontSize: 12, textColor: 'textMuted', fontFeatures: 'tnum' })
                : null,
              store.health?.version ? tx(`v${store.health.version}`, { fontSize: 11.5, textColor: 'textMuted', fontFeatures: 'tnum' }) : null,
            ),
          ),
          Card(
            { key: 'ov-heal-card', gap: 8, padding: [13, 16] },
            SectionTitle(
              '异常自愈窗口',
              TonePill(
                shUi?.state === 'running' ? '运行中' : shUi?.state === 'idle' ? '空闲待看' : shRawState === 'resolved' ? '已结单' : '无活跃',
                dotToTone(shUi?.state === 'running' ? 'warning' : shUi?.state === 'idle' ? 'accent' : shRawState === 'resolved' ? 'success' : 'textMuted'),
                { dot: true, fontSize: 10.5 },
              ),
            ),
            h(
              'Row',
              { gap: 8, alignItems: 'center', fillWidth: true },
              tx(
                rawSh && rawSh.alive
                  ? `Rex ${shortId(rawSh.blockId, 14)} · 历史简报 ${incidentCount} 份`
                  : `${store.health?.selfHeal?.enabled ? '自动拉起已开' : '手动按需触发'} · 历史简报 ${incidentCount} 份`,
                { fontSize: 11.5, textColor: 'textMuted', grow: 1, fontFeatures: 'tnum' },
              ),
              rawSh && rawSh.alive
                ? h('Button', {
                    key: 'ov-heal-focus',
                    text: '打开窗口',
                    disabled: Boolean(ui.busy),
                    onClick: () => focusSelfHealRex(),
                  })
                : null,
              rawSh && (shRawState === 'idle' || shRawState === 'resolved')
                ? h('Button', {
                    key: 'ov-heal-dismiss',
                    text: '清除记录',
                    disabled: Boolean(ui.busy),
                    onClick: () => dismissSelfHeal(),
                  })
                : null,
            ),
          ),
        ),
      ),
    ),
  );
}
