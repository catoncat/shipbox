import { analyzeBacklogRex, syncInbox } from './actions';
import { fetchDetail, openWorkOrder, refreshAll } from './api';
import { FLYOUT_H, FLYOUT_W, SPLIT_THRESHOLD, WINDOW_H, WINDOW_W } from './constants';
import { ago, describeState, formatDuration } from './formatters';
import { Hairline, INBOX_SVG, h } from './primitives';
import {
  actionableCount,
  cfg,
  nav,
  pendingActionableCount,
  runningCount,
  setSelectedWorkOrderId,
  store,
  triagingCount,
  ui,
} from './state';
import type { BarEnv, TrayMenuItem, TrayViewModel, VNode, WidgetFamily } from './types';
import { ImagePreview } from './views-images';
import { DetailPane } from './views-detail';
import { HeaderBar, ProjectBar, QueuePane } from './views-list';
import { ErrorsView } from './views-errors';
import { ObservationsView } from './views-observations';
import { OverviewView } from './views-overview';
import { PolicyModelPickerOverlay, PolicyView } from './views-settings';

export { NotchView } from './views-notch';

function stepSelection(delta: number): Promise<void> | undefined {
  if (!store.items.length) return;
  const idx = store.items.findIndex(it => it.workOrderId === ui.selectedId);
  const nextIdx = idx < 0 ? 0 : Math.max(0, Math.min(store.items.length - 1, idx + delta));
  const next = store.items[nextIdx];
  if (next && next.workOrderId !== ui.selectedId) return openWorkOrder(next.workOrderId, false);
}

export function PanelView(env: BarEnv | null | undefined): VNode {
  const mode = env?.openMode || '';
  const isFlyout = mode === 'flyout';
  const vw = Number(env?.viewport?.width || 0);
  const isSplit = vw >= SPLIT_THRESHOLD || (vw === 0 && (mode === 'window' || mode === 'dialog' || mode === 'fullscreen'));
  nav.lastIsSplit = isSplit;
  if (isSplit && !ui.selectedId && store.items.length > 0 && nav.view === 'inbox') {
    const firstId = store.items[0]!.workOrderId;
    setSelectedWorkOrderId(firstId);
    if (!store.details.has(firstId)) void fetchDetail(firstId, true);
  }
  const shortcuts: Record<string, () => unknown> = {
    'CmdOrCtrl+R': () => refreshAll(true),
    ...(nav.view === 'inbox'
      ? {
          'CmdOrCtrl+F': () => {
            nav.focusSeq++;
            nav.autoFocus = true;
            $metrix.invalidate();
          },
          ...(isSplit ? { 'CmdOrCtrl+Down': () => stepSelection(1), 'CmdOrCtrl+Up': () => stepSelection(-1) } : {}),
        }
      : {}),
    ...(nav.view !== 'inbox'
      ? {
          Escape: () => {
            nav.view = 'inbox';
            $metrix.invalidate();
          },
        }
      : !isSplit && ui.selectedId
        ? {
            Escape: () => {
              setSelectedWorkOrderId(null);
              $metrix.invalidate();
            },
          }
        : nav.q
          ? {
              Escape: () => {
                nav.q = '';
                $metrix.invalidate();
                return refreshAll(false);
              },
            }
          : {}),
  };

  let body: VNode;
  if (nav.view === 'policy') {
    body = h(
      'Column',
      { grow: 1, minHeight: 0, fillWidth: true },
      HeaderBar(isSplit),
      Hairline('border/60'),
      PolicyView(isSplit),
    );
  } else if (nav.view === 'overview' || nav.view === 'observations' || nav.view === 'errors') {
    const projBar = ProjectBar(isSplit);
    body = h(
      'Column',
      { grow: 1, minHeight: 0, fillWidth: true },
      HeaderBar(isSplit),
      Hairline('border/60'),
      projBar,
      projBar ? Hairline('border/50') : null,
      nav.view === 'observations' ? ObservationsView(isSplit) : nav.view === 'errors' ? ErrorsView(isSplit) : OverviewView(isSplit),
    );
  } else if (isSplit) {
    const projBar = ProjectBar(true);
    body = h(
      'Column',
      { grow: 1, minHeight: 0, fillWidth: true },
      HeaderBar(true),
      Hairline('border/60'),
      projBar,
      projBar ? Hairline('border/50') : null,
      h(
        'Split',
        {
          key: 'main-split',
          size: nav.split,
          grow: 1,
          minHeight: 0,
          fillWidth: true,
          onChange: (dip: unknown) => {
            nav.split = Math.max(280, Math.min(480, Math.round(Number(dip) || 356)));
            $metrix.invalidate();
          },
        },
        QueuePane(true),
        DetailPane(true),
      ),
    );
  } else if (ui.selectedId) {
    body = DetailPane(false);
  } else {
    const projBar = ProjectBar(false);
    body = h(
      'Column',
      { grow: 1, minHeight: 0, fillWidth: true },
      HeaderBar(false),
      Hairline('border/60'),
      projBar,
      projBar ? Hairline('border/50') : null,
      QueuePane(false),
    );
  }

  return h(
    'Column',
    {
      preferredWidth: isFlyout ? FLYOUT_W : WINDOW_W,
      preferredHeight: isFlyout ? FLYOUT_H : WINDOW_H,
      fill: true,
      minHeight: 0,
      safeArea: true,
      background: 'background',
      fontSize: 13,
      textColor: 'text',
      shortcuts,
    },
    body,
    ui.preview && ImagePreview(ui.preview, env?.viewport),
    nav.view === 'policy' && PolicyModelPickerOverlay(),
    ui.toast
      ? h('Toast', {
          key: 'toast-' + ui.toast.seq,
          open: true,
          title: ui.toast.title,
          ...(ui.toast.type ? { type: ui.toast.type } : {}),
          onClose: () => {
            ui.toast = null;
            $metrix.invalidate();
          },
        })
      : null,
  );
}

