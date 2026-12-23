import type { ElementAnchor, FeedbackViewport } from '../../core/src/types.ts';
import { buildElementAnchor, SNAP_TARGET_SELECTOR } from './anchors.ts';
import type { BoxRect } from './types-local.ts';

export interface SnapTargetCandidate {
  readonly rect: BoxRect;
  readonly label: string;
  readonly anchor: ElementAnchor;
  readonly areaRatio: number;
}

const OPEN_OVERLAY_ROOT_SELECTOR = [
  '[popover]:popover-open',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="tooltip"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[data-state="open"]',
].join(', ');

const OVERLAY_ITEM_SELECTOR = [
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="button"]',
  'button',
  'a[href]',
  'input',
  'select',
  'textarea',
  'label',
  'li',
].join(', ');

const MIN_SNAP_W_PX = 18;
const MIN_SNAP_H_PX = 14;
const MAX_SNAP_AREA_RATIO = 0.62;
const SNAP_PAD_PX = 3;
const MAX_FROZEN_OVERLAY_TARGETS = 160;

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function toPaddedBoxRect(
  domRect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
  vw: number,
  vh: number,
): BoxRect | null {
  const safeVw = Math.max(1, vw);
  const safeVh = Math.max(1, vh);
  const left = Math.max(0, domRect.left - SNAP_PAD_PX);
  const top = Math.max(0, domRect.top - SNAP_PAD_PX);
  const right = Math.min(safeVw, domRect.left + domRect.width + SNAP_PAD_PX);
  const bottom = Math.min(safeVh, domRect.top + domRect.height + SNAP_PAD_PX);
  const wPx = right - left;
  const hPx = bottom - top;
  if (wPx < MIN_SNAP_W_PX || hPx < MIN_SNAP_H_PX) return null;
  const areaRatio = (wPx * hPx) / (safeVw * safeVh);
  if (areaRatio > MAX_SNAP_AREA_RATIO) return null;
  return {
    x: round4(clamp01(left / safeVw)),
    y: round4(clamp01(top / safeVh)),
    w: round4(clamp01(wPx / safeVw)),
    h: round4(clamp01(hPx / safeVh)),
  };
}

function candidateFromElement(el: Element, vw: number, vh: number): SnapTargetCandidate | null {
  if (el.closest?.('[data-shipbox-root="true"]')) return null;
  if (el.hasAttribute?.('hidden')) return null;
  if (typeof el.getBoundingClientRect !== 'function') return null;
  const domRect = el.getBoundingClientRect();
  if (domRect.width < MIN_SNAP_W_PX || domRect.height < MIN_SNAP_H_PX) return null;
  if (domRect.bottom <= 0 || domRect.top >= vh || domRect.right <= 0 || domRect.left >= vw) return null;
  const rect = toPaddedBoxRect(domRect, vw, vh);
  if (!rect) return null;
  const anchor = buildElementAnchor(el);
  if (!anchor) return null;
  const label = (anchor.ariaLabel || anchor.text || anchor.heading || anchor.selector).slice(0, 42);
  return {
    rect,
    label,
    anchor,
    areaRatio: rect.w * rect.h,
  };
}

export interface OverlaySnapshotResult {
  readonly hasOpenOverlay: boolean;
  readonly targets: SnapTargetCandidate[];
}

/**
 * Snapshots interactive items inside currently open popovers, dropdown menus, tooltips, or dialogs
 * right BEFORE `captureViewportWithMeta()` runs. That way, 3-second delayed captures and hotkey
 * freezes preserve full hover-highlight & click-to-select snapping inside transient menus even if
 * the underlying live menu closes once the user clicks on the stage.
 */
