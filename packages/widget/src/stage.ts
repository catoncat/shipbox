import type { FeedbackAnnotation, FeedbackViewport } from '../../core/src/types.ts';
import {
  extractAnchorsForAnnotation,
  renderAnnotatedDataUrl,
  renderThumbDataUrl,
} from './capture.ts';
import { DEFAULT_WIDGET_I18N, escapeHtml, type WidgetI18n } from './i18n.ts';
import {
  applyBoxRectStyle,
  autoSizeTextarea,
  computeMarqueeRect,
  computePopoverPosition,
  MIN_DRAG_PX,
  moveBoxRect,
  resizeBoxRect,
  startWindowDragSession,
} from './stage-geometry.ts';
import {
  type BoxRect,
  type CartItem,
  currentPageLabel,
  currentRouteString,
  makeClientId,
} from './types-local.ts';

export interface StageCallbacks {
  getActiveItems: () => CartItem[];
  isFollowupTarget: () => boolean;
  onPushUndo: () => void;
  onItemsMutated: () => void;
  onDeleteItem: (id: string) => void;
  getDiagnosticsSnapshot: () => NonNullable<CartItem['diagnostics']>;
  hideHostForProbe: () => () => void;
  readonly i18n?: WidgetI18n;
}

export class AnnotationStageController {
  readonly stageEl: HTMLDivElement;
  readonly popEl: HTMLDivElement;
  private readonly i18n: WidgetI18n;
  private readonly frozenBgCanvas: HTMLCanvasElement;
  private readonly boxesLayer: HTMLDivElement;
  private readonly popAnchorEl: HTMLSpanElement;
  private readonly popInput: HTMLTextAreaElement;
  private readonly popDelBtn: HTMLButtonElement;
  private readonly popSaveBtn: HTMLButtonElement;

  private frozenCanvas: HTMLCanvasElement | null = null;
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
    const s = this.i18n.strings;
    this.stageEl = document.createElement('div');
    this.stageEl.className = 'sb-stage';

    this.frozenBgCanvas = document.createElement('canvas');
    this.frozenBgCanvas.className = 'sb-frozen-bg';
    this.boxesLayer = document.createElement('div');
    this.boxesLayer.className = 'sb-boxes-layer';
    this.stageEl.append(this.frozenBgCanvas, this.boxesLayer);

    this.popEl = document.createElement('div');
    this.popEl.className = 'sb-pop';
    this.popEl.innerHTML =
      `<div class="sb-pop-top"><span class="sb-pop-anchor"></span><span>${escapeHtml(s.stagePopHint)}</span></div>`
      + `<textarea rows="5" placeholder="${escapeHtml(s.stagePopPlaceholder)}"></textarea>`
      + '<div class="sb-pop-foot">'
      + `<div><button type="button" class="sb-link-btn danger" data-act="del">${escapeHtml(s.stagePopDelete)}</button></div>`
      + `<button type="button" class="sb-btn-primary" style="padding:5px 12px;font-size:12px" data-act="save">${escapeHtml(s.stagePopSave)}</button>`
      + '</div>';

    this.popAnchorEl = this.popEl.querySelector('.sb-pop-anchor') as HTMLSpanElement;
    this.popInput = this.popEl.querySelector('textarea') as HTMLTextAreaElement;
    this.popDelBtn = this.popEl.querySelector('[data-act="del"]') as HTMLButtonElement;
    this.popSaveBtn = this.popEl.querySelector('[data-act="save"]') as HTMLButtonElement;

