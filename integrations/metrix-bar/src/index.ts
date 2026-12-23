import { clearSearchTimer, openWorkOrder, refreshAll, showHome } from './api';
import { applyInputs, nav, store } from './state';
import type { BarDashboardExport, BarEnv, BarEventPayload, BarRenderResult } from './types';
import { NotchView, PanelView, TrayView, WidgetView } from './views-surfaces';

export default {
  async scheduled(env: BarEnv): Promise<void> {
    applyInputs(env);
    await refreshAll(Boolean(env && env.reason === 'manual'));
  },
  async event(name: string, payload: BarEventPayload | null | undefined, env: BarEnv): Promise<void> {
    applyInputs(env);
    if (name === 'panel' && payload && !payload.open) {
      nav.autoFocus = false;
      showHome();
    } else if (name === 'lifecycle' && payload?.type === 'stop') {
      store.gen++;
      clearSearchTimer();
    } else if (
      name === 'system' &&
      payload?.type === 'notification.click' &&
      typeof payload.tag === 'string' &&
      payload.tag.startsWith('shipbox-')
    ) {
      await openWorkOrder(payload.tag.slice('shipbox-'.length), true);
    }
  },
  render(env: BarEnv): BarRenderResult {
    applyInputs(env);
    return {
      tray: TrayView(),
      panel: PanelView(env),
      widget: {
        small: WidgetView('small'),
        medium: WidgetView('medium'),
        large: WidgetView('large'),
      },
      notch: NotchView(),
    };
  },
} satisfies BarDashboardExport;
