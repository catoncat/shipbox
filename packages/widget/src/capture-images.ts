const MAX_IMAGE_EDGE = 4096;
export const OFFSCREEN_MARGIN_PX = 48;
export const MAX_PREENCODED_IMAGE_CHARS = 4_000_000;
const MAX_CORS_REFETCH_IMAGES = 24;
const CORS_REFETCH_CONCURRENCY = 6;
const MAX_CORS_BLOB_BYTES = 12 * 1024 * 1024;
const MAX_INLINE_SVG_BYTES = 256 * 1024;

export interface VisibleImageCandidate {
  readonly img: HTMLImageElement;
  readonly abs: string;
  readonly keys: readonly string[];
  readonly targetW: number;
  readonly targetH: number;
}

export interface ResolveVisibleImagesOptions {
  readonly fetchTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export function toAbsoluteUrl(raw: string): string {
  try {
    return new URL(raw, window.location.href).href;
  } catch {
    return raw;
  }
}

function encodeCanvasToDataUrl(canvas: HTMLCanvasElement): string | null {
  let dataUrl = canvas.toDataURL('image/webp', 0.78);
  if (!dataUrl.startsWith('data:image/webp')) {
    dataUrl = canvas.toDataURL('image/jpeg', 0.8);
  }
  return dataUrl && dataUrl !== 'data:,' ? dataUrl : null;
}

function isHttpUrl(url: string): boolean {
  return url.startsWith('http://') || url.startsWith('https://');
}

function collectVisibleImageCandidates(vw: number, vh: number, scale: number): VisibleImageCandidate[] {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return [];

  const bestByKey = new Map<string, VisibleImageCandidate>();
  const imgs = Array.from(document.querySelectorAll('img')) as HTMLImageElement[];

  for (const img of imgs) {
    if (img.closest?.('[data-shipbox-root="true"]')) continue;
    if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) continue;
    const attrSrc = img.getAttribute('src') || '';
    const rawSrc = img.currentSrc || attrSrc || img.src || '';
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
    const maxW = Math.min(MAX_IMAGE_EDGE, Math.max(1, Math.ceil(rect.width * scale)));
    const maxH = Math.min(MAX_IMAGE_EDGE, Math.max(1, Math.ceil(rect.height * scale)));
    const ratio = Math.min(1, Math.max(maxW / img.naturalWidth, maxH / img.naturalHeight));
    const targetW = Math.max(1, Math.round(img.naturalWidth * ratio));
    const targetH = Math.max(1, Math.round(img.naturalHeight * ratio));
    const abs = toAbsoluteUrl(rawSrc);
    const prev = bestByKey.get(abs);
    if (!prev || targetW * targetH > prev.targetW * prev.targetH) {
      const keys = Array.from(new Set([attrSrc, rawSrc, img.src, abs].filter(Boolean)));
      bestByKey.set(abs, { img, abs, keys, targetW, targetH });
    }
  }
  return Array.from(bestByKey.values());
}

export interface PreencodeSyncResult {
  readonly encoded: Map<string, string>;
  readonly tainted: VisibleImageCandidate[];
  readonly totalChars: number;
}

function preencodeCandidatesSync(
  candidates: readonly VisibleImageCandidate[],
): PreencodeSyncResult {
  const encoded = new Map<string, string>();
  const tainted: VisibleImageCandidate[] = [];
  if (candidates.length === 0 || typeof document === 'undefined') {
    return { encoded, tainted, totalChars: 0 };
  }

  let scratch = document.createElement('canvas');
  let ctx = scratch.getContext?.('2d') ?? null;
  if (!ctx) return { encoded, tainted, totalChars: 0 };

  let totalChars = 0;
  for (const cand of candidates) {
    if (totalChars >= MAX_PREENCODED_IMAGE_CHARS) break;
    try {
      scratch.width = cand.targetW;
      scratch.height = cand.targetH;
      ctx.clearRect(0, 0, cand.targetW, cand.targetH);
      ctx.drawImage(cand.img, 0, 0, cand.targetW, cand.targetH);
      const dataUrl = encodeCanvasToDataUrl(scratch);
      if (!dataUrl || totalChars + dataUrl.length > MAX_PREENCODED_IMAGE_CHARS) {
        continue;
      }
      totalChars += dataUrl.length;
      for (const k of cand.keys) encoded.set(k, dataUrl);
    } catch {
      // Drawing a cross-origin image permanently taints the canvas (setting width does not reset origin-clean).
      // Recreate scratch immediately so subsequent same-origin images are never poisoned.
      if (isHttpUrl(cand.abs)) tainted.push(cand);
      scratch = document.createElement('canvas');
      ctx = scratch.getContext?.('2d') ?? null;
      if (!ctx) break;
    }
  }
  return { encoded, tainted, totalChars };
}

