import { LOCK_ICON_SVG } from './audience-toggle.ts';
import type { FeedbackKind, FeedbackStatus, ReporterThreadSummary } from '../../core/src/types.ts';
import type { WidgetApiClient } from './api-client.ts';
import { DEFAULT_WIDGET_I18N, escapeHtml, type WidgetI18n } from './i18n.ts';
import { getStatusLabel, isDarkContainer, mountAsyncThumb, resetLazyThumbObserver } from './sheet-views.ts';
import {
  formatRelativeActionTime,
  getThreadGroup,
  type HistoryFilter,
  type HistoryKindFilter,
  type HistorySort,
  type HistoryState,
  isGroupViewScope,
} from './types-local.ts';

const EMPTY_HIST_ICON_SVG =
  '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
  + '<rect x="3.5" y="4.5" width="17" height="15" rx="3" stroke="currentColor" stroke-width="1.5"/>'
  + '<path d="M3.5 13.5H8.5L10 15.5H14L15.5 13.5H20.5" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';

function parseTimestamp(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function statusTier(status: FeedbackStatus): number {
  if (status === 'needs_info') return 0;
  if (status === 'open' || status === 'in_progress') return 1;
  return 2;
}

export function matchesHistoryKind(
  itemKind: FeedbackKind | undefined,
  kindFilter: HistoryKindFilter,
): boolean {
  if (kindFilter === 'all') return true;
  const normalized: FeedbackKind = itemKind === 'requirement' ? 'requirement' : 'feedback';
  return normalized === kindFilter;
}

export function matchesHistoryFilter(status: FeedbackStatus, filter: HistoryFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'needs_info') return status === 'needs_info';
  if (filter === 'active') return status === 'open' || status === 'in_progress';
  return status === 'resolved' || status === 'wontfix';
}

export function countHistoryKinds(items: readonly ReporterThreadSummary[]): Record<HistoryKindFilter, number> {
  const counts: Record<HistoryKindFilter, number> = { all: items.length, feedback: 0, requirement: 0 };
  for (const it of items) {
    if (it.kind === 'requirement') counts.requirement += 1;
    else counts.feedback += 1;
  }
  return counts;
}

export function countHistoryBuckets(items: readonly ReporterThreadSummary[]): Record<HistoryFilter, number> {
  const counts: Record<HistoryFilter, number> = { all: items.length, active: 0, needs_info: 0, closed: 0 };
  for (const it of items) {
    if (it.status === 'needs_info') counts.needs_info += 1;
    else if (it.status === 'open' || it.status === 'in_progress') counts.active += 1;
    else counts.closed += 1;
  }
  return counts;
}

export function sortHistoryItems(
  items: readonly ReporterThreadSummary[],
  filter: HistoryFilter,
  sort: HistorySort,
  kindFilter: HistoryKindFilter = 'all',
): ReporterThreadSummary[] {
  const filtered = items.filter(
    it => matchesHistoryKind(it.kind, kindFilter) && matchesHistoryFilter(it.status, filter),
  );
  return filtered.sort((a, b) => {
    if (sort === 'created') {
      return (parseTimestamp(b.createdAt) - parseTimestamp(a.createdAt))
        || (parseTimestamp(b.updatedAt) - parseTimestamp(a.updatedAt));
    }
    if (filter === 'all') {
      const tierDiff = statusTier(a.status) - statusTier(b.status);
      if (tierDiff !== 0) return tierDiff;
    }
    return (parseTimestamp(b.updatedAt) - parseTimestamp(a.updatedAt))
      || (parseTimestamp(b.createdAt) - parseTimestamp(a.createdAt));
  });
}

function isExcerptDistinct(title: string, excerpt: string): boolean {
  const t = title.replace(/\s+/g, ' ').replace(/[….]+$/g, '').trim();
  const e = excerpt.replace(/\s+/g, ' ').replace(/[….]+$/g, '').trim();
  if (!e || e === t) return false;
  if (t.length >= 8 && (e.startsWith(t) || t.startsWith(e))) {
    return e.length > t.length + 6;
  }
  return true;
}

