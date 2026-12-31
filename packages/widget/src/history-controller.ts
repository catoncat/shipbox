import { isPlaceholderFeedbackText } from '../../core/src/placeholder.ts';
import type { ReporterThreadDetail, ReporterThreadSummary } from '../../core/src/types.ts';
import { formatApiError, WidgetApiError, type WidgetApiClient } from './api-client.ts';
import type { DraftStore } from './draft-store.ts';
import { DEFAULT_WIDGET_I18N, type WidgetI18n } from './i18n.ts';
import type { FeedbackSheetController } from './sheet.ts';
import { type SubmissionGuard, uploadCartItemsToEvidences } from './submit-flow.ts';
import {
  getThreadGroup,
  type HistoryFilter,
  type HistoryKindFilter,
  type HistoryScope,
  type HistoryState,
  type ReleaseNoteLinkedThread,
} from './types-local.ts';

export interface HistoryControllerDeps {
  readonly api: WidgetApiClient;
  readonly drafts: DraftStore;
  readonly submitGuard: SubmissionGuard;
  readonly getSheet: () => FeedbackSheetController;
  readonly getEpoch: () => number;
  readonly isDestroyed: () => boolean;
  readonly syncUi: () => void;
  readonly showToast: (msg: string) => void;
  readonly onItemsSynced?: (items: readonly ReporterThreadSummary[]) => void;
  readonly onThreadOpened?: (thread: Pick<ReporterThreadSummary, 'id' | 'status' | 'updatedAt' | 'messageCount'>) => void;
  readonly runPerfMuted?: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly pollIntervalMs?: number;
  readonly i18n?: WidgetI18n;
}

export class HistoryController {
  private readonly i18n: WidgetI18n;
  readonly state: HistoryState = {
    loading: false,
    error: null,
    items: [],
    unreadCount: 0,
    markingRead: false,
    viewScope: 'self',
    scope: 'self',
    teamLoading: false,
    teamError: null,
    teamItems: [],
    shopFilter: 'all',
    sourceFilter: 'all',
    activeThread: null,
    detailLoading: false,
    filter: 'all',
    kindFilter: 'all',
    sort: 'updated',
  };

  private lastSyncMs = 0;
  private lastTeamSyncMs = 0;
  private historyReqSeq = 0;
  private teamReqSeq = 0;
  private initialInFlight = false;
  private pollTimer: number | null = null;
  private visibilityListener: (() => void) | null = null;

  constructor(private readonly deps: HistoryControllerDeps) {
    this.i18n = deps.i18n ?? DEFAULT_WIDGET_I18N;
  }

  getUnreadCount(): number { return this.state.unreadCount; }
  getThreadCount(): number { return this.state.items.length; }
  isInitialLoadInFlight(): boolean { return this.initialInFlight; }

  setActiveThread(thread: ReporterThreadDetail | null): void {
    this.state.activeThread = thread;
  }

  setFilter(next: HistoryFilter): void {
    if (next === this.state.filter) return;
    this.state.filter = next;
    this.deps.getSheet().renderHistory();
  }

  setKindFilter(next: HistoryKindFilter): void {
    if (next === this.state.kindFilter) return;
    this.state.kindFilter = next;
    this.deps.getSheet().renderHistory();
  }

  setSourceFilter(next: string): void {
    const normalized = next.trim() || 'all';
    if (normalized === this.state.sourceFilter) return;
    this.state.sourceFilter = normalized;
    this.deps.getSheet().renderHistory();
  }

  resetFilters(): void {
    if (this.state.filter === 'all' && this.state.kindFilter === 'all' && this.state.sourceFilter === 'all') return;
    this.state.filter = 'all';
    this.state.kindFilter = 'all';
    this.state.sourceFilter = 'all';
    this.deps.getSheet().renderHistory();
  }

  toggleSort(): void {
    this.state.sort = this.state.sort === 'updated' ? 'created' : 'updated';
    this.deps.getSheet().renderHistory();
  }

  setScope(next: HistoryScope): void {
    const effective: HistoryScope = next === 'team' && this.state.viewScope !== 'self' ? 'team' : 'self';
    if (effective === this.state.scope) return;
    this.state.scope = effective;
    this.state.filter = 'all';
    this.state.sourceFilter = 'all';
    if (effective === 'self') this.state.shopFilter = 'all';
    this.deps.getSheet().renderHistory();
    if (effective === 'team') void this.refreshTeam(this.state.teamItems.length === 0);
  }