export function preencodeVisibleImagesSync(vw: number, vh: number, scale: number): PreencodeSyncResult {
  return preencodeCandidatesSync(collectVisibleImageCandidates(vw, vh, scale));
}

export function preencodeVisibleImages(vw: number, vh: number, scale: number): Map<string, string> {
  return preencodeVisibleImagesSync(vw, vh, scale).encoded;
}

function blobToDataUrl(blob: Blob): Promise<string | null> {
  if (typeof FileReader === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    } catch {
      resolve(null);
    }
  });
}

async function decodeBlobToCanvasDataUrl(blob: Blob, targetW: number, targetH: number): Promise<string | null> {
  if (typeof document === 'undefined') return null;

  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext?.('2d');
      if (ctx) {
        ctx.drawImage(bitmap, 0, 0, targetW, targetH);
        const encoded = encodeCanvasToDataUrl(canvas);
        if (encoded) return encoded;
      }
    } catch {
      // Fall through to HTMLImageElement / FileReader fallbacks.
    } finally {
      bitmap?.close?.();
    }
  }

  if (typeof Image !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const objectUrl = URL.createObjectURL(blob);
    try {
      const loaded = await new Promise<HTMLImageElement | null>((resolve) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => resolve(null);
        el.src = objectUrl;
      });
      if (loaded) {
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext?.('2d');
        if (ctx) {
          ctx.drawImage(loaded, 0, 0, targetW, targetH);
          const encoded = encodeCanvasToDataUrl(canvas);
          if (encoded) return encoded;
        }
      }
    } catch {
      // Fall through to SVG inline fallback.
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  if (blob.type.toLowerCase().includes('svg') && blob.size <= MAX_INLINE_SVG_BYTES) {
    return blobToDataUrl(blob);
  }
  return null;
}

async function refetchTaintedCandidate(
  cand: VisibleImageCandidate,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  try {
    // Bypass any cached no-CORS <img> response (many CDNs/COS omit Vary: Origin) while keeping
    // credentials on same-origin endpoints that 302-redirect to CORS-enabled object storage.
    const res = await fetchImpl(cand.abs, {
      mode: 'cors',
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
    });
    if (!res.ok) return null;
    const contentType = (res.headers?.get?.('content-type') || '').toLowerCase();
    if (contentType && !contentType.startsWith('image/') && !contentType.startsWith('application/octet-stream')) {
      return null;
    }
    const blob = await res.blob();
    if (!blob || blob.size <= 0 || blob.size > MAX_CORS_BLOB_BYTES) return null;
    return await decodeBlobToCanvasDataUrl(blob, cand.targetW, cand.targetH);
  } catch {
    return null;
  }
}

export async function refetchTaintedVisibleImages(
  syncResult: PreencodeSyncResult,
  options?: ResolveVisibleImagesOptions,
): Promise<Map<string, string>> {
  const { encoded, tainted, totalChars: initialChars } = syncResult;
  const fetchImpl = options?.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  if (tainted.length === 0 || !fetchImpl) return encoded;

  const queue = tainted.slice(0, MAX_CORS_REFETCH_IMAGES);
  const timeoutMs = Math.max(100, options?.fetchTimeoutMs ?? 1200);
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    controller?.abort();
  }, timeoutMs);
  (timer as unknown as { unref?: () => void })?.unref?.();

  let totalChars = initialChars;
  let cursor = 0;
  const workerCount = Math.min(CORS_REFETCH_CONCURRENCY, queue.length);

  try {
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < queue.length && totalChars < MAX_PREENCODED_IMAGE_CHARS && !controller?.signal.aborted) {
        const cand = queue[cursor++];
        if (!cand) break;
        const dataUrl = await refetchTaintedCandidate(cand, fetchImpl, controller?.signal);
        if (!dataUrl || totalChars + dataUrl.length > MAX_PREENCODED_IMAGE_CHARS) continue;
        totalChars += dataUrl.length;
        for (const k of cand.keys) encoded.set(k, dataUrl);
      }
    });
    await Promise.all(workers);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
  return encoded;
}

export async function resolveVisibleImagesForCapture(
  vw: number,
  vh: number,
  scale: number,
  options?: ResolveVisibleImagesOptions,
): Promise<Map<string, string>> {
  const syncResult = preencodeVisibleImagesSync(vw, vh, scale);
  if (syncResult.tainted.length === 0) return syncResult.encoded;
  return refetchTaintedVisibleImages(syncResult, options);
}
