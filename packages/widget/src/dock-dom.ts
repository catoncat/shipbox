import { DEFAULT_WIDGET_I18N, escapeHtml, type WidgetI18n } from './i18n.ts';
import type { SheetTab, UploadTarget } from './types-local.ts';

const LAUNCHER_ICON_SVG =
  '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M2.5 5.25V3.75C2.5 3.06 3.06 2.5 3.75 2.5H5.25M10.75 2.5H12.25C12.94 2.5 13.5 3.06 13.5 3.75V5.25M13.5 10.75V12.25C13.5 12.94 12.94 13.5 12.25 13.5H10.75M5.25 13.5H3.75C3.06 13.5 2.5 12.94 2.5 12.25V10.75" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/>'
  + '<circle cx="8" cy="8" r="1.75" fill="currentColor"/></svg>';
const UNDO_SVG =
  '<svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M5.5 4L2.5 7L5.5 10M3 7H10C11.93 7 13.5 8.57 13.5 10.5C13.5 12.16 12.16 13.5 10.5 13.5H8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const REDO_SVG =
  '<svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M10.5 4L13.5 7L10.5 10M13 7H6C4.07 7 2.5 8.57 2.5 10.5C2.5 12.16 3.84 13.5 5.5 13.5H8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CLOSE_SVG =
  '<svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<path d="M4.25 4.25L11.75 11.75M11.75 4.25L4.25 11.75" stroke="currentColor" stroke-width="1.55" stroke-linecap="round"/></svg>';

export interface DockDomRefs {
  readonly launcher: HTMLDivElement;
  readonly launcherMarkBtn: HTMLButtonElement;
  readonly launcherReqBtn: HTMLButtonElement;
  readonly launcherSheetBtn: HTMLButtonElement;
  readonly launcherSheetLabel: HTMLSpanElement;
  readonly launcherCnt: HTMLSpanElement;
  readonly launcherDot: HTMLSpanElement;
  readonly dock: HTMLDivElement;
  readonly dockTargetEl: HTMLSpanElement;
  readonly modeBrowseBtn: HTMLButtonElement;
  readonly modeMarkBtn: HTMLButtonElement;
  readonly dockDelayBtn: HTMLButtonElement;
  readonly dockUndoBtn: HTMLButtonElement;
  readonly dockRedoBtn: HTMLButtonElement;
  readonly dockFinishBtn: HTMLButtonElement;
  readonly dockSheetBtn: HTMLButtonElement;
  readonly dockCloseBtn: HTMLButtonElement;
  readonly dockCnt: HTMLSpanElement;
  readonly dockDot: HTMLSpanElement;
  readonly countdownHud: HTMLDivElement;
  readonly countdownNum: HTMLSpanElement;
  readonly toastEl: HTMLDivElement;
}

