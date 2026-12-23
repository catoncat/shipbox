import {
  ACTIVE_STATUS_RANK,
  APP_FILTER_STORAGE_KEY,
  DEFAULT_DAEMON_URL,
  EMPTY_COUNTS,
  MAX_SEEN_KEYS,
  RUNNING_ACTIVITY_RENEW_MS,
  RUNNING_ACTIVITY_TTL_MS,
  SEEN_STORAGE_KEY,
} from './constants';
import { isOpenOrder, isRequirementOrder, parseIsoMs } from './formatters';
import type {
  ActiveWorkOrderStatus,
  ActivityBanner,
  BarEnv,
  BucketKey,
  DaemonCounts,
  DetailCacheEntry,
  HealthResponse,
  InboxOverviewStats,
  PolicyDraft,
  PolicyResponse,
  PricingConfigView,
  ToastState,
  TrayMode,
  ViewKey,
  WorkOrderSummary,
} from './types';

export interface BarConfigState {
  origin: string;
  notify: boolean;
  trayMode: TrayMode;
}

export interface NavState {
  view: ViewKey;
  bucket: BucketKey | string;
  userPickedBucket: boolean;
  app: string;
  q: string;
  split: number;
  focusSeq: number;
  autoFocus: boolean;
  lastIsSplit: boolean;
}

export interface StoreState {
  health: HealthResponse | null;
  counts: DaemonCounts;
  filteredCounts: DaemonCounts;
  countsByApp: Record<string, DaemonCounts>;
  overview: InboxOverviewStats | null;
  apps: string[];
  items: WorkOrderSummary[];
  actionable: WorkOrderSummary[];
  active: WorkOrderSummary[];
  requirements: WorkOrderSummary[];
  bucketCache: Map<string, WorkOrderSummary[]>;
  details: Map<string, DetailCacheEntry>;
  detailGens: Map<string, number>;
  error: string;
  loadedAt: number;
  lastTrayTitle: string;
  gen: number;
}

export interface UiState {
  selectedId: string | null;
  /** Whether the "执行细节" disclosure at the bottom of the detail page is open. */
  techOpen: boolean;
  /** One-shot request to focus the reply box on next render. */
  focusReply: boolean;
  /** Timeline messages the user expanded past the line clamp. */
  expandedMsgs: string[];
  shotIdx: number;
  preview: { src: string; label: string; width?: number; height?: number; actualSize?: boolean } | null;
  diagOpen: boolean;
  timelineOpen: boolean;
  verifyOpen: boolean;
  pendingHandback: { runner: 'ACP' | 'Amp Orb' } | null;
  busy: string;
  syncing: boolean;
  loading: boolean;
  toast: ToastState | null;
  toastSeq: number;
  activity: ActivityBanner | undefined;
  runningActivity: ActivityBanner | undefined;
  runningActivityIds: string[];
}

export interface PolicyState {
  data: PolicyResponse | null;
  draft: PolicyDraft | null;
  pricingDraft: PricingConfigView | null;
  pricingMatch: string | null;
  pricingSelectedUid: string | null;
  pricingSearch: string;
  modelPicker: { key: string; label: string; emptyLabel: string } | null;
  modelSearch: string;
  loading: boolean;
  error: string;
}

export interface SeenState {
  initialized: boolean;
  keys: string[];
}

export const cfg: BarConfigState = {
  origin: DEFAULT_DAEMON_URL,
  notify: true,
  trayMode: 'count',
};

function loadSavedAppFilter(): string {
  try {
    return String(localStorage.getItem(APP_FILTER_STORAGE_KEY) || '').trim();
  } catch {
    return '';
  }
}

export function saveSelectedApp(app: string): void {
  try {
    if (app) localStorage.setItem(APP_FILTER_STORAGE_KEY, app);
    else localStorage.removeItem(APP_FILTER_STORAGE_KEY);
  } catch {
  }
}

export const nav: NavState = {
  view: 'inbox',
  bucket: 'actionable',
  userPickedBucket: false,
  app: loadSavedAppFilter(),
  q: '',
  split: 356,
  focusSeq: 0,
  autoFocus: false,
  lastIsSplit: false,
};

export const store: StoreState = {
  health: null,
  counts: { ...EMPTY_COUNTS },
  filteredCounts: { ...EMPTY_COUNTS },
  countsByApp: {},
  overview: null,
  apps: [],
  items: [],
  actionable: [],
  active: [],
  requirements: [],
  bucketCache: new Map(),
  details: new Map(),
  detailGens: new Map(),
  error: '',
  loadedAt: 0,
  lastTrayTitle: '',
  gen: 0,
};

