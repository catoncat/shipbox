import { isPlaceholderFeedbackText } from '../../core/src/placeholder.ts';
import type { ElementAnchor, FeedbackAnnotation, FeedbackViewport } from '../../core/src/types.ts';
import {
  extractAnchorsForAnnotation,
  renderAnnotatedUploadDataUrl,
  renderThumbDataUrl,
} from './capture.ts';
import { DEFAULT_WIDGET_I18N, type WidgetI18n } from './i18n.ts';
import { createAnnotationBoxElement, createStageDom } from './stage-dom.ts';
import {
  applyBoxRectStyle,
  autoSizeTextarea,
  boxAroundPoint,
  computeMarqueeRect,
  computePopoverPosition,
  MIN_DRAG_PX,
  moveBoxRect,
  resizeBoxRect,
  startWindowDragSession,
} from './stage-geometry.ts';
import {
  mergeFrozenOverlayAnchors,
  probeSnapTargetAtPoint,
  type SnapTargetCandidate,
} from './stage-targets.ts';
import {
  type BoxRect,
  type CartItem,
  currentPageLabel,
  currentRouteString,
  makeClientId,
} from './types-local.ts';

export interface StageCallbacks {
  getActiveItems: () => CartItem[];
  capturePage?: () => CartItem['page'];
  isFollowupTarget: () => boolean;
  onPushUndo: () => void;
  onItemsMutated: () => void;
  onDeleteItem: (id: string) => void;
  onQuickSend?: () => void;
  getDiagnosticsSnapshot: () => NonNullable<CartItem['diagnostics']>;
  hideHostForProbe: () => () => void;
  readonly i18n?: WidgetI18n;
}

export class AnnotationStageController {
  readonly stageEl: HTMLDivElement;
  readonly popEl: HTMLDivElement;
  private readonly i18n: WidgetI18n;
  private readonly frozenBgCanvas: HTMLCanvasElement;
  private readonly hoverTargetEl: HTMLDivElement;
  private readonly hoverLabelEl: HTMLSpanElement;
  private readonly boxesLayer: HTMLDivElement;
  private readonly popAnchorEl: HTMLSpanElement;
  private readonly popInput: HTMLTextAreaElement;
  private readonly popDelBtn: HTMLButtonElement;
  private readonly popSaveBtn: HTMLButtonElement;
  private readonly popSendNowBtn: HTMLButtonElement;

  private frozenCanvas: HTMLCanvasElement | null = null;
  private frozenOverlays: readonly SnapTargetCandidate[] = [];
  private hoveredTarget: SnapTargetCandidate | null = null;
  private hoverRafId: number | null = null;
  private captureWarning: string | null = null;
  private frozenViewport: FeedbackViewport = { width: 1, height: 1, dpr: 1 };
  private selectedId: string | null = null;
  private currentPopRect: BoxRect | null = null;
  private popOpen = false;
  private isFreshBox = false;
  private visible = false;
  private activeDragCleanup: (() => void) | null = null;
  private popFocusTimer: number | null = null;

  constructor(private readonly cb: StageCallbacks) {
    this.i18n = cb.i18n ?? DEFAULT_WIDGET_I18N;
    const dom = createStageDom(this.i18n);
    this.stageEl = dom.stageEl;
    this.popEl = dom.popEl;
    this.frozenBgCanvas = dom.frozenBgCanvas;
    this.hoverTargetEl = dom.hoverTargetEl;
    this.hoverLabelEl = dom.hoverLabelEl;
    this.boxesLayer = dom.boxesLayer;
    this.popAnchorEl = dom.popAnchorEl;
    this.popInput = dom.popInput;
    this.popDelBtn = dom.popDelBtn;
    this.popSaveBtn = dom.popSaveBtn;
    this.popSendNowBtn = dom.popSendNowBtn;
    this.bindEvents();
  }

  getSelectedId(): string | null { return this.selectedId; }
  isPopoverOpen(): boolean { return this.popOpen; }
  isVisible(): boolean { return this.visible; }

