import {
  analyzeBacklogRex,
  analyzeRequirementsRex,
  convertWorkOrderKind,
  dismissSelfHeal,
  focusSelfHealRex,
  openOverviewView,
  openPolicyView,
  restartDaemon,
  runWorkOrderAction,
  syncInbox,
} from './actions';
import { errors, observations, openErrors, openObservations, openWorkOrder, refreshAll, scheduleSearchRefresh, selectApp, selectBucket } from './api';
import { BUCKETS, REQUIREMENT_PRIORITY_META } from './constants';
import {
  ago,
  computeLeadSec,
  describeState,
  formatDuration,
  formatLiveProgress,
  formatRowCost,
  formatWorkerError,
  getSelfHealSessionForUi,
  hasQuotaSummaryWarning,
  isOpenOrder,
  isRequirementOrder,
  isRexClosed,
  isRexOwned,
} from './formatters';
import { Hairline, NavTab, StateView, TonePill, VHairline, chip, h, icon, statusDot, toolbarBtn, tx } from './primitives';
import { actionableCount, appBucketUrgency, bucketCount, copyText, nav, store, ui } from './state';
import type { MenuItemSpec, VNode, WorkOrderActivityTimeline, WorkOrderFields, WorkOrderSummary } from './types';
import { buildRequirementRowContextMenu, formatRequirementRowMeta, renderRequirementRowTags } from './views-requirement-card';

function SelfHealHeaderControl(isSplit: boolean): VNode | null {
  const shUi = getSelfHealSessionForUi(store.health?.selfHeal?.activeSession);
  if (!shUi) return null;
  const { session, state, unresolvedIds } = shUi;
  const woHint = unresolvedIds.length ? ` · 涉及 ${unresolvedIds.join(', ')}` : '';
  if (state === 'running') {
    return h(
      'ButtonBase',
      {
        key: 'btn-self-heal-focus',
        label: '查看排查窗口',
        tooltip: `排查 Agent 运行中 (${session.blockId}${woHint})，点击切到 Rex 窗口`,
        height: 24,
        padding: [0, 9],
        radius: 99,
        background: 'warning/14',
        border: [1, 'warning/40'],
        cursor: 'pointer',
        hover: { background: 'warning/22' },
        alignItems: 'center',
        shrink: 0,
        onClick: () => focusSelfHealRex(),
      },
      h(
        'Row',
        { gap: 5, alignItems: 'center' },
        h('Spinner', { width: 10, height: 10, shrink: 0 }),
        tx(isSplit ? '排查中 · 打开' : '排查中', { fontSize: 11, fontWeight: 500, textColor: 'warning' }),
      ),
    );
  }

  // Idle self-heal window with unresolved orders: calm non-spinning indicator with focus + dismiss menu.
  const menu: MenuItemSpec[] = [
    { label: '切到排查 Rex 窗口', onClick: () => focusSelfHealRex() },
    { separator: true },
    { label: '清除此状态提示', subtitle: '不会关闭 Rex 终端窗口', onClick: () => dismissSelfHeal() },
  ];
  return h('PopoverMenuButton', {
    key: 'btn-self-heal-idle',
    label: isSplit ? '排查待看' : '待看',
    tooltip: `排查窗口已空闲 (${session.blockId}${woHint})，点击打开或清除提示`,
    menu,
    height: 24,
    padding: [0, 8],
    radius: 99,
    background: 'surfaceHover',
    border: [1, 'border/70'],
    fontSize: 11,
    textColor: 'textMuted',
    shrink: 0,
  });
}

