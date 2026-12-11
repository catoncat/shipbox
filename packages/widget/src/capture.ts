import * as modernScreenshot from 'modern-screenshot';
import type { FeedbackAnnotation } from '../../core/src/types.ts';

export { extractAnchorsForAnnotation } from './anchors.ts';

const MAX_OUTPUT_WIDTH = 1440;
const WEBP_QUALITY = 0.72;
const JPEG_FALLBACK_QUALITY = 0.75;
const MAX_PNG_DATA_URL_LEN = 2_000_000;
const CAPTURE_FETCH_TIMEOUT_MS = 1200;
export const CAPTURE_OVERALL_TIMEOUT_MS = 8000;
const OFFSCREEN_MARGIN_PX = 48;
const MAX_PREENCODED_IMAGE_CHARS = 4_000_000;
const ACCENT_RED = '#e5484d';
const TRANSPARENT_PIXEL_DATA_URL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const SKIP_TAGS = new Set(['SCRIPT', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META']);
const ROOT_STRUCTURAL_TAGS = new Set(['HTML', 'BODY', 'HEAD']);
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

function hasLoadedCustomFonts(): boolean {
  const fonts = (document as Document & { fonts?: Iterable<{ status?: string }> }).fonts;
  if (!fonts || typeof fonts[Symbol.iterator] !== 'function') return false;
  try {
    for (const font of fonts) {
      if (font?.status === 'loaded') return true;
    }
  } catch {
    return false;
  }
  return false;
}

function toAbsoluteUrl(raw: string): string {
  try {
    return new URL(raw, window.location.href).href;
  } catch {
    return raw;
  }
}

export function preencodeVisibleImages(vw: number, vh: number, scale: number): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return out;

  type Candidate = { img: HTMLImageElement; keys: string[]; targetW: number; targetH: number };
  const bestByKey = new Map<string, Candidate>();
  const imgs = Array.from(document.querySelectorAll('img')) as HTMLImageElement[];

  for (const img of imgs) {
    if (img.closest?.('[data-shipbox-root="true"]')) continue;
    if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) continue;
    const rawSrc = img.currentSrc || img.getAttribute('src') || img.src || '';
    if (!rawSrc || rawSrc.startsWith('data:')) continue;
    if (typeof img.getBoundingClientRect !== 'function') continue;
    const rect = img.getBoundingClientRect();
    if (
      rect.width <= 0
      || rect.height <= 0
      || rect.bottom < -OFFSCREEN_MARGIN_PX
      || rect.top > vh + OFFSCREEN_MARGIN_PX
      || rect.right < -OFFSCREEN_MARGIN_PX
      || rect.left > vw + OFFSCREEN_MARGIN_PX
    ) {
      continue;
    }
    const maxW = Math.min(MAX_OUTPUT_WIDTH, Math.max(1, Math.ceil(rect.width * scale)));
    const maxH = Math.min(MAX_OUTPUT_WIDTH, Math.max(1, Math.ceil(rect.height * scale)));
    const ratio = Math.min(1, Math.max(maxW / img.naturalWidth, maxH / img.naturalHeight));
    const targetW = Math.max(1, Math.round(img.naturalWidth * ratio));
    const targetH = Math.max(1, Math.round(img.naturalHeight * ratio));
    const abs = toAbsoluteUrl(rawSrc);
    const prev = bestByKey.get(abs);
    if (!prev || targetW * targetH > prev.targetW * prev.targetH) {
      const keys = Array.from(new Set([rawSrc, img.src, abs].filter(Boolean)));
      bestByKey.set(abs, { img, keys, targetW, targetH });
    }
  }

  if (bestByKey.size === 0) return out;
  const scratch = document.createElement('canvas');
  const ctx = scratch.getContext?.('2d');
  if (!ctx) return out;

  let totalChars = 0;
  for (const cand of bestByKey.values()) {
    if (totalChars >= MAX_PREENCODED_IMAGE_CHARS) break;
    try {
      scratch.width = cand.targetW;
      scratch.height = cand.targetH;
      ctx.clearRect(0, 0, cand.targetW, cand.targetH);
      ctx.drawImage(cand.img, 0, 0, cand.targetW, cand.targetH);
      let dataUrl = scratch.toDataURL('image/webp', 0.78);
      if (!dataUrl.startsWith('data:image/webp')) {
        dataUrl = scratch.toDataURL('image/jpeg', 0.8);
      }
      if (!dataUrl || dataUrl === 'data:,' || totalChars + dataUrl.length > MAX_PREENCODED_IMAGE_CHARS) {
        continue;
      }
      totalChars += dataUrl.length;
      for (const k of cand.keys) out.set(k, dataUrl);
    } catch {
      // Cross-origin tainted canvas: skip cleanly without stalling capture.
    }
  }
  return out;
}

