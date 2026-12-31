import type { FeedbackContext } from '../../core/src/types.ts';
import { WidgetApiClient } from './api-client.ts';
import { installDiagnosticsCollector } from './diagnostics.ts';
import { DockController } from './dock-controller.ts';
import { bindWidgetGlobalEvents } from './dock-dom.ts';
import { DraftStore } from './draft-store.ts';
import { createErrorBeacon, type FrontendErrorMeta } from './error-beacon.ts';
import { createWidgetI18n } from './i18n.ts';
import { createPerfObserver } from './perf-observer.ts';
import { HistoryController } from './history-controller.ts';
import { FeedbackNotifierController } from './notifier.ts';
import { FeedbackSheetController } from './sheet.ts';
import { capturePageVersion } from './page-version.ts';
import { AnnotationStageController } from './stage.ts';
import { WIDGET_STYLES } from './styles.ts';
import {
  attachThemeSync,
  buildFileCartItems,
  createSubmissionGuard,
  mergeContext,
  resolveReporterScope,
  resolveReporterMemberOf,
  submitCartItems,
  submitRequirementEntry,
} from './submit-flow.ts';
import { installWidgetTooltip } from './tooltip.ts';
import {
  type CartItem,
  createWidgetStateBus,
  currentRouteString,
  type FeedbackNotification,
  type FeedbackOpenTarget,
  type ShipboxFeedbackHandle,
  type ShipboxFeedbackOptions,
  type ShipboxFeedbackState,
  type UploadTarget,
  type WidgetPhase,
  ZERO_WIDGET_STATE,
} from './types-local.ts';

export type {
  FeedbackNotification,
  FeedbackOpenTarget,
  FrontendErrorMeta,
  ShipboxFeedbackHandle,
  ShipboxFeedbackOptions,
  ShipboxFeedbackState,
  WidgetPhase,
};