export function TrayView(): TrayViewModel {
  const act = actionableCount();
  const pending = pendingActionableCount();
  const triaging = triagingCount();
  const inProg = Number(store.counts.inProgress) || 0;
  const queued = Number(store.counts.queued) || 0;
  const running = runningCount();
  let title = '';
  if (store.loadedAt) {
    if (cfg.trayMode === 'count') title = act > 0 ? String(act) : '';
    else if (cfg.trayMode === 'summary') title = [pending && `${pending}待`, running && `${running}修`, queued && `${queued}排`].filter(Boolean).join('·');
    store.lastTrayTitle = title;
  } else {
    title = cfg.trayMode === 'icon' ? '' : store.lastTrayTitle;
  }

  const sseStr = store.error ? '离线' : store.health?.sseConnected ? 'SSE 在线' : '轮询模式';
  const topItems: TrayMenuItem[] = store.actionable.slice(0, 5).map(it => {
    const badge = it.status === 'ready_review' ? describeState(it).short : it.status === 'triaging' ? '分诊' : '待办';
    return {
      label: `[${badge}] ${it.appId ? it.appId + ' · ' : ''}${it.title || it.workOrderId}`,
      onClick: () => openWorkOrder(it.workOrderId, true),
    };
  });
  return {
    icon: 'data:image/svg+xml,' + encodeURIComponent(INBOX_SVG),
    iconTemplate: true,
    title,
    tooltip: `Shipbox 收件箱 · 待决定 ${store.counts.decisions ?? 0} · 核查 ${store.counts.checking ?? 0} · 异常 ${store.counts.technical ?? 0} · 待验收 ${store.counts.readyReview}${triaging > 0 ? ` · 分诊中 ${triaging}` : ''} · 执行中 ${inProg}${queued > 0 ? ` · 排队 ${queued}` : ''} · ${sseStr}`,
    ...(store.error ? { error: store.error } : {}),
    hideDefaultRefresh: true,
    menu: [
      ...topItems,
      ...(topItems.length ? [{ separator: true as const }] : []),
      { label: '一键分析堆积任务 (AGY)', onClick: () => analyzeBacklogRex() },
      { label: '同步云端反馈', onClick: () => syncInbox() },
      { label: '刷新', onClick: () => refreshAll(true) },
    ],
  };
}

