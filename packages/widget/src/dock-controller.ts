import type { FeedbackViewport } from '../../core/src/types.ts';
import { captureViewportWithMeta, type ViewportCaptureOutcome } from './capture.ts';
import { createDockDom, type DockDomRefs } from './dock-dom.ts';
import { DEFAULT_WIDGET_I18N, type WidgetI18n } from './i18n.ts';
import { SLOW_CAPTURE_MIN_MS } from './perf-observer.ts';
import type { FeedbackSheetController } from './sheet.ts';
import type { AnnotationStageController } from './stage.ts';
import { snapshotOpenOverlayTargets } from './stage-targets.ts';

export type DockTarget =
  | { readonly kind: 'followup'; readonly id: string; readonly title: string }
  | { readonly kind: 'req' };

export interface DockControllerCallbacks {
  readonly stage: AnnotationStageController;
  readonly sheet: FeedbackSheetController;
  readonly isDestroyed: () => boolean;
  readonly hideTooltip: () => void;
  readonly syncUi: () => void;
  readonly onOpenSheetFromLauncher: () => void;
  readonly onOpenRequirementsFromLauncher: () => void;
  readonly onOpenSheetFromDock: () => void;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly onFinishTarget: (target: DockTarget) => void;
  readonly onSlowCapture?: (durationMs: number, timedOut: boolean) => void;
  readonly onCaptureFailed?: (outcome: ViewportCaptureOutcome) => void;
  readonly runPerfMuted?: <T>(fn: () => Promise<T>) => Promise<T>;
}

function formatCaptureWarning(outcome: ViewportCaptureOutcome): string {
  const ms = Math.round(outcome.elapsedMs);
  if (outcome.failureReason === 'timeout') return `screenshot_capture_timeout (${ms}ms)`;
  if (outcome.failureReason === 'error') {
    const detail = outcome.errorDetail?.trim();
    return detail ? `screenshot_capture_error (${ms}ms): ${detail}`.slice(0, 200) : `screenshot_capture_error (${ms}ms)`;
  }
  return `screenshot_capture_empty (${ms}ms)`;
}

export class DockController {
  readonly dom: DockDomRefs;
  private readonly i18n: WidgetI18n;

  private dockOpen = false;
  private dockMode: 'browse' | 'mark' = 'browse';
  private target: DockTarget | null = null;
  private captureSeq = 0;
  private activeCaptureSeq = 0;
  private activeCapturePromise: Promise<void> | null = null;
  private toastTimer: number | null = null;
  private countdownTimer: number | null = null;

  constructor(
    domOpts: {
      readonly label: string;
      readonly position: 'bottom-right' | 'bottom-left';
      readonly triggerMode: 'pill' | 'menu';
      readonly i18n?: WidgetI18n;
    },
    private readonly cb: DockControllerCallbacks,
  ) {
    this.i18n = domOpts.i18n ?? DEFAULT_WIDGET_I18N;
    this.dom = createDockDom({ ...domOpts, i18n: this.i18n });
    this.bindEvents();
  }

  isOpen(): boolean { return this.dockOpen; }
  getMode(): 'browse' | 'mark' { return this.dockMode; }
  hasTarget(): boolean { return Boolean(this.target); }
  getTarget(): DockTarget | null { return this.target; }