  setShopFilter(shop: string): void {
    const next = shop.trim() || 'all';
    if (next === this.state.shopFilter) return;
    this.state.shopFilter = next;
    this.state.sourceFilter = 'all';
    this.deps.getSheet().renderHistory();
  }

  getScopeFilteredItems(): readonly ReporterThreadSummary[] {
    if (this.state.scope !== 'team') return this.state.items;
    if (this.state.shopFilter === 'all') return this.state.teamItems;
    return this.state.teamItems.filter(it => getThreadGroup(it) === this.state.shopFilter);
  }

  getAvailableSources(): { key: string; count: number }[] {
    const counts = new Map<string, number>();
    for (const it of this.getScopeFilteredItems()) {
      const src = it.source?.trim();
      if (!src) continue;
      counts.set(src, (counts.get(src) ?? 0) + 1);
    }
    return [...counts.entries()].map(([key, count]) => ({ key, count }));
  }

  getEffectiveSourceFilter(): string {
    if (this.state.sourceFilter === 'all') return 'all';
    const available = this.getAvailableSources();
    if (available.length <= 1 || !available.some(s => s.key === this.state.sourceFilter)) {
      return 'all';
    }
    return this.state.sourceFilter;
  }

  getActiveListItems(): readonly ReporterThreadSummary[] {
    const base = this.getScopeFilteredItems();
    const src = this.getEffectiveSourceFilter();
    if (src === 'all') return base;
    return base.filter(it => it.source?.trim() === src);
  }

  getPendingInquiries() {
    return this.state.items
      .filter(item => item.isMine && item.isInquiry && item.status === 'needs_info')
      .map(({ id, title, createdAt, unread }) => ({ id, title, createdAt, unread }));
  }

  async markInquiriesRead(): Promise<void> {
    const epoch = this.deps.getEpoch();
    const stale = () => this.deps.isDestroyed() || epoch !== this.deps.getEpoch();
    for (const { id, unread } of this.getPendingInquiries()) {
      if (stale()) return;
      if (!unread) continue;
      const thread = await this.deps.api.getMyThread(id);
      if (stale()) return;
      this.noteRead(thread);
    }
    if (!stale()) await this.refresh(true);
  }

  getReleaseNoteThreads(): Record<string, readonly ReleaseNoteLinkedThread[]> {
    const seen = new Set<string>();
    const map: Record<string, ReleaseNoteLinkedThread[]> = {};
    const addList = (list: readonly ReporterThreadSummary[], defaultMine: boolean) => {
      for (const it of list) {
        const noteId = it.releaseNoteId?.trim();
        if (!noteId || seen.has(it.id)) continue;
        seen.add(it.id);
        const group = getThreadGroup(it) || undefined;
        const entry: ReleaseNoteLinkedThread = {
          id: it.id,
          title: it.title,
          status: it.status,
          isMine: it.isMine !== undefined ? it.isMine : defaultMine,
          ...(it.author ? { author: it.author } : {}),
          ...(group ? { group } : {}),
          releaseNoteId: noteId,
        };
        if (!map[noteId]) map[noteId] = [];
        map[noteId].push(entry);
      }
    };
    addList(this.state.items, true);
    if (this.state.viewScope !== 'self') addList(this.state.teamItems, false);
    return map;
  }

  async ensureLoaded(): Promise<void> {
    if (this.state.items.length === 0 && !this.state.loading) {
      await this.refresh(true);
    }
    if (this.state.viewScope !== 'self' && this.state.teamItems.length === 0 && !this.state.teamLoading) {
      await this.refreshTeam(true);
    }
  }

