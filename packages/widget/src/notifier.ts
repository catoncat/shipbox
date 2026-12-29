import type { FeedbackStatus, ReporterThreadSummary } from '../../core/src/types.ts';
import { DEFAULT_WIDGET_I18N, escapeHtml, type WidgetI18n } from './i18n.ts';
import type { FeedbackNotification } from './types-local.ts';

const MAX_SEEN_ENTRIES = 80;
const PROGRESS_CARD_MS = 8_000;

const PRIORITY_BY_KIND: Record<FeedbackNotification['kind'], number> = {
  needs_info: 0,
  resolved: 1,
  wontfix: 2,
  reply: 3,
  in_progress: 4,
};

function badgeLabel(kind: FeedbackNotification['kind'], i18n: WidgetI18n): string {
  const s = i18n.strings;
  if (kind === 'needs_info') return s.notifBadgeNeedsInfo;
  if (kind === 'resolved') return s.notifBadgeResolved;
  if (kind === 'wontfix') return s.notifBadgeWontfix;
  if (kind === 'in_progress') return s.notifBadgeInProgress;
  return s.notifBadgeReply;
}

function seenStorageKey(appId: string, scopeKey: string): string {
  return `shipbox_notif_seen_v1:${appId}:${scopeKey}`;
}

export function threadNotificationSignature(t: Pick<ReporterThreadSummary, 'status' | 'updatedAt' | 'messageCount'>): string {
  return `${t.status}|${t.updatedAt}|${t.messageCount}`;
}

/** Stored while the host was told about a change but the reporter has not opened or closed its card. */
function waitingMark(sig: string): string {
  return `waiting:${sig}`;
}

function classifyKind(status: FeedbackStatus): FeedbackNotification['kind'] {
  if (status === 'needs_info') return 'needs_info';
  if (status === 'resolved') return 'resolved';
  if (status === 'wontfix') return 'wontfix';
  if (status === 'in_progress') return 'in_progress';
  return 'reply';
}

function summarizeNotification(
  t: ReporterThreadSummary,
  kind: FeedbackNotification['kind'],
  i18n: WidgetI18n,
): string {
  const s = i18n.strings;
  const progress = t.progressNote?.trim();
  const excerpt = t.excerpt?.trim();
  if (kind === 'needs_info') return excerpt || progress || s.notifSummaryNeedsInfo;
  if (kind === 'resolved') return progress || excerpt || s.notifSummaryResolved;
  if (kind === 'wontfix') return progress || excerpt || s.notifSummaryWontfix;
  if (kind === 'in_progress') return progress || s.notifSummaryInProgress;
  return progress || excerpt || s.notifSummaryReply;
}

function loadSeenMap(key: string): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function saveSeenMap(key: string, map: Record<string, string>): void {
  const entries = Object.entries(map);
  const trimmed = entries.length > MAX_SEEN_ENTRIES
    ? Object.fromEntries(entries.slice(entries.length - MAX_SEEN_ENTRIES))
    : map;
  try {
    window.localStorage.setItem(key, JSON.stringify(trimmed));
  } catch {}
}

export interface NotifierOptions {
  readonly appId: string;
  readonly initialScopeKey: string;
  readonly position: 'bottom-right' | 'bottom-left';
  readonly triggerMode: 'pill' | 'menu';
  readonly enabled: boolean;
  readonly isSuppressed: () => boolean;
  readonly onOpenThread: (threadId: string) => void;
  readonly onNotify?: (notification: FeedbackNotification) => void;
  readonly i18n?: WidgetI18n;
}

export class FeedbackNotifierController {
  readonly el: HTMLDivElement;
  private readonly i18n: WidgetI18n;
  private readonly dotEl: HTMLSpanElement;
  private readonly badgeEl: HTMLSpanElement;
  private readonly extraEl: HTMLSpanElement;
  private readonly titleEl: HTMLDivElement;
  private readonly bodyEl: HTMLDivElement;
  private readonly closeBtn: HTMLButtonElement;

  private storageKey: string;
  private seenMap: Record<string, string>;
  private items: readonly ReporterThreadSummary[] = [];
  private activeThreadId: string | null = null;
  private shownKey = '';
  private hideTimer: number | null = null;
  private hovered = false;
  /** A card opened or closed in another tab is done here too. */
  private readonly onStorage = (e: StorageEvent): void => {
    if (e.key !== this.storageKey) return;
    this.seenMap = loadSeenMap(this.storageKey);
    this.present();
  };