export function HeaderBar(isSplit: boolean): VNode {
  const act = actionableCount();
  const scoped = appBucketUrgency(nav.app);
  const counts = nav.app ? store.countsByApp[nav.app] : store.counts;
  const executing = Number(counts?.inProgress) || 0;
  const queued = Number(counts?.queued) || 0;
  const sseOk = Boolean(store.health?.sseConnected && !store.error);
  const dotColor = store.error ? 'danger' : sseOk ? 'success' : 'warning';
  const dotTip = store.error ? '本地守护进程离线：' + store.error : sseOk ? '云端 SSE 实时连接正常' : 'SSE 未连接（定时轮询）';
  const isDraining = Boolean(store.health?.draining);

  const statusSummary = store.error
    ? '离线'
    : [
        scoped.actionable > 0 ? `${scoped.actionable} 待办` : '暂无待办',
        executing > 0 ? `${executing} 执行中` : '',
        queued > 0 ? `${queued} 排队` : '',
      ]
        .filter(Boolean)
        .join(' · ');

  return h(
    'Row',
    { key: 'header', gap: 8, padding: isSplit ? [10, 16] : [9, 12], alignItems: 'center', fillWidth: true, shrink: 0 },
    icon('inbox', 15, 'text'),
    isSplit ? tx('Shipbox', { fontSize: 13.5, fontWeight: 650, textColor: 'text', shrink: 0 }) : null,
    isSplit ? VHairline(14) : null,
    h(
      'Row',
      { gap: 2, alignItems: 'center', shrink: 0 },
      NavTab(
        'btn-inbox',
        isSplit ? '收件箱' : '列表',
        nav.view === 'inbox',
        () => {
          const wasReviewing = nav.view === 'observations' || nav.view === 'errors';
          nav.view = 'inbox';
          $metrix.invalidate();
          if (wasReviewing) return refreshAll(true);
        },
        act > 0 ? String(act) : undefined,
      ),
      NavTab('btn-observations', isSplit ? '助手线索' : '线索', nav.view === 'observations', openObservations),
      NavTab('btn-errors', '报错', nav.view === 'errors', openErrors),
      NavTab('btn-overview', isSplit ? '交付概览' : '概览', nav.view === 'overview', () => openOverviewView()),
      NavTab('btn-policy', '策略', nav.view === 'policy', () => openPolicyView()),
    ),
    h('Spacer'),
    isDraining
      ? h(
          'Row',
          {
            key: 'pill-draining',
            gap: 5,
            padding: [2.5, 8],
            radius: 99,
            background: 'warning/14',
            border: [1, 'warning/40'],
            alignItems: 'center',
            shrink: 0,
            tooltip: '等待活跃无头 ACP 任务完成后自动重启',
          },
          statusDot('warning', 5),
          tx('排空重启中', { fontSize: 10.5, fontWeight: 500, textColor: 'warning' }),
        )
      : null,
    SelfHealHeaderControl(isSplit),
    isSplit
      ? h(
          'Row',
          { gap: 6, alignItems: 'center', shrink: 0, tooltip: dotTip, padding: [0, 4] },
          statusDot(dotColor, 6),
          tx(statusSummary, { fontSize: 11.5, textColor: 'textMuted', fontFeatures: 'tnum' }),
        )
      : h('Box', { width: 6, height: 6, radius: 3, background: dotColor, tooltip: dotTip, shrink: 0 }),
    isSplit ? VHairline(14) : null,
    h(
      'Row',
      { gap: 2, alignItems: 'center', shrink: 0 },
      nav.view === 'inbox' && nav.bucket === 'requirements'
        ? toolbarBtn('btn-analyze-req', isSplit ? '梳理需求' : '', 'spark', () => analyzeRequirementsRex({ appId: nav.app }), {
            disabled: Boolean(ui.busy),
            spin: ui.busy === 'analyze-requirements',
            emphasized: isSplit,
            tooltip: '一键在 Rex 梳理需求池并推荐下一个议题',
          })
        : isSplit && nav.view === 'inbox'
          ? toolbarBtn('btn-analyze', '', 'spark', () => analyzeBacklogRex(), {
              disabled: Boolean(ui.busy),
              spin: ui.busy === 'analyze-rex',
              tooltip: '在 Rex 打开 AGY 堆积分析',
            })
          : null,
      nav.view === 'inbox' ? toolbarBtn('btn-sync', '', 'sync', () => syncInbox(), {
        disabled: ui.syncing,
        spin: ui.syncing,
        tooltip: '同步云端反馈并触发分诊',
      }) : null,
      toolbarBtn('btn-restart-daemon', isSplit ? '重启' : '', 'repeat', () => restartDaemon(), {
        disabled: Boolean(ui.busy),
        spin: ui.busy === 'restart-daemon',
        tooltip: '热重启守护进程，运行中的独立任务不受影响',
      }),
      toolbarBtn('btn-refresh', '', 'refresh', () => refreshAll(true), {
        disabled: ui.loading || observations.loading || errors.loading,
        spin: ui.loading || observations.loading || errors.loading,
        tooltip: '刷新 (⌘R)',
      }),
    ),
  );
}