  show(
    frozenCanvas: HTMLCanvasElement | null,
    viewport: FeedbackViewport,
    captureWarning?: string | null,
    frozenOverlays: readonly SnapTargetCandidate[] = [],
  ): void {
    this.frozenCanvas = frozenCanvas;
    this.frozenOverlays = frozenOverlays;
    this.captureWarning = frozenCanvas ? null : (captureWarning?.trim() || null);
    this.frozenViewport = viewport;
    this.setHoveredTarget(null);
    if (frozenCanvas) {
      this.frozenBgCanvas.width = frozenCanvas.width;
      this.frozenBgCanvas.height = frozenCanvas.height;
      const ctx = this.frozenBgCanvas.getContext('2d');
      ctx?.clearRect(0, 0, frozenCanvas.width, frozenCanvas.height);
      ctx?.drawImage(frozenCanvas, 0, 0);
      this.frozenBgCanvas.style.display = 'block';
    } else {
      this.frozenBgCanvas.style.display = 'none';
    }
    this.visible = true;
    this.stageEl.classList.add('show');
    this.renderBoxes();
  }

  attachCaptureCanvas(captureCanvas: HTMLCanvasElement | null, captureWarning?: string | null): void {
    if (!this.visible) return;
    this.frozenCanvas = captureCanvas;
    this.captureWarning = captureCanvas ? null : (captureWarning?.trim() || null);
    if (captureCanvas) {
      const route = currentRouteString();
      let backfilled = false;
      for (const it of this.cb.getActiveItems()) {
        if (it.kind === 'frame' && it.route === route && it.rect && !it.shotDataUrl) {
          const ann: FeedbackAnnotation = { kind: 'box', ...it.rect };
          it.shotDataUrl = renderAnnotatedUploadDataUrl(captureCanvas, ann);
          it.thumbDataUrl = renderThumbDataUrl(captureCanvas, ann);
          backfilled = true;
        }
      }
      if (backfilled) this.cb.onItemsMutated();
    } else if (this.captureWarning) {
      const route = currentRouteString();
      let mutated = false;
      for (const it of this.cb.getActiveItems()) {
        if (it.kind === 'frame' && it.route === route && it.diagnostics && !it.diagnostics.captureWarning) {
          it.diagnostics = { ...it.diagnostics, captureWarning: this.captureWarning };
          mutated = true;
        }
      }
      if (mutated) this.cb.onItemsMutated();
    }
  }

  private cancelHoverRaf(): void {
    if (this.hoverRafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(this.hoverRafId);
    }
    this.hoverRafId = null;
  }

  private setHoveredTarget(next: SnapTargetCandidate | null): void {
    this.hoveredTarget = next;
    if (!next || this.popOpen || !this.visible) {
      this.hoverTargetEl.classList.remove('show');
      return;
    }
    applyBoxRectStyle(this.hoverTargetEl, next.rect);
    this.hoverLabelEl.textContent = next.label || currentPageLabel(this.i18n);
    const pill = this.hoverTargetEl.firstElementChild as HTMLElement | null;
    if (pill) {
      pill.classList.toggle('below', next.rect.y * Math.max(1, this.frozenViewport.height) < 30);
    }
    this.hoverTargetEl.classList.add('show');
  }

  private hideOverlayForProbe(): () => void {
    const restoreHost = this.cb.hideHostForProbe();
    const prevStagePe = this.stageEl.style.pointerEvents;
    this.stageEl.style.pointerEvents = 'none';
    return () => {
      this.stageEl.style.pointerEvents = prevStagePe;
      restoreHost();
    };
  }

  private cancelActiveDrag(): void {
    const cleanup = this.activeDragCleanup;
    this.activeDragCleanup = null;
    cleanup?.();
  }

  private clearPopFocusTimer(): void {
    if (this.popFocusTimer !== null) {
      window.clearTimeout(this.popFocusTimer);
      this.popFocusTimer = null;
    }
  }

  hide(saveCurrentNote = true): void {
    this.cancelHoverRaf();
    this.setHoveredTarget(null);
    this.cancelActiveDrag();
    this.clearPopFocusTimer();
    if (saveCurrentNote) this.savePopNote();
    this.closePop(false);
    this.selectedId = null;
    this.visible = false;
    this.frozenCanvas = null;
    this.frozenBgCanvas.width = this.frozenBgCanvas.height = 0;
    this.frozenOverlays = [];
    this.captureWarning = null;
    this.stageEl.classList.remove('show', 'pop-open');
    this.boxesLayer.innerHTML = '';
  }

  close(saveCurrentNote = true): void { this.hide(saveCurrentNote); }
  destroy(): void {
    this.hide(false);
    window.visualViewport?.removeEventListener('resize', this.onVisualResize);
  }

