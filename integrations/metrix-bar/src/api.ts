import type { CloudFeedbackSummaryLite } from '@shipbox/daemon/client';
import { FETCH_TIMEOUT_MS } from './constants';
import { describeState, isDetailDataFreshFor, isOpenOrder, isRequirementOrder, parseWorkerSummary } from './formatters';
import {
  cfg,
  getReplyDrafts,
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
  readonly headers?: Readonly<Record<string, string>>;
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
  readonly running?: boolean;
  readonly delivery?: string;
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
        ...options.headers,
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
  const alertable = (items || []).filter(it => it && (it.status === 'ready_review'
    || it.status === 'needs_human' && !['question','answer','verify'].includes(it.nextStep?.kind || '')));
  const key = (it: WorkOrderSummary) => {
    const step = it.nextStep;
    const reminder = step?.kind === 'owner' && Date.now() - Date.parse(step.since) > 86_400_000;
    return [it.workOrderId,it.status,step?.kind,step?.messageId,reminder && 'day'].filter(Boolean).join(':');
  };
  const seenSet = new Set(seenState.keys);
  if (!seenState.initialized) {
    for (const it of alertable) seenSet.add(key(it));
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
    const k = key(it);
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
  const reminders = fresh.filter(it => key(it).endsWith(':day'));
  if (reminders.length) {
    try {
      new Notification('Shipbox · 业务决定已等候一天', {
        body: reminders.slice(0,3).map(it => it.title).join('、') + ' · 共 ' + reminders.length + ' 项',
        tag:'shipbox-owner-reminder',
      });
    } catch {}
  }
  for (const it of fresh.filter(item => !reminders.includes(item)).slice(0, 3)) {
    const head = describeState(it).label;
    const body = [it.title || it.workOrderId, it.nextStep?.issue || (it.workerError ? '' : it.triageReason || parseWorkerSummary(it.workerSummary).userSummary)].filter(Boolean).join('\n');
    try {
      new Notification(`${head} · ${it.appId || 'Shipbox'}`, { body, tag: `shipbox-${it.workOrderId}` });
    } catch {
    }
  }
}

type Observation = Pick<CloudFeedbackSummaryLite, 'id' | 'appId' | 'status' | 'title' | 'route' | 'source' | 'createdAt'> & { message?: string; workOrderId?: string };

export const observations = {
  items: [] as Observation[], expanded: '', loading: false, busy: '', error: '', generation: 0,
};

export async function openObservations(): Promise<void> {
  nav.view = 'observations';
  const generation = ++observations.generation;
  Object.assign(observations, { expanded: '', items: [], loading: true, error: '' });
  $metrix.invalidate();
  try {
    const query = nav.app ? '?app=' + encodeURIComponent(nav.app) : '';
    const res = await apiJson<{ items: Observation[] }>('/api/observations' + query);
    if (generation === observations.generation) observations.items = res.items;
  } catch (err) {
    if (generation === observations.generation) observations.error = err instanceof Error ? err.message : String(err);
  } finally {
    if (generation === observations.generation) observations.loading = false;
    $metrix.invalidate();
  }
}

type ErrorFamily = {
  fingerprint: string; appId: string; source: string; title: string; routes: string[]; count: number; lastSeenAt: string; detail?: string;
};

export const errors = {
  items: [] as ErrorFamily[], partial: false, expanded: '', loading: false, busy: '', error: '', generation: 0,
};

export async function openErrors(): Promise<void> {
  nav.view = 'errors';
  const generation = ++errors.generation;
  Object.assign(errors, { expanded: '', items: [], partial: false, loading: true, error: '' });
  $metrix.invalidate();
  try {
    const res = await apiJson<{ items: ErrorFamily[]; partial: boolean }>('/api/errors' + (nav.app ? '?app=' + encodeURIComponent(nav.app) : ''));
    if (generation === errors.generation) Object.assign(errors, { items: res.items, partial: res.partial });
  } catch (err) {
    if (generation === errors.generation) errors.error = err instanceof Error ? err.message : String(err);
  } finally {
    if (generation === errors.generation) errors.loading = false;
    $metrix.invalidate();
  }
}

// Respect active reading and reply drafts. Pick the landing page only at startup and between visits.
export function showHome(): void {
  const drafts = ui.selectedId ? getReplyDrafts(ui.selectedId) : null;
  if (drafts?.ai.body || drafts?.user.body || !store.overview?.recentDeployments?.length) return;
  const pending = store.actionable.filter(item => !nav.app || item.appId === nav.app);
  nav.view = pending.some(item => item.status !== 'triaging') ? 'inbox' : 'overview';
  nav.bucket = 'actionable';
  nav.q = '';
  nav.userPickedBucket = true;
  store.items = pending;
  setSelectedWorkOrderId(null);
}

function bucketCacheKey(bucket: string, app: string, q: string): string {
  return `${bucket || 'actionable'}|${String(app || '').trim()}|${String(q || '').trim()}`;
}

function getCachedBucketItems(bucket: string, app: string, q: string): WorkOrderSummary[] | null {
  const key = bucketCacheKey(bucket, app, q);
  const cached = store.bucketCache.get(key);
  if (cached) return [...cached];
  if (!String(app || '').trim() && !String(q || '').trim() && store.loadedAt) {
    if (bucket === 'actionable') return [...store.actionable];
    if (bucket === 'active') return [...store.active];
    if (bucket === 'requirements') return [...store.requirements];
  }
  return null;
}

export async function refreshAll(showSpinner = false, opts: { bucketOnly?: boolean } = {}): Promise<void> {
  if (showSpinner && nav.view === 'observations') return openObservations();
  if (showSpinner && nav.view === 'errors') return openErrors();
  const bucketOnly = Boolean(opts.bucketOnly);
  const gen = ++store.gen;
  if (showSpinner || !store.loadedAt) {
    ui.loading = true;
    $metrix.invalidate();
  }
  try {
    const hasFilter = Boolean(nav.app || nav.q.trim());
    const needsAutoBucket = !bucketOnly && !nav.userPickedBucket && nav.bucket === 'actionable' && !nav.q.trim();
    let healthRes: HealthResponse | null = null;
    if (needsAutoBucket) {
      healthRes = await apiJson<HealthResponse>('/api/health');
      if (gen !== store.gen) return;
    }

    const applyHealthMeta = (res: HealthResponse | null) => {
      if (!res) return { hasHealthCounts: false, healthCounts: normalizeCounts(null) };
      const hasHealthCounts = Boolean(typeof res.counts === 'object' && res.counts !== null);
      const healthCounts = normalizeCounts(res.counts);
      const healthApps = Array.isArray(res.apps) ? [...res.apps] : [];
      if (nav.app && healthApps.length > 0 && !healthApps.includes(nav.app)) {
        nav.app = '';
        saveSelectedApp('');
      }
      const healthCountsByApp = normalizeCountsByApp(res.countsByApp);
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
      return { hasHealthCounts, healthCounts };
    };

    const { hasHealthCounts, healthCounts } = applyHealthMeta(healthRes);

    const isDefaultAct = nav.bucket === 'actionable' && !hasFilter;
    const isDefaultActive = nav.bucket === 'active' && !hasFilter;
    const isDefaultReq = nav.bucket === 'requirements' && !hasFilter;
    const isDefaultAll = nav.bucket === 'all' && !hasFilter;
    const needActFetch = !bucketOnly && !isDefaultAct;
    const needActiveFetch =
      !bucketOnly &&
      !isDefaultActive &&
      !isDefaultAll &&
      (!hasHealthCounts || healthCounts.inProgress + healthCounts.queued + healthCounts.triaging > 0);
    const needReqFetch =
      !bucketOnly &&
      !isDefaultReq &&
      !isDefaultAll &&
      (!hasHealthCounts || (Number(healthCounts.collected) || 0) > 0);
    const reqs: Array<Promise<InboxResponse | HealthResponse | null>> = [
      apiJson<InboxResponse>(buildInboxQuery(nav.bucket, nav.app, nav.q)),
    ];
    const healthIdx = healthRes ? -1 : reqs.push(apiJson<HealthResponse>('/api/health').catch(() => null)) - 1;
    const actIdx = needActFetch ? reqs.push(apiJson<InboxResponse>('/api/inbox?bucket=actionable')) - 1 : -1;
    const activeIdx = needActiveFetch ? reqs.push(apiJson<InboxResponse>('/api/inbox?bucket=active')) - 1 : -1;
    const reqIdx = needReqFetch ? reqs.push(apiJson<InboxResponse>('/api/inbox?bucket=requirements')) - 1 : -1;
    const results = await Promise.all(reqs);
    if (gen !== store.gen) return;
    const inboxRes = results[0] as InboxResponse;
    if (!healthRes && healthIdx >= 0 && results[healthIdx]) {
      healthRes = results[healthIdx] as HealthResponse;
      applyHealthMeta(healthRes);
    }
    const inboxItems = Array.isArray(inboxRes.items) ? [...inboxRes.items] : [];
    const actRes = isDefaultAct ? inboxRes : actIdx >= 0 ? (results[actIdx] as InboxResponse) : null;
    const activeRes = isDefaultActive ? inboxRes : activeIdx >= 0 ? (results[activeIdx] as InboxResponse) : null;
    const reqRes = isDefaultReq ? inboxRes : reqIdx >= 0 ? (results[reqIdx] as InboxResponse) : null;
    if (healthRes) store.health = healthRes;
    const globalCounts = normalizeCounts(actRes?.counts ?? inboxRes.counts ?? healthRes?.counts);
    store.counts = globalCounts;
    const mergedCountsByApp = normalizeCountsByApp(actRes?.countsByApp ?? inboxRes.countsByApp ?? healthRes?.countsByApp);
    if (Object.keys(mergedCountsByApp).length > 0) store.countsByApp = mergedCountsByApp;
    store.filteredCounts = nav.app ? normalizeCounts(inboxRes.counts) : globalCounts;
    if (inboxRes.overview && typeof inboxRes.overview === 'object') {
      store.overview = inboxRes.overview;
    } else if (actRes?.overview && typeof actRes.overview === 'object') {
      store.overview = actRes.overview;
    }
    store.items = inboxItems;
    store.bucketCache.set(bucketCacheKey(nav.bucket, nav.app, nav.q), [...inboxItems]);
    if (actRes) store.actionable = Array.isArray(actRes.items) ? [...actRes.items] : [];
    if (isDefaultAll) {
      store.active = inboxItems.filter(it => it && (it.status === 'queued' || it.status === 'in_progress' || it.status === 'coordinating' || it.status === 'verifying'));
      store.requirements = sortRequirements(inboxItems.filter(it => it && isOpenOrder(it) && isRequirementOrder(it)));
    } else {
      if (activeRes) store.active = Array.isArray(activeRes.items) ? [...activeRes.items] : [];
      if (reqRes) store.requirements = Array.isArray(reqRes.items) ? sortRequirements(reqRes.items) : [];
    }
    if (Array.isArray(inboxRes.apps)) store.apps = [...inboxRes.apps];
    else if (Array.isArray(actRes?.apps)) store.apps = [...actRes.apps];
    else if (Array.isArray(activeRes?.apps)) store.apps = [...activeRes.apps];
    else if (Array.isArray(reqRes?.apps)) store.apps = [...reqRes.apps];
    if (!store.loadedAt && nav.view === 'inbox' && !ui.selectedId && !nav.userPickedBucket) showHome();
    store.error = '';
    store.loadedAt = Date.now();
    ui.loading = false;
    checkNotifications(store.actionable);
    syncRunningActivity(store.loadedAt);
    $metrix.invalidate();
    const runDetail = (id: string | null | undefined) => (bucketOnly ? void fetchDetail(id, true) : fetchDetail(id, true));
    if (nav.lastIsSplit) {
      const stillVisible = ui.selectedId && store.items.some(it => it.workOrderId === ui.selectedId);
      if (!stillVisible) {
        if (store.items.length > 0) {
          setSelectedWorkOrderId(store.items[0]!.workOrderId);
          await runDetail(ui.selectedId);
        } else {
          setSelectedWorkOrderId(null);
        }
      } else if (ui.selectedId && store.details.has(ui.selectedId)) {
        await runDetail(ui.selectedId);
      }
    } else if (ui.selectedId && store.details.has(ui.selectedId)) {
      await runDetail(ui.selectedId);
    } else if (!ui.selectedId && store.items.length > 0 && !store.details.has(store.items[0]!.workOrderId)) {
      await runDetail(store.items[0]!.workOrderId);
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
  const next = bucket || 'actionable';
  const same = nav.bucket === next && nav.view === 'inbox';
  nav.userPickedBucket = true;
  nav.bucket = next;
  nav.view = 'inbox';
  const cached = getCachedBucketItems(next, nav.app, nav.q);
  if (cached) {
    store.items = cached;
    ui.loading = false;
    if (nav.lastIsSplit) {
      const stillVisible = ui.selectedId && cached.some(it => it.workOrderId === ui.selectedId);
      if (!stillVisible) {
        if (cached.length > 0) {
          setSelectedWorkOrderId(cached[0]!.workOrderId);
          void fetchDetail(ui.selectedId, true);
        } else {
          setSelectedWorkOrderId(null);
        }
      }
    }
    $metrix.invalidate();
    await refreshAll(false, { bucketOnly: true });
    return;
  }
  await refreshAll(!same, { bucketOnly: true });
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
): Promise<void> {
  if (!id) return;
  let needRefresh = false;
  const scoped = nav.view === 'overview' && nav.app;
  if (targetBucket && ((nav.bucket !== targetBucket && nav.bucket !== 'all') || nav.app || nav.q.trim())) {
    nav.userPickedBucket = true;
    nav.bucket = targetBucket;
    if (!scoped && nav.app) {
      nav.app = '';
      saveSelectedApp('');
    }
    nav.q = '';
    if (scoped) needRefresh = true;
    else if (targetBucket === 'active' && store.active.some(it => it.workOrderId === id)) store.items = [...store.active];
    else if (targetBucket === 'actionable' && store.actionable.some(it => it.workOrderId === id)) store.items = [...store.actionable];
    else if (targetBucket === 'requirements' && store.requirements.some(it => it.workOrderId === id)) store.items = [...store.requirements];
    else needRefresh = true;
  }
  setSelectedWorkOrderId(id);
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
