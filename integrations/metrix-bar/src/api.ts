import { FETCH_TIMEOUT_MS } from './constants';
import { hasQuotaSummaryWarning, isDetailDataFreshFor, isOpenOrder, isRequirementOrder } from './formatters';
import {
  cfg,
  findSummaryById,
  nav,
  normalizeCounts,
  normalizeCountsByApp,
  saveSeenState,
  saveSelectedApp,
  seenState,
  setSelectedWorkOrderId,
  sortRequirements,
  store,
  syncRunningActivity,
  ui,
} from './state';
import type {
  DetailTabKey,
  HealthResponse,
  InboxResponse,
  RequirementPriority,
  WorkOrderActivityTimeline,
  WorkOrderDetailResponse,
  WorkOrderFields,
  WorkOrderSummary,
} from './types';

export interface ApiRequestOptions {
  readonly method?: string;
  readonly body?: unknown;
}

export interface ActionResponse {
  readonly ok?: boolean;
  readonly error?: string;
  readonly message?: string;
  readonly imported?: number;
  readonly triaged?: number;
  readonly count?: number;
  readonly costCny?: number | null;
  readonly cancelled?: boolean;
  readonly dismissed?: boolean;
  readonly started?: boolean;
  readonly dispatched?: boolean;
  readonly outcome?: string;
  readonly acpSessionId?: string;
  readonly briefPath?: string;
  readonly sessionId?: string | null;
  readonly windowId?: string | null;
  readonly blockId?: string | null;
  readonly workOrder?: WorkOrderFields | null;
  readonly digest?: {
    readonly topic?: string | null;
    readonly priority?: RequirementPriority | null;
    readonly aiSummary?: string | null;
    readonly relatedIds?: readonly string[];
    readonly digestUpdatedAt?: string | null;
  } | null;
}

let searchTimer: ReturnType<typeof setTimeout> | null = null;

export function clearSearchTimer(): void {
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
}

export function scheduleSearchRefresh(): void {
  clearSearchTimer();
  searchTimer = setTimeout(() => {
    searchTimer = null;
    void refreshAll(false);
  }, 220);
}

