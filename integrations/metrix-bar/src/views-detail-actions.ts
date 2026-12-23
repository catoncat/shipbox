import { resolutionLabel } from '../../../packages/daemon/src/resolution';
import { isModelCompatibleWithRunner, isPiModel } from '../../../packages/daemon/src/runner-models';
import {
  analyzeRequirementsRex,
  convertWorkOrderKind,
  deferWorkOrder,
  runWorkOrderAction,
  triggerRequirementDigest,
  triggerRequirementResearch,
  wakeWorkOrder,
} from './actions';
import {
  formatCost,
  hasMergeConflictBlocker,
  hasQuotaSummaryWarning,
  hasSplitPending,
  interruptedRequest,
  isInProgressRequirement,
  isOpenOrder,
  isRequirementOrder,
  isRexClosed,
  isRexOwned,
  providerSummaryFailure,
} from './formatters';
import { h, tx } from './primitives';
import { copyText, focusWorkOrderReply, showToast, ui } from './state';
import type { MenuItemSpec, VNode, WorkOrderFields } from './types';

/** Compact contextual header action cluster: at most 2 visible buttons + 1 native overflow menu. */
export function DetailHeaderActions(
  wo: WorkOrderFields,
  woId: string,
  isSplit: boolean,
  cloudStatus?: string | null,
): VNode {
  const running = wo.status === 'in_progress' || wo.status === 'queued' || wo.status === 'verifying';
  const isClosed = wo.status === 'shipped' || wo.status === 'dropped';
  const splitParent = wo.status === 'coordinating' || Boolean(wo.splitPlan?.appliedKey);
  const isReq = isRequirementOrder(wo);
  const reqInProgress = isInProgressRequirement(wo, cloudStatus);
  const hasAcp = Boolean(wo.acpSessionId && (
    wo.workerRunner === 'agy-acp' || wo.workerRunner === 'pi'
    || (!wo.workerRunner && (!wo.workerModel || isModelCompatibleWithRunner('agy-acp', wo.workerModel) || isPiModel(wo.workerModel)))
  ));
  const rexClosed = isRexClosed(wo);
  const rexLive = isRexOwned(wo);
  const manual = wo.manualControl === true;
  const headlessRunning = running && !rexLive && !manual;
  const hasWorktree = Boolean(wo.worktreePath);
  const splitPending = hasSplitPending(wo);
  const providerWarn = hasQuotaSummaryWarning(wo) || Boolean(providerSummaryFailure(wo));
  const conflictBlocked = hasMergeConflictBlocker(wo);
  const interrupted = Boolean(interruptedRequest(wo));
  const canRealDeploy = hasWorktree && !isClosed && !headlessRunning && !interrupted;
  const showDeployButton = canRealDeploy
    && (wo.status === 'ready_review' || (wo.status === 'in_progress' && manual))
    && !splitPending && !rexClosed;
  const preferDeploy = showDeployButton && wo.status === 'ready_review' && !providerWarn && !conflictBlocked;
  const noWorktreeRetry = !manual && !hasWorktree && !rexLive && wo.status === 'needs_human';
  const preferAcp = !manual && ((providerWarn && !interrupted) || noWorktreeRetry) && !headlessRunning && isOpenOrder(wo);
  const preferRex = !preferDeploy && !preferAcp && (manual || hasAcp || rexLive || (rexClosed && hasWorktree) || wo.status === 'ready_review');
  const enc = encodeURIComponent(woId);

  const doTriage = () =>
    runWorkOrderAction(
      woId,
      'triage',
      `/api/work-orders/${enc}/triage`,
      {},
      res => `重新分诊完成${typeof res.costCny === 'number' ? ' · ' + formatCost(res.costCny) : ''}`,
      60000,
    );
  const doClose = () =>
    runWorkOrderAction(
      woId,
      'status',
      `/api/work-orders/${enc}/status`,
      { status: 'shipped', syncCloudStatus: 'resolved' },
      '已人工结单，未执行部署',
    );
  const doDrop = () =>
    runWorkOrderAction(
      woId,
      'status',
      `/api/work-orders/${enc}/status`,
      { status: 'dropped', syncCloudStatus: 'wontfix' },
      '已忽略并归档',
    );
  const doDeploy = () =>
    runWorkOrderAction(woId, 'deploy', `/api/work-orders/${enc}/ship`, {}, res =>
      res.workOrder?.status === 'shipped' ? resolutionLabel(res.workOrder.resolutionKind) : res.message || '请查看工单状态', 300000);
  const doRex = () =>
    runWorkOrderAction(woId, 'attach-rex', `/api/work-orders/${enc}/attach-rex`, {}, res =>
      res?.outcome === 'woke_existing'
        ? '已切到当前 Rex 会话'
        : res?.outcome === 'resumed_acp'
          ? '已在 Rex 恢复并继续会话'
          : '已在 Rex 打开接管窗口',
    );
  const startDevelopment = (runner: 'ACP' | 'Amp Orb') => {
    const orb = runner === 'Amp Orb';
    const body = { ...(orb ? { runner: 'amp-orb' } : {}), ...(manual ? { handback: true } : {}) };
    return runWorkOrderAction(woId, orb ? 'run-orb' : 'run-acp', `/api/work-orders/${enc}/run-acp`, body, res =>
      res?.started === false ? '该工单已在后台执行中' : orb ? '已派给 Amp Orb' : '已启动后台无头 ACP 修复',
    );
  };
  const requestDevelopment = (runner: 'ACP' | 'Amp Orb') => {
    if (!manual) return startDevelopment(runner);
    if (ui.selectedId !== woId || ui.busy) return;
    ui.pendingHandback = { runner };
    $metrix.invalidate();
  };
  if (!manual) ui.pendingHandback = null;
  const pending = ui.pendingHandback;
  if (pending) {
    const finish = (confirm: boolean) => {
      if (ui.selectedId !== woId || ui.pendingHandback !== pending) return;
      ui.pendingHandback = null;
      if (confirm) return startDevelopment(pending.runner);
      $metrix.invalidate();
    };
    return h(
      'Column',
      { key: 'detail-actions', gap: 4, alignItems: 'center', shrink: 0 },
      tx('请先关闭 Rex 接管窗口', { fontSize: 12, textColor: 'warning' }),
      h('Row', { gap: 6 },
        h('Button', { key: 'handback-cancel', text: '取消', onClick: () => finish(false) }),
        h('PrimaryButton', { key: 'handback-confirm', text: `确认交还 ${pending.runner}`, disabled: Boolean(ui.busy), onClick: () => finish(true) }),
      ),
    );
  }
  const doAcp = () => requestDevelopment('ACP');
  const doOrb = () => requestDevelopment('Amp Orb');
  const doCancel = () =>
    runWorkOrderAction(woId, 'cancel', `/api/work-orders/${enc}/cancel`, {}, res =>
      res?.message || (res?.cancelled ? '已中止后台运行' : '当前无运行中的后台任务'),
    );

  const rexLabel = ui.busy === 'attach-rex'
    ? '打开中…'
    : rexLive
      ? '切到 Rex'
      : hasAcp
        ? '在 Rex 恢复'
        : rexClosed
          ? '重新接管'
          : manual
            ? '在 Rex 打开'
            : 'Rex 接管';
  const acpLabel = ui.busy === 'run-acp' ? '启动中…' : '无头 ACP 修复';
  const orbButton = () =>
    h('Button', { key: 'act-orb', text: ui.busy === 'run-orb' ? '派单中…' : '派给 Orb', disabled: Boolean(ui.busy), onClick: doOrb });
  const runItems: MenuItemSpec[] = [
    { id: 'act-acp', label: manual ? '交还自动开发（ACP）…' : isClosed ? '发起无头返工重跑' : '无头 ACP 修复', disabled: Boolean(ui.busy), onClick: doAcp },
    { id: 'act-orb', label: manual ? '交还自动开发（Amp Orb）…' : isClosed ? '派给 Amp Orb 返工' : '派给 Amp Orb 修复', disabled: Boolean(ui.busy), onClick: doOrb },
  ];
  const visibleButtons: VNode[] = [];
  const overflowItems: MenuItemSpec[] = [];

  const commonTail = (allowToReq = true): MenuItemSpec[] => [
    ...(!manual && !running && !splitParent
      ? [{ id: 'act-research', label: ui.busy === 'research' ? '预研中…' : '只读预研方案', disabled: Boolean(ui.busy), onClick: () => triggerRequirementResearch(woId) }]
      : []),
    ...(allowToReq && !manual && !splitParent
      ? [{ id: 'act-to-req', label: '转入需求池', disabled: Boolean(ui.busy), onClick: () => convertWorkOrderKind(woId, 'requirement') }]
      : []),
    ...(!manual && !running && !splitParent && wo.status !== 'deferred'
      ? [{ id: 'act-defer', label: '标记搁置', disabled: Boolean(ui.busy), onClick: () => deferWorkOrder(woId) }]
      : []),
    ...(!manual && !running ? [{ id: 'act-triage', label: '重新分诊', disabled: Boolean(ui.busy), onClick: doTriage }] : []),
    { id: 'act-ship', label: '人工结单（不部署）', disabled: Boolean(ui.busy), onClick: doClose },
    { separator: true },
    { id: 'act-drop', label: '忽略并归档', danger: true, disabled: Boolean(ui.busy), onClick: doDrop },
  ];

  if (isClosed) {
    overflowItems.push(
      { id: 'act-rex', label: hasAcp ? '在 Rex 恢复会话' : '在 Rex 打开新会话', disabled: Boolean(ui.busy), onClick: doRex },
      ...runItems,
    );
  } else if (wo.status === 'deferred') {
    visibleButtons.push(
      h('Button', {
        key: 'act-research',
        text: ui.busy === 'research' ? '预研中…' : '预研方案',
        disabled: Boolean(ui.busy),
        onClick: () => triggerRequirementResearch(woId),
      }),
      h('PrimaryButton', {
        key: 'act-wake',
        text: ui.busy === 'status' ? '唤醒中…' : '唤醒',
        disabled: Boolean(ui.busy),
        onClick: () => wakeWorkOrder(woId, isReq),
      }),
    );
    overflowItems.push(
      { id: 'act-promote-dev', label: '转为开发（自动派单）', disabled: Boolean(ui.busy), onClick: () => convertWorkOrderKind(woId, 'feedback', true) },
      { id: 'act-ship', label: '人工结单（不部署）', disabled: Boolean(ui.busy), onClick: doClose },
      { separator: true },
      { id: 'act-drop', label: '忽略并归档', danger: true, disabled: Boolean(ui.busy), onClick: doDrop },
    );
  } else if (headlessRunning) {
    visibleButtons.push(
      h(
        'ButtonBase',
        {
          key: 'act-cancel',
          label: ui.busy === 'cancel' ? '中止中…' : '中止运行',
          tooltip: '中止当前后台 ACP Worker 运行',
          height: 28,
          padding: [0, 10],
          radius: 7,
          alignItems: 'center',
          justify: 'center',
          shrink: 0,
          background: 'danger/10',
          border: [1, 'danger/35'],
          textColor: 'danger',
          ...(ui.busy
            ? { disabled: true, opacity: 0.4 }
            : {
                cursor: 'pointer',
                hover: { background: 'danger/18', textColor: 'danger' },
                pressed: { background: 'danger/22', textColor: 'danger' },
                onClick: doCancel,
              }),
        },
        tx(ui.busy === 'cancel' ? '中止中…' : '中止运行', { fontSize: 12, fontWeight: 500, textColor: 'danger' }),
      ),
    );
    if (isSplit) visibleButtons.push(h('Button', { key: 'act-rex', text: '转交 Rex', disabled: Boolean(ui.busy), onClick: doRex }));
    else overflowItems.push({ id: 'act-rex', label: '无缝转交 Rex 接管', disabled: Boolean(ui.busy), onClick: doRex });
    overflowItems.push(...commonTail(false));
  } else if (isReq) {
    const openResolveReply = () => {
      if (focusWorkOrderReply(woId, 'resolved')) showToast('发送回复后将自动结单');
    };
    const reqTail: MenuItemSpec[] = [
      ...(!manual && !rexLive && wo.status === 'collected' && wo.canCheck ? [{
        id: 'act-check-requirement', label: '核查并答复', disabled: Boolean(ui.busy),
        onClick: () => runWorkOrderAction(woId, 'triage', `/api/work-orders/${enc}/triage`,
          { check: true }, '已核查，请查看处理进度', 180000),
      }] : []),
      { id: 'act-research', label: ui.busy === 'research' ? '预研中…' : '只读预研方案', disabled: Boolean(ui.busy), onClick: () => triggerRequirementResearch(woId) },
      { id: 'act-digest', label: '重新整理摘要', disabled: Boolean(ui.busy), onClick: () => triggerRequirementDigest(woId) },
      { id: 'act-defer', label: '标记搁置', disabled: Boolean(ui.busy), onClick: () => deferWorkOrder(woId) },
      { id: 'act-to-feedback', label: '仅转为工单（不派单）', disabled: Boolean(ui.busy), onClick: () => convertWorkOrderKind(woId, 'feedback', false) },
      {
        id: 'act-ship',
        label: '人工结单（不发回复）',
        disabled: Boolean(ui.busy),
        onClick: doClose,
      },
      { separator: true },
      {
        id: 'act-drop',
        label: '暂缓 / 不采纳',
        danger: true,
        disabled: Boolean(ui.busy),
        onClick: () =>
          runWorkOrderAction(woId, 'status', `/api/work-orders/${enc}/status`, { status: 'dropped', syncCloudStatus: 'wontfix' }, '已暂缓并归档'),
      },
    ];
    const reqRexText = ui.busy === 'req-rex-item'
      ? (rexLive ? '切换中…' : '打开中…')
      : (rexLive ? '切到 Rex' : '在 Rex 跟进');
    const openReqRex = (forceNew = false) =>
      analyzeRequirementsRex({ appId: wo.appId, workOrderId: woId, ...(forceNew ? { forceNew: true } : {}) });
    if (rexLive && reqInProgress) {
      visibleButtons.push(
        h('Button', { key: 'act-req-rex', text: reqRexText, disabled: Boolean(ui.busy), onClick: () => openReqRex() }),
        h('PrimaryButton', { key: 'act-req-resolve-reply', text: '回复并结单', disabled: Boolean(ui.busy), onClick: openResolveReply }),
      );
      overflowItems.push(
        { id: 'act-promote-dev', label: '转为开发（自动派单）', disabled: Boolean(ui.busy), onClick: () => convertWorkOrderKind(woId, 'feedback', true) },
        ...reqTail,
      );
    } else if (rexLive) {
      visibleButtons.push(
        h('Button', { key: 'act-req-resolve-reply', text: '回复并结单', disabled: Boolean(ui.busy), onClick: openResolveReply }),
        h('PrimaryButton', { key: 'act-req-rex', text: reqRexText, disabled: Boolean(ui.busy), onClick: () => openReqRex() }),
      );
      overflowItems.push(
        { id: 'act-promote-dev', label: '转为开发（自动派单）', disabled: Boolean(ui.busy), onClick: () => convertWorkOrderKind(woId, 'feedback', true) },
        ...reqTail,
      );
    } else if (reqInProgress) {
      visibleButtons.push(
        h('PrimaryButton', { key: 'act-req-resolve-reply', text: '回复并结单', disabled: Boolean(ui.busy), onClick: openResolveReply }),
      );
      overflowItems.push(
        { id: 'act-req-rex', label: '在 Rex 新开跟进', disabled: Boolean(ui.busy), onClick: () => openReqRex(true) },
        { id: 'act-promote-dev', label: '转为开发（自动派单）', disabled: Boolean(ui.busy), onClick: () => convertWorkOrderKind(woId, 'feedback', true) },
        ...reqTail,
      );
    } else {
      visibleButtons.push(
        h('Button', {
          key: 'act-promote-dev',
          text: ui.busy === 'kind' ? '转换中…' : '转为开发',
          disabled: Boolean(ui.busy),
          onClick: () => convertWorkOrderKind(woId, 'feedback', true),
        }),
        h('PrimaryButton', { key: 'act-req-rex', text: reqRexText, disabled: Boolean(ui.busy), onClick: () => openReqRex() }),
      );
      overflowItems.push(
        { id: 'act-req-resolve-reply', label: '回复并结单', disabled: Boolean(ui.busy), onClick: openResolveReply },
        ...reqTail,
      );
    }
  } else if (wo.status === 'coordinating') {
    visibleButtons.push(h('PrimaryButton', { key: 'act-rex', text: rexLabel, disabled: Boolean(ui.busy), onClick: doRex }));
    overflowItems.push(...commonTail());
  } else if (preferDeploy) {
    if (isSplit) visibleButtons.push(h('Button', { key: 'act-rex', text: rexLabel, disabled: Boolean(ui.busy), onClick: doRex }));
    else overflowItems.push({ id: 'act-rex', label: rexLabel, disabled: Boolean(ui.busy), onClick: doRex });
    visibleButtons.push(
      h('PrimaryButton', {
        key: 'act-deploy',
        text: ui.busy === 'deploy' ? '部署中…' : '合入并部署',
        disabled: Boolean(ui.busy),
        onClick: doDeploy,
      }),
    );
    if (manual) overflowItems.push(...runItems);
    overflowItems.push(...commonTail());
  } else if (preferAcp) {
    if (showDeployButton) {
      visibleButtons.push(
        h('Button', {
          key: 'act-deploy',
          text: ui.busy === 'deploy' ? '部署中…' : '合入并部署',
          disabled: Boolean(ui.busy),
          onClick: doDeploy,
        }),
      );
    } else if (canRealDeploy) {
      overflowItems.push({ id: 'act-deploy', label: '合入并部署', disabled: Boolean(ui.busy), onClick: doDeploy });
    }
    visibleButtons.push(orbButton(), h('PrimaryButton', { key: 'act-acp', text: acpLabel, disabled: Boolean(ui.busy), onClick: doAcp }));
    overflowItems.push({ id: 'act-rex', label: rexLabel, disabled: Boolean(ui.busy), onClick: doRex }, ...commonTail());
  } else if (wo.status === 'needs_info') {
    visibleButtons.push(
      h('PrimaryButton', {
        key: 'act-reply-jump',
        text: '回复用户',
        onClick: () => {
          if (focusWorkOrderReply(woId)) $metrix.invalidate();
        },
      }),
    );
    overflowItems.push(
      ...runItems,
      { id: 'act-rex', label: rexLabel, disabled: Boolean(ui.busy), onClick: doRex },
      ...commonTail(),
    );
  } else if (preferRex) {
    if (showDeployButton && isSplit) {
      visibleButtons.push(
        h('Button', {
          key: 'act-deploy',
          text: ui.busy === 'deploy' ? '部署中…' : '合入并部署',
          disabled: Boolean(ui.busy),
          onClick: doDeploy,
        }),
      );
    } else if (canRealDeploy) {
      overflowItems.push({ id: 'act-deploy', label: '合入并部署', disabled: Boolean(ui.busy), onClick: doDeploy });
    } else if (!manual && (interrupted || wo.status === 'needs_human')) {
      visibleButtons.push(h('Button', { key: 'act-acp', text: acpLabel, disabled: Boolean(ui.busy), onClick: doAcp }));
    }
    visibleButtons.push(h('PrimaryButton', { key: 'act-rex', text: rexLabel, disabled: Boolean(ui.busy), onClick: doRex }));
    const extraRunItems = visibleButtons.some(b => b.key === 'act-acp') ? runItems.filter(i => i.id !== 'act-acp') : runItems;
    overflowItems.push(...extraRunItems, ...commonTail());
  } else {
    if (isSplit) visibleButtons.push(h('Button', { key: 'act-rex', text: rexLabel, disabled: Boolean(ui.busy), onClick: doRex }));
    else overflowItems.push({ id: 'act-rex', label: rexLabel, disabled: Boolean(ui.busy), onClick: doRex });
    visibleButtons.push(orbButton(), h('PrimaryButton', { key: 'act-acp', text: acpLabel, disabled: Boolean(ui.busy), onClick: doAcp }));
    overflowItems.push(
      ...(canRealDeploy ? [{ id: 'act-deploy', label: '合入并部署', disabled: Boolean(ui.busy), onClick: doDeploy }] : []),
      ...commonTail(),
    );
  }

  overflowItems.push(
    { separator: true },
    { id: 'copy-wo', label: '复制工单 ID', onClick: () => copyText(woId, '已复制工单 ID') },
    ...(wo.acpSessionId
      ? [{ id: 'copy-acp', label: '复制 ACP 会话 ID', onClick: () => copyText(wo.acpSessionId, '已复制 ACP Session ID') }]
      : []),
    ...(wo.worktreePath
      ? [{ id: 'copy-wt', label: '复制 worktree 路径', onClick: () => copyText(wo.worktreePath, '已复制 worktree 路径') }]
      : []),
  );

  return h(
    'Row',
    { key: 'detail-actions', gap: 6, alignItems: 'center', shrink: 0 },
    ...visibleButtons,
    h('PopoverMenuButton', {
      key: 'act-more',
      label: manual && !isReq ? '交还 / 更多' : '更多',
      tooltip: manual && !isReq ? '交还自动开发前，请先关闭 Rex 接管窗口' : '更多工单操作',
      menu: overflowItems,
      height: 28,
      padding: [0, 10],
      radius: 7,
      background: 'surfaceHover',
      border: [1, 'border/65'],
      fontSize: 12,
      fontWeight: 500,
      textColor: 'text',
      shrink: 0,
    }),
  );
}