    this.bindEvents();
  }

  getSelectedId(): string | null { return this.selectedId; }
  isPopoverOpen(): boolean { return this.popOpen; }
  isVisible(): boolean { return this.visible; }
  hasFrozenCanvas(): boolean { return this.frozenCanvas !== null; }

  show(frozenCanvas: HTMLCanvasElement | null, viewport: FeedbackViewport, captureWarning?: string | null): void {
    this.frozenCanvas = frozenCanvas;
    this.captureWarning = frozenCanvas ? null : (captureWarning?.trim() || null);
    this.frozenViewport = viewport;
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
    this.cancelActiveDrag();
    this.clearPopFocusTimer();
    if (saveCurrentNote) this.savePopNote();
    this.closePop(false);
    this.selectedId = null;
    this.visible = false;
    this.frozenCanvas = null;
    this.captureWarning = null;
    this.stageEl.classList.remove('show', 'pop-open');
    this.boxesLayer.innerHTML = '';
  }

  close(saveCurrentNote = true): void { this.hide(saveCurrentNote); }
  destroy(): void { this.hide(false); }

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
    const { left, top } = computePopoverPosition(this.currentPopRect, window.innerWidth, vh, measuredH);
    this.popEl.style.left = `${left}px`;
    this.popEl.style.top = `${top}px`;
  }

  openPopover(item: CartItem, fresh = false): void {
    if (!item.rect) return;
    this.selectedId = item.id;
    this.currentPopRect = item.rect;
    this.popOpen = true;
    this.isFreshBox = fresh;
    this.stageEl.classList.add('pop-open');
    this.popAnchorEl.textContent = item.anchorLabel || item.pageTitle;
    this.popInput.value = item.note || '';
    this.popSaveBtn.textContent = this.cb.isFollowupTarget()
      ? this.i18n.strings.stagePopSaveTarget
      : this.i18n.strings.stagePopSave;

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
    this.stageEl.classList.remove('pop-open');
    this.popEl.classList.remove('show');
    if (this.visible) this.renderBoxes();
  }

  private captureBoxMetadata(rect: BoxRect): {
    anchors: NonNullable<CartItem['anchors']>;
    anchorLabel: string;
    shotDataUrl: string | null;
    thumbDataUrl: string | null;
  } {
    const ann: FeedbackAnnotation = { kind: 'box', ...rect };
    const anchors = extractAnchorsForAnnotation(ann, this.frozenViewport, () => {
      const restoreHost = this.cb.hideHostForProbe();
      this.stageEl.style.visibility = 'hidden';
      return () => {
        this.stageEl.style.visibility = '';
        restoreHost();
      };
    });
    const top = anchors[0];
    const anchorLabel = (top?.ariaLabel || top?.text || top?.heading || currentPageLabel(this.i18n)).slice(0, 48);
    const shotDataUrl = this.frozenCanvas ? renderAnnotatedDataUrl(this.frozenCanvas, ann) : null;
    const thumbDataUrl = this.frozenCanvas ? renderThumbDataUrl(this.frozenCanvas, ann) : null;
    return { anchors, anchorLabel, shotDataUrl, thumbDataUrl };
  }

  renderBoxes(): void {
    if (!this.visible) return;
    this.boxesLayer.innerHTML = '';
    const route = currentRouteString();
    const list = this.cb.getActiveItems().filter(it => it.kind === 'frame' && it.route === route && it.rect);

    list.forEach((it, idx) => {
      const isEditing = this.popOpen && this.selectedId === it.id;
      const box = document.createElement('div');
      box.className =
        'sb-box'
        + (it.id === this.selectedId ? ' selected' : '')
        + (it.note ? ' has-note' : '')
        + (isEditing ? ' editing' : '');
      applyBoxRectStyle(box, it.rect!);

      const num = document.createElement('span');
      num.className = 'sb-num';
      num.textContent = String(idx + 1);

      const tip = document.createElement('span');
      tip.className = 'sb-tip';
      tip.textContent = it.note || this.i18n.strings.stageBoxAddNote;

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'sb-box-del';
      del.textContent = '×';
      del.setAttribute('aria-label', this.i18n.strings.stageBoxDeleteAria);
      del.addEventListener('pointerdown', (e) => e.stopPropagation());
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        if (this.selectedId === it.id) {
          this.selectedId = null;
          this.closePop(false);
        }
        this.cb.onDeleteItem(it.id);
      });

      const rz = document.createElement('div');
      rz.className = 'sb-resize-se';

      box.append(num, tip, del, rz);
      this.bindBoxPointerDown(box, it, del, rz);
      this.boxesLayer.appendChild(box);
    });
  }

  private bindBoxPointerDown(box: HTMLDivElement, it: CartItem, del: HTMLButtonElement, rz: HTMLDivElement): void {
    box.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      if (e.target === del) return;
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
            if (this.frozenCanvas && it.rect) {
              const meta = this.captureBoxMetadata(it.rect);
              it.anchors = meta.anchors;
              it.anchorLabel = meta.anchorLabel;
              it.shotDataUrl = meta.shotDataUrl;
              it.thumbDataUrl = meta.thumbDataUrl;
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

  private bindEvents(): void {
    this.stageEl.addEventListener('pointerdown', (e) => {
      if (e.target !== this.stageEl || e.button !== 0) return;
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
            }
            return;
          }
          const rect = computeMarqueeRect(sx, sy, ev.clientX, ev.clientY, Math.max(1, window.innerWidth), Math.max(1, window.innerHeight), true);
          const meta = this.captureBoxMetadata(rect);
          const diagSnap = this.cb.getDiagnosticsSnapshot();
          const itemDiagnostics = this.captureWarning
            ? { ...diagSnap, captureWarning: this.captureWarning }
            : diagSnap;
          const item: CartItem = {
            id: makeClientId('it'),
            kind: 'frame',
            route: currentRouteString(),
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
    this.popDelBtn.addEventListener('click', () => {
      if (!this.selectedId) return;
      const targetId = this.selectedId;
      this.selectedId = null;
      this.closePop(false);
      this.cb.onDeleteItem(targetId);
    });
    this.popInput.addEventListener('input', () => this.syncPopoverLayout());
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