export function createDockDom(opts: {
  readonly label: string;
  readonly position: 'bottom-right' | 'bottom-left';
  readonly triggerMode: 'pill' | 'menu';
  readonly i18n?: WidgetI18n;
}): DockDomRefs {
  const s = (opts.i18n ?? DEFAULT_WIDGET_I18N).strings;
  const launcher = document.createElement('div');
  launcher.className = 'sb-launcher';
  launcher.dataset.position = opts.position;
  launcher.setAttribute('role', 'group');
  launcher.setAttribute('aria-label', opts.label);
  launcher.innerHTML =
    `<button type="button" class="sb-launcher-btn" data-act="launcher-mark" data-tip="${escapeHtml(s.launcherMarkTip)}">${LAUNCHER_ICON_SVG}<span>${escapeHtml(s.launcherMark)}</span></button>`
    + '<span class="sb-launcher-sep"></span>'
    + `<button type="button" class="sb-launcher-btn" data-act="launcher-req" data-tip="${escapeHtml(s.launcherReqTip)}"><span>${escapeHtml(s.launcherReq)}</span></button>`
    + '<span class="sb-launcher-sep"></span>'
    + `<button type="button" class="sb-launcher-btn" data-act="launcher-sheet" data-tip="${escapeHtml(s.launcherSheetTip)}">`
    + `<span data-role="l-sheet-label">${escapeHtml(s.launcherHistory)}</span>`
    + '<span class="sb-dock-count" data-role="l-cnt" style="display:none">0</span>'
    + '<span class="sb-dot-blue" data-role="l-dot"></span></button>';
  if (opts.triggerMode !== 'pill') launcher.style.display = 'none';

  const dock = document.createElement('div');
  dock.className = 'sb-dock';
  dock.setAttribute('role', 'toolbar');
  dock.setAttribute('aria-label', s.dockAriaLabel);
  dock.innerHTML =
    '<span class="sb-target-label" data-role="target"></span>'
    + `<div class="sb-seg" role="radiogroup" aria-label="${escapeHtml(s.dockModeAriaLabel)}">`
    + `<button type="button" class="sb-seg-btn" data-mode="browse" role="radio" data-tip="${escapeHtml(s.dockBrowseTip)}">${escapeHtml(s.dockBrowse)}</button>`
    + `<button type="button" class="sb-seg-btn mark-active" data-mode="mark" role="radio" data-tip="${escapeHtml(s.dockMarkTip)}">${escapeHtml(s.dockMark)}</button>`
    + '</div>'
    + `<button type="button" class="sb-dock-btn icon-only" data-act="delay" data-tip="${escapeHtml(s.dockDelayTip)}">${escapeHtml(s.dockDelay)}</button>`
    + `<button type="button" class="sb-dock-btn icon-only" data-act="undo" data-tip="${escapeHtml(s.dockUndoTip)}" aria-label="${escapeHtml(s.dockUndo)}" style="display:none">${UNDO_SVG}</button>`
    + `<button type="button" class="sb-dock-btn icon-only" data-act="redo" data-tip="${escapeHtml(s.dockRedoTip)}" aria-label="${escapeHtml(s.dockRedo)}" style="display:none">${REDO_SVG}</button>`
    + '<span class="sb-dock-sep"></span>'
    + `<button type="button" class="sb-dock-btn primary-blue" data-act="finish-target" style="display:none">${escapeHtml(s.dockFinishFollowup)}</button>`
    + `<button type="button" class="sb-dock-btn" data-act="sheet" data-tip="${escapeHtml(s.dockSheetTip)}"><span>${escapeHtml(s.dockFeedback)}</span>`
    + '<span class="sb-dock-count" data-role="d-cnt" style="display:none">0</span>'
    + '<span class="sb-dot-blue" data-role="d-dot"></span></button>'
    + `<button type="button" class="sb-dock-btn icon-only" data-act="close" data-tip="${escapeHtml(s.dockClose)}" aria-label="${escapeHtml(s.dockClose)}">${CLOSE_SVG}</button>`;

  const countdownHud = document.createElement('div');
  countdownHud.className = 'sb-countdown';
  countdownHud.innerHTML = `<span class="num">3</span><span>${escapeHtml(s.countdownHint)}</span>`;

  const toastEl = document.createElement('div');
  toastEl.className = 'sb-toast';

  return {
    launcher,
    launcherMarkBtn: launcher.querySelector('[data-act="launcher-mark"]') as HTMLButtonElement,
    launcherReqBtn: launcher.querySelector('[data-act="launcher-req"]') as HTMLButtonElement,
    launcherSheetBtn: launcher.querySelector('[data-act="launcher-sheet"]') as HTMLButtonElement,
    launcherSheetLabel: launcher.querySelector('[data-role="l-sheet-label"]') as HTMLSpanElement,
    launcherCnt: launcher.querySelector('[data-role="l-cnt"]') as HTMLSpanElement,
    launcherDot: launcher.querySelector('[data-role="l-dot"]') as HTMLSpanElement,
    dock,
    dockTargetEl: dock.querySelector('[data-role="target"]') as HTMLSpanElement,
    modeBrowseBtn: dock.querySelector('[data-mode="browse"]') as HTMLButtonElement,
    modeMarkBtn: dock.querySelector('[data-mode="mark"]') as HTMLButtonElement,
    dockDelayBtn: dock.querySelector('[data-act="delay"]') as HTMLButtonElement,
    dockUndoBtn: dock.querySelector('[data-act="undo"]') as HTMLButtonElement,
    dockRedoBtn: dock.querySelector('[data-act="redo"]') as HTMLButtonElement,
    dockFinishBtn: dock.querySelector('[data-act="finish-target"]') as HTMLButtonElement,
    dockSheetBtn: dock.querySelector('[data-act="sheet"]') as HTMLButtonElement,
    dockCloseBtn: dock.querySelector('[data-act="close"]') as HTMLButtonElement,
    dockCnt: dock.querySelector('[data-role="d-cnt"]') as HTMLSpanElement,
    dockDot: dock.querySelector('[data-role="d-dot"]') as HTMLSpanElement,
    countdownHud,
    countdownNum: countdownHud.querySelector('.num') as HTMLSpanElement,
    toastEl,
  };
}

export interface GlobalShortcutHandlers {
  isDestroyed: () => boolean;
  isDockOpen: () => boolean;
  getDockMode: () => 'browse' | 'mark';
  isSheetOpen: () => boolean;
  getSheetPane: () => SheetTab;
  isLightboxOpen: () => boolean;
  isPopoverOpen: () => boolean;
  getSelectedBoxId: () => string | null;
  getShadowRoot: () => ShadowRoot;
  onHotkeyFreeze: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onDeleteSelectedBox: (id: string) => void;
  onCloseLightbox: () => void;
  onClosePopover: () => void;
  onClearBoxSelection: () => void;
  onSwitchBrowse: () => void;
  onCloseSheet: () => void;
  onPasteImages: (files: File[], target: UploadTarget) => void;
  onWindowFocus: () => void;
}