function createHistoryRow(
  item: ReporterThreadSummary,
  sort: HistorySort,
  api: WidgetApiClient,
  dark: boolean,
  showAuthor: boolean,
  scrollRoot: HTMLElement,
  i18n: WidgetI18n,
  onOpenThread: (id: string) => void,
  markAdminsOnly = false,
): HTMLDivElement {
  const s = i18n.strings;
  const isReq = item.kind === 'requirement';
  const row = document.createElement('div');
  row.className =
    'sb-hist-row'
    + (item.unread ? ' unread-row' : '')
    + (item.status === 'needs_info' && item.isMine !== false && !isReq ? ' needs-you' : '')
    + (item.status === 'resolved' || item.status === 'wontfix' ? ' closed-row' : '');

  const body = document.createElement('div');
  body.className = 'sb-hist-body';

  const title = document.createElement('div');
  title.className = 'sb-hist-title';
  if (item.unread) {
    const unreadDot = document.createElement('span');
    unreadDot.className = 'sb-unread-dot';
    unreadDot.setAttribute('aria-label', s.historyUnreadAria);
    title.appendChild(unreadDot);
  }
  if (isReq) {
    const badge = document.createElement('span');
    badge.className = 'sb-kind-badge';
    badge.dataset.kindBadge = 'requirement';
    badge.textContent = s.reqBadgeShort;
    title.appendChild(badge);
  }
  if (markAdminsOnly && item.isMine !== false && item.audience === 'admins') {
    const lock = document.createElement('span');
    lock.className = 'sb-row-lock';
    lock.setAttribute('data-tip', s.audienceAdmins);
    lock.setAttribute('aria-label', s.audienceAdmins);
    lock.innerHTML = LOCK_ICON_SVG;
    title.appendChild(lock);
  }
  title.appendChild(document.createTextNode(item.title));
  body.appendChild(title);

  if (isExcerptDistinct(item.title, item.excerpt)) {
    const excerpt = document.createElement('div');
    excerpt.className = 'sb-hist-excerpt';
    excerpt.textContent = item.excerpt;
    body.appendChild(excerpt);
  }

  const meta = document.createElement('div');
  meta.className = 'sb-hist-meta';

  const dot = document.createElement('span');
  dot.className = `sb-status-dot ${item.status}`;
  const statusEl = document.createElement('span');
  statusEl.className =
    `sb-hist-status ${item.status}`
    + (item.status === 'needs_info' && (item.isMine === false || isReq) ? ' is-team' : '');
  statusEl.textContent = getStatusLabel(item.status, item.kind, item.isMine === false, i18n);

  const sep1 = document.createElement('span');
  sep1.className = 'sb-meta-sep';
  sep1.textContent = '·';

  const pageEl = document.createElement('span');
  pageEl.className = 'sb-hist-page';
  pageEl.textContent = [i18n.formatSource(item.source), item.pageTitle || item.route].filter(Boolean).join(' · ');

  const sep2 = document.createElement('span');
  sep2.className = 'sb-meta-sep';
  sep2.textContent = '·';

  const timeEl = document.createElement('span');
  timeEl.className = 'sb-hist-time';
  const timeIso = sort === 'created' ? item.createdAt : item.updatedAt;
  timeEl.textContent = formatRelativeActionTime(timeIso, sort === 'created' ? 'created' : 'updated', i18n);

  meta.append(dot, statusEl);
  const contributorCount = item.contributors?.length ?? 0;
  if (isReq && contributorCount > 1) {
    const sepC = document.createElement('span');
    sepC.className = 'sb-meta-sep';
    sepC.textContent = '·';
    const contribEl = document.createElement('span');
    contribEl.className = 'sb-hist-contrib';
    contribEl.textContent = i18n.formatContributors(contributorCount);
    meta.append(sepC, contribEl);
  }
  const group = getThreadGroup(item);
  if (showAuthor && (item.author || group)) {
    const sepA = document.createElement('span');
    sepA.className = 'sb-meta-sep';
    sepA.textContent = '·';
    const authorEl = document.createElement('span');
    authorEl.className = 'sb-hist-author';
    authorEl.textContent = [item.author, group].filter(Boolean).join(' · ');
    meta.append(sepA, authorEl);
  }
  meta.append(sep1, pageEl, sep2, timeEl);
  body.appendChild(meta);
  row.appendChild(body);

  if (item.thumbAssetId || item.thumbAnnotation) {
    const thumb = document.createElement('div');
    thumb.className = 'sb-hist-thumb';
    mountAsyncThumb(api, thumb, item.thumbAssetId, item.thumbAnnotation, dark, {
      scrollRoot,
      width: 56,
      height: 40,
    });
    row.appendChild(thumb);
  }

  row.addEventListener('click', () => onOpenThread(item.id));
  return row;
}

