import { dismissSelfHeal, focusSelfHealRex, syncInbox } from './actions';
import { openWorkOrder, refreshAll, selectBucket } from './api';
import {
  ago,
  computeWorkOrderCostBreakdown,
  describeState,
  dotToTone,
  formatClosures,
  formatCost,
  formatCostPair,
  formatDuration,
  formatLiveProgress,
  getSelfHealSessionForUi,
  parseIsoMs,
  resolveSelfHealState,
  shortId,
} from './formatters';
import { Card, Hairline, MetricTile, SectionTitle, StateView, TonePill, chip, h, icon, statusDot, tx } from './primitives';
import { bucketCount, nav, store, ui } from './state';
import type { InboxOverviewHighlight, InboxOverviewStats, VNode } from './types';

function HighlightRow(item: InboxOverviewHighlight, idx: number, total: number, nowMs: number): VNode {
  const st = describeState(item);
  const leadSec = item.totalLeadSec !== null && item.totalLeadSec !== undefined
    ? item.totalLeadSec
    : Math.max(0, Math.round((nowMs - parseIsoMs(item.reportedAt)) / 1000));
  const durText = formatDuration(leadSec);
  const firstHint = item.firstShipSec !== null && item.reworkCount > 0 ? `首次结单 ${formatDuration(item.firstShipSec, true)}` : '';
  const roundBadge = item.reworkCount > 0
    ? TonePill(`返工×${item.reworkCount}`, 'warning', { fontSize: 10.5 })
    : item.retryCount > 0
      ? TonePill(`重试×${item.retryCount}`, 'warning', { fontSize: 10.5 })
      : TonePill(`${item.roundCount} 轮`, 'neutral', { fontSize: 10.5 });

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
        onClick: () => openWorkOrder(item.workOrderId, false, 'all'),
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
          ? tx(formatCostPair(item.ownCostCny ?? item.costCny, item.costCny), { fontSize: 10.5, textColor: 'textMuted', fontFeatures: 'tnum', width: 132, textAlign: 'end', shrink: 0 })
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

export function RecentDeployments(items: InboxOverviewStats['recentDeployments']): VNode | null {
  if (!items?.length) return null;
  const costs = items.map(computeWorkOrderCostBreakdown);
  const sum = (key: 'worker' | 'triage' | 'total' | 'own') => {
    const amount = costs.reduce((n, c) => n + c[key], 0);
    return amount > 0 ? formatCost(amount) : '—';
  };
  const ownTotal = costs.reduce((n, c) => n + c.own, 0);
  const clientTotal = costs.reduce((n, c) => n + c.total, 0);
  const totalLabel = Math.abs(ownTotal - clientTotal) >= 0.005
    ? `自耗 ${formatCost(ownTotal)} · 对外 ${formatCost(clientTotal)}`
    : `已记录 ${formatCost(clientTotal)}`;
  return Card({ key: 'recent-deployments', gap: 4, padding: [12, 10, 8, 10] },
    h('Row', { gap: 8, padding: [0, 8, 5, 8], alignItems: 'center', fillWidth: true, wrap: true },
      tx(`最近上线 ${items.length} 单`, { fontSize: 13, fontWeight: 650 }),
      h('Spacer'),
      tx(`执行 ${sum('worker')} · 分诊 ${sum('triage')}`, { fontSize: 11.5, textColor: 'textMuted', fontFeatures: 'tnum' }),
      tx(totalLabel, { fontSize: 12.5, fontWeight: 600, fontFeatures: 'tnum' }),
    ),
    ...items.map((item, i) => h('ButtonBase', {
      key: 'recent-' + item.workOrderId, label: item.title, fillWidth: true, padding: 8, radius: 7,
      cursor: 'pointer', hover: { background: 'surfaceHover' }, onClick: () => openWorkOrder(item.workOrderId, false, 'archived'),
    }, h('Row', { gap: 8, alignItems: 'center', fillWidth: true },
      statusDot('success', 6),
      !nav.app && store.apps.length > 1 && nav.lastIsSplit ? chip(item.appId) : null,
      tx(item.title, { grow: 1, minWidth: 0, fontSize: 13, tooltip: item.title, maxLines: 1 }),
      item.proofCount ? tx(`${item.proofCount} 张验收图`, { textColor: 'accent', fontSize: 11.5, shrink: 0 }) : null,
      tx(ago(item.shippedAt), { fontSize: 11, textColor: 'textMuted', shrink: 0 }),
      tx(costs[i]!.total ? formatCostPair(costs[i]!.own, costs[i]!.total) : '—', { width: 132, textAlign: 'end', fontFeatures: 'tnum', fontSize: 11, shrink: 0 }),
      icon('chevR', 12, 'textMuted'),
    ))),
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
        tx('正在统计结单耗时与返工数据…', { fontSize: 12, textColor: 'textMuted' }),
      );
    }
    return StateView(
      'chart',
      '暂无交付统计数据',
      store.error || '刷新或重启最新版 shipboxd 后即可查看结单耗时与返工分布。',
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
    hasDiffFirst ? `首次结单 ${formatDuration(ov.firstShipMedianSec!, true)}` : '',
    ov.p90LeadSec !== null ? `P90 ${formatDuration(ov.p90LeadSec, true)}` : '',
    ov.avgLeadSec !== null ? `均值 ${formatDuration(ov.avgLeadSec, true)}` : '',
  ].filter(Boolean);
  const p50PartsShort = hasDiffFirst
    ? [
        `首次结单 ${formatDuration(ov.firstShipMedianSec!, true)}`,
        ov.p90LeadSec !== null ? `P90 ${formatDuration(ov.p90LeadSec, true)}` : '',
      ].filter(Boolean)
    : [
        ov.p90LeadSec !== null ? `P90 ${formatDuration(ov.p90LeadSec, true)}` : '',
        ov.avgLeadSec !== null ? `均值 ${formatDuration(ov.avgLeadSec, true)}` : '',
      ].filter(Boolean);
  const p50Sub = p50PartsShort.join(' · ') || '暂无结单样本';
  const p50Tooltip = p50PartsFull.length > p50PartsShort.length ? p50PartsFull.join(' · ') : undefined;

  const closures = formatClosures(ov);
  const costTotal = ov.totalCostCny > 0 ? formatCost(ov.totalCostCny) : '¥0.00';
  const costSubParts = [
    typeof ov.totalOwnCostCny === 'number' && ov.totalCostCny > 0 && Math.abs(ov.totalOwnCostCny - ov.totalCostCny) >= 0.005
      ? `自耗 ${formatCost(ov.totalOwnCostCny)} · 对外 ${formatCost(ov.totalCostCny)}` : '',
    ov.avgCostCny !== null ? `有记录的结单均费 ${formatCost(ov.avgCostCny)}` : '',
  ].filter(Boolean);
  const costSub = costSubParts.join(' · ') || '暂无费用统计';

  const rawSh = store.health?.selfHeal?.activeSession ?? null;
  const shUi = getSelfHealSessionForUi(rawSh);
  const shRawState = resolveSelfHealState(rawSh);
  const incidentCount = Number(store.health?.selfHeal?.recentIncidentCount) || 0;
  const sseOk = Boolean(store.health?.sseConnected && !store.error);
  const activeCnt = bucketCount('active');
  const actCnt = bucketCount('actionable');
  const requirements = bucketCount('requirements');
  const active = store.active.filter(it => !nav.app || it.appId === nav.app);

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
            tx(nav.app ? `交付概览 · ${nav.app}` : '交付概览', { fontSize: 17, fontWeight: 650, textColor: 'text' }),
            tx(isSplit ? `已结单 ${ov.shippedCount} · 未结 ${store.filteredCounts.totalOpen} · 已忽略 ${ov.droppedCount}` + (requirements ? ` · 另有 ${requirements} 条需求` : '') : closures.summary, {
              tooltip: closures.summary,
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
        ...active.map(item => {
          const live = formatLiveProgress(item);
          const status = live ? [live.phaseLabel, live.elapsed].filter(Boolean).join(' · ') : describeState(item).short;
          return h('ButtonBase', {
            key: 'progress-' + item.workOrderId, label: item.title, fillWidth: true, padding: [10, 14], radius: 8,
            background: 'accent/8', hover: { background: 'accent/15' }, cursor: 'pointer',
            onClick: () => openWorkOrder(item.workOrderId, false, 'active'),
          }, h('Row', { gap: 9, fillWidth: true, alignItems: 'center' },
            statusDot('accent'), tx(status, { fontSize: 12, textColor: 'accent', shrink: 0, fontFeatures: 'tnum' }),
            tx(item.title, { grow: 1, fontSize: 13, tooltip: item.title }),
            icon('chevR', 12, 'textMuted'),
          ));
        }),
        RecentDeployments(ov.recentDeployments),
        h(
          'Grid',
          { columns: isSplit ? 4 : 2, gap: 12, fillWidth: true },
          MetricTile('结单耗时中位数', p50, p50Sub, { key: 'kpi-p50', large: true, tooltip: p50Tooltip }),
          MetricTile('一次上线率', closures.rate, closures.sample, {
            key: 'kpi-oneshot',
            tooltip: '按已上线工单统计。中断后重启也计为重试，不能据此判断改动是否有问题。',
            large: true,
            subTone: 'textMuted',
          }),
          MetricTile('返工工单', `${ov.reworkOrders} 单`, `累计 ${ov.totalRounds} 轮处理`, {
            key: 'kpi-rework',
            large: true,
            subTone: 'textMuted',
          }),
          MetricTile('累计处理费用', costTotal, costSub, { key: 'kpi-cost', large: true }),
        ),
        Card(
          { key: 'ov-personal', gap: 9, padding: [12, 16] },
          SectionTitle('个人方案', tx('累计人数 · 每项去重', { fontSize: 11, textColor: 'textMuted' })),
          h('Grid', { columns: 4, gap: 6, fillWidth: true },
            ...(['received', 'clicked', 'created', 'requestedPublic'] as const).map((key, i) =>
              h('Column', { key, gap: 2, minWidth: 0 },
                tx(String(ov.deliveryPeople?.[key] ?? '—'), { fontSize: 19, fontWeight: 600, fontFeatures: 'tnum' }),
                tx(['收到方案', '点击创建', '创建成功', '想做成公共功能'][i]!, { fontSize: 11.5, textColor: 'textMuted' }),
              ),
            ),
          ),
        ),
        Card(
          { key: 'ov-chart-card', gap: 12, padding: [16, 18] },
          SectionTitle(
            '结单耗时分布（提报到结单）',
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
                  labels: buckets.map(b => `${b.label} · ${b.count}`),
                  height: 168,
                  barRadius: 4,
                  barGap: 0.34,
                  grid: true,
                  gridStyle: 'dashed',
                  axes: true,
                  legend: false,
                  hover: true,
                  label: '提报到结单耗时分布',
                  series: [{ name: '工单数', color: 'textMuted/55', points: chartPoints }],
                }),
              )
            : tx('首条工单结单后显示耗时分布。', { fontSize: 12, textColor: 'textMuted' }),
        ),
        Card(
          { key: 'ov-highlights-card', gap: 6, padding: [14, 10, 10, 10] },
          h(
            'Box',
            { padding: [0, 8, 4, 8], fillWidth: true },
            SectionTitle(
              '按返工次数、轮次与耗时排序',
              tx('点击查看时间线', { fontSize: 11, textColor: 'textMuted' }),
            ),
          ),
          ov.highlights.length > 0
            ? h(
                'Column',
                { gap: 1, fillWidth: true },
                ...ov.highlights.map((it, idx) => HighlightRow(it, idx, ov.highlights.length, nowMs)),
              )
            : h('Box', { padding: 12 }, tx('暂无返工或结单记录。', { fontSize: 12, textColor: 'textMuted' })),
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
              tx(`等补充 ${bucketCount('waiting')}`, { fontSize: 12, textColor: 'textMuted', fontFeatures: 'tnum' }),
              requirements > 0
                ? tx(`需求池 ${requirements}`, { fontSize: 12, textColor: 'textMuted', fontFeatures: 'tnum' })
                : null,
              store.health?.version ? tx(`v${store.health.version}`, { fontSize: 11.5, textColor: 'textMuted', fontFeatures: 'tnum' }) : null,
            ),
          ),
          Card(
            { key: 'ov-heal-card', gap: 8, padding: [13, 16] },
            SectionTitle(
              '故障排查窗口',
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
                  : `${store.health?.selfHeal?.enabled ? '多单同错时自动排查' : '手动按需触发'} · 历史简报 ${incidentCount} 份`,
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