  showToast(msg: string, durationMs = 2000): void {
    this.dom.toastEl.textContent = msg;
    this.dom.toastEl.classList.add('show');
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastTimer = null;
      this.dom.toastEl.classList.remove('show');
    }, durationMs);
  }

  clearCountdown(): void {
    if (this.countdownTimer !== null) {
      window.clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    this.dom.countdownHud.classList.remove('show');
  }

  cancelInFlightCapture(): void {
    if (this.activeCaptureSeq !== 0) {
      this.captureSeq += 1;
      this.activeCaptureSeq = 0;
      this.activeCapturePromise = null;
    }
  }

  hasActiveCapture(): boolean {
    return this.activeCapturePromise !== null;
  }

  awaitActiveCapture(): Promise<void> {
    return this.activeCapturePromise ?? Promise.resolve();
  }

  async setMode(nextMode: 'browse' | 'mark', opts?: { readonly freezeFirst?: boolean }): Promise<boolean> {
    if (this.cb.isDestroyed()) return false;
    if (nextMode === 'browse') {
      this.cancelInFlightCapture();
      this.dockMode = 'browse';
      this.cb.stage.hide(true);
      this.cb.syncUi();
      return false;
    }
    if (this.activeCaptureSeq !== 0 && this.dockMode === 'mark' && !this.cb.sheet.isOpen()) return false;
    this.clearCountdown();
    if (this.cb.sheet.isOpen()) this.cb.sheet.close();
    const mySeq = ++this.captureSeq;
    this.activeCaptureSeq = mySeq;
    this.dockMode = 'mark';
    this.cb.syncUi();

    const viewport: FeedbackViewport = {
      width: Math.max(1, Math.round(window.innerWidth)),
      height: Math.max(1, Math.round(window.innerHeight)),
      dpr: Math.round((window.devicePixelRatio || 1) * 100) / 100,
    };
    const overlaySnap = snapshotOpenOverlayTargets(viewport.width, viewport.height);
    const frozenOverlays = overlaySnap.targets;
    const mustFreezeFirst = Boolean(opts?.freezeFirst) || overlaySnap.hasOpenOverlay;
    if (!mustFreezeFirst) {
      this.cb.stage.show(null, viewport, null, []);
      this.cb.syncUi();
    }
    let outcome: ViewportCaptureOutcome = {
      canvas: null,
      elapsedMs: 0,
      timedOut: false,
      failureReason: 'empty',
    };
    const slowHintTimer = mustFreezeFirst
      ? window.setTimeout(() => {
          if (!this.cb.isDestroyed() && this.activeCaptureSeq === mySeq) {
            this.showToast(this.i18n.strings.toastCapturing);
          }
        }, 260)
      : null;
    let resolveInFlight!: () => void;
    const inFlight = new Promise<void>((resolve) => { resolveInFlight = resolve; });
    this.activeCapturePromise = inFlight;

    let captureStartedAt = performance.now();
    const runCapture = () => captureViewportWithMeta({ purpose: mustFreezeFirst ? 'display' : 'upload' });
    try {
      if (!mustFreezeFirst && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        await new Promise<void>((resolve) => {
          window.requestAnimationFrame(() => window.setTimeout(resolve, 0));
        });
        if (this.cb.isDestroyed() || mySeq !== this.captureSeq || !this.dockOpen || this.dockMode !== 'mark') {
          return false;
        }
      }
      captureStartedAt = performance.now();
      outcome = await (this.cb.runPerfMuted ? this.cb.runPerfMuted(runCapture) : runCapture());
    } finally {
      const elapsedMs = outcome.elapsedMs > 0 ? outcome.elapsedMs : performance.now() - captureStartedAt;
      if (!this.cb.isDestroyed() && mySeq === this.captureSeq && this.dockOpen && this.dockMode === 'mark') {
        if (outcome.timedOut || elapsedMs >= SLOW_CAPTURE_MIN_MS) {
          this.cb.onSlowCapture?.(elapsedMs, outcome.timedOut);
        }
        if (!outcome.canvas) {
          this.cb.onCaptureFailed?.({ ...outcome, elapsedMs });
        }
      }
      if (slowHintTimer !== null) window.clearTimeout(slowHintTimer);
      if (this.activeCaptureSeq === mySeq) {
        this.activeCaptureSeq = 0;
      }
      if (this.activeCapturePromise === inFlight) {
        this.activeCapturePromise = null;
      }
      resolveInFlight();
    }
    if (this.cb.isDestroyed()) return false;
    if (mySeq !== this.captureSeq || !this.dockOpen || this.dockMode !== 'mark') {
      this.cb.syncUi();
      return false;
    }
    const captureWarning = outcome.canvas ? null : formatCaptureWarning(outcome);
    if (mustFreezeFirst) {
      this.cb.stage.show(outcome.canvas, viewport, captureWarning, frozenOverlays);
    } else {
      this.cb.stage.attachCaptureCanvas(outcome.canvas, captureWarning);
    }
    this.cb.syncUi();
    if (!outcome.canvas) {
      this.showToast(this.i18n.strings.toastCaptureFallback, 4500);
      return false;
    }
    return true;
  }

  async open(initialMode: 'browse' | 'mark', target: DockTarget | null): Promise<void> {
    if (this.cb.isDestroyed()) return;
    this.dockOpen = true;
    this.target = target;
    if (initialMode === 'mark') this.showToast(this.i18n.strings.toastMarkHint, 3000);
    await this.setMode(initialMode);
  }

  close(saveCurrentNote = true): void {
    this.clearCountdown();
    this.cancelInFlightCapture();
    this.cb.stage.hide(saveCurrentNote);
    this.dockMode = 'browse';
    this.target = null;
    this.dockOpen = false;
    this.cb.syncUi();
  }

  closeIfIdle(cartCount: number): void {
    if (cartCount === 0 && !this.target) {
      this.dockOpen = false;
    }
  }

  prepareForSheet(preserveDock: boolean, cartCount: number): void {
    this.clearCountdown();
    this.cancelInFlightCapture();
    if (this.cb.stage.isVisible()) this.cb.stage.hide(true);
    this.dockMode = 'browse';
    if (!preserveDock || (cartCount === 0 && !this.target)) {
      this.dockOpen = false;
      this.target = null;
    }
  }

  onCartSubmitted(cartEmpty: boolean): void {
    this.cb.stage.hide(false);
    this.dockMode = 'browse';
    if (cartEmpty) {
      this.dockOpen = false;
      this.target = null;
    }
  }

  freezeFromHotkey(): void {
    this.dockOpen = true;
    void this.setMode('mark', { freezeFirst: true }).then((captured) => {
      if (captured && !this.cb.isDestroyed()) this.showToast(this.i18n.strings.toastFrozenHotkey);
    });
  }

  triggerDelay3s(): void {
    this.clearCountdown();
    this.cb.sheet.close();
    this.dockOpen = true;
    void this.setMode('browse');
    let sec = 3;
    this.dom.countdownNum.textContent = String(sec);
    this.dom.countdownHud.classList.add('show');
    this.countdownTimer = window.setInterval(() => {
      sec -= 1;
      if (sec <= 0) {
        this.clearCountdown();
        void this.setMode('mark', { freezeFirst: true }).then((captured) => {
          if (captured && !this.cb.isDestroyed() && this.dockOpen && this.dockMode === 'mark') {
            this.showToast(this.i18n.strings.toastFrozenDelay);
          }
        });
      } else {
        this.dom.countdownNum.textContent = String(sec);
      }
    }, 1000);
  }

  syncDom(s: {
    readonly sheetOpen: boolean;
    readonly cartCount: number;
    readonly unreadCount: number;
    readonly canUndo: boolean;
    readonly canRedo: boolean;
  }): void {
    const cn = s.cartCount;
    const unread = s.unreadCount;

    const str = this.i18n.strings;
    this.dom.launcher.classList.toggle('hidden', this.dockOpen || s.sheetOpen);
    this.dom.launcherSheetLabel.textContent = unread > 0 || cn === 0 ? str.launcherHistory : str.launcherDrafts;
    this.dom.launcherCnt.textContent = String(cn);
    this.dom.launcherCnt.style.display = cn > 0 ? 'inline-grid' : 'none';
    this.dom.launcherDot.classList.toggle('show', unread > 0);

    this.dom.dock.classList.toggle('show', this.dockOpen && !s.sheetOpen);
    this.dom.modeBrowseBtn.classList.toggle('active', this.dockMode === 'browse');
    this.dom.modeMarkBtn.classList.toggle('active', this.dockMode === 'mark');
    this.dom.modeMarkBtn.disabled = this.activeCaptureSeq !== 0;

    const activeTarget = this.target;
    const hasTarget = Boolean(activeTarget);
    if (activeTarget) {
      this.dom.dockTargetEl.textContent = activeTarget.kind === 'req'
        ? str.dockTargetReq
        : `${str.dockTargetFollowupPrefix} · ${activeTarget.title}`;
      this.dom.dockFinishBtn.textContent = activeTarget.kind === 'req' ? str.dockFinishReq : str.dockFinishFollowup;
    }
    this.dom.dockTargetEl.classList.toggle('show', hasTarget);
    this.dom.dockFinishBtn.style.display = hasTarget ? 'inline-flex' : 'none';
    this.dom.dockSheetBtn.style.display = hasTarget ? 'none' : 'inline-flex';
    this.dom.dockCnt.textContent = String(cn);
    this.dom.dockCnt.style.display = cn > 0 ? 'inline-grid' : 'none';
    this.dom.dockDot.classList.toggle('show', unread > 0);

    const showUndo = this.dockMode === 'mark' && !hasTarget && (s.canUndo || s.canRedo);
    this.dom.dockUndoBtn.style.display = showUndo ? 'inline-flex' : 'none';
    this.dom.dockRedoBtn.style.display = showUndo ? 'inline-flex' : 'none';
    this.dom.dockUndoBtn.disabled = !s.canUndo;
    this.dom.dockRedoBtn.disabled = !s.canRedo;
  }

  destroy(): void {
    this.close(false);
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
  }

  private bindEvents(): void {
    this.dom.launcherMarkBtn.addEventListener('click', () => {
      this.cb.hideTooltip();
      void this.open('mark', null);
    });
    this.dom.launcherReqBtn.addEventListener('click', () => {
      this.cb.hideTooltip();
      this.cb.onOpenRequirementsFromLauncher();
    });
    this.dom.launcherSheetBtn.addEventListener('click', () => {
      this.cb.hideTooltip();
      this.cb.onOpenSheetFromLauncher();
    });
    this.dom.modeBrowseBtn.addEventListener('click', () => void this.setMode('browse'));
    this.dom.modeMarkBtn.addEventListener('click', () => void this.setMode('mark'));
    this.dom.dockDelayBtn.addEventListener('click', () => this.triggerDelay3s());
    this.dom.dockUndoBtn.addEventListener('click', () => this.cb.onUndo());
    this.dom.dockRedoBtn.addEventListener('click', () => this.cb.onRedo());
    this.dom.dockCloseBtn.addEventListener('click', () => this.close());
    this.dom.dockSheetBtn.addEventListener('click', () => this.cb.onOpenSheetFromDock());
    this.dom.dockFinishBtn.addEventListener('click', () => {
      const activeTarget = this.target;
      this.close(true);
      if (activeTarget) this.cb.onFinishTarget(activeTarget);
    });
  }
}