export function ProjectBar(isSplit: boolean): VNode | null {
  if (store.apps.length <= 1) return null;
  const allStats = appBucketUrgency('');

  if (store.apps.length > 5) {
    const items = [
      { value: '', label: `全部项目 (${allStats.open > 0 ? allStats.open + ' 活跃' : allStats.total})` },
      ...store.apps.map(appId => {
        const s = appBucketUrgency(appId);
        const tail = s.actionable > 0
          ? `${s.actionable} 待办`
          : s.active > 0
            ? `${s.active} 进行中`
            : s.open > 0
              ? `${s.open} 活跃`
              : `${s.total}`;
        return { value: appId, label: `${appId} (${tail})` };
      }),
    ];
    return h(
      'Row',
      {
        key: 'project-bar',
        gap: 8,
        padding: isSplit ? [7, 16] : [6, 12],
        alignItems: 'center',
        fillWidth: true,
        shrink: 0,
        background: 'surface',
      },
      tx('项目看板', { fontSize: 11.5, fontWeight: 600, textColor: 'textMuted', shrink: 0 }),
      h('Select', {
        key: 'project-bar-select',
        value: nav.app,
        width: 220,
        items,
        onChange: (val: unknown) => selectApp(String(val || '')),
      }),
      h('Spacer'),
    );
  }

  const renderPill = (appId: string, label: string): VNode => {
    const active = nav.app === appId;
    const stats = appBucketUrgency(appId);
    const dotTone = stats.actionable > 0 ? 'warning' : stats.active > 0 ? 'accent' : '';
    const countLabel = stats.open > 0 ? `未结 ${stats.open}` : '';
    return h(
      'ButtonBase',
      {
        key: 'proj-tab-' + (appId || '__all__'),
        label: countLabel ? `${label} ${countLabel}` : label,
        tooltip: `${label} · 待办 ${stats.actionable} · 进行中 ${stats.active} · 共 ${stats.total} 单`,
        height: 24,
        padding: [0, 10],
        radius: 99,
        alignItems: 'center',
        cursor: 'pointer',
        shrink: 0,
        background: active ? 'accent/16' : 'transparent',
        border: active ? [1, 'accent/45'] : [1, 'border/50'],
        hover: { background: active ? 'accent/20' : 'surfaceHover' },
        pressed: { background: 'surfacePressed' },
        onClick: () => selectApp(appId),
      },
      h(
        'Row',
        { gap: 5, alignItems: 'center' },
        dotTone ? statusDot(dotTone, 5) : null,
        tx(label, {
          fontSize: 11.5,
          fontWeight: active ? 600 : 500,
          textColor: active ? 'text' : 'textMuted',
        }),
        countLabel
          ? tx(countLabel, {
              fontSize: 10.5,
              fontWeight: 600,
              textColor: stats.actionable > 0 ? 'warning' : stats.active > 0 ? 'accent' : 'textMuted',
              fontFeatures: 'tnum',
            })
          : null,
      ),
    );
  };

  return h(
    'Row',
    {
      key: 'project-bar',
      gap: 6,
      padding: isSplit ? [7, 16] : [6, 12],
      alignItems: 'center',
      fillWidth: true,
      shrink: 0,
      background: 'surface',
    },
    tx('项目', { fontSize: 11, fontWeight: 500, textColor: 'textMuted', shrink: 0 }),
    renderPill('', '全部'),
    ...store.apps.map(appId => renderPill(appId, appId)),
    h('Spacer'),
    nav.app
      ? tx(`仅看 ${nav.app}`, { fontSize: 11, textColor: 'textMuted', shrink: 0 })
      : tx(`${store.apps.length} 个项目`, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 }),
  );
}

