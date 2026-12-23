import { openBucket, openWorkOrder } from './api';
import { REQUIREMENT_PRIORITY_META, RUNNING_STATUSES } from './constants';
import { ago, describeState, formatAccountSlot, formatLiveProgress, isInProgressRequirement, isRexOwned, truncateOneLine } from './formatters';
import { Hairline, h, icon, statusDot, tx } from './primitives';
import {
  collectedCount,
  getNotchActiveItems,
  getNotchRequirementItems,
  pendingActionableCount,
  store,
  triagingCount,
  ui,
} from './state';
import type { NotchViewModel, VNode, WorkOrderSummary } from './types';
import { formatRequirementRowMeta } from './views-requirement-card';

type NotchRowKind = 'active' | 'pending' | 'requirement';

const capNotchUnit = (n: number, unit: string): string => (n > 99 ? '99+' : `${n}${unit}`);

function requirementDotColor(priority: string | null | undefined): string {
  if (priority === 'high') return 'warning';
  if (priority === 'low') return 'textMuted';
  return 'accent';
}

function NotchRow(it: WorkOrderSummary, rowKind: NotchRowKind): VNode {
  const st = describeState(it);
  const isActiveRow = rowKind === 'active';
  const isReqRow = rowKind === 'requirement';
  const reqRexLive = isReqRow && isRexOwned(it);
  const lp = isActiveRow ? formatLiveProgress(it) : null;
  const isRunning = isActiveRow && (lp?.isSpinning ?? Boolean(it.status && RUNNING_STATUSES.has(it.status)));
  const timeText = lp && lp.elapsed ? lp.elapsed : ago(it.updatedAt || it.createdAt);
  const topicText = isReqRow ? String(it.topic || '').trim() : '';
  const titleText = topicText || it.title || it.workOrderId;
  const prioMeta = isReqRow && it.priority ? REQUIREMENT_PRIORITY_META[it.priority] : undefined;
  const metaParts = isActiveRow
    ? lp
      ? [
          lp.phaseLabel,
          lp.slot || formatAccountSlot(it),
          it.appId,
          lp.activity ? truncateOneLine(lp.activity, 32) : it.cloudProgressNote ? truncateOneLine(it.cloudProgressNote, 36) : it.route,
        ]
      : [st.short, it.appId, formatAccountSlot(it), it.cloudProgressNote ? truncateOneLine(it.cloudProgressNote, 36) : it.route]
    : isReqRow
      ? [
          prioMeta ? `${prioMeta.short}优` : st.short,
          reqRexLive ? 'Rex 跟进中' : isInProgressRequirement(it) ? '推进中' : '',
          it.needsDigest ? '待整理' : '',
          formatRequirementRowMeta(it, true),
        ]
      : [st.short, it.appId, it.route];
  const sub = metaParts.filter(Boolean).join(' · ');
  const targetBucket = isReqRow
    ? 'requirements'
    : it.status === 'queued' || it.status === 'in_progress' || it.status === 'coordinating' || it.status === 'verifying'
      ? 'active'
      : 'actionable';
  const indicator = h(
    'Box',
    { width: 12, height: 12, alignItems: 'center', justify: 'center', shrink: 0 },
    isRunning
      ? h('Spinner', { width: 11, height: 11 })
      : statusDot(isReqRow ? (reqRexLive ? 'success' : requirementDotColor(it.priority)) : it.status === 'queued' ? 'textMuted' : st.dot, 6),
  );
  return h(
    'ButtonBase',
    {
      key: 'nt-' + it.workOrderId,
      label: titleText,
      fillWidth: true,
      margin: [0, -8],
      padding: [4, 8],
      radius: 6,
      cursor: 'pointer',
      hover: { background: 'surfaceHover' },
      pressed: { background: 'surfacePressed' },
      onClick: () => openWorkOrder(it.workOrderId, true, targetBucket),
    },
    h(
      'Row',
      { gap: 7, alignItems: 'center', fillWidth: true },
      indicator,
      h(
        'Column',
        { gap: 1, grow: 1, minWidth: 0 },
        h(
          'Row',
          { gap: 6, alignItems: 'center', fillWidth: true },
          tx(titleText, { fontSize: 12, fontWeight: 500, textColor: 'text', grow: 1 }),
          timeText ? tx(timeText, { fontSize: 10.5, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 }) : null,
        ),
        sub ? tx(sub, { fontSize: 10.5, textColor: 'textMuted', maxLines: 1 }) : null,
      ),
    ),
  );
}