export function WidgetView(family: WidgetFamily): VNode {
  const act = actionableCount();
  const triaging = triagingCount();
  const p50 = store.overview?.medianLeadSec !== null && store.overview?.medianLeadSec !== undefined
    ? formatDuration(store.overview.medianLeadSec, true)
    : '';
  const header = h(
    'Row',
    { gap: 6, alignItems: 'center' },
    h('Icon', { svg: INBOX_SVG, size: 14, color: store.error ? 'error' : act > 0 ? 'accent' : 'secondary' }),
    h('Text', { fontWeight: 600, maxLines: 1 }, 'Shipbox'),
  );

  if (!store.loadedAt && store.error) {
    return h(
      'Column',
      { gap: 6 },
      header,
      h('Text', { color: 'error', maxLines: 2, fontSize: 12 }, 'shipboxd 未运行'),
      family === 'small' ? null : h('Text', { color: 'secondary', maxLines: 2, fontSize: 11 }, '运行 shipbox daemon start 启动'),
    );
  }
  const top = store.actionable.slice(0, family === 'small' ? 1 : family === 'medium' ? 2 : 5);
  if (family === 'small') {
    const first = top[0];
    return h(
      'Column',
      { gap: 4 },
      header,
      h('Text', { fontSize: 28, fontWeight: 700, color: act > 0 ? 'warning' : 'success' }, String(act)),
      h('Text', { fontSize: 11, color: 'secondary', maxLines: 1 }, `待决定 ${store.counts.decisions ?? 0} · 核查 ${store.counts.checking ?? 0} · 异常 ${store.counts.technical ?? 0} · 待验收 ${store.counts.readyReview}${triaging > 0 ? ` · 分诊 ${triaging}` : ''}`),
      h('Text', { fontSize: 11, color: first ? 'primary' : 'secondary', maxLines: 1 }, first ? first.title || first.workOrderId : p50 ? `中位结单 ${p50}` : '暂无待办项'),
    );
  }
  return h(
    'Column',
    { gap: 6 },
    h(
      'Row',
      { gap: 6, alignItems: 'center' },
      h('Icon', { svg: INBOX_SVG, size: 14, color: act > 0 ? 'accent' : 'secondary' }),
      h('Text', { fontWeight: 600, maxLines: 1 }, 'Shipbox 收件箱'),
      h('Spacer'),
      p50 ? h('Text', { fontSize: 11, color: 'secondary', maxLines: 1 }, `结单 P50 ${p50}`) : null,
      h('Badge', { text: `${act} 待办`, color: act > 0 ? 'warning' : 'success' }),
    ),
    ...(top.length
      ? top.map(it =>
          h(
            'Column',
            { gap: 1 },
            h(
              'Row',
              { gap: 6, alignItems: 'center' },
              h('Badge', (() => {
                const st = describeState(it);
                const color = st.dot === 'danger' ? 'error' : st.dot === 'warning' ? 'warning' : st.dot === 'accent' ? 'accent' : st.dot === 'success' ? 'success' : 'secondary';
                return {
                  text: it.status === 'ready_review' ? st.short : it.status === 'triaging' ? '分诊' : '待办',
                  color: it.status === 'ready_review' ? color : it.status === 'triaging' ? 'accent' : 'warning',
                };
              })()),
              h('Text', { fontSize: 11, color: 'secondary', maxLines: 1 }, [it.appId, ago(it.updatedAt || it.createdAt)].filter(Boolean).join(' · ')),
            ),
            h('Text', { fontSize: 12, maxLines: 1 }, it.title || it.workOrderId),
          ),
        )
      : [h('Text', { fontSize: 12, color: 'secondary', maxLines: 2 }, store.counts.inProgress > 0 ? `${store.counts.inProgress} 项进行中` : '暂无待办项')]),
  );
}
