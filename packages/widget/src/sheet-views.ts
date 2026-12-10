import type { FeedbackAnnotation, FeedbackKind, FeedbackStatus } from '../../core/src/types.ts';
import type { WidgetApiClient } from './api-client.ts';
import { DEFAULT_WIDGET_I18N, escapeHtml, type WidgetI18n } from './i18n.ts';
import { autoSizeTextarea } from './stage-geometry.ts';
import type { CartItem } from './types-local.ts';

const NOTE_ICON_SVG =
  '<svg width="17" height="17" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
  + '<rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.3"/>'
  + '<path d="M5 6H11M5 8.5H11M5 11H8.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';

const EMPTY_CART_ICON_SVG =
  '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" aria-hidden="true">'
  + '<path d="M4 8V6.2C4 4.98 4.98 4 6.2 4H8M16 4H17.8C19.02 4 20 4.98 20 6.2V8M20 16V17.8C20 19.02 19.02 20 17.8 20H16M8 20H6.2C4.98 20 4 19.02 4 17.8V16" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>'
  + '<circle cx="12" cy="12" r="2.2" stroke="currentColor" stroke-width="1.5"/></svg>';

export function getStatusLabel(
  status: FeedbackStatus,
  kind?: FeedbackKind,
  isTeamNeedsInfo?: boolean,
  i18n: WidgetI18n = DEFAULT_WIDGET_I18N,
): string {
  const s = i18n.strings;
  if (kind === 'requirement') {
    const reqMap: Record<FeedbackStatus, string> = {
      open: s.reqStatusOpen,
      in_progress: s.reqStatusInProgress,
      needs_info: s.reqStatusNeedsInfo,
      resolved: s.reqStatusResolved,
      wontfix: s.reqStatusWontfix,
    };
    return reqMap[status] || status;
  }
  if (status === 'needs_info' && isTeamNeedsInfo) {
    return s.statusNeedsInfoTeam;
  }
  const fbMap: Record<FeedbackStatus, string> = {
    needs_info: s.statusNeedsInfo,
    in_progress: s.statusInProgress,
    open: s.statusOpen,
    resolved: s.statusResolved,
    wontfix: s.statusWontfix,
  };
  return fbMap[status] || status;
}

export function renderStagedChips(
  container: HTMLElement,
  staged: readonly CartItem[],
  handlers: {
    readonly onRemoveAt: (index: number) => void;
    readonly onOpenLightbox?: (src: string) => void;
    readonly i18n?: WidgetI18n;
  },
): void {
  const s = (handlers.i18n ?? DEFAULT_WIDGET_I18N).strings;
  container.innerHTML = '';
  staged.forEach((it, idx) => {
    const chip = document.createElement('span');
    const thumbSrc = it.previewUrl || it.thumbDataUrl || it.shotDataUrl || null;
    const lightboxSrc = it.previewUrl || it.shotDataUrl || it.thumbDataUrl || null;
    chip.className = thumbSrc ? 'sb-staged-item has-thumb' : 'sb-staged-item';
    if (thumbSrc) {
      const img = document.createElement('img');
      img.className = 'sb-staged-thumb';
      applyLazyThumbImageAttrs(img, 30, 22);
      img.src = thumbSrc;
      img.alt = it.anchorLabel || it.pageTitle || s.imagePreviewAlt;
      if (lightboxSrc && handlers.onOpenLightbox) {
        img.setAttribute('data-tip', s.viewFullImageTip);
        img.addEventListener('click', () => handlers.onOpenLightbox?.(lightboxSrc));
      }
      chip.appendChild(img);
    }
    const label = document.createElement('span');
    label.className = 'sb-staged-label';
    const prefix = thumbSrc ? '' : `${it.kind === 'file' ? s.attachmentPrefix : s.screenshotPrefix} · `;
    label.textContent = prefix + (it.note || it.anchorLabel || it.pageTitle);
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'sb-staged-rm';
    rm.setAttribute('aria-label', s.actionRemove);
    rm.textContent = '×';
    rm.addEventListener('click', () => handlers.onRemoveAt(idx));
    chip.append(label, rm);
    container.appendChild(chip);
  });
}

export function isDarkContainer(el: HTMLElement): boolean {
  const root = el.getRootNode?.() as { host?: Element } | null;
  return root?.host?.getAttribute?.('data-theme') === 'dark';
}

