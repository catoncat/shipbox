import { apiJson, fetchDetail, refreshAll, type ActionResponse } from './api';
import { FETCH_TIMEOUT_MS } from './constants';
import { formatCost } from './formatters';
import { clearSentDraft, getReplyDrafts, nav, policy, replySendKey, setSelectedWorkOrderId, showToast, store, ui } from './state';
import type { ModelPriceRuleView, PolicyResponse, PricingConfigView, WorkOrderKind } from './types';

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

export async function restartDaemon(): Promise<void> {
  if (ui.busy) return;
  ui.busy = 'restart-daemon';
  $metrix.invalidate();
  try {
    let res: ActionResponse | null = null;
    let postError: unknown = null;
    try {
      res = await apiJson<ActionResponse>('/api/daemon/restart', { method: 'POST', body: {} }, 8000);
      showToast(res.message || '守护进程正在重启', 'success');
    } catch (err) {
      postError = err;
    }
    let healthy = false;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 700));
      try {
        const health = await apiJson<{ ok?: boolean }>('/api/health', {}, 2000);
        if (health.ok) { healthy = true; break; }
      } catch {
      }
    }
    if (!res) {
      if (healthy) showToast('守护进程已重启', 'success');
      else throw postError;
    }
    await refreshAll(true);
  } catch (err) {
    showToast('重启失败：' + String(err instanceof Error ? err.message : err), 'error');
  } finally {
    ui.busy = '';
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
  opts: { readonly appId?: string; readonly workOrderId?: string; readonly forceNew?: boolean } = {},
): Promise<void> {
  if (ui.busy) return;
  ui.busy = 'req-rex-item';
  if (!opts.workOrderId) ui.busy = 'analyze-requirements';
  $metrix.invalidate();
  try {
    const appId = opts.appId !== undefined ? opts.appId : nav.app;
    const body: Record<string, unknown> = {};
    if (appId) body.appId = appId;
    if (opts.workOrderId) body.workOrderId = opts.workOrderId;
    if (opts.forceNew) body.forceNew = true;
    const res = await apiJson<ActionResponse>('/api/requirements/analyze-rex', { method: 'POST', body }, 30000);
    const countText = !opts.workOrderId && typeof res.count === 'number' ? ` (${res.count} 条)` : '';
    const msg = opts.workOrderId
      ? (res.outcome === 'woke_existing' ? '已切到当前 Rex 跟进窗口' : '已在 Rex 打开需求跟进对话')
      : `已在 Rex 打开需求池梳理对话${countText}`;
    showToast(msg, 'success');
    if (opts.workOrderId) {
      await refreshAll(false);
      await fetchDetail(opts.workOrderId, true);
    }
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
    showToast('已切到排查 Rex 窗口', 'success');
  } catch (err) {
    showToast(String(err instanceof Error ? err.message : err || '无法打开排查窗口'), 'error');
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
    showToast(res.message || '已清除排查状态提示', 'success');
    await refreshAll(false).catch(() => {});
  } catch (err) {
    showToast(String(err instanceof Error ? err.message : err || '清除排查状态失败'), 'error');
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
    res => (res?.outcome === 'appended_existing' ? '已追加到排查 Rex 窗口并切换焦点' : '已在 Rex 打开排查修复窗口'),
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

export function triggerRequirementResearch(woId: string): Promise<void> {
  const enc = encodeURIComponent(woId);
  return runWorkOrderAction(
    woId,
    'research',
    `/api/work-orders/${enc}/research`,
    {},
    res => `预研草稿已生成${typeof res.costCny === 'number' ? ' · ' + formatCost(res.costCny) : ''}`,
    300000,
  );
}

export function deferWorkOrder(woId: string, reason = '暂缓处理'): Promise<void> {
  const enc = encodeURIComponent(woId);
  return runWorkOrderAction(
    woId,
    'status',
    `/api/work-orders/${enc}/status`,
    { status: 'deferred', reason },
    '已标记搁置',
  );
}

export function wakeWorkOrder(woId: string, isReq: boolean): Promise<void> {
  const enc = encodeURIComponent(woId);
  return runWorkOrderAction(
    woId,
    'status',
    `/api/work-orders/${enc}/status`,
    { status: isReq ? 'collected' : 'needs_human' },
    isReq ? '已唤醒回需求池' : '已唤醒回待办',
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
  const target = action === 'reply' ? 'user' : action === 'note' ? 'ai' : null;
  const sent = target ? getReplyDrafts(id)[target] : null;
  const headers = target === 'user' ? { 'Idempotency-Key': replySendKey(getReplyDrafts(id).user) } : undefined;
  ui.busy = action;
  $metrix.invalidate();
  try {
    const res = await apiJson<ActionResponse>(path, { method: 'POST', body, headers }, timeoutMs);
    showToast(typeof okMsg === 'function' ? okMsg(res) : okMsg, 'success');
    if (target && sent) clearSentDraft(id, target, sent);
    if (action === 'note' && (res?.dispatched || res?.delivery === 'rex') && nav.bucket !== 'active' && nav.bucket !== 'all') {
      nav.userPickedBucket = true;
      nav.bucket = 'active';
    }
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

export function openOverviewView(): void {
  nav.view = nav.view === 'overview' ? 'inbox' : 'overview';
  $metrix.invalidate();
}

function assignPricingUids(models: readonly ModelPriceRuleView[]): ModelPriceRuleView[] {
  const used = new Set<string>();
  return models.map(rule => {
    const base = rule._uid || rule.match.trim() || 'rule';
    let uid = base;
    for (let i = 2; used.has(uid); i += 1) uid = `${base}#${i}`;
    used.add(uid);
    return { ...rule, _uid: uid };
  });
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
    policy.draft = {};
    policy.modelPicker = null;
    policy.modelSearch = '';
    policy.pricingSearch = '';
    const models = res.pricing ? assignPricingUids(res.pricing.models) : [];
    policy.pricingDraft = res.pricing ? { ...res.pricing, models } : null;
    policy.pricingMatch = models[0]?.match ?? null;
    policy.pricingSelectedUid = models[0]?._uid ?? null;
  } catch (err) {
    policy.error = String(err instanceof Error ? err.message : err || '无法加载策略配置');
  } finally {
    policy.loading = false;
    $metrix.invalidate();
  }
}

export async function refreshPolicyModels(): Promise<void> {
  if (ui.busy) return;
  ui.busy = 'refresh-models';
  $metrix.invalidate();
  try {
    const res = await apiJson<PolicyResponse>('/api/policy?refresh=1', {}, 20000);
    if (policy.data) {
      policy.data = {
        ...policy.data,
        availableModels: res.availableModels ?? policy.data.availableModels,
        modelLabels: res.modelLabels ?? policy.data.modelLabels,
        modelsByRunner: res.modelsByRunner ?? policy.data.modelsByRunner,
        modelDiscovery: res.modelDiscovery ?? policy.data.modelDiscovery,
      };
    } else {
      policy.data = res;
    }
    const runner = policy.draft?.dispatch?.runner ?? policy.data?.resolved?.dispatch?.runner;
    const agy = res.modelDiscovery?.agy;
    if (runner === 'agy-acp') {
      if (agy?.source === 'live') showToast(`已刷新：agy 发现 ${agy.count} 个模型`, 'success');
      else if (agy?.error) showToast(`模型刷新降级：${agy.error}`, 'error');
      else showToast('已刷新可用模型列表', 'success');
    } else {
      showToast('已刷新可用模型列表', 'success');
    }
  } catch (err) {
    showToast('刷新模型失败：' + String(err instanceof Error ? err.message : err), 'error');
  } finally {
    ui.busy = '';
    $metrix.invalidate();
  }
}

export async function savePolicy(): Promise<void> {
  if (!policy.draft || ui.busy) return;
  ui.busy = 'save-policy';
  $metrix.invalidate();
  try {
    const res = await apiJson<PolicyResponse>('/api/policy', { method: 'PATCH', body: policy.draft });
    policy.data = { ...(policy.data || {}), ...res };
    policy.draft = {};
    showToast('自动化策略已保存', 'success');
  } catch (err) {
    showToast('保存失败：' + String(err instanceof Error ? err.message : err), 'error');
  } finally {
    ui.busy = '';
    $metrix.invalidate();
  }
}

export async function savePricing(): Promise<void> {
  const pricing = policy.pricingDraft;
  if (!pricing || ui.busy) return;
  const seen = new Set<string>();
  const cleanedModels: ModelPriceRuleView[] = [];
  for (const rule of pricing.models) {
    const trimmed = rule.match.trim();
    if (!trimmed) {
      showToast('计费规则的匹配名不能为空', 'error');
      $metrix.invalidate();
      return;
    }
    const norm = trimmed.toLowerCase();
    if (seen.has(norm)) {
      showToast(`计费规则存在重复匹配名：${trimmed}`, 'error');
      $metrix.invalidate();
      return;
    }
    seen.add(norm);
    const { _uid: _ignored, ...rest } = rule;
    cleanedModels.push({ ...rest, match: trimmed });
  }
  ui.busy = 'save-pricing';
  $metrix.invalidate();
  try {
    const res = await apiJson<{ ok?: boolean; pricing?: PricingConfigView }>('/api/pricing', {
      method: 'PATCH',
      body: { models: cleanedModels },
    });
    if (res.pricing) {
      const models = assignPricingUids(res.pricing.models);
      policy.data = { ...(policy.data || {}), pricing: res.pricing } as PolicyResponse;
      policy.pricingDraft = { ...res.pricing, models };
      const kept = models.find(m => m._uid === policy.pricingSelectedUid || m.match === policy.pricingMatch) ?? models[0];
      policy.pricingMatch = kept?.match ?? null;
      policy.pricingSelectedUid = kept?._uid ?? null;
    }
    showToast('模型计费已保存', 'success');
  } catch (err) {
    showToast('计费保存失败：' + String(err instanceof Error ? err.message : err), 'error');
  } finally {
    ui.busy = '';
    $metrix.invalidate();
  }
}