export function LiveProgressLine(
  wo: WorkOrderFields,
  activity?: WorkOrderActivityTimeline | null,
): VNode | null {
  const lp = formatLiveProgress(wo);
  if (!lp) return null;
  const steps = Array.isArray(activity?.steps) ? activity!.steps : [];
  const doneSteps = steps.filter(s => s.status === 'done').length;
  const stepRatio = steps.length > 0 ? doneSteps / steps.length : null;
  const headParts = [lp.phaseLabel, lp.elapsed, lp.slot, lp.model].filter(Boolean).join(' · ');
  return h(
    'Column',
    {
      key: 'live-progress',
      gap: 7,
      padding: [9, 12],
      radius: 10,
      background: lp.isSpinning ? 'accent/10' : 'surfaceHover',
      border: [1, lp.isSpinning ? 'accent/30' : 'border/60'],
      fillWidth: true,
    },
    h(
      'Row',
      { gap: 8, alignItems: 'center', fillWidth: true },
      lp.isSpinning ? h('Spinner', { width: 11, height: 11, shrink: 0 }) : statusDot('textMuted', 6),
      tx(headParts, { fontSize: 12, fontWeight: 600, textColor: 'text', fontFeatures: 'tnum', shrink: 0, maxLines: 1 }),
      lp.activity ? tx('· ' + lp.activity, { fontSize: 11.5, textColor: 'textMuted', grow: 1, maxLines: 1 }) : h('Spacer'),
      stepRatio !== null
        ? tx(`${doneSteps}/${steps.length}`, { fontSize: 11, fontWeight: 600, textColor: 'accent', fontFeatures: 'tnum', shrink: 0 })
        : null,
    ),
    stepRatio !== null
      ? h('Progress', { value: Math.max(0.05, stepRatio), height: 3, fillWidth: true, color: 'accent' })
      : null,
  );
}

function rowContextMenu(item: WorkOrderSummary): MenuItemSpec[] {
  const woId = item.workOrderId;
  const enc = encodeURIComponent(woId);
  const open = isOpenOrder(item);
  if (isRequirementOrder(item) && open) return buildRequirementRowContextMenu(item);
  const running = item.status === 'in_progress' || item.status === 'queued' || item.status === 'verifying';
  const splitParent = item.status === 'coordinating' || Boolean(item.splitPlan?.appliedKey);
  const rexLive = isRexOwned(item);
  const rexClosed = isRexClosed(item);
  const rexLabel = rexLive
    ? '切到 Rex'
    : item.acpSessionId
      ? '在 Rex 恢复会话'
      : rexClosed
        ? '重新接管'
        : '在 Rex 接管';
  const menu: MenuItemSpec[] = [
    {
      label: rexLabel,
      onClick: () =>
        runWorkOrderAction(woId, 'attach-rex', `/api/work-orders/${enc}/attach-rex`, {}, res =>
          res?.outcome === 'woke_existing'
            ? '已切到当前 Rex 会话'
            : res?.outcome === 'resumed_acp'
              ? '已在 Rex 恢复并继续会话'
              : '已在 Rex 打开接管窗口',
        ),
    },
    { label: '查看时间线', onClick: () => openWorkOrder(woId, false) },
    { label: '复制工单 ID', onClick: () => copyText(woId, '已复制工单 ID') },
  ];
  if (open) {
    menu.push({ separator: true });
    if (!item.manualControl && !splitParent && !(running && !isRexOwned(item))) {
      menu.push({ label: '转入需求池', onClick: () => convertWorkOrderKind(woId, 'requirement') });
    }
    menu.push({
      label: '忽略并归档',
      danger: true,
      onClick: () =>
        runWorkOrderAction(woId, 'status', `/api/work-orders/${enc}/status`, { status: 'dropped', syncCloudStatus: 'wontfix' }, '已忽略并归档'),
    });
  }
  return menu;
}

