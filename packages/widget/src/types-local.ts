import { feedbackRoute } from '../../core/src/feedback-route.ts';
import type {
  ElementAnchor,
  FeedbackContext,
  FeedbackDiagnostics,
  FeedbackKind,
  FeedbackStatus,
  FeedbackViewport,
  ReporterThreadDetail,
  ReporterThreadSummary,
} from '../../core/src/types.ts';
import type { FrontendErrorMeta } from './error-beacon.ts';
import {
  DEFAULT_WIDGET_I18N,
  type WidgetI18n,
  type WidgetLocaleOption,
  type WidgetStrings,
} from './i18n.ts';

export type { FrontendErrorMeta };

export type PendingInquiry = Pick<ReporterThreadSummary, 'id' | 'title' | 'createdAt' | 'unread'>;

export type WidgetPhase = 'idle' | 'browse' | 'capturing' | 'mark' | 'sheet';

export interface BoxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CartItem {
  page?: Record<string, string>;
  id: string;
  kind: 'frame' | 'file' | 'text';
  route: string;
  pageTitle: string;
  anchorLabel: string;
  note: string;
  ts: string;
  rect?: BoxRect;
  viewport?: FeedbackViewport;
  anchors?: readonly ElementAnchor[];
  diagnostics?: FeedbackDiagnostics;
  shotDataUrl?: string | null;
  thumbDataUrl?: string | null;
  file?: File;
  ext?: string;
  sizeBytes?: number;
  previewUrl?: string | null;
}

export interface FeedbackNotification {
  readonly threadId: string;
  readonly title: string;
  readonly status: FeedbackStatus;
  readonly kind: 'needs_info' | 'resolved' | 'wontfix' | 'reply' | 'in_progress';
  readonly summary: string;
  readonly updatedAt: string;
}

export interface ReleaseNoteInfo {
  readonly title: string;
  readonly date?: string;
}

export interface ReleaseNoteLinkedThread {
  readonly id: string;
  readonly title: string;
  readonly status: FeedbackStatus;
  readonly isMine: boolean;
  readonly author?: string;
  readonly group?: string;
  readonly releaseNoteId: string;
}

export interface ShipboxFeedbackOptions {
  endpoint: string;
  appId: string;
  ingestKey: string;
  readonly release?: string;
  readonly errorReporting?: boolean;
  reporterAssertion?: string;
  getReporterAssertion?: () => string | undefined;
  mode?: 'pill' | 'menu';
  label?: string;
  position?: 'bottom-right' | 'bottom-left';
  theme?: 'auto' | 'light' | 'dark';
  locale?: WidgetLocaleOption;
  strings?: Partial<WidgetStrings>;
  notifications?: boolean;
  pollIntervalMs?: number;
  getContext?: () => FeedbackContext | undefined;
  onSubmitted?: (res: { id: string; thread?: ReporterThreadDetail }) => void;
  onNotification?: (notification: FeedbackNotification) => void;
  onOpenReleaseNote?: (releaseNoteId: string, threadId: string) => void;
  resolveReleaseNote?: (releaseNoteId: string) => ReleaseNoteInfo | null;
}

export type FeedbackOpenTarget = 'sheet' | 'history' | 'cart' | 'mark' | 'req' | 'guide';

export interface ShipboxFeedbackState {
  readonly unreadCount: number;
  readonly cartCount: number;
  readonly threadCount: number;
}

export interface ShipboxFeedbackHandle {
  open(target?: FeedbackOpenTarget): Promise<void>;
  openRequirements(): Promise<void>;
  openThread(threadId: string): Promise<void>;
  close(): void;
  destroy(): void;
  setContext(ctx: FeedbackContext | undefined): void;
  setReporterAssertion(assertion: string | undefined): void;
  reportError(err: unknown, meta?: FrontendErrorMeta): void;
  getState(): ShipboxFeedbackState;
  subscribe(listener: (state: ShipboxFeedbackState) => void): () => void;
  getPendingInquiries(): readonly PendingInquiry[];
  markInquiriesRead(): Promise<void>;
  getReleaseNoteThreads(): Record<string, readonly ReleaseNoteLinkedThread[]>;
  ensureThreadsLoaded(): Promise<void>;
  setReleaseNoteHandlers(handlers: {
    onOpen?: (releaseNoteId: string, threadId: string) => void;
    resolve?: (releaseNoteId: string) => ReleaseNoteInfo | null;
  }): void;
}