export function drawFallbackThumb(
  canvas: HTMLCanvasElement,
  annotation: FeedbackAnnotation | null,
  dark = false,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = (canvas.width = 112);
  const H = (canvas.height = 80);
  ctx.fillStyle = dark ? '#242321' : '#f6f5f6';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = dark ? '#312f2d' : '#ffffff';
  ctx.fillRect(8, 10, 96, 18);
  ctx.fillRect(8, 34, 96, 36);
  ctx.fillStyle = dark ? '#45423e' : '#e4e3e5';
  ctx.fillRect(14, 16, 52, 5);
  ctx.fillRect(14, 42, 80, 5);
  ctx.fillRect(14, 53, 60, 5);
  if (annotation && annotation.kind === 'box') {
    ctx.strokeStyle = dark ? '#ef6d70' : '#dc4c4f';
    ctx.lineWidth = 2;
    ctx.fillStyle = dark ? 'rgba(239,109,112,0.20)' : 'rgba(220,76,79,0.13)';
    const rx = annotation.x * W;
    const ry = annotation.y * H;
    const rw = Math.max(12, annotation.w * W);
    const rh = Math.max(10, annotation.h * H);
    ctx.fillRect(rx, ry, rw, rh);
    ctx.strokeRect(rx, ry, rw, rh);
  }
}

export interface MountAsyncThumbOptions {
  readonly scrollRoot?: HTMLElement | null;
  readonly width?: number;
  readonly height?: number;
}

interface LazyThumbObserverEntry {
  readonly observer: IntersectionObserver;
  readonly loaders: Map<Element, () => void>;
}

const lazyThumbObservers = new WeakMap<HTMLElement, LazyThumbObserverEntry>();
let fallbackViewportObserver: LazyThumbObserverEntry | null = null;

function applyLazyThumbImageAttrs(img: HTMLImageElement, width?: number, height?: number): void {
  img.loading = 'lazy';
  img.setAttribute('loading', 'lazy');
  img.decoding = 'async';
  img.setAttribute('decoding', 'async');
  if (width && width > 0) {
    img.width = width;
    img.setAttribute('width', String(width));
  }
  if (height && height > 0) {
    img.height = height;
    img.setAttribute('height', String(height));
  }
}

function attachThumbImg(container: HTMLElement, url: string, width?: number, height?: number): void {
  container.innerHTML = '';
  const img = document.createElement('img');
  applyLazyThumbImageAttrs(img, width, height);
  img.src = url;
  img.alt = '';
  container.appendChild(img);
}

function createLazyThumbObserverEntry(scrollRoot: HTMLElement | null): LazyThumbObserverEntry {
  const loaders = new Map<Element, () => void>();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting && entry.intersectionRatio <= 0) continue;
        const load = loaders.get(entry.target);
        if (!load) continue;
        loaders.delete(entry.target);
        observer.unobserve(entry.target);
        load();
      }
    },
    { root: scrollRoot, rootMargin: '120px 0px', threshold: 0.01 },
  );
  return { observer, loaders };
}

function getLazyThumbObserverEntry(scrollRoot?: HTMLElement | null): LazyThumbObserverEntry {
  if (scrollRoot) {
    let entry = lazyThumbObservers.get(scrollRoot);
    if (!entry) {
      entry = createLazyThumbObserverEntry(scrollRoot);
      lazyThumbObservers.set(scrollRoot, entry);
    }
    return entry;
  }
  if (!fallbackViewportObserver) {
    fallbackViewportObserver = createLazyThumbObserverEntry(null);
  }
  return fallbackViewportObserver;
}

export function resetLazyThumbObserver(scrollRoot: HTMLElement): void {
  const entry = lazyThumbObservers.get(scrollRoot);
  if (!entry) return;
  entry.observer.disconnect();
  entry.loaders.clear();
  lazyThumbObservers.delete(scrollRoot);
}

export function mountAsyncThumb(
  api: WidgetApiClient,
  container: HTMLElement,
  assetId: string | null,
  annotation: FeedbackAnnotation | null,
  dark: boolean,
  options?: MountAsyncThumbOptions,
): void {
  if (annotation && !assetId) {
    const cv = document.createElement('canvas');
    drawFallbackThumb(cv, annotation, dark);
    container.appendChild(cv);
    return;
  }
  if (!assetId) return;
  const cachedUrl = api.getCachedAssetObjectUrl?.(assetId) ?? null;
  if (cachedUrl) {
    attachThumbImg(container, cachedUrl, options?.width, options?.height);
    return;
  }
  if (annotation) {
    const cv = document.createElement('canvas');
    drawFallbackThumb(cv, annotation, dark);
    container.appendChild(cv);
  }
  let started = false;
  const startFetch = (): void => {
    if (started) return;
    started = true;
    void api.fetchAssetObjectUrl(assetId).then((url) => {
      if (!url || !container.isConnected) return;
      attachThumbImg(container, url, options?.width, options?.height);
    });
  };
  if (typeof IntersectionObserver !== 'function') {
    startFetch();
    return;
  }
  const entry = getLazyThumbObserverEntry(options?.scrollRoot ?? null);
  entry.loaders.set(container, startFetch);
  queueMicrotask(() => {
    if (started || !container.isConnected) {
      entry.loaders.delete(container);
      return;
    }
    entry.observer.observe(container);
  });
}