export function WorkOrderRow(item: WorkOrderSummary, idx: number, total: number, nowMs = Date.now()): VNode {
  const isSel = ui.selectedId === item.workOrderId;
  const nextSel = idx < total - 1 && store.items[idx + 1]?.workOrderId === ui.selectedId;
  const st = describeState(item);
  const open = isOpenOrder(item);
  const isReq = isRequirementOrder(item);
  const errInfo = open && !isReq ? formatWorkerError(item.workerError) : null;
  const errorHint = errInfo ? errInfo.short : open && !isReq && hasQuotaSummaryWarning(item) ? '额度不足' : '';
  const statusText = errorHint && errorHint !== st.short ? [st.short, errorHint].join(' · ') : st.short;

  const m = item.metrics;
  const reworkCount = Number(m?.reworkCount) || 0;
  const retryCount = Number(m?.retryCount) || 0;
  const roundCount = Number(m?.roundCount) || 1;
  const leadSec = computeLeadSec(item, nowMs);
  const isShipped = item.status === 'shipped';
  const isDropped = item.status === 'dropped';
  const leadLabel = isReq
    ? ago(item.updatedAt || item.createdAt)
    : leadSec !== null && !isDropped
      ? (isShipped ? formatDuration(leadSec, true) : `已 ${formatDuration(leadSec, true)}`)
      : '';
  const costText = formatRowCost(item);
  const showAppChip = !nav.app && store.apps.length > 1 && Boolean(item.appId);
  const footerLeft = isReq
    ? formatRequirementRowMeta(item, false)
    : [item.author || (showAppChip ? '' : item.appId), ago(m?.reportedAt || item.createdAt || item.updatedAt)]
        .filter(Boolean)
        .join(' · ');

  const prioMeta = isReq && item.priority ? REQUIREMENT_PRIORITY_META[item.priority] : undefined;
  const showReqKindChip = isReq && (nav.bucket === 'all' || nav.bucket === 'archived');
  const reqTagsNode = isReq ? renderRequirementRowTags(item) : null;

  const lp = formatLiveProgress(item);
  const liveMeta = lp ? [lp.phaseLabel, lp.elapsed, lp.slot, lp.activity].filter(Boolean).join(' · ') : '';

  const roundPill = isReq
    ? null
    : reworkCount > 0
      ? TonePill(`返工×${reworkCount}`, 'warning', { fontSize: 10 })
      : retryCount > 0
        ? TonePill(`重试×${retryCount}`, 'warning', { fontSize: 10 })
        : roundCount > 1
          ? TonePill(`${roundCount}轮`, 'neutral', { fontSize: 10 })
          : null;

  return h(
    'Column',
    { key: 'wo-wrap-' + item.workOrderId, fillWidth: true, gap: 0 },
    h(
      'ButtonBase',
      {
        key: 'wo-' + item.workOrderId,
        label: item.title || item.workOrderId,
        fillWidth: true,
        radius: 9,
        padding: [10, 11, 10, 6],
        cursor: 'pointer',
        background: isSel ? 'surfaceHover' : 'transparent',
        hover: { background: 'surfaceHover' },
        pressed: { background: 'surfacePressed' },
        contextMenu: rowContextMenu(item),
        onClick: () => openWorkOrder(item.workOrderId, false),
      },
      h(
        'Row',
        { gap: 8, fillWidth: true, alignItems: 'center' },
        h('Box', { width: 2.5, height: lp ? 48 : reqTagsNode ? 46 : 36, radius: 1.5, background: 'transparent', shrink: 0 }),
        h(
          'Column',
          { gap: 4, grow: 1, minWidth: 0 },
          h(
            'Row',
            { gap: 5, alignItems: 'center', fillWidth: true },
            statusDot(st.dot, 6),
            tx(statusText, {
              fontSize: 11,
              fontWeight: 500,
              textColor: errInfo?.tone === 'danger' ? 'danger' : 'textMuted',
            }),
            showAppChip ? chip(item.appId, { padding: [1, 5], radius: 4 }) : null,
            item.source && item.source !== 'user'
              ? chip(
                  ({
                    delegated: '助手代报',
                    agent: '助手发现',
                    external: '外部助手',
                    audit: '自动巡检',
                    error: '系统异常',
                  } as Record<string, string>)[item.source] ?? item.source,
                  { padding: [1, 5], radius: 4 },
                )
              : null,
            showReqKindChip ? chip('需求', { padding: [1, 5], radius: 4 }) : null,
            prioMeta ? TonePill(prioMeta.short, prioMeta.tone, { fontSize: 10, tooltip: prioMeta.label }) : null,
            isReq && item.needsDigest
              ? TonePill('待整理', 'neutral', { fontSize: 10, tooltip: '有新补充或尚未生成 AI 摘要' })
              : null,
            roundPill,
            h('Spacer'),
            leadLabel
              ? tx(leadLabel, {
                  fontSize: 11,
                  fontWeight: isReq ? 500 : 600,
                  textColor: isReq ? 'textMuted' : isShipped ? 'text' : 'textMuted',
                  fontFeatures: 'tnum',
                  shrink: 0,
                  tooltip: isReq
                    ? `最近更新：${leadLabel}`
                    : isShipped
                      ? `提报到结单耗时 ${formatDuration(leadSec)}`
                      : `已持续：${formatDuration(leadSec)}`,
                })
              : null,
          ),
          tx(item.title || (isReq ? '(无标题需求)' : '(无标题反馈)'), {
            fontSize: 13,
            fontWeight: isSel ? 600 : 500,
            textColor: 'text',
            singleLine: false,
            wrap: true,
            maxLines: 2,
            lineHeight: 1.35,
          }),
          reqTagsNode,
          h(
            'Row',
            { gap: 6, alignItems: 'center', fillWidth: true },
            footerLeft ? tx(footerLeft, { fontSize: 11, textColor: 'textMuted', grow: 1, fontFeatures: 'tnum' }) : h('Spacer'),
            item.proofCount
              ? tx(`验收图 ${item.proofCount}`, { fontSize: 11, textColor: 'accent', shrink: 0 })
              : item.hasScreenshot ? icon('image', 11, 'textMuted', { tooltip: '反馈原图' }) : null,
            costText ? tx(costText, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 }) : null,
          ),
          lp && liveMeta
            ? h(
                'Row',
                { gap: 5, padding: [3, 7], radius: 5, background: lp.isSpinning ? 'accent/10' : 'surfaceHover', alignItems: 'center', fillWidth: true },
                statusDot(lp.isSpinning ? 'accent' : 'textMuted', 5),
                tx(liveMeta, { fontSize: 10.5, textColor: 'textMuted', fontFeatures: 'tnum', grow: 1, maxLines: 1 }),
              )
            : null,
        ),
      ),
    ),
    idx < total - 1 && !isSel && !nextSel ? h('Box', { padding: [0, 12] }, Hairline('border/35')) : null,
  );
}