export function snapshotOpenOverlayTargets(vw: number, vh: number): OverlaySnapshotResult {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return { hasOpenOverlay: false, targets: [] };
  }
  const out: SnapTargetCandidate[] = [];
  let hasOpenOverlay = false;
  const seen = new Set<Element>();
  let roots: Element[] = [];
  try {
    roots = Array.from(document.querySelectorAll(OPEN_OVERLAY_ROOT_SELECTOR));
  } catch {
    try {
      roots = Array.from(document.querySelectorAll('[role="menu"], [role="listbox"], [role="tooltip"], [role="dialog"]'));
    } catch {
      return { hasOpenOverlay: false, targets: [] };
    }
  }

  for (const root of roots) {
    if (out.length >= MAX_FROZEN_OVERLAY_TARGETS) break;
    if (root.closest?.('[data-shipbox-root="true"]') || root.hasAttribute?.('hidden')) continue;
    if (root.hasAttribute?.('popover')) {
      try {
        if (typeof root.matches === 'function' && !root.matches(':popover-open')) continue;
      } catch {
        continue;
      }
    }
    if (typeof root.getBoundingClientRect === 'function') {
      const r = root.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw) {
        hasOpenOverlay = true;
      }
    }
    const items = [root, ...Array.from(root.querySelectorAll?.(OVERLAY_ITEM_SELECTOR) ?? [])];
    for (const el of items) {
      if (out.length >= MAX_FROZEN_OVERLAY_TARGETS) break;
      if (seen.has(el)) continue;
      seen.add(el);
      const cand = candidateFromElement(el, vw, vh);
      if (cand) out.push(cand);
    }
  }

  // Sort smallest-first so point hit-testing resolves menu items before their parent menu container.
  out.sort((a, b) => a.areaRatio - b.areaRatio);
  return { hasOpenOverlay, targets: out };
}

export function hitTestFrozenOverlay(
  nx: number,
  ny: number,
  frozenOverlays: readonly SnapTargetCandidate[],
): SnapTargetCandidate | null {
  for (const item of frozenOverlays) {
    const r = item.rect;
    if (nx >= r.x && nx <= r.x + r.w && ny >= r.y && ny <= r.y + r.h) {
      return item;
    }
  }
  return null;
}

/**
 * Finds the crispest interactive control, table cell/row, or semantic card under `(clientX, clientY)`
 * for live hover highlighting and single-click region selection.
 */
export function probeSnapTargetAtPoint(
  clientX: number,
  clientY: number,
  viewport: FeedbackViewport,
  frozenOverlays: readonly SnapTargetCandidate[],
  hideForProbe: () => () => void,
): SnapTargetCandidate | null {
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  if (clientX < 0 || clientY < 0 || clientX > vw || clientY > vh) return null;

  const fromOverlay = hitTestFrozenOverlay(clientX / vw, clientY / vh, frozenOverlays);
  if (fromOverlay) return fromOverlay;

  if (typeof document === 'undefined' || typeof document.elementsFromPoint !== 'function') return null;

  const restore = hideForProbe();
  try {
    const hits = document.elementsFromPoint(Math.round(clientX), Math.round(clientY));
    for (const raw of hits) {
      if (raw.closest?.('[data-shipbox-root="true"]')) continue;
      const promoted = typeof raw.closest === 'function' ? raw.closest(SNAP_TARGET_SELECTOR) : null;
      if (promoted && !promoted.closest?.('[data-shipbox-root="true"]')) {
        const cand = candidateFromElement(promoted, vw, vh);
        if (cand) return cand;
      }
      const direct = candidateFromElement(raw, vw, vh);
      if (direct && (direct.anchor.text || direct.anchor.ariaLabel)) return direct;
    }
    return null;
  } catch {
    return null;
  } finally {
    restore();
  }
}

function rectsOverlapMeaningfully(box: BoxRect, target: BoxRect): boolean {
  const cx = target.x + target.w * 0.5;
  const cy = target.y + target.h * 0.5;
  if (cx >= box.x && cx <= box.x + box.w && cy >= box.y && cy <= box.y + box.h) return true;
  const ix0 = Math.max(box.x, target.x);
  const iy0 = Math.max(box.y, target.y);
  const ix1 = Math.min(box.x + box.w, target.x + target.w);
  const iy1 = Math.min(box.y + box.h, target.y + target.h);
  if (ix1 <= ix0 || iy1 <= iy0) return false;
  const inter = (ix1 - ix0) * (iy1 - iy0);
  const minArea = Math.max(0.0001, Math.min(box.w * box.h, target.w * target.h));
  return inter / minArea >= 0.35;
}

export function mergeFrozenOverlayAnchors(
  rect: BoxRect,
  liveAnchors: readonly ElementAnchor[],
  frozenOverlays: readonly SnapTargetCandidate[],
): ElementAnchor[] {
  if (frozenOverlays.length === 0) return [...liveAnchors];
  const merged: ElementAnchor[] = [];
  const seen = new Set<string>();
  const push = (a: ElementAnchor): void => {
    if (merged.length >= 8) return;
    const key = `${a.selector}|${a.text}|${a.ariaLabel ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(a);
  };
  for (const item of frozenOverlays) {
    if (rectsOverlapMeaningfully(rect, item.rect)) push(item.anchor);
  }
  for (const a of liveAnchors) push(a);
  return merged;
}