export function mountShipboxFeedback(options: ShipboxFeedbackOptions): ShipboxFeedbackHandle {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return {
      open: async () => {},
      openRequirements: async () => {},
      openThread: async () => {},
      close: () => {},
      destroy: () => {},
      setContext: () => {},
      setReporterAssertion: () => {},
      reportError: () => {},
      getState: () => ZERO_WIDGET_STATE,
      subscribe: () => () => {},
      getPendingInquiries: () => [],
      markInquiriesRead: async () => {},
      getReleaseNoteThreads: () => ({}),
      ensureThreadsLoaded: async () => {},
      setReleaseNoteHandlers: () => {},
    };
  }

  let contextOverride: FeedbackContext | undefined;
  const capturePage = () => capturePageVersion(mergeContext(options.getContext?.(), contextOverride));
  let onOpenReleaseNote = options.onOpenReleaseNote;
  let resolveReleaseNote = options.resolveReleaseNote;
  let assertionOverride: string | undefined = options.reporterAssertion;
  let activeScopeKey = resolveReporterScope(assertionOverride ?? options.getReporterAssertion?.());
  let destroyed = false;
  let identityEpoch = 0;

  const i18n = createWidgetI18n(options.locale, options.strings);
  const s = i18n.strings;
  const drafts = new DraftStore(options.appId, activeScopeKey, i18n);
  const submitGuard = createSubmissionGuard(() => identityEpoch, () => destroyed);
  const api = new WidgetApiClient({
    endpoint: options.endpoint,
    appId: options.appId,
    ingestKey: options.ingestKey,
    getAssertion: () => assertionOverride ?? options.getReporterAssertion?.(),
    i18n,
  });
  const diagnostics = installDiagnosticsCollector();
  const errorReportingEnabled = options.errorReporting !== false;
  const errorBeacon = createErrorBeacon({
    endpoint: options.endpoint,
    appId: options.appId,
    ingestKey: options.ingestKey,
    release: options.release,
    getActorRole: () => mergeContext(options.getContext?.(), contextOverride)?.role,
    enabled: errorReportingEnabled,
    getFetch: () => diagnostics.getRawFetch(),
  });
  const perf = createPerfObserver({ beacon: errorBeacon, enabled: errorReportingEnabled });
  const unsubscribeCriticalError = errorReportingEnabled
    ? diagnostics.subscribeCriticalError((ev) => {
        if (!destroyed) errorBeacon.reportEvent(ev);
      })
    : () => {};

  const host = document.createElement('div');
  host.setAttribute('data-shipbox-root', 'true');
  const shadow = host.attachShadow({ mode: 'open' });
  const styleEl = document.createElement('style');
  styleEl.textContent = WIDGET_STYLES;
  shadow.appendChild(styleEl);
  const detachTheme = attachThemeSync(host, options.theme ?? 'auto');

  let hideTooltip = (): void => {};
  let sheet!: FeedbackSheetController;
  let dock!: DockController;
  let notifier!: FeedbackNotifierController;
  let topLayerActive = false;

  /**
   * Promotes the widget host into the browser Top Layer (via manual popover) whenever the
   * annotation stage or sheet is open, so native `[popover]:popover-open` menus and their
   * `::backdrop` scrims never cover or intercept touches on the widget.
   */
  const syncTopLayer = (needTopLayer: boolean): void => {
    if (destroyed || typeof host.showPopover !== 'function' || typeof host.hidePopover !== 'function') return;
    if (needTopLayer) {
      if (!host.isConnected) return;
      try {
        if (!host.hasAttribute('popover')) host.setAttribute('popover', 'manual');
        if (topLayerActive && host.matches(':popover-open')) {
          return;
        }
        if (host.matches(':popover-open')) host.hidePopover();
        host.showPopover();
        topLayerActive = true;
      } catch {
        topLayerActive = false;
      }
      return;
    }
    if (!topLayerActive && !host.hasAttribute('popover')) return;
    try {
      if (host.matches(':popover-open')) host.hidePopover();
    } catch {
      // Ignore environments where popover state is already closed.
    }
    host.removeAttribute('popover');
    topLayerActive = false;
  };

  const syncUi = (): void => {
    const overlayOpen = sheet.isOpen() || stage.isVisible();
    host.toggleAttribute('data-sheet-open', overlayOpen);
    syncTopLayer(overlayOpen);
    dock.syncDom({
      sheetOpen: sheet.isOpen(),
      cartCount: drafts.getCartCount(),
      unreadCount: history.getUnreadCount(),
      canUndo: drafts.canUndo(),
      canRedo: drafts.canRedo(),
    });
    sheet.syncCounts();
    // The open list shows the same changes, so they need no card afterwards.
    if (sheet.isOpen() && sheet.getActivePane() === 'history' && history.state.scope === 'self') notifier.dismiss();
    else notifier.present();
    stateBus.emit();
  };

  const history = new HistoryController({
    api,
    drafts,
    submitGuard,
    getSheet: () => sheet,
    getEpoch: () => identityEpoch,
    isDestroyed: () => destroyed,
    syncUi,
    showToast: (msg) => dock.showToast(msg),
    onItemsSynced: (items) => notifier.ingestThreads(items),
    onThreadOpened: (thread) => notifier.markSeen(thread),
    runPerfMuted: (fn) => perf.runMuted(fn),
    ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
    i18n,
  });

  notifier = new FeedbackNotifierController({
    appId: options.appId,
    initialScopeKey: activeScopeKey,
    position: options.position ?? 'bottom-right',
    triggerMode: options.mode ?? 'pill',
    enabled: options.notifications !== false,
    isSuppressed: () => sheet.isOpen() || stage.isVisible() || (dock.isOpen() && dock.getMode() === 'mark'),
    onOpenThread: (threadId) => {
      if (destroyed) return;
      dock.prepareForSheet(false, drafts.getCartCount());
      sheet.setReturnPane('history');
      void history.openThreadDetail(threadId);
    },
    onNotify: options.onNotification,
    i18n,
  });

  const stateBus = createWidgetStateBus(
    () => ({
      unreadCount: history.getUnreadCount(),
      cartCount: drafts.getCartCount(),
      threadCount: history.getThreadCount(),
    }),
    () => destroyed,
  );

  const activeUploadTargetFromDock = (): UploadTarget => {
    const t = dock.getTarget();
    if (!t) return 'cart';
    return t.kind === 'req' ? 'req' : 'followup';
  };

  const removeItemById = (id: string, target: UploadTarget = activeUploadTargetFromDock()): void => {
    if (!drafts.removeItemById(id, target)) return;
    syncUi();
    if (stage.isVisible()) stage.renderBoxes();
    if (sheet.isOpen()) {
      if (target === 'req') sheet.renderRequirementStaged();
      else if (target === 'followup') sheet.renderFollowupStaged();
      else sheet.renderCart();
    }
    dock.showToast(target === 'cart' ? s.toastRemovedUndoable : s.toastRemoved);
  };

  const addFiles = (files: FileList | File[], target: UploadTarget): void => {
    const created = buildFileCartItems(files, (msg) => dock.showToast(msg), i18n);
    if (created.length === 0) return;
    const page = capturePage();
    for (const item of created) item.page = page;
    drafts.addFileItems(created, target);
    syncUi();
    if (target === 'followup') sheet.renderFollowupStaged();
    else if (target === 'req') sheet.renderRequirementStaged();
    else if (sheet.isOpen() && sheet.getActivePane() === 'history') sheet.showPane('cart');
    else sheet.renderCart();
    dock.showToast(i18n.formatFilesAdded(created.length));
  };

  const applyUndoRedo = (applied: boolean, toast: string): void => {
    if (!applied) return;
    syncUi();
    if (stage.isVisible()) stage.renderBoxes();
    if (sheet.isOpen() && sheet.getActivePane() === 'cart') sheet.renderCart();
    dock.showToast(toast);
  };
  const onUndo = (): void => applyUndoRedo(drafts.undo(), s.toastUndone);
  const onRedo = (): void => applyUndoRedo(drafts.redo(), s.toastRedone);

  const runCartSubmission = (items: CartItem[], overallNote: string): Promise<void> =>
    submitCartItems(
      {
        api,
        drafts,
        submitGuard,
        isDestroyed: () => destroyed,
        getContext: () => mergeContext(options.getContext?.(), contextOverride),
        getDiagnostics: () => diagnostics.snapshot(),
        getAdminsOnly: () => sheet.isAdminsOnly(),
        syncUi,
        showToast: (msg) => dock.showToast(msg),
        onValidationError: (res) => {
          sheet.highlightAndFocusCartNote(res.focusItemId);
        },
        onClearOverallInput: (expected) => sheet.clearOverallInputIfUnchanged(expected),
        onSubmitSuccess: (res, cartEmpty) => {
          sheet.resetAudience();
          dock.onCartSubmitted(cartEmpty);
          drafts.clearFollowupDraft(res.thread.id);
          sheet.clearFollowupInput();
          sheet.renderFollowupStaged();
          notifier.markSeen({
            id: res.thread.id,
            status: res.thread.status,
            updatedAt: res.thread.updatedAt,
            messageCount: res.thread.messages.length,
          });
          history.setActiveThread(res.thread);
          sheet.setReturnPane('history');
          void history.refresh(true);
          sheet.open('detail');
          syncUi();
          dock.showToast(s.toastFeedbackSent);
          try { options.onSubmitted?.({ id: res.id, thread: res.thread }); } catch {}
        },
        runPerfMuted: (fn) => perf.runMuted(fn),
        i18n,
      },
      items,
      overallNote,
    );

  const sendCartAsThread = (items: CartItem[], overallNote: string): Promise<void> => {
    if (!dock.hasActiveCapture()) {
      return runCartSubmission(items, overallNote);
    }
    return dock.awaitActiveCapture().then(() => {
      if (destroyed) return;
      return runCartSubmission(items, overallNote);
    });
  };

  const sendRequirement = (title: string, body: string): Promise<void> =>
    submitRequirementEntry(
      {
        api,
        drafts,
        submitGuard,
        isDestroyed: () => destroyed,
        getContext: () => mergeContext(options.getContext?.(), contextOverride),
        getDiagnostics: () => diagnostics.snapshot(),
        getAdminsOnly: () => sheet.isAdminsOnly(),
        syncUi,
        showToast: (msg) => dock.showToast(msg),
        onValidationError: () => sheet.focusRequirementInput(true),
        onClearInputs: (expTitle, expBody) => sheet.clearRequirementInputsIfUnchanged(expTitle, expBody),
        onSubmitSuccess: (res) => {
          sheet.resetAudience();
          sheet.renderRequirementStaged();
          drafts.clearFollowupDraft(res.thread.id);
          sheet.clearFollowupInput();
          sheet.renderFollowupStaged();
          notifier.markSeen({
            id: res.thread.id,
            status: res.thread.status,
            updatedAt: res.thread.updatedAt,
            messageCount: res.thread.messages.length,
          });
          history.setActiveThread(res.thread);
          sheet.setReturnPane('req');
          void history.refresh(true);
          if (history.state.viewScope !== 'self') void history.refreshTeam(true);
          sheet.open('detail');
          syncUi();
          dock.showToast(s.toastReqSent);
          try { options.onSubmitted?.({ id: res.id, thread: res.thread }); } catch {}
        },
        runPerfMuted: (fn) => perf.runMuted(fn),
        i18n,
      },
      title,
      body,
    );

  const stage = new AnnotationStageController({
    capturePage,
    getActiveItems: () => {
      const target = dock.getTarget();
      if (target?.kind === 'req') return drafts.getReqStaged();
      if (target?.kind === 'followup') return drafts.getFollowupStaged();
      return drafts.getCart();
    },
    isFollowupTarget: () => dock.hasTarget(),
    onPushUndo: () => { drafts.pushUndo(); syncUi(); },
    onItemsMutated: () => {
      const target = dock.getTarget();
      if (target?.kind === 'req') drafts.markReqMutated();
      else if (target?.kind === 'followup') drafts.markFollowupMutated();
      else drafts.markCartMutated();
      syncUi();
      if (sheet.isOpen() && sheet.getActivePane() === 'cart') sheet.renderCart();
      else if (sheet.isOpen() && sheet.getActivePane() === 'req') sheet.renderRequirementStaged();
    },
    onDeleteItem: (id) => removeItemById(id),
    onQuickSend: () => {
      void sendCartAsThread(drafts.getCart(), sheet.getOverallNote());
    },
    getDiagnosticsSnapshot: () => diagnostics.snapshot(),
    hideHostForProbe: () => {
      const prev = host.style.pointerEvents;
      host.style.pointerEvents = 'none';
      return () => { host.style.pointerEvents = prev; };
    },
    i18n,
  });

  const closeSheet = (): void => {
    sheet.close();
    dock.closeIfIdle(drafts.getCartCount());
    syncUi();
  };

  const openSheet = (target: 'sheet' | 'history' | 'cart' | 'req' | 'guide', preserveDock = false): void => {
    if (destroyed) return;
    dock.prepareForSheet(preserveDock, drafts.getCartCount());
    const tab =
      target === 'sheet'
        ? (drafts.getCartCount() > 0 && history.getUnreadCount() === 0 ? 'cart' : 'history')
        : target;
    history.setActiveThread(null);
    sheet.open(tab);
    syncUi();
    if (tab === 'history') void history.refresh(!history.isInitialLoadInFlight());
    else if (tab === 'req') {
      void history.refresh(!history.isInitialLoadInFlight());
      if (history.state.viewScope !== 'self') {
        void history.refreshTeam(history.state.teamItems.length === 0);
      }
    }
  };

  sheet = new FeedbackSheetController({
    api,
    drafts,
    history,
    isSubmitting: () => submitGuard.isActive(),
    getViewerName: () => mergeContext(options.getContext?.(), contextOverride)?.user,
    hasGroupAudience: () => (resolveReporterMemberOf(assertionOverride ?? options.getReporterAssertion?.())?.length ?? 0) > 0,
    onClose: closeSheet,
    onRemoveCartItem: (id) => removeItemById(id, 'cart'),
    onCartMutated: () => { drafts.markCartMutated(); syncUi(); },
    onAddMarkCurrentPage: () => { sheet.close(); void dock.open('mark', null); },
    onAddTextItem: () => {
      drafts.addTextItem(capturePage());
      syncUi();
      sheet.showPane('cart');
      sheet.focusLastCartNote();
    },
    onAddFiles: addFiles,
    onSendCart: (note) => void sendCartAsThread([...drafts.getCart()], note),
    onSendRequirement: (title, body) => void sendRequirement(title, body),
    onStartRequirementMark: () => {
      sheet.close();
      void dock.open('mark', { kind: 'req' });
    },
    onStartFollowupMark: (id, title) => {
      drafts.setFollowupOwnerThreadId(id);
      sheet.close();
      void dock.open('browse', { kind: 'followup', id, title });
      dock.showToast(s.toastFollowupMarkHint);
    },
    onNavigateRoute: (route) => {
      if (route.startsWith('/') && !route.startsWith('//')) {
        closeSheet();
        if (currentRouteString() !== route) window.location.assign(route);
      }
    },
    hasReleaseNoteHandler: () => Boolean(onOpenReleaseNote),
    onOpenReleaseNote: (releaseNoteId, threadId) => {
      closeSheet();
      onOpenReleaseNote?.(releaseNoteId, threadId);
      try {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('shipbox:release-note', { cancelable: true, detail: { releaseNoteId, threadId } }));
        }
      } catch {}
    },
    resolveReleaseNote: (releaseNoteId) => resolveReleaseNote?.(releaseNoteId) ?? null,
    i18n,
  });

  dock = new DockController(
    {
      label: options.label?.trim() || s.launcherAriaLabel,
      position: options.position ?? 'bottom-right',
      triggerMode: options.mode ?? 'pill',
      i18n,
    },
    {
      stage,
      sheet,
      isDestroyed: () => destroyed,
      hideTooltip: () => hideTooltip(),
      syncUi,
      onOpenSheetFromLauncher: () => openSheet('history'),
      onOpenRequirementsFromLauncher: () => openSheet('req'),
      onOpenSheetFromDock: () => openSheet('cart', true),
      onUndo,
      onRedo,
      onFinishTarget: (target) => {
        if (target.kind === 'req') openSheet('req');
        else void history.openThreadDetail(target.id);
      },
      onSlowCapture: (ms, timedOut) => {
        if (!destroyed) perf.reportSlowCapture(ms, timedOut);
      },
      onCaptureFailed: (outcome) => {
        if (!destroyed && outcome.failureReason) {
          errorBeacon.reportCaptureFailure(outcome.failureReason, outcome.elapsedMs, outcome.errorDetail);
        }
      },
      runPerfMuted: (fn) => perf.runMuted(fn),
    },
  );

  shadow.append(
    dock.dom.launcher, notifier.el, dock.dom.dock, dock.dom.countdownHud, stage.stageEl, stage.popEl,
    sheet.backdropEl, sheet.sheetEl, sheet.lightboxEl, dock.dom.toastEl,
  );
  const tooltip = installWidgetTooltip(shadow);
  hideTooltip = () => tooltip.hide();
  // Drawing a box must not also swipe the page or dialog behind the widget.
  for (const type of ['touchstart', 'touchmove', 'touchend'] as const) {
    host.addEventListener(type, (e) => e.stopPropagation(), { passive: true });
  }
  /** A modal <dialog> covers every z-index and blocks clicks outside it, so the widget lives inside the open one. */
  const placeHost = (): void => {
    if (destroyed) return;
    const modal = Array.from(document.querySelectorAll('dialog[open]')).filter((el) => el.matches(':modal')).at(-1);
    const home = modal ?? document.body ?? document.documentElement;
    if (host.parentNode === home) return;
    syncTopLayer(false);
    home.appendChild(host);
    if (sheet.isOpen() || stage.isVisible()) syncTopLayer(true);
    modal?.addEventListener('close', placeHost, { once: true });
  };
  placeHost();

  const unbindGlobalEvents = bindWidgetGlobalEvents({
    isDestroyed: () => destroyed,
    isDockOpen: () => dock.isOpen(),
    getDockMode: () => dock.getMode(),
    isSheetOpen: () => sheet.isOpen(),
    getSheetPane: () => sheet.getActivePane(),
    isLightboxOpen: () => sheet.isLightboxOpen(),
    isPopoverOpen: () => stage.isPopoverOpen(),
    getSelectedBoxId: () => stage.getSelectedId(),
    getShadowRoot: () => shadow,
    onHotkeyFreeze: () => { placeHost(); dock.freezeFromHotkey(); },
    onUndo,
    onRedo,
    onDeleteSelectedBox: (sel) => { stage.clearSelection(); removeItemById(sel); },
    onCloseLightbox: () => sheet.closeLightbox(),
    onClosePopover: () => stage.closePop(true),
    onClearBoxSelection: () => stage.clearSelection(),
    onSwitchBrowse: () => {
      if (drafts.getCartCount() === 0 && !dock.hasTarget()) dock.close();
      else void dock.setMode('browse');
    },
    onCloseSheet: closeSheet,
    onPasteImages: addFiles,
    onWindowFocus: () => void history.refresh(false),
  });

  syncUi();
  history.startInitialLoad();

  return {
    open(target?: FeedbackOpenTarget): Promise<void> {
      placeHost();
      const resolved: FeedbackOpenTarget = target ?? (options.mode === 'menu' ? 'sheet' : 'mark');
      if (resolved === 'mark') return dock.open('mark', null);
      openSheet(resolved);
      return Promise.resolve();
    },
    openRequirements(): Promise<void> {
      openSheet('req');
      return Promise.resolve();
    },
    openThread(threadId: string): Promise<void> {
      const id = threadId.trim();
      if (destroyed || !id) return Promise.resolve();
      dock.prepareForSheet(false, drafts.getCartCount());
      sheet.setReturnPane('history');
      return history.openThreadDetail(id);
    },
    close: () => { sheet.close(); dock.close(); },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      submitGuard.cancel();
      history.stopPolling();
      notifier.destroy();
      dock.destroy();
      stage.destroy();
      sheet.close();
      drafts.dispose();
      api.dispose();
      tooltip.destroy();
      detachTheme();
      unbindGlobalEvents();
      unsubscribeCriticalError();
      perf.disconnect();
      diagnostics.uninstall();
      host.remove();
      stateBus.dispose();
    },
    setContext(ctx: FeedbackContext | undefined): void { contextOverride = ctx; },
    reportError(err: unknown, meta?: FrontendErrorMeta): void {
      if (destroyed) return;
      errorBeacon.reportManualError(err, meta);
    },
    setReporterAssertion(assertion: string | undefined): void {
      if (destroyed || assertionOverride === assertion) return;
      const nextAssertion = assertion ?? options.getReporterAssertion?.();
      const nextScopeKey = resolveReporterScope(nextAssertion);
      assertionOverride = assertion;
      if (nextScopeKey === activeScopeKey) return;

      activeScopeKey = nextScopeKey;
      identityEpoch += 1;
      submitGuard.cancel();
      dock.close(false);
      drafts.switchScope(nextScopeKey);
      notifier.switchScope(nextScopeKey);
      history.resetForIdentitySwitch();
      api.dispose();
      sheet.resetForIdentitySwitch();
      syncUi();
      void history.refresh(true);
    },
    getState: stateBus.read,
    subscribe: stateBus.subscribe,
    getPendingInquiries: () => (destroyed ? [] : history.getPendingInquiries()),
    markInquiriesRead: async () => { if (!destroyed) await history.markInquiriesRead(); },
    getReleaseNoteThreads: () => (destroyed ? {} : history.getReleaseNoteThreads()),
    ensureThreadsLoaded: () => (destroyed ? Promise.resolve() : history.ensureLoaded()),
    setReleaseNoteHandlers: (handlers) => {
      onOpenReleaseNote = handlers.onOpen;
      resolveReleaseNote = handlers.resolve;
      if (sheet.isOpen() && sheet.getActivePane() === 'detail') sheet.renderDetail();
    },
  };
}