function BucketStrip(): VNode {
  return h(
    'Row',
    {
      key: 'bucket-seg',
      gap: 2,
      padding: 2,
      radius: 9,
      background: 'surface',
      border: [1, 'border/55'],
      fillWidth: true,
      alignItems: 'center',
    },
    ...BUCKETS.map(b => {
      const active = nav.bucket === b.value;
      const count = bucketCount(b.value);
      const showCount = count > 0 && b.value !== 'all';
      const urgentDot = b.value === 'actionable' && count > 0;
      const liveDot = b.value === 'active' && count > 0;
      return h(
        'ButtonBase',
        {
          key: 'bk-tab-' + b.value,
          label: showCount ? `${b.label} ${count}` : b.label,
          tooltip: `${b.label}${count > 0 ? ` (${count})` : ''}`,
          grow: 1,
          height: 26,
          radius: 7,
          alignItems: 'center',
          justify: 'center',
          cursor: 'pointer',
          background: active ? 'surfaceHover' : 'transparent',
          ...(active ? { border: [1, 'border/65'] } : {}),
          hover: { background: 'surfaceHover' },
          pressed: { background: 'surfacePressed' },
          onClick: () => selectBucket(b.value),
        },
        h(
          'Row',
          { gap: 2.5, alignItems: 'center' },
          urgentDot ? statusDot('warning', 4.5) : liveDot ? statusDot('accent', 4.5) : null,
          tx(b.short, { fontSize: 11, fontWeight: active ? 600 : 500, textColor: active ? 'text' : 'textMuted' }),
          showCount
            ? b.value === 'requirements'
              ? h(
                  'Box',
                  { padding: [0, 4], radius: 99, background: active ? 'background' : 'surfaceHover' },
                  tx(count > 99 ? '99+' : String(count), {
                    fontSize: 9.5,
                    fontWeight: 600,
                    textColor: active ? 'text' : 'textMuted',
                    fontFeatures: 'tnum',
                  }),
                )
              : tx(count > 99 ? '99+' : String(count), {
                  fontSize: 10,
                  fontWeight: 600,
                  textColor: active ? 'text' : urgentDot ? 'warning' : liveDot ? 'accent' : 'textMuted',
                  fontFeatures: 'tnum',
                })
            : null,
        ),
      );
    }),
  );
}