  clearSelection(): void {
    this.selectedId = null;
    this.renderBoxes();
  }

  private syncPopoverLayout(): void {
    const vh = Math.max(1, window.innerHeight || 793);
    const maxTextareaPx = Math.min(280, Math.max(132, Math.floor(vh * 0.4)));
    autoSizeTextarea(this.popInput, maxTextareaPx);
    if (!this.currentPopRect) return;
    const measuredH = this.popEl.offsetHeight > 0 ? this.popEl.offsetHeight : undefined;
    const vv = window.visualViewport;
    const visible = vv ? { top: vv.offsetTop, height: vv.height } : undefined;
    const { left, top } = computePopoverPosition(this.currentPopRect, window.innerWidth, vh, measuredH, visible);
    this.popEl.style.left = `${left}px`;
    this.popEl.style.top = `${top}px`;
  }

  openPopover(item: CartItem, fresh = false): void {
    if (!item.rect) return;
    this.setHoveredTarget(null);
    this.selectedId = item.id;
    this.currentPopRect = item.rect;
    this.popOpen = true;
    this.isFreshBox = fresh;
    this.stageEl.classList.add('pop-open');
    this.popAnchorEl.textContent = item.anchorLabel || item.pageTitle;
    this.popInput.value = item.note || '';
    this.popInput.classList.remove('sb-invalid');
    const isTarget = this.cb.isFollowupTarget();
    const canQuickSend = !isTarget && Boolean(this.cb.onQuickSend);
    this.popSaveBtn.textContent = isTarget
      ? this.i18n.strings.stagePopSaveTarget
      : this.i18n.strings.stagePopSave;
    this.popSaveBtn.className = canQuickSend ? 'sb-btn-soft' : 'sb-btn-primary';
    this.popSaveBtn.style.cssText = canQuickSend ? '' : 'padding:5px 12px;font-size:12px';
    this.popSendNowBtn.style.display = canQuickSend ? 'inline-flex' : 'none';

    this.popEl.classList.add('show');
    this.syncPopoverLayout();
    this.renderBoxes();

    this.clearPopFocusTimer();
    this.popFocusTimer = window.setTimeout(() => {
      this.popFocusTimer = null;
      if (!this.popOpen) return;
      this.popInput.focus();
      const len = this.popInput.value.length;
      this.popInput.setSelectionRange(len, len);
    }, 10);
  }

  savePopNote(): void {
    if (!this.popOpen || !this.selectedId) return;
    const item = this.cb.getActiveItems().find(x => x.id === this.selectedId);
    if (!item) return;
    const nextNote = this.popInput.value.trim();
    if (nextNote !== (item.note || '')) {
      if (!this.cb.isFollowupTarget() && !this.isFreshBox) {
        this.cb.onPushUndo();
      }
      item.note = nextNote;
      this.cb.onItemsMutated();
    }
    this.isFreshBox = false;
  }

  closePop(save = true): void {
    this.clearPopFocusTimer();
    if (save) this.savePopNote();
    this.popOpen = false;
    this.currentPopRect = null;
    this.isFreshBox = false;
    this.popInput.classList.remove('sb-invalid');
    this.stageEl.classList.remove('pop-open');
    this.popEl.classList.remove('show');
    if (this.visible) this.renderBoxes();
  }

  private captureBoxMetadata(rect: BoxRect, primaryAnchor?: ElementAnchor): {
    anchors: NonNullable<CartItem['anchors']>;
    anchorLabel: string;
    shotDataUrl: string | null;
    thumbDataUrl: string | null;
  } {
    const ann: FeedbackAnnotation = { kind: 'box', ...rect };
    const liveAnchors = extractAnchorsForAnnotation(ann, this.frozenViewport, () => this.hideOverlayForProbe());
    const seeded = primaryAnchor ? [primaryAnchor, ...liveAnchors] : liveAnchors;
    const anchors = mergeFrozenOverlayAnchors(rect, seeded, this.frozenOverlays);
    const top = anchors[0];
    const anchorLabel = (top?.ariaLabel || top?.text || top?.heading || currentPageLabel(this.i18n)).slice(0, 48);
    const shotDataUrl = this.frozenCanvas ? renderAnnotatedUploadDataUrl(this.frozenCanvas, ann) : null;
    const thumbDataUrl = this.frozenCanvas ? renderThumbDataUrl(this.frozenCanvas, ann) : null;
    return { anchors, anchorLabel, shotDataUrl, thumbDataUrl };
  }

