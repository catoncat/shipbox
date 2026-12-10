import { apiJson, fetchDetail, refreshAll, type ActionResponse } from './api';
import { FETCH_TIMEOUT_MS } from './constants';
import { formatCost } from './formatters';
import { nav, policy, setSelectedWorkOrderId, showToast, store, ui } from './state';
import type { PolicyResponse, WorkOrderKind } from './types';

export async function syncInbox(): Promise<void> {
  if (ui.syncing) return;
  ui.syncing = true;
  $metrix.invalidate();
  try {
    const body = nav.app ? { autoTriage: true, appId: nav.app } : { autoTriage: true };
    const res = await apiJson<ActionResponse>('/api/sync-inbox', { method: 'POST', body }, 60000);
    showToast(`同步完成：导入 ${Number(res.imported) || 0} 条，分诊 ${Number(res.triaged) || 0} 条`, 'success');
    await refreshAll(false);
  } catch (err) {
    showToast('同步失败：' + String(err instanceof Error ? err.message : err), 'error');
  } finally {
    ui.syncing = false;
    $metrix.invalidate();
  }
}

export async function analyzeBacklogRex(): Promise<void> {
  if (ui.busy) return;
  ui.busy = 'analyze-rex';
  $metrix.invalidate();
  try {
    const res = await apiJson<ActionResponse>(
      '/api/backlog/analyze-rex',
      { method: 'POST', body: nav.app ? { appId: nav.app } : {} },
      30000,
    );
    showToast(`已在 Rex 打开 AGY 堆积分析对话 (${Number(res.count) || 0} 条)`, 'success');
  } catch (err) {
    showToast('打开堆积分析失败：' + String(err instanceof Error ? err.message : err), 'error');
  } finally {
    ui.busy = '';
    $metrix.invalidate();
  }
}

export async function analyzeRequirementsRex(
  opts: { readonly appId?: string; readonly workOrderId?: string } = {},
): Promise<void> {
  if (ui.busy) return;
  ui.busy = opts.workOrderId ? 'req-rex-item' : 'analyze-requirements';
  $metrix.invalidate();
  try {
    const appId = opts.appId !== undefined ? opts.appId : nav.app;
    const body: Record<string, string> = {};
    if (appId) body.appId = appId;
    if (opts.workOrderId) body.workOrderId = opts.workOrderId;
    const res = await apiJson<ActionResponse>('/api/requirements/analyze-rex', { method: 'POST', body }, 30000);
    const countText = !opts.workOrderId && typeof res.count === 'number' ? ` (${res.count} 条)` : '';
    showToast(opts.workOrderId ? '已在 Rex 打开需求跟进对话' : `已在 Rex 打开需求池梳理对话${countText}`, 'success');
  } catch (err) {
    showToast('打开需求梳理失败：' + String(err instanceof Error ? err.message : err), 'error');
  } finally {
    ui.busy = '';
    $metrix.invalidate();
  }
}

export async function focusSelfHealRex(): Promise<void> {
  if (ui.busy) return;
  ui.busy = 'focus-self-heal';
  $metrix.invalidate();
  try {
    await apiJson<ActionResponse>('/api/self-heal/focus', { method: 'POST', body: {} }, 10000);
    showToast('已切到自愈 Rex 窗口', 'success');
  } catch (err) {
    showToast(String(err instanceof Error ? err.message : err || '无法打开自愈窗口'), 'error');
    await refreshAll(false).catch(() => {});
  } finally {
    ui.busy = '';
    $metrix.invalidate();
  }
}

export async function dismissSelfHeal(): Promise<void> {
  if (ui.busy) return;
  ui.busy = 'dismiss-self-heal';
  $metrix.invalidate();
  try {
    const res = await apiJson<ActionResponse>('/api/self-heal/dismiss', { method: 'POST', body: {} }, 10000);
    showToast(res.message || '已清除自愈状态提示', 'success');
    await refreshAll(false).catch(() => {});
  } catch (err) {
    showToast(String(err instanceof Error ? err.message : err || '清除自愈状态失败'), 'error');
  } finally {
    ui.busy = '';
    $metrix.invalidate();
  }
}

export function triggerWorkOrderSelfHeal(woId: string): Promise<void> {
  const enc = encodeURIComponent(woId);
  return runWorkOrderAction(
    woId,
    'self-heal',
    `/api/work-orders/${enc}/self-heal`,
    {},
    res => (res?.outcome === 'appended_existing' ? '已追加到自愈 Rex 窗口并切换焦点' : '已在 Rex 打开自愈修复窗口'),
    30000,
  );
}

export function triggerRequirementDigest(woId: string): Promise<void> {
  const enc = encodeURIComponent(woId);
  return runWorkOrderAction(
    woId,
    'digest',
    `/api/work-orders/${enc}/digest`,
    {},
    res => `摘要整理完成${typeof res.costCny === 'number' ? ' · ' + formatCost(res.costCny) : ''}`,
    60000,
  );
}