export const ui: UiState = {
  selectedId: null,
  techOpen: false,
  focusReply: false,
  expandedMsgs: [],
  shotIdx: 0,
  preview: null,
  diagOpen: false,
  timelineOpen: false,
  verifyOpen: false,
  pendingHandback: null,
  busy: '',
  syncing: false,
  loading: true,
  toast: null,
  toastSeq: 0,
  activity: undefined,
  runningActivity: undefined,
  runningActivityIds: [],
};

export const policy: PolicyState = {
  data: null,
  draft: null,
  pricingDraft: null,
  pricingMatch: null,
  pricingSelectedUid: null,
  pricingSearch: '',
  modelPicker: null,
  modelSearch: '',
  loading: false,
  error: '',
};

export type ReplyTarget = 'ai' | 'user';
export interface ReplyDrafts {
  readonly target: ReplyTarget | null;
  readonly ai: { readonly body: string };
  readonly user: { readonly body: string; readonly status: string | null };
}

const emptyAi = { body: '' };
const emptyUser = { body: '', status: null };
const emptyDrafts: ReplyDrafts = { target: null, ai: emptyAi, user: emptyUser };
const replyDrafts = new Map<string, ReplyDrafts>();

export const getReplyDrafts = (id: string): ReplyDrafts => replyDrafts.get(id) ?? emptyDrafts;
export const updateReplyDrafts = (id: string, patch: Partial<ReplyDrafts>): void => {
  replyDrafts.set(id, { ...getReplyDrafts(id), ...patch });
};
const sendKeys = new WeakMap<object, string>();
/** Retrying an unchanged draft reuses its key, so a reply that arrived before a timeout is not posted twice. */
export function replySendKey(draft: ReplyDrafts['user']): string {
  const key = sendKeys.get(draft) ?? `bar-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  sendKeys.set(draft, key);
  return key;
}

export function clearSentDraft(id: string, target: ReplyTarget, sent: { readonly body: string }): void {
  // Reference equality preserves edits typed while the send request was in flight.
  if (getReplyDrafts(id)[target] === sent) updateReplyDrafts(id, { [target]: target === 'ai' ? emptyAi : emptyUser });
}

export function focusWorkOrderReply(id: string, status?: string): boolean {
  if (ui.selectedId !== id) return false;
  ui.focusReply = true;
  updateReplyDrafts(id, {
    target: 'user',
    ...(status === undefined ? {} : { user: { ...getReplyDrafts(id).user, status } }),
  });
  return true;
}

export function setSelectedWorkOrderId(nextId: string | null | undefined): boolean {
  const normalized = nextId ? String(nextId) : null;
  if (ui.selectedId === normalized) return false;
  ui.selectedId = normalized;
  ui.techOpen = false;
  ui.focusReply = false;
  ui.expandedMsgs = [];
  ui.pendingHandback = null;
  ui.shotIdx = 0;
  ui.preview = null;
  ui.diagOpen = false;
  ui.timelineOpen = false;
  ui.verifyOpen = false;
  return true;
}

function loadSeenState(): SeenState {
  try {
    const parsed = JSON.parse(localStorage.getItem(SEEN_STORAGE_KEY) || 'null') as { initialized?: unknown; keys?: unknown } | null;
    if (parsed && Array.isArray(parsed.keys)) {
      return { initialized: Boolean(parsed.initialized), keys: parsed.keys.map(String) };
    }
  } catch {
  }
  return { initialized: false, keys: [] };
}

export const seenState: SeenState = loadSeenState();

export function saveSeenState(): void {
  try {
    seenState.keys = seenState.keys.slice(-MAX_SEEN_KEYS);
    localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify(seenState));
  } catch {
  }
}

export function showToast(title: string, type = ''): void {
  ui.toast = { seq: ++ui.toastSeq, title: String(title || ''), type };
  $metrix.invalidate();
}

export function applyInputs(env: BarEnv | null | undefined): void {
  const inp = env?.inputs || {};
  const nextOrigin = (
    typeof inp.daemonUrl === 'string' && inp.daemonUrl.trim() ? inp.daemonUrl.trim() : DEFAULT_DAEMON_URL
  ).replace(/\/+$/, '');
  if (nextOrigin !== cfg.origin) {
    cfg.origin = nextOrigin;
    replyDrafts.clear();
    store.health = null;
    store.overview = null;
    store.items = [];
    store.actionable = [];
    store.active = [];
    store.requirements = [];
    store.details.clear();
    store.detailGens.clear();
    store.error = '';
    store.loadedAt = 0;
    nav.userPickedBucket = false;
    policy.data = null;
    policy.draft = null;
    ui.runningActivity = undefined;
    ui.runningActivityIds = [];
    setSelectedWorkOrderId(null);
  }
  cfg.notify = inp.notify !== false;
  if (inp.trayMode === 'count' || inp.trayMode === 'icon' || inp.trayMode === 'summary') {
    cfg.trayMode = inp.trayMode;
  }
}

export function normalizeCounts(raw: Partial<Record<keyof DaemonCounts, unknown>> | null | undefined): DaemonCounts {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_COUNTS };
  const out: DaemonCounts = { ...EMPTY_COUNTS };
  for (const key of Object.keys(EMPTY_COUNTS) as Array<keyof DaemonCounts>) {
    out[key] = Number(raw[key]) || 0;
  }
  return out;
}

export function normalizeCountsByApp(
  raw: Readonly<Record<string, Partial<Record<keyof DaemonCounts, unknown>>>> | null | undefined,
): Record<string, DaemonCounts> {
  const out: Record<string, DaemonCounts> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [appId, val] of Object.entries(raw)) {
    if (appId.trim()) out[appId] = normalizeCounts(val);
  }
  return out;
}

export function appBucketUrgency(appId: string): { actionable: number; active: number; open: number; total: number } {
  const c = appId ? store.countsByApp[appId] || EMPTY_COUNTS : store.counts;
  const actionable = (Number(c.needsHuman) || 0) + (Number(c.readyReview) || 0) + (Number(c.triaging) || 0);
  const active = (Number(c.inProgress) || 0) + (Number(c.queued) || 0);
  const open = actionable + active + (Number(c.needsInfo) || 0);
  const total = open + (Number(c.collected) || 0) + (Number(c.deferred) || 0) + (Number(c.shipped) || 0) + (Number(c.dropped) || 0);
  return { actionable, active, open, total };
}

export function isActiveStatus(status: string | undefined): status is ActiveWorkOrderStatus {
  return Boolean(status && Object.prototype.hasOwnProperty.call(ACTIVE_STATUS_RANK, status));
}

export const triagingCount = (): number => Number(store.counts.triaging) || 0;
export const pendingActionableCount = (): number =>
  (Number(store.counts.needsHuman) || 0) + (Number(store.counts.readyReview) || 0);
export const actionableCount = (): number => pendingActionableCount() + triagingCount();
export const collectedCount = (): number => Number(store.counts.collected) || 0;
export const runningCount = (): number => (Number(store.counts.inProgress) || 0) + triagingCount();
export const activeCount = (): number => runningCount() + (Number(store.counts.queued) || 0);
export const bucketCount = (key: BucketKey | string): number => {
  const c = store.filteredCounts;
  if (key === 'actionable') return (Number(c.needsHuman) || 0) + (Number(c.readyReview) || 0) + (Number(c.triaging) || 0);
  if (key === 'active') return (Number(c.inProgress) || 0) + (Number(c.queued) || 0);
  if (key === 'waiting') return Number(c.needsInfo) || 0;
  if (key === 'requirements') return Number(c.collected) || 0;
  if (key === 'deferred') return Number(c.deferred) || 0;
  if (key === 'archived') return (Number(c.shipped) || 0) + (Number(c.dropped) || 0);
  if (key === 'all') {
    return (
      (Number(c.totalOpen) || 0) +
      (Number(c.collected) || 0) +
      (Number(c.deferred) || 0) +
      (Number(c.shipped) || 0) +
      (Number(c.dropped) || 0)
    );
  }
  return 0;
};

const REQUIREMENT_PRIORITY_RANK: Readonly<Record<string, number>> = { high: 0, medium: 1, low: 2 };
const reqPriorityRank = (priority: string | null | undefined): number =>
  priority && Object.prototype.hasOwnProperty.call(REQUIREMENT_PRIORITY_RANK, priority)
    ? REQUIREMENT_PRIORITY_RANK[priority]!
    : 3;

export function sortRequirements(items: readonly WorkOrderSummary[]): WorkOrderSummary[] {
  return [...items].sort(
    (a, b) =>
      reqPriorityRank(a.priority) - reqPriorityRank(b.priority) ||
      parseIsoMs(b.updatedAt) - parseIsoMs(a.updatedAt) ||
      parseIsoMs(b.createdAt) - parseIsoMs(a.createdAt) ||
      a.workOrderId.localeCompare(b.workOrderId),
  );
}

export function getNotchActiveItems(): WorkOrderSummary[] {
  const seen = new Set<string>();
  const list: WorkOrderSummary[] = [];
  for (const src of [store.active, store.actionable]) {
    for (const item of src) {
      if (!item || !item.workOrderId || seen.has(item.workOrderId) || !isActiveStatus(item.status)) continue;
      seen.add(item.workOrderId);
      list.push(item);
    }
  }
  return list.sort(
    (a, b) =>
      ACTIVE_STATUS_RANK[a.status as ActiveWorkOrderStatus] - ACTIVE_STATUS_RANK[b.status as ActiveWorkOrderStatus],
  );
}

export function getNotchRequirementItems(): WorkOrderSummary[] {
  const excluded = new Set<string>();
  for (const item of getNotchActiveItems()) excluded.add(item.workOrderId);
  for (const item of store.actionable) {
    if (item?.workOrderId && item.status !== 'triaging') excluded.add(item.workOrderId);
  }
  const seen = new Set<string>();
  const list: WorkOrderSummary[] = [];
  for (const item of store.requirements) {
    if (!item || !item.workOrderId || seen.has(item.workOrderId) || excluded.has(item.workOrderId)) continue;
    if (!isOpenOrder(item) || !isRequirementOrder(item)) continue;
    seen.add(item.workOrderId);
    list.push(item);
  }
  return sortRequirements(list);
}

export function syncRunningActivity(now = Date.now()): void {
  const activeItems = getNotchActiveItems();
  const countActive = activeCount();
  const activeIdSet = new Set(activeItems.map(it => it.workOrderId));
  const openReqItems = sortRequirements(
    store.requirements.filter(
      it => it && it.workOrderId && !activeIdSet.has(it.workOrderId) && isOpenOrder(it) && isRequirementOrder(it),
    ),
  );
  const countReq = Math.max(collectedCount(), openReqItems.length);
  const hasActive = activeItems.length > 0 || countActive > 0;
  const hasReq = openReqItems.length > 0 || countReq > 0;
  if (!hasActive && !hasReq) {
    ui.runningActivity = undefined;
    ui.runningActivityIds = [];
    return;
  }
  const currIds: string[] = [];
  if (activeItems.length) {
    for (const it of activeItems) currIds.push(`active:${it.workOrderId}`);
  } else if (countActive > 0) {
    currIds.push(`active-count:${countActive}`);
  }
  if (openReqItems.length) {
    for (const it of openReqItems) currIds.push(`req:${it.workOrderId}`);
  } else if (countReq > 0) {
    currIds.push(`req-count:${countReq}`);
  }
  const prevSet = new Set(ui.runningActivityIds);
  const hasNew = currIds.some(id => !prevSet.has(id));
  if (!ui.runningActivity || ui.runningActivity.expiresAt <= now || hasNew) {
    ui.runningActivity = { id: `sb-active-${currIds[0]}-${now}`, expiresAt: now + RUNNING_ACTIVITY_TTL_MS };
  } else if (ui.runningActivity.expiresAt - now < RUNNING_ACTIVITY_RENEW_MS) {
    ui.runningActivity = { id: ui.runningActivity.id, expiresAt: now + RUNNING_ACTIVITY_TTL_MS };
  }
  ui.runningActivityIds = currIds;
}

export function findSummaryById(id: string | null | undefined): WorkOrderSummary | null {
  if (!id) return null;
  return (
    store.items.find(it => it && it.workOrderId === id) ||
    store.actionable.find(it => it && it.workOrderId === id) ||
    store.active.find(it => it && it.workOrderId === id) ||
    store.requirements.find(it => it && it.workOrderId === id) ||
    null
  );
}

/** Resolve a related work-order ID or cloud feedback thread ID against loaded summaries. */
export function resolveRelatedWorkOrder(refId: string | null | undefined): WorkOrderSummary | null {
  const ref = String(refId || '').trim();
  if (!ref) return null;
  const pools = [store.items, store.actionable, store.active, store.requirements];
  for (const list of pools) {
    for (const it of list) {
      if (!it || !it.workOrderId) continue;
      if (
        it.workOrderId === ref ||
        it.primaryThreadId === ref ||
        (Array.isArray(it.threadIds) && it.threadIds.includes(ref))
      ) {
        return it;
      }
    }
  }
  return null;
}

export function resolveAssetUrl(raw: string | null | undefined): string {
  const url = String(raw || '').trim();
  if (!url) return '';
  return /^(https?:|data:|metrix-image:)/i.test(url) ? url : cfg.origin + (url.startsWith('/') ? url : '/' + url);
}

export async function copyText(val: unknown, label?: string): Promise<void> {
  const str = String(val || '');
  if (!str) return;
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': new Blob([str], { type: 'text/plain' }) })]);
    } else if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(str);
    }
    showToast(label || '已复制', 'success');
  } catch {
    showToast('复制失败', 'error');
  }
}