export function NotchView(): NotchViewModel {
  const now = Date.now();
  const pending = pendingActionableCount();
  const activeItems = getNotchActiveItems();
  const pendingItems = store.actionable.filter(it => it && it.status !== 'triaging');
  const reqItems = getNotchRequirementItems();
  const triaging = Math.max(triagingCount(), activeItems.filter(it => it.status === 'triaging').length);
  const inProg = Number(store.counts.inProgress) || 0;
  const queued = Number(store.counts.queued) || 0;
  const running = inProg + triaging;
  const activeTotal = running + queued;
  const reqTotal = Math.max(collectedCount(), reqItems.length);

  const color = store.error ? 'danger' : pending > 0 ? 'warning' : activeTotal > 0 || reqTotal > 0 ? 'accent' : 'success';
  let trailingText = '';
  let trailingColor = 'text';
  if (store.error && !store.loadedAt) {
    trailingText = '!';
    trailingColor = 'danger';
  } else if (running > 0) {
    trailingText = capNotchUnit(running, '修');
    trailingColor = 'accent';
  } else if (pending > 0) {
    trailingText = capNotchUnit(pending, '待');
    trailingColor = 'warning';
  } else if (queued > 0) {
    trailingText = capNotchUnit(queued, '排');
    trailingColor = 'text';
  } else if (reqTotal > 0) {
    trailingText = capNotchUnit(reqTotal, '需');
    trailingColor = 'accent';
  }

  const notchState = typeof $metrix.outputs === 'function' ? $metrix.outputs().notch : undefined;
  const activeActivity =
    ui.activity && ui.activity.expiresAt > now
      ? ui.activity
      : ui.runningActivity && ui.runningActivity.expiresAt > now
        ? ui.runningActivity
        : undefined;

  let expanded: VNode | undefined;
  if (notchState === 'expanded') {
    const headerSummary =
      [
        running > 0 ? `${running} 进行中` : '',
        queued > 0 ? `${queued} 排队` : '',
        pending > 0 ? `${pending} 待办` : '',
        reqTotal > 0 ? `${reqTotal} 需求` : '',
      ]
        .filter(Boolean)
        .join(' · ') || (store.error ? '离线' : '空闲');
    const sectionCount = (activeItems.length > 0 ? 1 : 0) + (pendingItems.length > 0 ? 1 : 0) + (reqItems.length > 0 ? 1 : 0);
    const showSectionHeaders = sectionCount > 1;
    const shownActive = activeItems.slice(0, sectionCount === 1 ? 5 : sectionCount === 2 ? 4 : 2);
    const shownPending = pendingItems.slice(0, sectionCount === 1 ? 3 : 2);
    const shownReq = reqItems.slice(0, sectionCount === 1 ? 5 : 2);
    const displayActiveTotal = Math.max(activeTotal, activeItems.length);
    const displayPendingTotal = Math.max(pending, pendingItems.length);
    const displayReqTotal = Math.max(reqTotal, reqItems.length);
    const hiddenActive = Math.max(0, displayActiveTotal - shownActive.length);
    const hiddenPending = Math.max(0, displayPendingTotal - shownPending.length);
    const hiddenReq = Math.max(0, displayReqTotal - shownReq.length);
    const sections: VNode[] = [];
    let renderedGroups = 0;

    if (store.error && store.loadedAt) {
      sections.push(
        h(
          'Row',
          { key: 'nt-stale', gap: 6, padding: [3, 6], radius: 5, background: 'surfaceHover', alignItems: 'center', fillWidth: true },
          statusDot('warning', 5),
          tx('连接异常，显示最近状态', { fontSize: 10.5, textColor: 'textMuted', grow: 1 }),
        ),
      );
    }
    if (shownActive.length) {
      if (showSectionHeaders) {
        sections.push(
          h('Box', { key: 'nt-hd-active', padding: [2, 0, 0, 0] }, tx(`进行中 (${displayActiveTotal})`, { fontSize: 10.5, fontWeight: 600, textColor: 'textMuted' })),
        );
      }
      sections.push(h('Column', { key: 'nt-list-active', gap: 2, fillWidth: true }, ...shownActive.map(it => NotchRow(it, 'active'))));
      if (hiddenActive > 0) {
        sections.push(
          h(
            'ButtonBase',
            {
              key: 'nt-more-active',
              label: `查看其余 ${hiddenActive} 项进行中`,
              fillWidth: true,
              margin: [0, -8],
              padding: [3, 8],
              radius: 5,
              cursor: 'pointer',
              hover: { background: 'surfaceHover' },
              onClick: () => openBucket('active'),
            },
            tx(`还有 ${hiddenActive} 项进行中 · 打开查看`, { fontSize: 11, textColor: 'textMuted' }),
          ),
        );
      }
      renderedGroups++;
    }
    if (shownPending.length) {
      if (renderedGroups > 0) sections.push(Hairline('border/50'));
      if (showSectionHeaders) {
        sections.push(
          h('Box', { key: 'nt-hd-act', padding: [2, 0, 0, 0] }, tx(`待办 (${displayPendingTotal})`, { fontSize: 10.5, fontWeight: 600, textColor: 'textMuted' })),
        );
      }
      sections.push(h('Column', { key: 'nt-list-act', gap: 2, fillWidth: true }, ...shownPending.map(it => NotchRow(it, 'pending'))));
      if (hiddenPending > 0) {
        sections.push(
          h(
            'ButtonBase',
            {
              key: 'nt-more-act',
              label: `查看其余 ${hiddenPending} 项待办`,
              fillWidth: true,
              margin: [0, -8],
              padding: [3, 8],
              radius: 5,
              cursor: 'pointer',
              hover: { background: 'surfaceHover' },
              onClick: () => openBucket('actionable'),
            },
            tx(`还有 ${hiddenPending} 项待办 · 打开查看`, { fontSize: 11, textColor: 'textMuted' }),
          ),
        );
      }
      renderedGroups++;
    }
    if (shownReq.length) {
      if (renderedGroups > 0) sections.push(Hairline('border/50'));
      if (showSectionHeaders) {
        sections.push(
          h('Box', { key: 'nt-hd-req', padding: [2, 0, 0, 0] }, tx(`未完成需求 (${displayReqTotal})`, { fontSize: 10.5, fontWeight: 600, textColor: 'textMuted' })),
        );
      }
      sections.push(h('Column', { key: 'nt-list-req', gap: 2, fillWidth: true }, ...shownReq.map(it => NotchRow(it, 'requirement'))));
      if (hiddenReq > 0) {
        sections.push(
          h(
            'ButtonBase',
            {
              key: 'nt-more-req',
              label: `查看其余 ${hiddenReq} 项需求`,
              fillWidth: true,
              margin: [0, -8],
              padding: [3, 8],
              radius: 5,
              cursor: 'pointer',
              hover: { background: 'surfaceHover' },
              onClick: () => openBucket('requirements'),
            },
            tx(`还有 ${hiddenReq} 项需求 · 打开查看`, { fontSize: 11, textColor: 'textMuted' }),
          ),
        );
      }
      renderedGroups++;
    }
    if (renderedGroups === 0) {
      const emptyText = store.error
        ? '本地 shipboxd 未运行'
        : activeTotal > 0
          ? '正在同步进行中工单…'
          : reqTotal > 0
            ? '正在同步未完成需求…'
            : '当前无进行中工单或未完成需求';
      sections.push(h('Box', { key: 'nt-empty', padding: [2, 0] }, tx(emptyText, { fontSize: 12, textColor: 'textMuted' })));
    }
    expanded = h(
      'Column',
      { gap: 5, fillWidth: true },
      h(
        'Row',
        { gap: 6, alignItems: 'center', fillWidth: true },
        icon('inbox', 13.5, color === 'success' ? 'textMuted' : color),
        tx(headerSummary, { fontSize: 12, fontWeight: 600, textColor: 'text', fontFeatures: 'tnum', grow: 1 }),
      ),
      ...sections,
    );
  }
  return {
    compact: {
      leading: icon('inbox', 15, color),
      trailing: trailingText ? tx(trailingText, { fontSize: 12, fontWeight: 600, textColor: trailingColor, fontFeatures: 'tnum' }) : null,
    },
    minimal: icon('inbox', 14, color),
    expanded,
    activity: activeActivity,
  };
}