export async function apiJson<T = ActionResponse>(
  path: string,
  options: ApiRequestOptions = {},
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<T> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(cfg.origin + path, {
      method: options.method || 'GET',
      headers: {
        Accept: 'application/json',
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(controller ? { signal: controller.signal } : {}),
    });
    const text = await res.text();
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
    }
    if (!res.ok) {
      const errText = parsed && typeof parsed.error === 'string' ? parsed.error : `HTTP ${res.status}`;
      throw new Error(errText);
    }
    return (parsed || {}) as T;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw new Error('连接本地 shipboxd 超时');
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildInboxQuery(bucket: string, app: string, q: string): string {
  const params = [`bucket=${encodeURIComponent(bucket)}`];
  if (app) params.push(`app=${encodeURIComponent(app)}`);
  if (q && q.trim()) params.push(`q=${encodeURIComponent(q.trim())}`);
  return '/api/inbox?' + params.join('&');
}

function checkNotifications(items: readonly WorkOrderSummary[]): void {
  const alertable = (items || []).filter(it => it && (it.status === 'needs_human' || it.status === 'ready_review'));
  const seenSet = new Set(seenState.keys);
  if (!seenState.initialized) {
    for (const it of alertable) seenSet.add(`${it.workOrderId}:${it.status}`);
    seenState.initialized = true;
    seenState.keys = [...seenSet];
    saveSeenState();
    return;
  }
  if (!alertable.length) {
    ui.activity = undefined;
    return;
  }
  const fresh: WorkOrderSummary[] = [];
  for (const it of alertable) {
    const k = `${it.workOrderId}:${it.status}`;
    if (!seenSet.has(k)) {
      seenSet.add(k);
      fresh.push(it);
    }
  }
  if (!fresh.length) return;
  seenState.initialized = true;
  seenState.keys = [...seenSet];
  saveSeenState();
  ui.activity = { id: `sb-${fresh[0]!.workOrderId}-${fresh[0]!.status}`, expiresAt: Date.now() + 8000 };
  if (!cfg.notify || typeof Notification !== 'function') return;
  for (const it of fresh.slice(0, 3)) {
    const head =
      it.status === 'ready_review'
        ? hasQuotaSummaryWarning(it)
          ? 'ACP 执行遇到额度提示'
          : 'ACP 修复完成待验收'
        : '新反馈需人工处理';
    const body = [it.title || it.workOrderId, it.triageReason || it.workerSummary || ''].filter(Boolean).join('\n');
    try {
      new Notification(`${head} · ${it.appId || 'Shipbox'}`, { body, tag: `shipbox-${it.workOrderId}` });
    } catch {
    }
  }
}

export async function refreshAll(showSpinner = false): Promise<void> {
  const gen = ++store.gen;
  if (showSpinner || !store.loadedAt) {
    ui.loading = true;
    $metrix.invalidate();
  }
  try {
    const hasFilter = Boolean(nav.app || nav.q.trim());
    const healthRes = await apiJson<HealthResponse>('/api/health');
    if (gen !== store.gen) return;
    const hasHealthCounts = Boolean(healthRes && typeof healthRes.counts === 'object' && healthRes.counts !== null);
    const healthCounts = normalizeCounts(healthRes?.counts);
    const healthApps = Array.isArray(healthRes?.apps) ? [...healthRes.apps] : [];
    if (nav.app && healthApps.length > 0 && !healthApps.includes(nav.app)) {
      nav.app = '';
      saveSelectedApp('');
    }
    const healthCountsByApp = normalizeCountsByApp(healthRes?.countsByApp);
    const scopedCounts = nav.app && healthCountsByApp[nav.app] ? healthCountsByApp[nav.app]! : healthCounts;

    // Avoid landing on an empty "待办" void when there are live running or delivered work orders.
    if (!nav.userPickedBucket && nav.bucket === 'actionable' && !nav.q.trim() && hasHealthCounts) {
      const actTotal = scopedCounts.needsHuman + scopedCounts.readyReview + scopedCounts.triaging;
      if (actTotal === 0) {
        if (scopedCounts.inProgress + scopedCounts.queued > 0) nav.bucket = 'active';
        else if (scopedCounts.needsInfo > 0) nav.bucket = 'waiting';
        else if ((Number(scopedCounts.collected) || 0) > 0) nav.bucket = 'requirements';
        else if (scopedCounts.shipped + scopedCounts.dropped > 0) nav.bucket = 'all';
      }
    }

    const isDefaultAct = nav.bucket === 'actionable' && !hasFilter;
    const isDefaultActive = nav.bucket === 'active' && !hasFilter;
    const isDefaultReq = nav.bucket === 'requirements' && !hasFilter;
    const isDefaultAll = nav.bucket === 'all' && !hasFilter;
    const needActFetch = !isDefaultAct && !isDefaultAll;
    const needActiveFetch =
      !isDefaultActive &&
      !isDefaultAll &&
      (!hasHealthCounts || healthCounts.inProgress + healthCounts.queued + healthCounts.triaging > 0);
    const needReqFetch =
      !isDefaultReq &&
      !isDefaultAll &&
      (!hasHealthCounts || (Number(healthCounts.collected) || 0) > 0);
    const reqs: Array<Promise<InboxResponse>> = [apiJson<InboxResponse>(buildInboxQuery(nav.bucket, nav.app, nav.q))];
    const actIdx = needActFetch ? reqs.push(apiJson<InboxResponse>('/api/inbox?bucket=actionable')) - 1 : -1;
    const activeIdx = needActiveFetch ? reqs.push(apiJson<InboxResponse>('/api/inbox?bucket=active')) - 1 : -1;
    const reqIdx = needReqFetch ? reqs.push(apiJson<InboxResponse>('/api/inbox?bucket=requirements')) - 1 : -1;
    const results = await Promise.all(reqs);
    if (gen !== store.gen) return;
    const inboxRes = results[0]!;
    const inboxItems = Array.isArray(inboxRes.items) ? [...inboxRes.items] : [];
    const actRes = isDefaultAct ? inboxRes : actIdx >= 0 ? results[actIdx] : null;
    const activeRes = isDefaultActive ? inboxRes : activeIdx >= 0 ? results[activeIdx] : null;
    const reqRes = isDefaultReq ? inboxRes : reqIdx >= 0 ? results[reqIdx] : null;
    store.health = healthRes;
    const globalCounts = normalizeCounts(hasHealthCounts ? healthRes.counts : inboxRes.counts);
    store.counts = globalCounts;
    const mergedCountsByApp = normalizeCountsByApp(inboxRes.countsByApp ?? healthRes.countsByApp);
    if (Object.keys(mergedCountsByApp).length > 0) store.countsByApp = mergedCountsByApp;
    store.filteredCounts = nav.app ? normalizeCounts(inboxRes.counts) : globalCounts;
    if (inboxRes.overview && typeof inboxRes.overview === 'object') {
      store.overview = inboxRes.overview;
    } else if (actRes?.overview && typeof actRes.overview === 'object') {
      store.overview = actRes.overview;
    }
    store.items = inboxItems;
    store.actionable = isDefaultAll
      ? inboxItems.filter(it => it && (it.status === 'needs_human' || it.status === 'ready_review' || it.status === 'triaging'))
      : Array.isArray(actRes?.items)
        ? [...actRes.items]
        : [];
    store.active = isDefaultAll
      ? inboxItems.filter(it => it && (it.status === 'queued' || it.status === 'in_progress' || it.status === 'verifying'))
      : Array.isArray(activeRes?.items)
        ? [...activeRes.items]
        : [];
    store.requirements = isDefaultAll
      ? sortRequirements(inboxItems.filter(it => it && isOpenOrder(it) && isRequirementOrder(it)))
      : Array.isArray(reqRes?.items)
        ? sortRequirements(reqRes.items)
        : [];
    if (Array.isArray(inboxRes.apps)) store.apps = [...inboxRes.apps];
    else if (Array.isArray(actRes?.apps)) store.apps = [...actRes.apps];
    else if (Array.isArray(activeRes?.apps)) store.apps = [...activeRes.apps];
    else if (Array.isArray(reqRes?.apps)) store.apps = [...reqRes.apps];
    store.error = '';
    store.loadedAt = Date.now();
    checkNotifications(store.actionable);
    syncRunningActivity(store.loadedAt);
    if (nav.lastIsSplit) {
      const stillVisible = ui.selectedId && store.items.some(it => it.workOrderId === ui.selectedId);
      if (!stillVisible) {
        if (store.items.length > 0) {
          setSelectedWorkOrderId(store.items[0]!.workOrderId);
          await fetchDetail(ui.selectedId, true);
        } else {
          setSelectedWorkOrderId(null);
        }
      } else if (ui.selectedId && store.details.has(ui.selectedId)) {
        await fetchDetail(ui.selectedId, true);
      }
    } else if (ui.selectedId && store.details.has(ui.selectedId)) {
      await fetchDetail(ui.selectedId, true);
    } else if (!ui.selectedId && store.items.length > 0 && !store.details.has(store.items[0]!.workOrderId)) {
      await fetchDetail(store.items[0]!.workOrderId, true);
    }
  } catch (err) {
    if (gen !== store.gen) return;
    store.error = String(err instanceof Error ? err.message : err || '无法连接 shipboxd');
  } finally {
    if (gen === store.gen) {
      ui.loading = false;
      $metrix.invalidate();
    }
  }
}

export async function fetchDetail(id: string | null | undefined, silent = false): Promise<void> {
  if (!id) return;
  const detailGen = (store.detailGens.get(id) || 0) + 1;
  store.detailGens.set(id, detailGen);
  const existing = store.details.get(id);
  const initialSummary = findSummaryById(id);
  const initialCached = existing && isDetailDataFreshFor(id, existing.data, initialSummary) ? existing.data : null;
  if (!silent || !initialCached) {
    store.details.set(id, { loading: true, error: '', data: initialCached, activity: existing?.activity ?? null, fetchedAt: existing?.fetchedAt || 0 });
    $metrix.invalidate();
  }
  try {
    const enc = encodeURIComponent(id);
    const [data, activity] = await Promise.all([
      apiJson<WorkOrderDetailResponse>('/api/work-orders/' + enc),
      apiJson<WorkOrderActivityTimeline>('/api/work-orders/' + enc + '/activity', {}, 5000).catch(() => null),
    ]);
    if (store.detailGens.get(id) !== detailGen) return;
    const dWo = data?.workOrder;
    const dId = dWo ? String(dWo.id || dWo.workOrderId || '') : '';
    if (dId && dId !== String(id)) throw new Error('返回的工单详情与当前选中项不匹配');
    store.details.set(id, { loading: false, error: '', data, activity: activity ?? existing?.activity ?? null, fetchedAt: Date.now() });
  } catch (err) {
    if (store.detailGens.get(id) !== detailGen) return;
    const latestSummary = findSummaryById(id);
    const preserved = existing && isDetailDataFreshFor(id, existing.data, latestSummary) ? existing.data : null;
    store.details.set(id, {
      loading: false,
      error: String(err instanceof Error ? err.message : err || '加载工单详情失败'),
      data: preserved,
      activity: preserved ? existing?.activity ?? null : null,
      fetchedAt: preserved ? existing?.fetchedAt || 0 : 0,
    });
  }
  $metrix.invalidate();
}

export async function selectBucket(bucket: string): Promise<void> {
  nav.userPickedBucket = true;
  nav.bucket = bucket || 'actionable';
  nav.view = 'inbox';
  await refreshAll(true);
}

export async function selectApp(nextApp: string): Promise<void> {
  const normalized = String(nextApp || '').trim();
  if (nav.app === normalized) return;
  nav.app = normalized;
  nav.userPickedBucket = false;
  saveSelectedApp(normalized);
  const nextCounts = normalized && store.countsByApp[normalized] ? store.countsByApp[normalized]! : store.counts;
  store.filteredCounts = nextCounts;
  // Auto-pick a meaningful bucket for the newly selected project if current bucket is empty.
  const act = nextCounts.needsHuman + nextCounts.readyReview + nextCounts.triaging;
  const active = nextCounts.inProgress + nextCounts.queued;
  if (act > 0) nav.bucket = 'actionable';
  else if (active > 0) nav.bucket = 'active';
  else if (nextCounts.needsInfo > 0) nav.bucket = 'waiting';
  else if ((nextCounts.collected ?? 0) > 0) nav.bucket = 'requirements';
  else nav.bucket = 'all';
  setSelectedWorkOrderId(null);
  $metrix.invalidate();
  await refreshAll(true);
}

export async function openBucket(bucket: string): Promise<void> {
  const next = bucket || 'actionable';
  const changed = nav.bucket !== next || Boolean(nav.app) || Boolean(nav.q.trim());
  nav.userPickedBucket = true;
  nav.view = 'inbox';
  nav.bucket = next;
  nav.app = '';
  saveSelectedApp('');
  nav.q = '';
  store.filteredCounts = store.counts;
  if (next === 'active') store.items = [...store.active];
  else if (next === 'actionable') store.items = [...store.actionable];
  else if (next === 'requirements') store.items = [...store.requirements];
  setSelectedWorkOrderId(store.items[0]?.workOrderId || null);
  try {
    await $metrix.panel?.open?.();
  } catch {
  }
  $metrix.invalidate();
  if (changed) await refreshAll(false);
}

export async function openWorkOrder(
  id: string | null | undefined,
  openPanel = false,
  targetBucket = '',
  initialTab?: DetailTabKey,
): Promise<void> {
  if (!id) return;
  let needRefresh = false;
  if (targetBucket && ((nav.bucket !== targetBucket && nav.bucket !== 'all') || nav.app || nav.q.trim())) {
    nav.userPickedBucket = true;
    nav.bucket = targetBucket;
    nav.app = '';
    saveSelectedApp('');
    nav.q = '';
    if (targetBucket === 'active' && store.active.some(it => it.workOrderId === id)) store.items = [...store.active];
    else if (targetBucket === 'actionable' && store.actionable.some(it => it.workOrderId === id)) store.items = [...store.actionable];
    else if (targetBucket === 'requirements' && store.requirements.some(it => it.workOrderId === id)) store.items = [...store.requirements];
    else needRefresh = true;
  }
  setSelectedWorkOrderId(id, initialTab);
  nav.view = 'inbox';
  if (openPanel) {
    try {
      await $metrix.panel?.open?.();
    } catch {
    }
  }
  $metrix.invalidate();
  if (needRefresh) await refreshAll(false);
  await fetchDetail(id, false);
}