function EmptyQueueHint(): VNode {
  const hasFilter = Boolean(nav.q.trim() || nav.app);
  if (hasFilter) {
    return StateView('inbox', '没有匹配的反馈', '尝试清除搜索词或切换应用筛选。', [
      h('Button', {
        key: 'clear',
        text: '清除筛选',
        onClick: () => {
          nav.q = '';
          return selectApp('');
        },
      }),
    ]);
  }
  const activeCnt = bucketCount('active');
  const archivedCnt = bucketCount('archived');
  if (nav.bucket === 'actionable') {
    const sub = activeCnt > 0
      ? `有 ${activeCnt} 项正在后台自动修复。`
      : archivedCnt > 0
        ? `累计已归档 ${archivedCnt} 条反馈。`
        : '点击顶部同步按钮拉取最新云端反馈。';
    const actions: VNode[] = activeCnt > 0
      ? [h('Button', { key: 'go-active', text: `查看进行中 (${activeCnt})`, onClick: () => selectBucket('active') })]
      : archivedCnt > 0
        ? [h('Button', { key: 'go-archived', text: `查看归档 (${archivedCnt})`, onClick: () => selectBucket('archived') })]
        : [h('Button', { key: 'sync-empty', text: '同步云端反馈', onClick: () => syncInbox() })];
    return StateView('checkCircle', '当前没有待办反馈', sub, actions, 'success');
  }
  if (nav.bucket === 'requirements') {
    return StateView('inbox', '需求池暂无收录', '通过浮窗「提需求」提交的想法与附件，或从工单转入的需求会沉淀在这里。', [
      h('Button', { key: 'sync-req', text: '同步云端反馈', onClick: () => syncInbox() }),
    ]);
  }
  return StateView('inbox', '此分组暂无工单', '可切换其他分组或同步云端反馈。', [
    h('Button', { key: 'go-all', text: '查看全部', onClick: () => selectBucket('all') }),
  ]);
}

export function QueuePane(isSplit: boolean): VNode {
  const offline = !store.loadedAt && Boolean(store.error);
  const paneProps = { ...(isSplit ? { fillHeight: true, minWidth: 270 } : { grow: 1, fillWidth: true }), minHeight: 0 };
  if (offline) {
    return h(
      'Column',
      paneProps,
      StateView(
        'alert',
        '本地 shipboxd 未运行',
        '执行 shipbox daemon start 启动本地守护进程',
        [
          h('PrimaryButton', { key: 'retry', text: '重试', onClick: () => refreshAll(true) }),
          h('Button', { key: 'copy-cmd', text: '复制命令', onClick: () => copyText('shipbox daemon start', '已复制启动命令') }),
        ],
        'danger',
      ),
    );
  }
  const nowMs = Date.now();
  return h(
    'Column',
    paneProps,
    h(
      'Column',
      { gap: 8, padding: isSplit ? [10, 10, 9, 10] : [10, 12, 9, 12], fillWidth: true, shrink: 0 },
      BucketStrip(),
      h(
        'Row',
        { gap: 6, fillWidth: true, alignItems: 'center' },
        h('SearchField', {
          key: nav.focusSeq ? 'q-' + nav.focusSeq : 'q',
          ...(nav.autoFocus ? { autoFocus: true } : {}),
          value: nav.q,
          placeholder: nav.bucket === 'requirements' ? '搜索需求标题、主题、参与人…' : '搜索标题、作者、路径…',
          grow: 1,
          minWidth: 0,
          onChange: (val: unknown) => {
            nav.q = String(val || '');
            $metrix.invalidate();
            scheduleSearchRefresh();
          },
          onKeyDown: (ev: { key?: string } | null | undefined) => {
            if (ev?.key === 'Escape' && nav.q) {
              nav.q = '';
              $metrix.invalidate();
              return refreshAll(false);
            }
          },
        }),
      ),
      store.error && store.loadedAt
        ? h(
            'Row',
            { gap: 6, padding: [6, 9], radius: 8, background: 'warning/10', border: [1, 'warning/30'], alignItems: 'center', fillWidth: true },
            statusDot('warning', 6),
            tx('连接异常：' + store.error, { fontSize: 11, textColor: 'textMuted', grow: 1 }),
            h('Button', { text: '重试', onClick: () => refreshAll(true) }),
          )
        : null,
    ),
    Hairline('border/55'),
    ui.loading && !store.items.length
      ? h(
          'Column',
          { grow: 1, minHeight: 0, fillWidth: true, alignItems: 'center', justify: 'center', gap: 10, padding: 24 },
          h('Spinner', { width: 18, height: 18 }),
          tx('正在连接本地 shipboxd…', { fontSize: 12, textColor: 'textMuted' }),
        )
      : store.items.length === 0
        ? EmptyQueueHint()
        : h(
            'List',
            { key: 'queue-' + nav.bucket, grow: 1, minHeight: 0, fillWidth: true, padding: [6, 8] },
            ...store.items.map((it, idx) => WorkOrderRow(it, idx, store.items.length, nowMs)),
          ),
  );
}