  private appendBoxItem(rect: BoxRect, primaryAnchor?: ElementAnchor): void {
    const meta = this.captureBoxMetadata(rect, primaryAnchor);
    const diagSnap = this.cb.getDiagnosticsSnapshot();
    const itemDiagnostics = this.captureWarning
      ? { ...diagSnap, captureWarning: this.captureWarning }
      : diagSnap;
    const item: CartItem = {
      id: makeClientId('it'),
      kind: 'frame',
      route: currentRouteString(),
      page: this.cb.capturePage?.(),
      pageTitle: currentPageLabel(this.i18n),
      anchorLabel: meta.anchorLabel,
      note: '',
      ts: new Date().toTimeString().slice(0, 5),
      rect,
      viewport: this.frozenViewport,
      anchors: meta.anchors,
      diagnostics: itemDiagnostics,
      shotDataUrl: meta.shotDataUrl,
      thumbDataUrl: meta.thumbDataUrl,
    };
    if (!this.cb.isFollowupTarget()) this.cb.onPushUndo();
    this.cb.getActiveItems().push(item);
    this.cb.onItemsMutated();
    this.openPopover(item, true);
  }

  renderBoxes(): void {
    if (!this.visible) return;
    this.boxesLayer.innerHTML = '';
    const route = currentRouteString();
    const list = this.cb.getActiveItems().filter(it => it.kind === 'frame' && it.route === route && it.rect);

    list.forEach((it, idx) => {
      const { box, del, rz } = createAnnotationBoxElement({
        item: it,
        index: idx,
        isSelected: it.id === this.selectedId,
        isEditing: this.popOpen && this.selectedId === it.id,
        i18n: this.i18n,
        onDelete: () => {
          if (this.selectedId === it.id) {
            this.selectedId = null;
            this.closePop(false);
          }
          this.cb.onDeleteItem(it.id);
        },
      });
      this.bindBoxPointerDown(box, it, del, rz);
      this.boxesLayer.appendChild(box);
    });
  }