  constructor(private readonly opts: NotifierOptions) {
    this.i18n = opts.i18n ?? DEFAULT_WIDGET_I18N;
    const s = this.i18n.strings;
    this.storageKey = seenStorageKey(opts.appId, opts.initialScopeKey);
    this.seenMap = loadSeenMap(this.storageKey);

    this.el = document.createElement('div');
    this.el.className = 'sb-notif';
    this.el.dataset.position = opts.position;
    this.el.dataset.mode = opts.triggerMode;
    this.el.setAttribute('role', 'status');
    this.el.setAttribute('aria-live', 'polite');
    this.el.innerHTML =
      '<div class="sb-notif-head">'
      + '<span class="sb-notif-dot" data-role="dot"></span>'
      + '<span class="sb-notif-badge" data-role="badge"></span>'
      + '<span class="sb-notif-extra" data-role="extra"></span>'
      + `<button type="button" class="sb-notif-close" data-act="close" aria-label="${escapeHtml(s.notifCloseAria)}">×</button>`
      + '</div>'
      + '<div class="sb-notif-title" data-role="title"></div>'
      + '<div class="sb-notif-body" data-role="body"></div>'
      + `<div class="sb-notif-foot"><span>${escapeHtml(s.notifFooter)}</span></div>`;

    this.dotEl = this.el.querySelector('[data-role="dot"]') as HTMLSpanElement;
    this.badgeEl = this.el.querySelector('[data-role="badge"]') as HTMLSpanElement;
    this.extraEl = this.el.querySelector('[data-role="extra"]') as HTMLSpanElement;
    this.titleEl = this.el.querySelector('[data-role="title"]') as HTMLDivElement;
    this.bodyEl = this.el.querySelector('[data-role="body"]') as HTMLDivElement;
    this.closeBtn = this.el.querySelector('[data-act="close"]') as HTMLButtonElement;

    this.closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.dismiss();
    });
    this.el.addEventListener('click', () => {
      const tid = this.activeThreadId;
      this.hide();
      if (tid) this.opts.onOpenThread(tid);
    });
    this.el.addEventListener('pointerenter', (e) => {
      if (e.pointerType !== 'mouse') return;
      this.hovered = true;
      this.clearHideTimer();
    });
    this.el.addEventListener('pointerleave', (e) => {
      if (e.pointerType !== 'mouse') return;
      this.hovered = false;
      if (this.el.dataset.kind === 'in_progress' && this.activeThreadId) this.scheduleDismiss();
    });
    window.addEventListener('storage', this.onStorage);
  }

  private clearHideTimer(): void {
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }

  private scheduleDismiss(): void {
    this.clearHideTimer();
    if (this.hovered) return;
    const handle = window.setTimeout(() => {
      this.hideTimer = null;
      this.dismiss();
    }, PROGRESS_CARD_MS);
    (handle as unknown as { unref?: () => void })?.unref?.();
    this.hideTimer = handle;
  }

  private hide(): void {
    this.clearHideTimer();
    this.activeThreadId = null;
    this.shownKey = '';
    this.el.classList.remove('show');
  }

  markSeen(thread: Pick<ReporterThreadSummary, 'id' | 'status' | 'updatedAt' | 'messageCount'>): void {
    const sig = threadNotificationSignature(thread);
    if (this.seenMap[thread.id] === sig) return;
    this.seenMap[thread.id] = sig;
    saveSeenMap(this.storageKey, this.seenMap);
  }

  /** The reporter knows about every waiting change, so none of them needs a card any more. */
  dismiss(): void {
    const waiting = this.waitingItems();
    for (const item of waiting) this.seenMap[item.id] = threadNotificationSignature(item);
    if (waiting.length > 0) saveSeenMap(this.storageKey, this.seenMap);
    this.hide();
  }

  ingestThreads(items: readonly ReporterThreadSummary[]): void {
    this.items = items;
    const fresh = this.waitingItems().filter(
      item => this.seenMap[item.id] !== waitingMark(threadNotificationSignature(item)),
    );
    if (fresh.length > 0) {
      for (const item of fresh) this.seenMap[item.id] = waitingMark(threadNotificationSignature(item));
      saveSeenMap(this.storageKey, this.seenMap);
      for (const item of fresh) {
        try { this.opts.onNotify?.(this.describe(item)); } catch {}
      }
    }
    this.present();
  }

  /** Shows the most urgent waiting change. Only progress leaves by itself: a question or a result stays until it is opened or closed. */
  present(): void {
    const waiting = this.waitingItems();
    const top = waiting[0];
    if (!top || !this.opts.enabled || this.opts.isSuppressed()) {
      this.hide();
      return;
    }
    const key = `${top.id}|${threadNotificationSignature(top)}|${waiting.length}`;
    if (key === this.shownKey) return;
    this.shownKey = key;
    this.showCard(this.describe(top), waiting.length - 1);
  }

  private waitingItems(): ReporterThreadSummary[] {
    return this.items
      .filter(item => item.unread && this.seenMap[item.id] !== threadNotificationSignature(item))
      .sort((a, b) =>
        PRIORITY_BY_KIND[classifyKind(a.status)] - PRIORITY_BY_KIND[classifyKind(b.status)]
        || Date.parse(b.updatedAt || '0') - Date.parse(a.updatedAt || '0'));
  }

  private describe(item: ReporterThreadSummary): FeedbackNotification {
    const kind = classifyKind(item.status);
    return {
      threadId: item.id,
      title: item.title || item.pageTitle || this.i18n.strings.notifDefaultTitle,
      status: item.status,
      kind,
      summary: summarizeNotification(item, kind, this.i18n),
      updatedAt: item.updatedAt,
    };
  }

  private showCard(notif: FeedbackNotification, extraCount: number): void {
    this.activeThreadId = notif.threadId;
    this.el.dataset.kind = notif.kind;
    this.dotEl.className = `sb-notif-dot ${notif.status}`;
    this.badgeEl.textContent = badgeLabel(notif.kind, this.i18n);
    this.extraEl.textContent = extraCount > 0 ? this.i18n.formatNotifExtra(extraCount) : '';
    this.titleEl.textContent = notif.title;
    this.bodyEl.textContent = notif.summary;
    this.el.classList.add('show');
    if (notif.kind === 'in_progress') this.scheduleDismiss();
    else this.clearHideTimer();
  }

  switchScope(nextScopeKey: string): void {
    this.hide();
    this.items = [];
    this.storageKey = seenStorageKey(this.opts.appId, nextScopeKey);
    this.seenMap = loadSeenMap(this.storageKey);
  }

  destroy(): void {
    window.removeEventListener('storage', this.onStorage);
    this.hide();
  }
}
