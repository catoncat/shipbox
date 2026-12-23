import { isModelCompatibleWithRunner, isPiModel, resolutionLabel } from '@shipbox/daemon/client';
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
  can,
  formatCost,
  hasSplitPending,
  isInProgressRequirement,
  isRequirementOrder,
  isRexClosed,
  isRexOwned,
  offer,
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
  const isClosed = wo.status === 'shipped' || wo.status === 'dropped';
  const isReq = isRequirementOrder(wo);
  const reqInProgress = isInProgressRequirement(wo, cloudStatus);
  const hasAcp = Boolean(wo.acpSessionId && (
    wo.workerRunner === 'agy-acp' || wo.workerRunner === 'pi'
    || (!wo.workerRunner && (!wo.workerModel || isModelCompatibleWithRunner('agy-acp', wo.workerModel) || isPiModel(wo.workerModel)))
  ));
  const rexClosed = isRexClosed(wo);
  const rexLive = isRexOwned(wo);
  const manual = wo.manualControl === true;
  const headlessRunning = can(wo, 'cancel');
  const hasWorktree = Boolean(wo.worktreePath);
  const issue = wo.issue?.code;
  const interrupted = issue === 'interrupted';
  const modelIssue = issue === 'quota' || issue === 'provider';
  const canDeploy = can(wo, 'ship') && !interrupted;
  const canRun = can(wo, manual ? 'handback' : 'run');
  const showDeployButton = canDeploy
    && (wo.status === 'ready_review' || (wo.status === 'in_progress' && manual))
    && !hasSplitPending(wo) && !rexClosed;
  const preferDeploy = showDeployButton && wo.status === 'ready_review' && !modelIssue && issue !== 'merge_conflict';
  const noWorktreeRetry = !hasWorktree && !rexLive && wo.status === 'needs_human';
  const preferAcp = !manual && canRun && (modelIssue || noWorktreeRetry);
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
  const doDrop = (dropped = '已忽略并归档') =>
    runWorkOrderAction(
      woId,
      'status',
      `/api/work-orders/${enc}/status`,
      { status: 'dropped', syncCloudStatus: 'wontfix' },
      dropped,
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
  const acpButton = (type: 'Button' | 'PrimaryButton') =>
    h(type, { key: 'act-acp', text: acpLabel, disabled: Boolean(ui.busy), onClick: doAcp });
  const rexButton = (type: 'Button' | 'PrimaryButton') =>
    offer(wo, 'takeover', h(type, { key: 'act-rex', text: rexLabel, disabled: Boolean(ui.busy), onClick: doRex }));
  const rexItem = (label = rexLabel) =>
    offer(wo, 'takeover', { id: 'act-rex', label, disabled: Boolean(ui.busy), onClick: doRex });
  const deployButton = (type: 'Button' | 'PrimaryButton') =>
    h(type, { key: 'act-deploy', text: ui.busy === 'deploy' ? '部署中…' : '合入并部署', disabled: Boolean(ui.busy), onClick: doDeploy });
  const deployItem: MenuItemSpec = { id: 'act-deploy', label: '合入并部署', disabled: Boolean(ui.busy), onClick: doDeploy };
  const runItems: MenuItemSpec[] = canRun ? [
    { id: 'act-acp', label: manual ? '交还自动开发（ACP）…' : isClosed ? '发起无头返工重跑' : '无头 ACP 修复', disabled: Boolean(ui.busy), onClick: doAcp },
    { id: 'act-orb', label: manual ? '交还自动开发（Amp Orb）…' : isClosed ? '派给 Amp Orb 返工' : '派给 Amp Orb 修复', disabled: Boolean(ui.busy), onClick: doOrb },
  ] : [];
  const promoteItem = offer(wo, 'develop', {
    id: 'act-promote-dev', label: '转为开发（自动派单）', disabled: Boolean(ui.busy), onClick: () => convertWorkOrderKind(woId, 'feedback', true),
  });
  const visibleButtons: VNode[] = [];
  const overflowItems: MenuItemSpec[] = [];

  const closeItems = (closeLabel: string, dropLabel: string, dropped?: string): MenuItemSpec[] => [
    ...offer(wo, 'close', { id: 'act-ship', label: closeLabel, disabled: Boolean(ui.busy), onClick: doClose }),
    { separator: true },
    ...offer(wo, 'drop', { id: 'act-drop', label: dropLabel, danger: true, disabled: Boolean(ui.busy), onClick: () => doDrop(dropped) }),
  ];
  const researchItem = offer(wo, 'research', {
    id: 'act-research', label: ui.busy === 'research' ? '预研中…' : '只读预研方案', disabled: Boolean(ui.busy), onClick: () => triggerRequirementResearch(woId),
  });
  const deferItem = offer(wo, 'defer', { id: 'act-defer', label: '标记搁置', disabled: Boolean(ui.busy), onClick: () => deferWorkOrder(woId) });
  const commonTail = (): MenuItemSpec[] => [
    ...(manual ? [] : researchItem),
    ...offer(wo, 'to_requirement', { id: 'act-to-req', label: '转入需求池', disabled: Boolean(ui.busy), onClick: () => convertWorkOrderKind(woId, 'requirement') }),
    ...(manual ? [] : deferItem),
    ...offer(wo, 'triage', { id: 'act-triage', label: '重新分诊', disabled: Boolean(ui.busy), onClick: doTriage }),
    ...closeItems('人工结单（不部署）', '忽略并归档'),
  ];

  if (isClosed) {
    overflowItems.push(
      ...rexItem(hasAcp ? '在 Rex 恢复会话' : '在 Rex 打开新会话'),
      ...runItems,
    );
  } else if (wo.status === 'deferred') {
    visibleButtons.push(
      ...offer(wo, 'research', h('Button', {
        key: 'act-research',
        text: ui.busy === 'research' ? '预研中…' : '预研方案',
        disabled: Boolean(ui.busy),
        onClick: () => triggerRequirementResearch(woId),
      })),
      ...offer(wo, 'wake', h('PrimaryButton', {
        key: 'act-wake',
        text: ui.busy === 'status' ? '唤醒中…' : '唤醒',
        disabled: Boolean(ui.busy),
        onClick: () => wakeWorkOrder(woId, isReq),
      })),
    );
    overflowItems.push(...promoteItem, ...closeItems('人工结单（不部署）', '忽略并归档'));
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
    if (isSplit) visibleButtons.push(...offer(wo, 'takeover', h('Button', { key: 'act-rex', text: '转交 Rex', disabled: Boolean(ui.busy), onClick: doRex })));
    else overflowItems.push(...rexItem('无缝转交 Rex 接管'));
    overflowItems.push(...commonTail());
  } else if (isReq) {
    const openResolveReply = () => {
      if (focusWorkOrderReply(woId, 'resolved')) showToast('发送回复后将自动结单');
    };
    const reqTail: MenuItemSpec[] = [
      ...offer(wo, 'check', {
        id: 'act-check-requirement', label: '核查并答复', disabled: Boolean(ui.busy),
        onClick: () => runWorkOrderAction(woId, 'triage', `/api/work-orders/${enc}/triage`,
          { check: true }, '已核查，请查看处理进度', 180000),
      }),
      ...researchItem,
      ...offer(wo, 'digest', { id: 'act-digest', label: '重新整理摘要', disabled: Boolean(ui.busy), onClick: () => triggerRequirementDigest(woId) }),
      ...deferItem,
      ...offer(wo, 'to_feedback', { id: 'act-to-feedback', label: '仅转为工单（不派单）', disabled: Boolean(ui.busy), onClick: () => convertWorkOrderKind(woId, 'feedback', false) }),
      ...closeItems('人工结单（不发回复）', '暂缓 / 不采纳', '已暂缓并归档'),
    ];
    const reqRexText = ui.busy === 'req-rex-item'
      ? (rexLive ? '切换中…' : '打开中…')
      : (rexLive ? '切到 Rex' : '在 Rex 跟进');
    const openReqRex = (forceNew = false) =>
      analyzeRequirementsRex({ appId: wo.appId, workOrderId: woId, ...(forceNew ? { forceNew: true } : {}) });
    const resolveButton = (type: 'Button' | 'PrimaryButton') =>
      offer(wo, 'reply', h(type, { key: 'act-req-resolve-reply', text: '回复并结单', disabled: Boolean(ui.busy), onClick: openResolveReply }));
    const reqRexButton = (type: 'Button' | 'PrimaryButton') =>
      offer(wo, 'follow_up', h(type, { key: 'act-req-rex', text: reqRexText, disabled: Boolean(ui.busy), onClick: () => openReqRex() }));
    if (rexLive) {
      visibleButtons.push(...(reqInProgress
        ? [...reqRexButton('Button'), ...resolveButton('PrimaryButton')]
        : [...resolveButton('Button'), ...reqRexButton('PrimaryButton')]));
      overflowItems.push(...promoteItem, ...reqTail);
    } else if (reqInProgress) {
      visibleButtons.push(...resolveButton('PrimaryButton'));
      overflowItems.push(
        ...offer(wo, 'follow_up', { id: 'act-req-rex', label: '在 Rex 新开跟进', disabled: Boolean(ui.busy), onClick: () => openReqRex(true) }),
        ...promoteItem,
        ...reqTail,
      );
    } else {
      visibleButtons.push(
        ...offer(wo, 'develop', h('Button', {
          key: 'act-promote-dev',
          text: ui.busy === 'kind' ? '转换中…' : '转为开发',
          disabled: Boolean(ui.busy),
          onClick: () => convertWorkOrderKind(woId, 'feedback', true),
        })),
        ...reqRexButton('PrimaryButton'),
      );
      overflowItems.push(
        ...offer(wo, 'reply', { id: 'act-req-resolve-reply', label: '回复并结单', disabled: Boolean(ui.busy), onClick: openResolveReply }),
        ...reqTail,
      );
    }
  } else if (wo.status === 'coordinating') {
    overflowItems.push(...commonTail());
  } else if (preferDeploy) {
    if (isSplit) visibleButtons.push(...rexButton('Button'));
    else overflowItems.push(...rexItem());
    visibleButtons.push(deployButton('PrimaryButton'));
    if (manual) overflowItems.push(...runItems);
    overflowItems.push(...commonTail());
  } else if (preferAcp) {
    if (showDeployButton) visibleButtons.push(deployButton('Button'));
    else if (canDeploy) overflowItems.push(deployItem);
    visibleButtons.push(orbButton(), acpButton('PrimaryButton'));
    overflowItems.push(...rexItem(), ...commonTail());
  } else if (wo.status === 'needs_info') {
    visibleButtons.push(...offer(wo, 'reply', h('PrimaryButton', {
      key: 'act-reply-jump',
      text: '回复用户',
      onClick: () => {
        if (focusWorkOrderReply(woId)) $metrix.invalidate();
      },
    })));
    overflowItems.push(...runItems, ...rexItem(), ...commonTail());
  } else if (preferRex) {
    const showAcp = !canDeploy && canRun && !manual && (interrupted || wo.status === 'needs_human');
    if (showDeployButton && isSplit) visibleButtons.push(deployButton('Button'));
    else if (canDeploy) overflowItems.push(deployItem);
    else if (showAcp) visibleButtons.push(acpButton('Button'));
    visibleButtons.push(...rexButton('PrimaryButton'));
    overflowItems.push(...(showAcp ? runItems.filter(i => i.id !== 'act-acp') : runItems), ...commonTail());
  } else {
    if (isSplit) visibleButtons.push(...rexButton('Button'));
    else overflowItems.push(...rexItem());
    if (canRun) visibleButtons.push(orbButton(), acpButton('PrimaryButton'));
    overflowItems.push(...(canDeploy ? [deployItem] : []), ...commonTail());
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