  private bindBoxPointerDown(box: HTMLDivElement, it: CartItem, del: HTMLButtonElement, rz: HTMLDivElement): void {
    box.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      if (e.target === del) return;
      this.setHoveredTarget(null);
      this.cancelActiveDrag();
      if (this.popOpen && this.selectedId !== it.id) this.savePopNote();
      const isResize = e.target === rz;
      const sx = e.clientX;
      const sy = e.clientY;
      const orig: BoxRect = { ...it.rect! };
      let moved = false;
      let pushedUndo = false;

      const cleanup = startWindowDragSession({
        onMove: (ev) => {
          const vw = Math.max(1, window.innerWidth);
          const vh = Math.max(1, window.innerHeight);
          const dx = (ev.clientX - sx) / vw;
          const dy = (ev.clientY - sy) / vh;
          if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) > 5) {
            moved = true;
            if (this.popOpen) this.closePop(false);
            if (!pushedUndo && !this.cb.isFollowupTarget()) {
              this.cb.onPushUndo();
              pushedUndo = true;
            }
          }
          if (!moved) return;
          const next = isResize ? resizeBoxRect(orig, dx, dy) : moveBoxRect(orig, dx, dy);
          it.rect = next;
          applyBoxRectStyle(box, next);
        },
        onUp: () => {
          if (moved) {
            if (it.rect) {
              const meta = this.captureBoxMetadata(it.rect);
              it.anchors = meta.anchors;
              it.anchorLabel = meta.anchorLabel;
              if (this.frozenCanvas) {
                it.shotDataUrl = meta.shotDataUrl;
                it.thumbDataUrl = meta.thumbDataUrl;
              }
            }
            this.selectedId = it.id;
            this.cb.onItemsMutated();
            this.renderBoxes();
          } else {
            this.openPopover(it, false);
          }
        },
        onCleanup: () => {
          if (this.activeDragCleanup === cleanup) this.activeDragCleanup = null;
        },
      });
      this.activeDragCleanup = cleanup;
    });
  }

  private readonly onVisualResize = (): void => { if (this.popOpen) this.syncPopoverLayout(); };

  private bindEvents(): void {
    window.visualViewport?.addEventListener('resize', this.onVisualResize);
    // Keep the live page aligned with viewport-relative boxes until browse mode resumes.
    this.stageEl.addEventListener('wheel', (e) => {
      if (!e.ctrlKey) e.preventDefault();
    }, { passive: false });
    this.stageEl.addEventListener('pointermove', (e) => {
      if (!this.visible || this.popOpen || this.activeDragCleanup !== null) return;
      if (e.target !== this.stageEl) {
        this.setHoveredTarget(null);
        return;
      }
      const cx = e.clientX;
      const cy = e.clientY;
      const runProbe = (): void => {
        this.hoverRafId = null;
        if (!this.visible || this.popOpen || this.activeDragCleanup !== null) return;
        this.setHoveredTarget(
          probeSnapTargetAtPoint(cx, cy, this.frozenViewport, this.frozenOverlays, () => this.hideOverlayForProbe()),
        );
      };
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        this.cancelHoverRaf();
        this.hoverRafId = window.requestAnimationFrame(runProbe);
      } else {
        runProbe();
      }
    });

    this.stageEl.addEventListener('pointerleave', () => {
      this.cancelHoverRaf();
      this.setHoveredTarget(null);
    });

    this.stageEl.addEventListener('pointerdown', (e) => {
      if (e.target !== this.stageEl || e.button !== 0) return;
      this.cancelHoverRaf();
      this.cancelActiveDrag();
      if (this.popOpen) {
        this.closePop(true);
        return;
      }
      const sx = e.clientX;
      const sy = e.clientY;
      let moved = false;
      let preview: HTMLDivElement | null = null;

      const cleanup = startWindowDragSession({
        onMove: (ev) => {
          if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) >= MIN_DRAG_PX) {
            moved = true;
            this.setHoveredTarget(null);
            this.selectedId = null;
            preview = document.createElement('div');
            preview.className = 'sb-box-preview';
            this.boxesLayer.appendChild(preview);
          }
          if (!moved || !preview) return;
          const rect = computeMarqueeRect(sx, sy, ev.clientX, ev.clientY, Math.max(1, window.innerWidth), Math.max(1, window.innerHeight));
          applyBoxRectStyle(preview, rect);
        },
        onUp: (ev) => {
          if (!moved) {
            if (this.selectedId) {
              this.selectedId = null;
              this.renderBoxes();
              return;
            }
            const snap = this.hoveredTarget
              ?? probeSnapTargetAtPoint(ev.clientX, ev.clientY, this.frozenViewport, this.frozenOverlays, () => this.hideOverlayForProbe());
            this.appendBoxItem(
              snap?.rect ?? boxAroundPoint(ev.clientX, ev.clientY, Math.max(1, window.innerWidth), Math.max(1, window.innerHeight)),
              snap?.anchor,
            );
            return;
          }
          const rect = computeMarqueeRect(sx, sy, ev.clientX, ev.clientY, Math.max(1, window.innerWidth), Math.max(1, window.innerHeight), true);
          this.appendBoxItem(rect);
        },
        onCleanup: () => {
          if (preview) {
            preview.remove();
            preview = null;
          }
          if (this.activeDragCleanup === cleanup) this.activeDragCleanup = null;
        },
      });
      this.activeDragCleanup = cleanup;
    });

    this.popSaveBtn.addEventListener('click', () => this.closePop(true));
    this.popSendNowBtn.addEventListener('click', () => {
      if (!this.popOpen || !this.cb.onQuickSend) return;
      const trimmed = this.popInput.value.trim();
      const hasOtherDescribedItems = this.cb.getActiveItems().some(
        it => it.id !== this.selectedId && !isPlaceholderFeedbackText(it.note),
      );
      if (isPlaceholderFeedbackText(trimmed) && !hasOtherDescribedItems) {
        this.popInput.classList.add('sb-invalid');
        this.popInput.focus();
        this.cb.onQuickSend();
        return;
      }
      this.closePop(true);
      this.cb.onQuickSend();
    });
    this.popDelBtn.addEventListener('click', () => {
      if (!this.selectedId) return;
      const targetId = this.selectedId;
      this.selectedId = null;
      this.closePop(false);
      this.cb.onDeleteItem(targetId);
    });
    this.popInput.addEventListener('input', () => {
      this.popInput.classList.remove('sb-invalid');
      this.syncPopoverLayout();
    });
    this.popInput.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        this.closePop(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closePop(true);
      }
    });
  }
}