export function bindWidgetGlobalEvents(h: GlobalShortcutHandlers): () => void {
  const isImeComposing = (e: KeyboardEvent): boolean => Boolean(e.isComposing || e.keyCode === 229);

  const onPaste = (e: ClipboardEvent): void => {
    if (h.isDestroyed()) return;
    const focusInWidget = Boolean(h.getShadowRoot().activeElement);
    if (!h.isSheetOpen() && !focusInWidget) return;
    const imgs = Array.from(e.clipboardData?.items || [])
      .filter(it => it.type.startsWith('image/'))
      .map(it => it.getAsFile())
      .filter((f): f is File => Boolean(f));
    if (imgs.length > 0) {
      const pane = h.isSheetOpen() ? h.getSheetPane() : null;
      const target: UploadTarget = pane === 'detail' ? 'followup' : pane === 'req' ? 'req' : 'cart';
      h.onPasteImages(imgs, target);
    }
  };

  const stopShadowKeyBubble = (e: Event): void => {
    if (h.isDestroyed()) return;
    const shadow = h.getShadowRoot();
    if (shadow.activeElement || h.isSheetOpen() || h.getDockMode() === 'mark') {
      e.stopPropagation();
    }
  };

  const onKeydown = (e: KeyboardEvent): void => {
    if (h.isDestroyed() || isImeComposing(e)) return;
    if (e.altKey && e.shiftKey && e.code === 'KeyF') {
      e.preventDefault();
      e.stopPropagation();
      h.onHotkeyFreeze();
      return;
    }
    const shadowActive = h.getShadowRoot().activeElement;
    const activeEl = shadowActive ?? document.activeElement;
    const tag = activeEl?.tagName;
    const inInput = tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT'
      || (activeEl instanceof HTMLElement && activeEl.isContentEditable);
    const mod = e.metaKey || e.ctrlKey;
    const inMarkMode = h.isDockOpen() && h.getDockMode() === 'mark';
    const canWidgetUndo = inMarkMode || h.isSheetOpen();

    if (!inInput && mod && e.key.toLowerCase() === 'z' && canWidgetUndo) {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) h.onRedo();
      else h.onUndo();
      return;
    }
    if (!inInput && mod && e.key.toLowerCase() === 'y' && canWidgetUndo) {
      e.preventDefault();
      e.stopPropagation();
      h.onRedo();
      return;
    }
    if (!inInput && (e.key === 'Backspace' || e.key === 'Delete') && inMarkMode) {
      const sel = h.getSelectedBoxId();
      if (sel) {
        e.preventDefault();
        e.stopPropagation();
        h.onDeleteSelectedBox(sel);
        return;
      }
    }
    if (e.key === 'Escape') {
      if (inInput && shadowActive instanceof HTMLElement) {
        e.preventDefault();
        e.stopPropagation();
        shadowActive.blur();
        return;
      }
      if (h.isLightboxOpen()) {
        e.preventDefault();
        e.stopPropagation();
        h.onCloseLightbox();
      } else if (h.isPopoverOpen()) {
        e.preventDefault();
        e.stopPropagation();
        h.onClosePopover();
      } else if (h.getSelectedBoxId() && inMarkMode) {
        e.preventDefault();
        e.stopPropagation();
        h.onClearBoxSelection();
      } else if (inMarkMode) {
        e.preventDefault();
        e.stopPropagation();
        h.onSwitchBrowse();
      } else if (h.isSheetOpen()) {
        e.preventDefault();
        e.stopPropagation();
        h.onCloseSheet();
      }
    }
  };

  const onFocus = (): void => {
    if (!h.isDestroyed()) h.onWindowFocus();
  };
  const shadow = h.getShadowRoot();
  shadow.addEventListener('keydown', stopShadowKeyBubble);
  shadow.addEventListener('keyup', stopShadowKeyBubble);
  shadow.addEventListener('keypress', stopShadowKeyBubble);
  window.addEventListener('paste', onPaste);
  window.addEventListener('keydown', onKeydown, true);
  window.addEventListener('focus', onFocus);

  return () => {
    shadow.removeEventListener('keydown', stopShadowKeyBubble);
    shadow.removeEventListener('keyup', stopShadowKeyBubble);
    shadow.removeEventListener('keypress', stopShadowKeyBubble);
    window.removeEventListener('paste', onPaste);
    window.removeEventListener('keydown', onKeydown, true);
    window.removeEventListener('focus', onFocus);
  };
}