export function convertWorkOrderKind(woId: string, kind: WorkOrderKind, dispatch?: boolean): Promise<void> {
  const enc = encodeURIComponent(woId);
  const body: Record<string, unknown> = dispatch === undefined ? { kind } : { kind, dispatch };
  return runWorkOrderAction(woId, 'kind', `/api/work-orders/${enc}/kind`, body, res => {
    if (kind === 'requirement') return '已转入需求池';
    if (dispatch) return res?.dispatched === false ? '已转为开发工单' : '已转为开发工单并派发执行';
    return '已转为普通工单（不派单）';
  });
}

export async function runWorkOrderAction(
  id: string,
  action: string,
  path: string,
  body: Record<string, unknown>,
  okMsg: string | ((res: ActionResponse) => string),
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<void> {
  if (!id || ui.busy) return;
  ui.busy = action;
  $metrix.invalidate();
  try {
    const res = await apiJson<ActionResponse>(path, { method: 'POST', body }, timeoutMs);
    showToast(typeof okMsg === 'function' ? okMsg(res) : okMsg, 'success');
    if (action === 'reply') ui.replyBody = '';
    const curIdx = store.items.findIndex(it => it.workOrderId === id);
    await refreshAll(false);
    if (
      (action === 'status' || action === 'deploy' || action === 'reply' || action === 'cancel' || action === 'kind') &&
      !store.items.some(it => it.workOrderId === id)
    ) {
      const next = store.items[Math.min(Math.max(0, curIdx), store.items.length - 1)];
      if (nav.lastIsSplit && next) {
        setSelectedWorkOrderId(next.workOrderId);
        await fetchDetail(ui.selectedId, false);
      } else {
        setSelectedWorkOrderId(null);
      }
    } else {
      await fetchDetail(id, true);
    }
  } catch (err) {
    showToast('操作失败：' + String(err instanceof Error ? err.message : err), 'error');
  } finally {
    ui.busy = '';
    $metrix.invalidate();
  }
}

function hydratePolicyDraft(res: PolicyResponse | null | undefined): void {
  const r = res?.resolved || {};
  const t = r.triage || {};
  const dp = r.dispatch || {};
  const m = dp.workerModelByTrack || {};
  policy.draft = {
    mode: r.mode || 'acp-triage',
    triageModel: t.model || 'gemini-2.5-flash',
    workerModelA: m.A || 'claude-sonnet-4-6',
    workerModelB: m.B || 'claude-opus-4-6',
    maxConcurrentWorkers: String(Math.max(1, Math.min(10, Math.trunc(Number(dp.maxConcurrentWorkers) || 5)))),
    autonomousDefault: t.autonomousDefault !== false,
    autoAppendRex: Boolean(t.autoAppendRex),
    allowAutoShip: dp.allowAutoShip !== false,
    autoCloseNoise: Boolean(t.autoCloseNoise),
    autoReplyNeedsInfo: t.autoReplyNeedsInfo !== false,
    autoRunBugfix: t.autoRunBugfix !== false,
    includeScreenshot: t.includeScreenshot !== false,
    selfHealEnabled: Boolean(r.selfHeal?.enabled),
  };
}

export function openOverviewView(): void {
  nav.view = nav.view === 'overview' ? 'inbox' : 'overview';
  $metrix.invalidate();
}

export async function openPolicyView(): Promise<void> {
  if (nav.view === 'policy') {
    nav.view = 'inbox';
    $metrix.invalidate();
    return;
  }
  nav.view = 'policy';
  policy.loading = true;
  policy.error = '';
  $metrix.invalidate();
  try {
    const res = await apiJson<PolicyResponse>('/api/policy');
    policy.data = res;
    hydratePolicyDraft(res);
  } catch (err) {
    policy.error = String(err instanceof Error ? err.message : err || '无法加载策略配置');
  } finally {
    policy.loading = false;
    $metrix.invalidate();
  }
}

export async function savePolicy(): Promise<void> {
  if (!policy.draft || ui.busy) return;
  ui.busy = 'save-policy';
  $metrix.invalidate();
  try {
    const d = policy.draft;
    const patch = {
      mode: d.mode,
      triage: {
        model: d.triageModel,
        autonomousDefault: d.autonomousDefault,
        autoAppendRex: d.autoAppendRex,
        autoCloseNoise: d.autoCloseNoise,
        autoReplyNeedsInfo: d.autoReplyNeedsInfo,
        autoRunBugfix: d.autoRunBugfix,
        includeScreenshot: d.includeScreenshot,
      },
      dispatch: {
        workerModelByTrack: { A: d.workerModelA, B: d.workerModelB },
        maxConcurrentWorkers: Math.max(1, Math.min(10, Math.trunc(Number(d.maxConcurrentWorkers) || 5))),
        allowAutoShip: d.allowAutoShip,
      },
      selfHeal: { enabled: d.selfHealEnabled },
    };
    const res = await apiJson<PolicyResponse>('/api/policy', { method: 'PATCH', body: patch });
    policy.data = { ...(policy.data || {}), ...res };
    hydratePolicyDraft(res);
    showToast('自动化策略已保存', 'success');
  } catch (err) {
    showToast('保存失败：' + String(err instanceof Error ? err.message : err), 'error');
  } finally {
    ui.busy = '';
    $metrix.invalidate();
  }
}
