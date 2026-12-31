import type { FeedbackContext } from '../../core/src/types.ts';
import type { WidgetLocaleOption } from './i18n.ts';
import type { PendingInquiry, ReleaseNoteInfo, ReleaseNoteLinkedThread } from './types-local.ts';
import {
  mountShipboxFeedback,
  type FeedbackOpenTarget,
  type FrontendErrorMeta,
  type ShipboxFeedbackHandle,
  type ShipboxFeedbackOptions,
  type ShipboxFeedbackState,
} from './widget.ts';

interface ShipboxFeedbackGlobal {
  mount(options: ShipboxFeedbackOptions): ShipboxFeedbackHandle;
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

declare global {
  interface Window {
    ShipboxFeedback?: ShipboxFeedbackGlobal;
  }
}

const ZERO_STATE: ShipboxFeedbackState = { unreadCount: 0, cartCount: 0, threadCount: 0 };

let activeHandle: ShipboxFeedbackHandle | null = null;
let unsubscribeActive: (() => void) | null = null;
const globalListeners = new Set<(state: ShipboxFeedbackState) => void>();
let lastGlobalState: ShipboxFeedbackState = ZERO_STATE;
let pendingContext: FeedbackContext | undefined;
let hasPendingContext = false;
let pendingAssertion: string | undefined;
let hasPendingAssertion = false;
let pendingReleaseNoteHandlers: {
  onOpen?: (releaseNoteId: string, threadId: string) => void;
  resolve?: (releaseNoteId: string) => ReleaseNoteInfo | null;
} | null = null;
let bootCancelled = false;
let bootPending = false;
let pendingOpenTarget: FeedbackOpenTarget | null = null;
let pendingOpenThreadId: string | null = null;
const pendingErrors: Array<{ err: unknown; meta?: FrontendErrorMeta }> = [];
let cancelBootListener: (() => void) | null = null;
let autoMode: 'pill' | 'menu' = 'pill';

function cancelPendingBoot(): void {
  bootCancelled = true;
  bootPending = false;
  pendingOpenTarget = null;
  pendingOpenThreadId = null;
  pendingErrors.length = 0;
  cancelBootListener?.();
  cancelBootListener = null;
}

function statesEqual(a: ShipboxFeedbackState, b: ShipboxFeedbackState): boolean {
  return a.unreadCount === b.unreadCount && a.cartCount === b.cartCount && a.threadCount === b.threadCount;
}

function emitGlobalState(next: ShipboxFeedbackState): void {
  if (statesEqual(lastGlobalState, next)) return;
  lastGlobalState = next;
  for (const listener of [...globalListeners]) {
    if (!globalListeners.has(listener)) continue;
    try {
      listener(next);
    } catch {
    }
  }
}

function mountInternal(options: ShipboxFeedbackOptions): ShipboxFeedbackHandle {
  unsubscribeActive?.();
  unsubscribeActive = null;
  activeHandle?.destroy();
  const handle = mountShipboxFeedback(options);
  activeHandle = handle;
  if (hasPendingContext) {
    handle.setContext(pendingContext);
  }
  if (pendingReleaseNoteHandlers) {
    handle.setReleaseNoteHandlers(pendingReleaseNoteHandlers);
  }
  unsubscribeActive = handle.subscribe((state) => {
    emitGlobalState(state);
  });
  return handle;
}

function mountExplicit(options: ShipboxFeedbackOptions): ShipboxFeedbackHandle {
  cancelPendingBoot();
  pendingAssertion = undefined;
  hasPendingAssertion = false;
  return mountInternal(options);
}

export function resolveScriptEndpoint(script: Pick<HTMLScriptElement, 'dataset' | 'src'>, pageHref?: string): string {
  const explicit = script.dataset.endpoint?.trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  if (script.src) {
    try {
      const parsed = new URL(script.src, pageHref ?? (typeof window !== 'undefined' ? window.location.href : 'http://localhost'));
      const basePath = parsed.pathname.replace(/\/[^/]*$/, '').replace(/\/+$/, '');
      return `${parsed.origin}${basePath}`;
    } catch {
    }
  }
  return typeof window !== 'undefined' ? window.location.origin : '';
}

function readMode(raw: string | undefined): 'pill' | 'menu' | undefined {
  return raw === 'pill' || raw === 'menu' ? raw : undefined;
}

function readPosition(raw: string | undefined): 'bottom-right' | 'bottom-left' | undefined {
  return raw === 'bottom-right' || raw === 'bottom-left' ? raw : undefined;
}

function readTheme(raw: string | undefined): 'auto' | 'light' | 'dark' | undefined {
  return raw === 'auto' || raw === 'light' || raw === 'dark' ? raw : undefined;
}

function readLocale(raw: string | undefined): WidgetLocaleOption | undefined {
  return raw === 'auto' || raw === 'en' || raw === 'zh' ? raw : undefined;
}

const currentScript =
  typeof document !== 'undefined' && document.currentScript instanceof HTMLScriptElement
    ? document.currentScript
    : null;

if (typeof window !== 'undefined') {
  window.ShipboxFeedback = {
    mount: mountExplicit,
    open: (target) => {
      if (activeHandle) return activeHandle.open(target);
      if (bootPending && !bootCancelled) {
        pendingOpenTarget = target ?? (autoMode === 'menu' ? 'sheet' : 'mark');
        pendingOpenThreadId = null;
      }
      return Promise.resolve();
    },
    openRequirements: () => {
      if (activeHandle) return activeHandle.openRequirements();
      if (bootPending && !bootCancelled) {
        pendingOpenTarget = 'req';
        pendingOpenThreadId = null;
      }
      return Promise.resolve();
    },
    openThread: (threadId) => {
      if (activeHandle) return activeHandle.openThread(threadId);
      if (bootPending && !bootCancelled && threadId.trim()) {
        pendingOpenThreadId = threadId.trim();
        pendingOpenTarget = null;
      }
      return Promise.resolve();
    },
    close: () => {
      pendingOpenTarget = null;
      pendingOpenThreadId = null;
      activeHandle?.close();
    },
    destroy: () => {
      cancelPendingBoot();
      unsubscribeActive?.();
      unsubscribeActive = null;
      activeHandle?.destroy();
      activeHandle = null;
      pendingContext = undefined;
      hasPendingContext = false;
      pendingAssertion = undefined;
      hasPendingAssertion = false;
      emitGlobalState(ZERO_STATE);
    },
    setContext: (ctx) => {
      pendingContext = ctx;
      hasPendingContext = true;
      activeHandle?.setContext(ctx);
    },
    setReporterAssertion: (assertion) => {
      if (activeHandle) {
        activeHandle.setReporterAssertion(assertion);
        return;
      }
      if (bootPending && !bootCancelled) {
        pendingAssertion = assertion;
        hasPendingAssertion = true;
      }
    },
    reportError: (err, meta) => {
      if (activeHandle) {
        activeHandle.reportError(err, meta);
        return;
      }
      if (bootPending && !bootCancelled && pendingErrors.length < 10) {
        pendingErrors.push({ err, meta });
      }
    },
    getState: () => activeHandle?.getState() ?? ZERO_STATE,
    subscribe: (listener) => {
      globalListeners.add(listener);
      try {
        listener(activeHandle?.getState() ?? ZERO_STATE);
      } catch {
      }
      return () => {
        globalListeners.delete(listener);
      };
    },
    getPendingInquiries: () => activeHandle?.getPendingInquiries() ?? [],
    markInquiriesRead: async () => { await activeHandle?.markInquiriesRead(); },
    getReleaseNoteThreads: () => activeHandle?.getReleaseNoteThreads() ?? {},
    ensureThreadsLoaded: () => activeHandle?.ensureThreadsLoaded() ?? Promise.resolve(),
    setReleaseNoteHandlers: (handlers) => {
      pendingReleaseNoteHandlers = handlers;
      activeHandle?.setReleaseNoteHandlers(handlers);
    },
  };

  const appId = currentScript?.dataset.app?.trim();
  const ingestKey = currentScript?.dataset.key?.trim();

  if (currentScript && appId && ingestKey) {
    const mode = readMode(currentScript.dataset.mode) ?? 'pill';
    autoMode = mode;
    const release = currentScript.dataset.release?.trim();
    const errorReporting = currentScript.dataset.errorReporting !== 'false';
    const autoOptions: ShipboxFeedbackOptions = {
      endpoint: resolveScriptEndpoint(currentScript),
      appId,
      ingestKey,
      ...(release ? { release } : {}),
      errorReporting,
      notifications: currentScript.dataset.notifications !== 'false',
      ...(currentScript.dataset.assertion ? { reporterAssertion: currentScript.dataset.assertion } : {}),
      mode,
      ...(currentScript.dataset.label ? { label: currentScript.dataset.label } : {}),
      ...(readPosition(currentScript.dataset.position)
        ? { position: readPosition(currentScript.dataset.position) }
        : {}),
      ...(readTheme(currentScript.dataset.theme)
        ? { theme: readTheme(currentScript.dataset.theme) }
        : {}),
      ...(readLocale(currentScript.dataset.locale)
        ? { locale: readLocale(currentScript.dataset.locale) }
        : {}),
      // e.g. data-audience-label="本店店长可见": names who besides admins sees a group member's submission
      ...(currentScript.dataset.audienceLabel?.trim()
        ? { strings: { audienceGroup: currentScript.dataset.audienceLabel.trim().slice(0, 24) } }
        : {}),
    };

    const boot = (): void => {
      cancelBootListener = null;
      if (bootCancelled || activeHandle) return;
      bootPending = false;
      const targetToOpen = pendingOpenTarget;
      const threadToOpen = pendingOpenThreadId;
      pendingOpenTarget = null;
      pendingOpenThreadId = null;
      let bootOptions: ShipboxFeedbackOptions = autoOptions;
      if (hasPendingAssertion) {
        if (pendingAssertion) {
          bootOptions = { ...autoOptions, reporterAssertion: pendingAssertion };
        } else {
          const { reporterAssertion: _r, ...rest } = autoOptions;
          bootOptions = rest;
        }
      }
      pendingAssertion = undefined;
      hasPendingAssertion = false;
      const queuedErrors = pendingErrors.splice(0, pendingErrors.length);
      const handle = mountInternal(bootOptions);
      for (const item of queuedErrors) {
        handle.reportError(item.err, item.meta);
      }
      if (threadToOpen) {
        void handle.openThread(threadToOpen);
      } else if (targetToOpen) {
        void handle.open(targetToOpen);
      }
    };

    if (document.readyState === 'loading') {
      bootPending = true;
      document.addEventListener('DOMContentLoaded', boot, { once: true });
      cancelBootListener = () => {
        document.removeEventListener('DOMContentLoaded', boot);
      };
    } else {
      boot();
    }
  }
}