export function renderCartView(
  container: HTMLElement,
  cart: readonly CartItem[],
  handlers: {
    onOpenLightbox: (src: string) => void;
    onNoteChange: () => void;
    onRemove: (id: string) => void;
    onAddMarkCurrentPage?: () => void;
    readonly i18n?: WidgetI18n;
  },
): void {
  const s = (handlers.i18n ?? DEFAULT_WIDGET_I18N).strings;
  container.innerHTML = '';
  if (cart.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sb-empty';
    empty.innerHTML =
      `<div class="sb-empty-icon">${EMPTY_CART_ICON_SVG}</div>`
      + `<strong>${escapeHtml(s.cartEmptyTitle)}</strong>`;
    if (handlers.onAddMarkCurrentPage) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sb-btn-secondary sb-empty-action';
      btn.textContent = s.actionMarkPage;
      btn.addEventListener('click', handlers.onAddMarkCurrentPage);
      empty.appendChild(btn);
    }
    container.appendChild(empty);
    return;
  }

  for (const it of cart) {
    const row = document.createElement('div');
    row.className = 'sb-cart-row';

    const th = document.createElement('div');
    th.className = 'sb-thumb';
    if (it.kind === 'file') {
      if (it.previewUrl) {
        const img = document.createElement('img');
        applyLazyThumbImageAttrs(img, 56, 40);
        img.src = it.previewUrl;
        img.alt = it.anchorLabel;
        th.appendChild(img);
        th.setAttribute('data-tip', s.viewFullImageTip);
        th.addEventListener('click', () => handlers.onOpenLightbox(it.previewUrl!));
      } else {
        const badge = document.createElement('span');
        badge.className = 'sb-file-ext';
        badge.textContent = it.ext || 'FILE';
        th.appendChild(badge);
      }
    } else if (it.kind === 'text') {
      const iconWrap = document.createElement('span');
      iconWrap.className = 'sb-thumb-icon';
      iconWrap.innerHTML = NOTE_ICON_SVG;
      th.appendChild(iconWrap);
    } else if (it.thumbDataUrl || it.shotDataUrl) {
      const img = document.createElement('img');
      applyLazyThumbImageAttrs(img, 56, 40);
      img.src = it.thumbDataUrl || it.shotDataUrl || '';
      img.alt = it.anchorLabel;
      th.appendChild(img);
      if (it.shotDataUrl) {
        th.setAttribute('data-tip', s.viewFullImageTip);
        th.addEventListener('click', () => handlers.onOpenLightbox(it.shotDataUrl!));
      }
    } else {
      const cv = document.createElement('canvas');
      drawFallbackThumb(cv, it.rect ? { kind: 'box', ...it.rect } : null, isDarkContainer(container));
      th.appendChild(cv);
    }

    const right = document.createElement('div');
    right.className = 'sb-cart-body';
    const ta = document.createElement('textarea');
    ta.className = 'sb-cart-note';
    ta.setAttribute('data-item-id', it.id);
    ta.rows = 4;
    ta.placeholder = it.kind === 'text' ? s.cartTextPlaceholder : s.cartItemPlaceholder;
    ta.value = it.note || '';
    ta.addEventListener('input', () => {
      it.note = ta.value;
      ta.classList.remove('sb-invalid');
      autoSizeTextarea(ta, 240);
      handlers.onNoteChange();
    });

    const meta = document.createElement('div');
    meta.className = 'sb-row-meta';
    const label = document.createElement('span');
    label.textContent = `${it.pageTitle} · ${it.anchorLabel || it.ts}`;
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'sb-link-btn danger';
    rm.textContent = s.actionRemove;
    rm.addEventListener('click', () => handlers.onRemove(it.id));
    meta.append(label, rm);

    right.append(ta, meta);
    row.append(th, right);
    container.appendChild(row);
    autoSizeTextarea(ta, 240);
  }
}