export function renderHistoryView(
  container: HTMLElement,
  api: WidgetApiClient,
  hist: HistoryState,
  view: { filter: HistoryFilter; kindFilter?: HistoryKindFilter; sort: HistorySort },
  handlers: {
    onOpenThread: (id: string) => void;
    onRetry: () => void;
    onResetFilter?: () => void;
    onMarkAllRead?: () => void;
    readonly i18n?: WidgetI18n;
    /** Show a lock on the viewer's own admins-only submissions (only meaningful for group members). */
    readonly markAdminsOnly?: boolean;
  },
): void {
  const i18n = handlers.i18n ?? DEFAULT_WIDGET_I18N;
  const s = i18n.strings;
  const kindFilter: HistoryKindFilter = view.kindFilter ?? hist.kindFilter ?? 'all';
  resetLazyThumbObserver(container);
  container.innerHTML = '';
  const isTeam = hist.scope === 'team';
  const rawItems = isTeam ? hist.teamItems : hist.items;
  const scopedItems = isTeam && hist.shopFilter !== 'all'
    ? rawItems.filter(it => getThreadGroup(it) === hist.shopFilter)
    : rawItems;
  const loading = isTeam ? hist.teamLoading : hist.loading;
  const error = isTeam ? hist.teamError : hist.error;

  if (loading && rawItems.length === 0) {
    const el = document.createElement('div');
    el.className = 'sb-empty';
    el.textContent = isTeam ? s.historyLoadingTeam : s.historyLoadingSelf;
    container.appendChild(el);
    return;
  }

  if (error && rawItems.length === 0) {
    const el = document.createElement('div');
    el.className = 'sb-empty';
    const strong = document.createElement('strong');
    strong.textContent = s.historyLoadErrorTitle;
    const msg = document.createElement('span');
    msg.textContent = error;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'sb-btn-primary';
    retry.style.marginTop = '12px';
    retry.textContent = s.actionRetry;
    retry.addEventListener('click', handlers.onRetry);
    el.append(strong, msg, retry);
    container.appendChild(el);
    return;
  }

  if (rawItems.length === 0) {
    const el = document.createElement('div');
    el.className = 'sb-empty';
    el.innerHTML = isTeam
      ? `<div class="sb-empty-icon">${EMPTY_HIST_ICON_SVG}</div>`
        + `<strong>${escapeHtml(isGroupViewScope(hist.viewScope) ? s.historyEmptyGroupTitle : s.historyEmptyTeamTitle)}</strong>`
        + `<span>${escapeHtml(s.historyEmptyTeamDesc)}</span>`
      : `<div class="sb-empty-icon">${EMPTY_HIST_ICON_SVG}</div>`
        + `<strong>${escapeHtml(s.historyEmptySelfTitle)}</strong>`
        + `<span>${escapeHtml(s.historyEmptySelfDesc)}</span>`;
    container.appendChild(el);
    return;
  }

  if (!isTeam && handlers.onMarkAllRead && hist.unreadCount > 0) {
    const bar = document.createElement('div');
    bar.className = 'sb-unread-bar';
    const label = document.createElement('span');
    label.textContent = i18n.formatUnreadCount(hist.unreadCount);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sb-link-btn';
    btn.textContent = s.historyMarkAllRead;
    btn.disabled = hist.markingRead;
    btn.addEventListener('click', handlers.onMarkAllRead);
    bar.append(label, btn);
    container.appendChild(bar);
  }

  const availableSources = new Set(scopedItems.map(it => it.source?.trim()).filter((v): v is string => !!v));
  const chosenSource = hist.sourceFilter && hist.sourceFilter !== 'all' && availableSources.size > 1 && availableSources.has(hist.sourceFilter)
    ? hist.sourceFilter
    : '';
  const ordered = sortHistoryItems(
    chosenSource ? scopedItems.filter(it => it.source?.trim() === chosenSource) : scopedItems,
    view.filter,
    view.sort,
    kindFilter,
  );
  if (ordered.length === 0) {
    const el = document.createElement('div');
    el.className = 'sb-empty sb-empty-compact';
    const strong = document.createElement('strong');
    strong.textContent = i18n.formatHistoryEmptyFiltered(view.filter, kindFilter);
    el.appendChild(strong);
    if (handlers.onResetFilter) {
      const reset = document.createElement('button');
      reset.type = 'button';
      reset.className = 'sb-link-btn sb-reset-filter';
      reset.textContent = s.historyResetFilter;
      reset.addEventListener('click', handlers.onResetFilter);
      el.appendChild(reset);
    }
    container.appendChild(el);
    return;
  }

  const dark = isDarkContainer(container);

  if (view.filter === 'all' && view.sort === 'updated') {
    const needsTitle = kindFilter === 'requirement'
      ? s.reqStatusNeedsInfo
      : (isTeam ? s.statusNeedsInfoTeam : s.statusNeedsInfo);
    const groups = [
      { key: 'needs_info', title: needsTitle, cls: kindFilter === 'requirement' ? '' : 'action-needed', items: ordered.filter(t => t.status === 'needs_info') },
      { key: 'active', title: s.filterActive, cls: '', items: ordered.filter(t => t.status === 'open' || t.status === 'in_progress') },
      { key: 'closed', title: s.filterClosed, cls: '', items: ordered.filter(t => t.status === 'resolved' || t.status === 'wontfix') },
    ].filter(g => g.items.length > 0);

    const showHeaders = groups.length > 1 || groups[0]?.key === 'needs_info';
    for (const g of groups) {
      if (showHeaders) {
        const head = document.createElement('div');
        head.className = `sb-sec-head ${g.cls}`.trim();
        const tSpan = document.createElement('span');
        tSpan.textContent = g.title;
        const cSpan = document.createElement('span');
        cSpan.className = 'sb-sec-cnt';
        cSpan.textContent = String(g.items.length);
        head.append(tSpan, cSpan);
        container.appendChild(head);
      }
      for (const item of g.items) {
        container.appendChild(createHistoryRow(item, view.sort, api, dark, isTeam, container, i18n, handlers.onOpenThread, Boolean(handlers.markAdminsOnly)));
      }
    }
    return;
  }

  for (const item of ordered) {
    container.appendChild(createHistoryRow(item, view.sort, api, dark, isTeam, container, i18n, handlers.onOpenThread, Boolean(handlers.markAdminsOnly)));
  }
}
