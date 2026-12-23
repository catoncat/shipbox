import * as modernScreenshot from 'modern-screenshot';
import { MAX_SCREENSHOT_BYTES } from '../../core/src/validation.ts';
import type { FeedbackAnnotation } from '../../core/src/types.ts';
import {
  OFFSCREEN_MARGIN_PX,
  preencodeVisibleImages,
  preencodeVisibleImagesSync,
  refetchTaintedVisibleImages,
  toAbsoluteUrl,
} from './capture-images.ts';
import { captureLayout } from './capture-layout.ts';
import { hasCustomWebFontFaces, resolveVisualStyleProperties } from './capture-styles.ts';

export { extractAnchorsForAnnotation } from './anchors.ts';
export { preencodeVisibleImages };

const MAX_CANVAS_PIXELS = 8_388_608;
const MAX_CANVAS_EDGE = 4096;
const UPLOAD_CANVAS_PIXELS = 1_048_576;
const UPLOAD_CANVAS_EDGE = 1280;
const UPLOAD_CROP_EDGE = 1024;
const UPLOAD_CROP_CONTEXT = 0.12;
const CAPTURE_FETCH_TIMEOUT_MS = 1200;
export const CAPTURE_OVERALL_TIMEOUT_MS = 8000;
const ACCENT_RED = '#e5484d';
const TRANSPARENT_PIXEL_DATA_URL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const SKIP_TAGS = new Set(['HEAD', 'STYLE', 'SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META']);
const ROOT_STRUCTURAL_TAGS = new Set(['HTML', 'BODY']);
const ZERO_BOX_SKIP_TAGS = new Set(['IMG', 'VIDEO', 'CANVAS', 'IFRAME']);

function isTransparentColor(color: string): boolean {
  const normalized = color.replace(/\s+/g, '').toLowerCase();
  return !normalized || normalized === 'transparent' || normalized === 'rgba(0,0,0,0)';
}

function resolvePageBackground(): string {
  const bodyBg = document.body ? window.getComputedStyle(document.body).backgroundColor : '';
  if (!isTransparentColor(bodyBg)) return bodyBg;
  const htmlBg = window.getComputedStyle(document.documentElement).backgroundColor;
  if (!isTransparentColor(htmlBg)) return htmlBg;
  const docEl = document.documentElement;
  const isDark =
    docEl.dataset.theme === 'dark'
    || docEl.classList.contains('dark')
    || (docEl.dataset.theme !== 'light' && Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches));
  return isDark ? '#111214' : '#ffffff';
}

function isClosedPopover(el: Element): boolean {
  if (!el.hasAttribute('popover')) return false;
  try {
    return typeof el.matches === 'function' ? !el.matches(':popover-open') : true;
  } catch {
    return true;
  }
}

export function createViewportNodeFilter(vw: number, vh: number): (node: Node) => boolean {
  const layoutShells = new WeakSet<Element>();
  return (node: Node): boolean => {
    const parent = node.parentElement ?? (node.parentNode instanceof Element ? node.parentNode : null);
    if (!(node instanceof Element)) {
      return !(parent && layoutShells.has(parent));
    }
    if (node.getAttribute('data-shipbox-root') === 'true') return false;
    const tag = node.tagName.toUpperCase();
    if (SKIP_TAGS.has(tag)) return false;
    if (node.hasAttribute('hidden') || isClosedPopover(node)) return false;
    if (node instanceof HTMLElement && node.style.display === 'none') return false;
    if (ROOT_STRUCTURAL_TAGS.has(tag)) return true;

    if (parent && layoutShells.has(parent)) return false;
    if (tag === 'DEFS' || tag === 'SYMBOL' || tag === 'CLIPPATH' || tag === 'LINEARGRADIENT' || tag === 'RADIALGRADIENT') {
      return true;
    }
    if (typeof node.getBoundingClientRect !== 'function') return true;
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      // Never prune display:contents wrappers that report an empty rect.
      return !ZERO_BOX_SKIP_TAGS.has(tag);
    }
    if (rect.top > vh + OFFSCREEN_MARGIN_PX) return false;
    if (rect.left > vw + OFFSCREEN_MARGIN_PX) {
      // Removing columns redistributes their width across the remaining cells.
      if (tag !== 'TH' && tag !== 'TD' && tag !== 'COL') return false;
      layoutShells.add(node);
      return true;
    }
    if (rect.bottom < -OFFSCREEN_MARGIN_PX) {
      if (tag === 'IMG' || tag === 'VIDEO' || tag === 'IFRAME') return false;
      // Keep the empty outer box so computed height preserves scrollTop offsets while dropping all descendants.
      layoutShells.add(node);
      return true;
    }
    if (tag === 'IMG' && rect.right < -OFFSCREEN_MARGIN_PX) {
      return false;
    }
    return true;
  };
}

