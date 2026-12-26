import type { BoxRect } from './types-local.ts';

export const MIN_DRAG_PX = 14;
export const POPOVER_DEFAULT_WIDTH = 340;
export const POPOVER_FALLBACK_HEIGHT = 270;

export function applyBoxRectStyle(el: HTMLElement, rect: BoxRect): void {
  el.style.left = `${rect.x * 100}%`;
  el.style.top = `${rect.y * 100}%`;
  el.style.width = `${rect.w * 100}%`;
  el.style.height = `${rect.h * 100}%`;
}

export function autoSizeTextarea(ta: HTMLTextAreaElement, maxPx: number): void {
  if (!ta?.style) return;
  ta.style.height = 'auto';
  const scrollH = typeof ta.scrollHeight === 'number' ? ta.scrollHeight : 0;
  ta.style.height = scrollH > 0 ? `${Math.min(scrollH, maxPx)}px` : '';
}

export function computePopoverPosition(
  rect: BoxRect,
  vw: number,
  vh: number,
  popHeight = POPOVER_FALLBACK_HEIGHT,
  visible: { readonly top: number; readonly height: number } = { top: 0, height: vh },
): { readonly left: number; readonly top: number } {
  const popW = Math.min(POPOVER_DEFAULT_WIDTH, Math.max(220, vw - 24));
  const right = (rect.x + rect.w) * vw + 12;
  const phone = vw <= 720;
  const preferredLeft = phone
    ? Math.round((vw - popW) / 2)
    : right + popW + 12 <= vw
      ? right
      : rect.x * vw - popW - 12;
  const maxLeft = Math.max(12, vw - popW - 12);
  const left = Math.max(12, Math.min(maxLeft, preferredLeft));
  const effectiveH = Math.max(190, Math.min(popHeight, Math.max(190, vh - 82)));
  const minTop = 64;
  const maxTop = Math.max(minTop, vh - effectiveH - 18);
  if (!phone) return { left, top: Math.min(maxTop, Math.max(minTop, rect.y * vh)) };
  // Phones have no room beside the box, so keep the marked spot visible above or below the note.
  // `visible` is the part of the page the on-screen keyboard leaves uncovered.
  const phoneMinTop = visible.top + 60;
  const below = (rect.y + rect.h) * vh + 12;
  const above = rect.y * vh - effectiveH - 12;
  const lowest = Math.max(phoneMinTop, visible.top + visible.height - effectiveH - 12);
  if (below <= lowest) return { left, top: Math.max(phoneMinTop, below) };
  return { left, top: above >= phoneMinTop && above <= lowest ? above : lowest };
}

export function moveBoxRect(orig: BoxRect, dx: number, dy: number): BoxRect {
  return {
    x: Math.max(0, Math.min(1 - orig.w, +(orig.x + dx).toFixed(4))),
    y: Math.max(0, Math.min(1 - orig.h, +(orig.y + dy).toFixed(4))),
    w: orig.w,
    h: orig.h,
  };
}

export function resizeBoxRect(orig: BoxRect, dx: number, dy: number): BoxRect {
  return {
    x: orig.x,
    y: orig.y,
    w: Math.max(0.02, Math.min(1 - orig.x, +(orig.w + dx).toFixed(4))),
    h: Math.max(0.02, Math.min(1 - orig.y, +(orig.h + dy).toFixed(4))),
  };
}

/** A box around a click that hit no element, so marking blank space still works. */
export function boxAroundPoint(x: number, y: number, vw: number, vh: number): BoxRect {
  const w = Math.min(160, vw);
  const h = Math.min(96, vh);
  const left = Math.max(0, Math.min(vw - w, x - w / 2));
  const top = Math.max(0, Math.min(vh - h, y - h / 2));
  return computeMarqueeRect(left, top, left + w, top + h, vw, vh, true);
}

export function computeMarqueeRect(
  startX: number,
  startY: number,
  curX: number,
  curY: number,
  vw: number,
  vh: number,
  round = false,
): BoxRect {
  const x = Math.min(startX, curX) / vw;
  const y = Math.min(startY, curY) / vh;
  const w = Math.abs(curX - startX) / vw;
  const h = Math.abs(curY - startY) / vh;
  if (!round) return { x, y, w, h };
  return {
    x: +x.toFixed(4),
    y: +y.toFixed(4),
    w: +w.toFixed(4),
    h: +h.toFixed(4),
  };
}

export function startWindowDragSession(handlers: {
  readonly onMove: (ev: PointerEvent) => void;
  readonly onUp: (ev: PointerEvent) => void;
  readonly onCleanup?: () => void;
}): () => void {
  let active = true;

  const cleanup = (): void => {
    if (!active) return;
    active = false;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', cleanup);
    handlers.onCleanup?.();
  };

  const onMove = (ev: PointerEvent): void => {
    if (!active) return;
    handlers.onMove(ev);
  };

  const onUp = (ev: PointerEvent): void => {
    if (!active) return;
    cleanup();
    handlers.onUp(ev);
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', cleanup);
  return cleanup;
}