  getTeamShops(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const it of this.state.teamItems) {
      const g = getThreadGroup(it);
      if (g && !seen.has(g)) {
        seen.add(g);
        out.push(g);
      }
    }
    return out.sort((a, b) => a.localeCompare(b, this.i18n.locale === 'zh' ? 'zh-CN' : 'en'));
  }

  startInitialLoad(): void {
    this.initialInFlight = true;
    void this.refresh(true).finally(() => {
      this.initialInFlight = false;
    });
    this.startPolling();
  }

  private hasActiveThreads(): boolean {
    return this.state.items.some(
      t => t.status === 'open' || t.status === 'in_progress' || t.status === 'needs_info',
    );
  }

  startPolling(): void {
    this.stopPolling();
    const intervalMs = this.deps.pollIntervalMs ?? 60_000;
    if (typeof window === 'undefined' || !Number.isFinite(intervalMs) || intervalMs <= 0) return;
    const clampedMs = Math.max(15_000, Math.floor(intervalMs));
    const idleIntervalMs = Math.max(clampedMs * 3, 180_000);
    if (typeof window.setInterval === 'function') {
      const handle = window.setInterval(() => {
        if (this.deps.isDestroyed()) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        const elapsed = Date.now() - this.lastSyncMs;
        if (this.hasActiveThreads() || elapsed >= idleIntervalMs) {
          void this.refresh(false);
        }
      }, clampedMs);
      (handle as unknown as { unref?: () => void })?.unref?.();
      this.pollTimer = handle;
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this.visibilityListener = () => {
        if (!this.deps.isDestroyed() && document.visibilityState !== 'hidden') {
          void this.refresh(false);
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }
  }

  stopPolling(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.visibilityListener && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
  }

  async refresh(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - this.lastSyncMs < 45_000) return;
    this.lastSyncMs = now;
    const reqEpoch = this.deps.getEpoch();
    const reqSeq = ++this.historyReqSeq;
    const sheet = this.deps.getSheet();
    this.state.loading = true;
    this.state.error = null;
    if (sheet.isOpen() && sheet.getActivePane() === 'history') sheet.renderHistory();
    else if (sheet.isOpen() && sheet.getActivePane() === 'req') sheet.renderRequirements();
    try {
      const { items, unreadCount, viewScope } = await this.deps.api.listMyThreads('self');
      if (this.deps.isDestroyed() || reqEpoch !== this.deps.getEpoch() || reqSeq !== this.historyReqSeq) return;
      this.state.items = items;
      this.state.unreadCount = unreadCount;
      this.state.viewScope = viewScope;
      if (viewScope === 'self' && this.state.scope === 'team') {
        this.state.scope = 'self';
        this.state.teamItems = [];
        this.state.shopFilter = 'all';
        this.state.sourceFilter = 'all';
      }
      const active = this.state.activeThread;
      const current = active && items.find(item => item.id === active.id);
      if (active && current && active.isMine !== false && sheet.isOpen() && sheet.getActivePane() === 'detail'
        && Date.parse(current.updatedAt) > Date.parse(active.updatedAt)) {
        const fresh = await this.deps.api.getMyThread(active.id).catch(() => null);
        if (this.deps.isDestroyed() || reqEpoch !== this.deps.getEpoch() || reqSeq !== this.historyReqSeq) return;
        if (fresh && active === this.state.activeThread && sheet.isOpen() && sheet.getActivePane() === 'detail') {
          this.displayThread(fresh);
          sheet.renderDetail();
        }
      }
      this.deps.onItemsSynced?.(items);
      try {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('shipbox:threads-updated'));
        }
      } catch {}
      const pane = sheet.isOpen() ? sheet.getActivePane() : null;
      if (this.state.scope === 'team' && pane === 'history') {
        void this.refreshTeam(force);
      } else if (viewScope !== 'self' && pane === 'req') {
        void this.refreshTeam(this.state.teamItems.length === 0 || force);
      }
    } catch (err) {
      if (this.deps.isDestroyed() || reqEpoch !== this.deps.getEpoch() || reqSeq !== this.historyReqSeq) return;
      this.state.error = formatApiError(err, this.i18n);
    } finally {
      if (!this.deps.isDestroyed() && reqEpoch === this.deps.getEpoch() && reqSeq === this.historyReqSeq) {
        this.state.loading = false;
        this.deps.syncUi();
        if (sheet.isOpen() && sheet.getActivePane() === 'history') sheet.renderHistory();
        else if (sheet.isOpen() && sheet.getActivePane() === 'req') sheet.renderRequirements();
      }
    }
  }

  async refreshTeam(force = false): Promise<void> {
    if (this.state.viewScope === 'self') return;
    const now = Date.now();
    if (!force && now - this.lastTeamSyncMs < 45_000) return;
    this.lastTeamSyncMs = now;
    const reqEpoch = this.deps.getEpoch();
    const reqSeq = ++this.teamReqSeq;
    const sheet = this.deps.getSheet();
    this.state.teamLoading = true;
    this.state.teamError = null;
    if (sheet.isOpen() && sheet.getActivePane() === 'history' && this.state.scope === 'team') sheet.renderHistory();
    try {
      const { items, unreadCount, viewScope } = await this.deps.api.listMyThreads('team');
      if (this.deps.isDestroyed() || reqEpoch !== this.deps.getEpoch() || reqSeq !== this.teamReqSeq) return;
      this.state.teamItems = items;
      this.state.unreadCount = unreadCount;
      this.state.viewScope = viewScope;
      if (this.state.shopFilter !== 'all' && !items.some(i => getThreadGroup(i) === this.state.shopFilter)) {
        this.state.shopFilter = 'all';
        this.state.sourceFilter = 'all';
      }
      try {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('shipbox:threads-updated'));
        }
      } catch {}
    } catch (err) {
      if (this.deps.isDestroyed() || reqEpoch !== this.deps.getEpoch() || reqSeq !== this.teamReqSeq) return;
      this.state.teamError = formatApiError(err, this.i18n);
    } finally {
      if (!this.deps.isDestroyed() && reqEpoch === this.deps.getEpoch() && reqSeq === this.teamReqSeq) {
        this.state.teamLoading = false;
        this.deps.syncUi();
        if (sheet.isOpen() && sheet.getActivePane() === 'history' && this.state.scope === 'team') sheet.renderHistory();
        else if (sheet.isOpen() && sheet.getActivePane() === 'req') sheet.renderRequirements();
      }
    }
  }

  private displayThread(thread: ReporterThreadDetail): void {
    this.state.activeThread = thread;
    this.noteRead(thread);
  }

  private noteRead(thread: ReporterThreadDetail): void {
    if (thread.isMine === false) return;
    for (const list of [this.state.items, this.state.teamItems]) {
      const summary = list.find(x => x.id === thread.id);
      if (!summary?.unread) continue;
      (summary as { unread: boolean }).unread = false;
      if (list === this.state.items) this.state.unreadCount = Math.max(0, this.state.unreadCount - 1);
    }
    this.deps.onThreadOpened?.({
      id: thread.id, status: thread.status, updatedAt: thread.updatedAt, messageCount: thread.messages.length,
    });
  }

  /** Fetching a thread marks it read on the inbox, so this works with every inbox version. */
  async markAllRead(): Promise<void> {
    if (this.state.markingRead) return;
    const reqEpoch = this.deps.getEpoch();
    const stale = (): boolean => this.deps.isDestroyed() || reqEpoch !== this.deps.getEpoch();
    const sheet = this.deps.getSheet();
    let queue: string[] = [];
    let failure: unknown = null;
    this.state.markingRead = true;
    sheet.renderHistory();
    try {
      // The count covers older reports than the list shows, so ask for as many as the inbox gives at once.
      const { items } = await this.deps.api.listMyThreads('self', undefined, 100);
      queue = items.filter(item => item.unread).map(item => item.id);
    } catch (err) {
      failure = err;
    }
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let id = queue.shift(); id && !failure && !stale(); id = queue.shift()) {
        try {
          const thread = await this.deps.api.getMyThread(id);
          if (!stale()) this.noteRead(thread);
        } catch (err) {
          failure = err;
        }
      }
    }));
    if (stale()) return;
    this.state.markingRead = false;
    if (failure) this.deps.showToast(formatApiError(failure, this.i18n));
    await this.refresh(true);
  }

  async openThreadDetail(threadId: string): Promise<void> {
    const sheet = this.deps.getSheet();
    if (this.deps.drafts.getFollowupOwnerThreadId() !== threadId) {
      this.deps.drafts.clearFollowupDraft(threadId);
      sheet.clearFollowupInput();
      sheet.renderFollowupStaged();
    }
    const reqEpoch = this.deps.getEpoch();
    this.state.detailLoading = true;
    this.state.activeThread = null;
    sheet.open('detail');
    this.deps.syncUi();
    try {
      const thread = await this.deps.api.getMyThread(threadId);
      if (
        this.deps.isDestroyed()
        || reqEpoch !== this.deps.getEpoch()
        || this.deps.drafts.getFollowupOwnerThreadId() !== threadId
      ) {
        return;
      }
      this.displayThread(thread);
    } catch (err) {
      if (!this.deps.isDestroyed() && reqEpoch === this.deps.getEpoch()) {
        this.deps.showToast(formatApiError(err, this.i18n));
        sheet.showPane('history');
      }
    } finally {
      if (
        !this.deps.isDestroyed()
        && reqEpoch === this.deps.getEpoch()
        && this.deps.drafts.getFollowupOwnerThreadId() === threadId
      ) {
        this.state.detailLoading = false;
        this.deps.syncUi();
        if (sheet.isOpen() && sheet.getActivePane() === 'detail') sheet.renderDetail();
      }
    }
  }

  async sendFollowupReply(text: string, actionFor?: string): Promise<void> {
    const active = this.state.activeThread;
    const staged = this.deps.drafts.getFollowupStaged();
    const trimmedText = text.trim();
    if (!active || (!trimmedText && staged.length === 0)) return;
    if (staged.length === 0 && isPlaceholderFeedbackText(trimmedText)) {
      this.deps.showToast(this.i18n.strings.validationFollowupEmpty);
      return;
    }
    const token = this.deps.submitGuard.begin();
    if (!token) return;
    const targetId = active.id;
    const sheet = this.deps.getSheet();
    this.deps.syncUi();
    const snapshotStaged = actionFor ? [] : [...staged];
    const clientMessageId = actionFor ? 'action_' + actionFor : this.deps.drafts.getOrCreateFollowupClientMsgId();
    try {
      const evidences = await uploadCartItemsToEvidences(this.deps.api, snapshotStaged, token.isStale, this.deps.runPerfMuted);
      if (!evidences || token.isStale()) return;
      const updated = await this.deps.api.replyMyThread(targetId, {
        body: text, actionFor,
        items: evidences,
        clientMessageId,
      });
      if (!token.isCurrentEpoch()) return;
      const sentIds = new Set(snapshotStaged.map(i => i.id));
      if (actionFor ? this.state.activeThread?.id === targetId : this.deps.drafts.commitSentFollowupItems(targetId, sentIds)) {
        if (!actionFor) sheet.clearFollowupInput();
        this.state.activeThread = updated;
        if (sheet.isOpen() && sheet.getActivePane() === 'detail') sheet.renderDetail();
      }
      void this.refresh(true);
      if (this.state.scope === 'team' || this.state.teamItems.length > 0) void this.refreshTeam(true);
      const s = this.i18n.strings;
      this.deps.showToast(actionFor && updated.status === 'resolved' ? s.toastConfirmed : s.toastFollowupSent);
    } catch (err) {
      if (!token.isCurrentEpoch()) return;
      if (err instanceof WidgetApiError && err.status === 412 && this.state.activeThread?.id === targetId) {
        this.deps.showToast(this.i18n.strings.toastChanged);
        if (sheet.isOpen() && sheet.getActivePane() === 'detail') await this.openThreadDetail(targetId);
      } else this.deps.showToast(formatApiError(err, this.i18n));
    } finally {
      token.release();
      if (!this.deps.isDestroyed()) this.deps.syncUi();
    }
  }

  resetForIdentitySwitch(): void {
    this.historyReqSeq += 1;
    this.teamReqSeq += 1;
    this.initialInFlight = false;
    this.lastSyncMs = 0;
    this.lastTeamSyncMs = 0;
    this.state.loading = false;
    this.state.items = [];
    this.state.unreadCount = 0;
    this.state.markingRead = false;
    this.state.viewScope = 'self';
    this.state.scope = 'self';
    this.state.teamLoading = false;
    this.state.teamError = null;
    this.state.teamItems = [];
    this.state.shopFilter = 'all';
    this.state.sourceFilter = 'all';
    this.state.activeThread = null;
    this.state.error = null;
    this.state.detailLoading = false;
    this.state.filter = 'all';
    this.state.kindFilter = 'all';
    this.state.sort = 'updated';
  }
}