export function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      timer = null;
      resolve(null);
    }, timeoutMs);
    (timer as unknown as { unref?: () => void })?.unref?.();
  });
  return Promise.race([
    promise.catch(() => null),
    timeout,
  ]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

export type CaptureFailureReason = 'timeout' | 'error' | 'empty';

export interface ViewportCaptureOutcome {
  readonly canvas: HTMLCanvasElement | null;
  readonly elapsedMs: number;
  readonly timedOut: boolean;
  readonly failureReason: CaptureFailureReason | null;
  readonly errorDetail?: string;
}

const TIMEOUT_SENTINEL = Symbol('capture-timeout');

function formatCaptureError(err: unknown): string {
  if (err instanceof Error) {
    const head = `${err.name || 'Error'}: ${err.message || ''}`.trim();
    return head.slice(0, 140);
  }
  return String(err ?? 'unknown').trim().slice(0, 140) || 'unknown';
}

export async function captureViewportWithMeta(options?: {
  readonly timeoutMs?: number;
  readonly purpose?: 'display' | 'upload';
}): Promise<ViewportCaptureOutcome> {
  const startedAt = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
  const elapsed = (): number =>
    Math.max(
      0,
      (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now())
        - startedAt,
    );

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { canvas: null, elapsedMs: elapsed(), timedOut: false, failureReason: 'empty' };
  }
  const vw = Math.max(1, Math.round(window.innerWidth));
  const vh = Math.max(1, Math.round(window.innerHeight));
  const maxCanvasPixels = options?.purpose === 'upload' ? UPLOAD_CANVAS_PIXELS : MAX_CANVAS_PIXELS;
  const maxCanvasEdge = options?.purpose === 'upload' ? UPLOAD_CANVAS_EDGE : MAX_CANVAS_EDGE;
  const scale = Math.min(
    options?.purpose === 'upload' ? 1 : (window.devicePixelRatio || 1),
    maxCanvasEdge / Math.max(vw, vh),
    Math.sqrt(maxCanvasPixels / (vw * vh)),
  );
  const syncImages = preencodeVisibleImagesSync(vw, vh, scale);
  const preencoded = syncImages.encoded;
  const filter = createViewportNodeFilter(vw, vh);
  const overallTimeoutMs = options?.timeoutMs ?? CAPTURE_OVERALL_TIMEOUT_MS;

  let capturedError: string | undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const captureOpts = {
      width: vw,
      height: vh,
      scale,
      backgroundColor: resolvePageBackground(),
      timeout: CAPTURE_FETCH_TIMEOUT_MS,
      includeStyleProperties: resolveVisualStyleProperties(),
      font: hasCustomWebFontFaces() ? ({ preferredFormat: 'woff2' } as const) : (false as const),
      fetchFn: async (rawUrl: string) =>
        preencoded.get(rawUrl) ?? preencoded.get(toAbsoluteUrl(rawUrl)) ?? TRANSPARENT_PIXEL_DATA_URL,
      fetch: {
        placeholderImage: TRANSPARENT_PIXEL_DATA_URL,
      },
      features: {
        restoreScrollPosition: true,
        copyScrollbar: false,
      },
      ...captureLayout(filter),
    };
    const capturePromise: Promise<HTMLCanvasElement | null> = (async (): Promise<HTMLCanvasElement | null> => {
      try {
        if (syncImages.tainted.length > 0) {
          await refetchTaintedVisibleImages(syncImages, {
            fetchTimeoutMs: Math.min(CAPTURE_FETCH_TIMEOUT_MS, Math.max(100, Math.floor(overallTimeoutMs * 0.4))),
          });
        }
        if (typeof modernScreenshot.createContext === 'function') {
          // Bypass waitUntilLoad blocking the full timeout on below-the-fold loading="lazy" images;
          // visible decoded images are already pre-encoded above.
          const ctx = await modernScreenshot.createContext(document.documentElement, {
            ...captureOpts,
            timeout: 1,
          });
          try {
            // Bound sub-resource/font fetches tightly while allowing slower CPUs to finish rendering.
            ctx.timeout = Math.min(CAPTURE_FETCH_TIMEOUT_MS, overallTimeoutMs);
            return await modernScreenshot.domToCanvas(ctx);
          } finally {
            modernScreenshot.destroyContext?.(ctx);
          }
        }
        return await modernScreenshot.domToCanvas(document.documentElement, captureOpts);
      } catch (err) {
        capturedError = formatCaptureError(err);
        return null;
      }
    })();

    const timeoutPromise = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        resolve(TIMEOUT_SENTINEL);
      }, overallTimeoutMs);
      (timer as unknown as { unref?: () => void })?.unref?.();
    });

    const settled = await Promise.race([capturePromise, timeoutPromise]);
    if (settled === TIMEOUT_SENTINEL) {
      return {
        canvas: null,
        elapsedMs: elapsed(),
        timedOut: true,
        failureReason: 'timeout',
      };
    }
    if (!settled || settled.width < 1 || settled.height < 1) {
      return {
        canvas: null,
        elapsedMs: elapsed(),
        timedOut: false,
        failureReason: capturedError ? 'error' : 'empty',
        ...(capturedError ? { errorDetail: capturedError } : {}),
      };
    }
    return {
      canvas: settled,
      elapsedMs: elapsed(),
      timedOut: false,
      failureReason: null,
    };
  } catch (err) {
    return {
      canvas: null,
      elapsedMs: elapsed(),
      timedOut: false,
      failureReason: 'error',
      errorDetail: formatCaptureError(err),
    };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

export async function captureViewportCanvas(options?: {
  readonly timeoutMs?: number;
}): Promise<HTMLCanvasElement | null> {
  const outcome = await captureViewportWithMeta(options);
  return outcome.canvas;
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawAnnotation(
  ctx: CanvasRenderingContext2D,
  outW: number,
  outH: number,
  annotation: FeedbackAnnotation,
): void {
  const logicalWidth = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : outW;
  const unit = Math.max(1, Math.min(2, outW / logicalWidth));

  ctx.save();
  if (annotation.kind === 'box') {
    const bx = annotation.x * outW;
    const by = annotation.y * outH;
    const bw = Math.max(4 * unit, annotation.w * outW);
    const bh = Math.max(4 * unit, annotation.h * outH);
    const radius = Math.min(5 * unit, bw / 4, bh / 4);

    traceRoundedRect(ctx, bx, by, bw, bh, radius);
    ctx.fillStyle = 'rgba(229, 72, 77, 0.10)';
    ctx.fill();

    ctx.lineWidth = 4.5 * unit;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.stroke();

    ctx.lineWidth = 2.5 * unit;
    ctx.strokeStyle = ACCENT_RED;
    ctx.stroke();
  } else {
    const px = annotation.x * outW;
    const py = annotation.y * outH;

    ctx.beginPath();
    ctx.arc(px, py, 16 * unit, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(229, 72, 77, 0.24)';
    ctx.fill();

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.28)';
    ctx.shadowBlur = 6 * unit;
    ctx.shadowOffsetY = 2 * unit;
    ctx.beginPath();
    ctx.arc(px, py, 9 * unit, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.restore();

    ctx.beginPath();
    ctx.arc(px, py, 6 * unit, 0, Math.PI * 2);
    ctx.fillStyle = ACCENT_RED;
    ctx.fill();
  }
  ctx.restore();
}

export function renderThumbDataUrl(
  baseCanvas: HTMLCanvasElement,
  annotation?: FeedbackAnnotation,
): string | null {
  try {
    const outW = 192;
    const outH = Math.max(84, Math.min(144, Math.round((baseCanvas.height / Math.max(1, baseCanvas.width)) * outW)));
    const out = document.createElement('canvas');
    out.width = outW;
    out.height = outH;
    const ctx = out.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(baseCanvas, 0, 0, outW, outH);
    if (annotation && annotation.kind === 'box') {
      ctx.save();
      ctx.fillStyle = 'rgba(229, 72, 77, 0.16)';
      ctx.strokeStyle = ACCENT_RED;
      ctx.lineWidth = 2;
      const rx = annotation.x * outW;
      const ry = annotation.y * outH;
      const rw = Math.max(8, annotation.w * outW);
      const rh = Math.max(8, annotation.h * outH);
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();
    }
    const webp = out.toDataURL('image/webp', 0.72);
    if (webp.startsWith('data:image/webp')) return webp;
    return out.toDataURL('image/jpeg', 0.75);
  } catch {
    return null;
  }
}

function encodeScreenshotCanvas(canvas: HTMLCanvasElement): string | null {
  const maxLength = Math.floor(MAX_SCREENSHOT_BYTES / 3) * 4;
  for (const quality of [0.94, 0.82, 0.65]) {
    const data = canvas.toDataURL('image/webp', quality);
    if (data.startsWith('data:image/') && data.length <= maxLength) return data;
    if (!data.startsWith('data:image/webp')) {
      const jpeg = canvas.toDataURL('image/jpeg', quality);
      if (jpeg.startsWith('data:image/jpeg') && jpeg.length <= maxLength) return jpeg;
    }
  }
  return null;
}

function cropForAnnotation(baseCanvas: HTMLCanvasElement, annotation: FeedbackAnnotation): {
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
} {
  // Pad each axis independently so a wide selection doesn't include the whole phone screen.
  const w = annotation.kind === 'box' ? annotation.w : 0;
  const h = annotation.kind === 'box' ? annotation.h : 0;
  const pad = Math.min(baseCanvas.width, baseCanvas.height) * UPLOAD_CROP_CONTEXT;
  const dx = Math.max(pad / baseCanvas.width, w * 0.15);
  const dy = Math.max(pad / baseCanvas.height, h * 0.15);
  const sx = Math.max(0, annotation.x - dx);
  const sy = Math.max(0, annotation.y - dy);
  const sw = Math.min(1, annotation.x + w + dx) - sx;
  const sh = Math.min(1, annotation.y + h + dy) - sy;
  return { sx, sy, sw, sh };
}

export function renderAnnotatedDataUrl(
  baseCanvas: HTMLCanvasElement,
  annotation?: FeedbackAnnotation,
): string | null {
  try {
    const out = document.createElement('canvas');
    out.width = baseCanvas.width;
    out.height = baseCanvas.height;
    const ctx = out.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(baseCanvas, 0, 0);
    if (annotation) drawAnnotation(ctx, out.width, out.height, annotation);
    return encodeScreenshotCanvas(out);
  } catch {
    return null;
  }
}

export function renderAnnotatedUploadDataUrl(
  baseCanvas: HTMLCanvasElement,
  annotation: FeedbackAnnotation,
): string | null {
  try {
    const crop = cropForAnnotation(baseCanvas, annotation);
    const scale = Math.min(UPLOAD_CROP_EDGE / (crop.sw * baseCanvas.width), UPLOAD_CROP_EDGE / (crop.sh * baseCanvas.height), 1);
    const outW = Math.max(1, Math.round(crop.sw * baseCanvas.width * scale));
    const outH = Math.max(1, Math.round(crop.sh * baseCanvas.height * scale));
    const out = document.createElement('canvas');
    out.width = outW;
    out.height = outH;
    const ctx = out.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(
      baseCanvas,
      crop.sx * baseCanvas.width,
      crop.sy * baseCanvas.height,
      crop.sw * baseCanvas.width,
      crop.sh * baseCanvas.height,
      0,
      0,
      outW,
      outH,
    );
    const localAnnotation: FeedbackAnnotation = annotation.kind === 'box'
      ? {
          kind: 'box',
          x: (annotation.x - crop.sx) / crop.sw,
          y: (annotation.y - crop.sy) / crop.sh,
          w: annotation.w / crop.sw,
          h: annotation.h / crop.sh,
        }
      : {
          kind: 'pin',
          x: (annotation.x - crop.sx) / crop.sw,
          y: (annotation.y - crop.sy) / crop.sh,
        };
    drawAnnotation(ctx, outW, outH, localAnnotation);
    return encodeScreenshotCanvas(out);
  } catch {
    return null;
  }
}