export type SheetTab = 'cart' | 'req' | 'history' | 'detail' | 'guide';
export type UploadTarget = 'cart' | 'followup' | 'req';
export type HistoryFilter = 'all' | 'active' | 'needs_info' | 'closed';
export type HistoryKindFilter = 'all' | FeedbackKind;
export type HistorySort = 'updated' | 'created';
export type HistoryScope = 'self' | 'team';
export type ReporterViewScope = 'self' | 'group' | 'shop' | 'all';

export function isGroupViewScope(scope: ReporterViewScope): boolean {
  return scope === 'group' || scope === 'shop';
}

export function getThreadGroup(item: { readonly group?: string; readonly shop?: string }): string {
  const g = item.group?.trim();
  return g || item.shop?.trim() || '';
}

export interface HistoryState {
  loading: boolean;
  error: string | null;
  items: ReporterThreadSummary[];
  unreadCount: number;
  markingRead: boolean;
  viewScope: ReporterViewScope;
  scope: HistoryScope;
  teamLoading: boolean;
  teamError: string | null;
  teamItems: ReporterThreadSummary[];
  shopFilter: string;
  sourceFilter: string;
  activeThread: ReporterThreadDetail | null;
  detailLoading: boolean;
  filter: HistoryFilter;
  kindFilter: HistoryKindFilter;
  sort: HistorySort;
}

export const UPLOAD_ACCEPT_ATTR =
  '.png,.jpg,.jpeg,.webp,.pdf,.xlsx,.xls,.csv,.txt,.log,.md,.markdown,.docx,.pptx';

export const IMAGE_UPLOAD_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
]);

export const ALLOWED_UPLOAD_EXTS = new Set([
  ...IMAGE_UPLOAD_EXTS,
  'pdf',
  'xlsx',
  'xls',
  'csv',
  'txt',
  'log',
  'md',
  'markdown',
  'docx',
  'pptx',
]);

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

export function currentRouteString(): string {
  if (typeof window === 'undefined') return '/';
  const { pathname, search, hash } = window.location;
  return feedbackRoute(pathname + (search || '') + hash);
}

export function currentPageLabel(i18n: WidgetI18n = DEFAULT_WIDGET_I18N): string {
  if (typeof document === 'undefined') return i18n.strings.currentPageFallback;
  const heading = document.querySelector('h1, [role="heading"]')?.textContent?.trim();
  if (heading && heading.length <= 32) return heading;
  const title = document.title?.trim();
  if (title) return title.slice(0, 32);
  return currentRouteString();
}

export function formatRelativeTime(iso: string, i18n: WidgetI18n = DEFAULT_WIDGET_I18N): string {
  return i18n.formatRelativeTime(iso);
}

export function formatRelativeActionTime(
  iso: string,
  verb: 'updated' | 'created' | '更新' | '提交',
  i18n: WidgetI18n = DEFAULT_WIDGET_I18N,
): string {
  const action = verb === 'created' || verb === '提交' ? 'created' : 'updated';
  return i18n.formatRelativeActionTime(iso, action);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const ZERO_WIDGET_STATE: ShipboxFeedbackState = { unreadCount: 0, cartCount: 0, threadCount: 0 };

export interface WidgetStateBus {
  read(): ShipboxFeedbackState;
  emit(): void;
  subscribe(listener: (state: ShipboxFeedbackState) => void): () => void;
  dispose(): void;
}

export function createWidgetStateBus(
  compute: () => ShipboxFeedbackState,
  isDestroyed: () => boolean,
): WidgetStateBus {
  const listeners = new Set<(state: ShipboxFeedbackState) => void>();
  let last: ShipboxFeedbackState = compute();

  const notify = (next: ShipboxFeedbackState): void => {
    if (
      last.unreadCount === next.unreadCount
      && last.cartCount === next.cartCount
      && last.threadCount === next.threadCount
    ) {
      return;
    }
    last = next;
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try { listener(next); } catch {}
    }
  };

  const read = (): ShipboxFeedbackState => {
    if (isDestroyed()) return ZERO_WIDGET_STATE;
    const next = compute();
    if (
      last.unreadCount === next.unreadCount
      && last.cartCount === next.cartCount
      && last.threadCount === next.threadCount
    ) {
      return last;
    }
    return next;
  };

  return {
    read,
    emit(): void {
      if (!isDestroyed()) notify(read());
    },
    subscribe(listener): () => void {
      if (isDestroyed()) {
        try { listener(ZERO_WIDGET_STATE); } catch {}
        return () => {};
      }
      listeners.add(listener);
      try { listener(read()); } catch {}
      return () => { listeners.delete(listener); };
    },
    dispose(): void {
      notify(ZERO_WIDGET_STATE);
      listeners.clear();
    },
  };
}

export function makeClientId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}