export function createViewportNodeFilter(vw: number, vh: number): (node: Node) => boolean {
  const aboveFoldShells = new WeakSet<Element>();
  return (node: Node): boolean => {
    const parent = node.parentElement ?? (node.parentNode instanceof Element ? node.parentNode : null);
    if (!(node instanceof Element)) {
      return !(parent && aboveFoldShells.has(parent));
    }
    if (node.getAttribute('data-shipbox-root') === 'true') return false;
    const tag = node.tagName.toUpperCase();
    if (SKIP_TAGS.has(tag)) return false;
    if (node.hasAttribute('hidden') || isClosedPopover(node)) return false;
    if (node instanceof HTMLElement && node.style.display === 'none') return false;
    if (ROOT_STRUCTURAL_TAGS.has(tag)) return true;

    if (parent && aboveFoldShells.has(parent)) return false;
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
    if (rect.bottom < -OFFSCREEN_MARGIN_PX) {
      if (tag === 'IMG' || tag === 'VIDEO' || tag === 'IFRAME') return false;
      // Keep the empty outer box so computed height preserves scrollTop offsets while dropping all descendants.
      aboveFoldShells.add(node);
      return true;
    }
    if (tag === 'IMG' && (rect.right < -OFFSCREEN_MARGIN_PX || rect.left > vw + OFFSCREEN_MARGIN_PX)) {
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
  const dprCap = Math.min(window.devicePixelRatio || 1, 1.5);
  const scale = vw * dprCap > MAX_OUTPUT_WIDTH ? MAX_OUTPUT_WIDTH / vw : dprCap;
  const preencoded = preencodeVisibleImages(vw, vh, scale);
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
      font: hasLoadedCustomFonts() ? ({ preferredFormat: 'woff2' } as const) : (false as const),
      fetchFn: async (rawUrl: string) =>
        preencoded.get(rawUrl) ?? preencoded.get(toAbsoluteUrl(rawUrl)) ?? TRANSPARENT_PIXEL_DATA_URL,
      fetch: {
        placeholderImage: TRANSPARENT_PIXEL_DATA_URL,
      },
      features: {
        restoreScrollPosition: true,
        copyScrollbar: false,
      },
      filter,
    };
    const capturePromise: Promise<HTMLCanvasElement | null> = (async (): Promise<HTMLCanvasElement | null> => {
      try {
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

export function renderAnnotatedDataUrl(
  baseCanvas: HTMLCanvasElement,
  annotation?: FeedbackAnnotation,
): string | null {
  try {
    const ratio = baseCanvas.width > MAX_OUTPUT_WIDTH ? MAX_OUTPUT_WIDTH / baseCanvas.width : 1;
    const outW = Math.max(1, Math.round(baseCanvas.width * ratio));
    const outH = Math.max(1, Math.round(baseCanvas.height * ratio));

    const out = document.createElement('canvas');
    out.width = outW;
    out.height = outH;
    const ctx = out.getContext('2d');
    if (!ctx) return null;

    ctx.drawImage(baseCanvas, 0, 0, outW, outH);
    if (annotation) {
      drawAnnotation(ctx, outW, outH, annotation);
    }

    const webp = out.toDataURL('image/webp', WEBP_QUALITY);
    if (webp.startsWith('data:image/webp')) {
      return webp;
    }
    const png = out.toDataURL('image/png');
    if (png.length <= MAX_PNG_DATA_URL_LEN) {
      return png;
    }
    return out.toDataURL('image/jpeg', JPEG_FALLBACK_QUALITY);
  } catch {
    return null;
  }
}
