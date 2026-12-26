import { IMAGE_UPLOAD_EXTS, MAX_UPLOAD_BYTES } from './types-local.ts';

export const MAX_RAW_IMAGE_INPUT_BYTES = 20 * 1024 * 1024;
export const AI_IMAGE_TARGET_BYTES = 260 * 1024;

/** Vision APIs refuse images with a longer side. */
const TALL_MAX_HEIGHT = 8000;
/** Triage leaves images above 1.5 MiB out of the prompt. */
const TALL_MAX_BYTES = 1400 * 1024;

export interface ImageCompressPass {
  readonly maxEdge: number;
  readonly webpQuality: number;
  readonly jpegQuality: number;
  readonly stopAtBytes: number;
}

export const AI_IMAGE_COMPRESS_PASSES: readonly ImageCompressPass[] = [
  { maxEdge: 1440, webpQuality: 0.68, jpegQuality: 0.72, stopAtBytes: AI_IMAGE_TARGET_BYTES },
  { maxEdge: 1440, webpQuality: 0.54, jpegQuality: 0.58, stopAtBytes: 360 * 1024 },
  { maxEdge: 1152, webpQuality: 0.48, jpegQuality: 0.52, stopAtBytes: 480 * 1024 },
  { maxEdge: 960, webpQuality: 0.42, jpegQuality: 0.46, stopAtBytes: Number.POSITIVE_INFINITY },
];

export interface DecodedImageSource {
  readonly width: number;
  readonly height: number;
  draw(ctx: CanvasRenderingContext2D, targetW: number, targetH: number): void;
  dispose(): void;
}

export interface CompressImageDeps {
  readonly decode?: (file: File) => Promise<DecodedImageSource | null>;
  readonly encode?: (
    source: DecodedImageSource,
    targetW: number,
    targetH: number,
    mime: 'image/webp' | 'image/jpeg',
    quality: number,
  ) => Promise<Blob | null>;
}

export interface CompressImageResult {
  readonly file: File;
  readonly compressed: boolean;
  readonly originalBytes: number;
  readonly outputBytes: number;
}

export function getFileExtLower(name: string): string {
  const parts = name.split('.');
  return parts.length > 1 ? (parts[parts.length - 1] ?? '').toLowerCase() : '';
}

export function isImageUploadFile(file: Pick<File, 'name' | 'type'>): boolean {
  const ext = getFileExtLower(file.name || '');
  if (IMAGE_UPLOAD_EXTS.has(ext)) return true;
  const mime = (file.type || '').split(';')[0]?.trim().toLowerCase() ?? '';
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/jpg' || mime === 'image/webp';
}

export function replaceImageExtension(filename: string, nextExt: 'webp' | 'jpg'): string {
  const trimmed = (filename || 'image').trim() || 'image';
  if (/\.(?:png|jpe?g|webp)$/i.test(trimmed)) {
    return trimmed.replace(/\.(?:png|jpe?g|webp)$/i, `.${nextExt}`);
  }
  return `${trimmed}.${nextExt}`;
}

export function computeFitDimensions(
  srcW: number,
  srcH: number,
  maxEdge: number,
): { readonly width: number; readonly height: number } {
  const safeW = Math.max(1, Math.round(srcW));
  const safeH = Math.max(1, Math.round(srcH));
  // Fitting the height of a long page or phone screenshot would make its text unreadable.
  const ratio = safeH > safeW * 2
    ? Math.min(maxEdge / safeW, TALL_MAX_HEIGHT / safeH)
    : maxEdge / Math.max(safeW, safeH);
  if (ratio >= 1) return { width: safeW, height: safeH };
  return {
    width: Math.max(1, Math.round(safeW * ratio)),
    height: Math.max(1, Math.round(safeH * ratio)),
  };
}

function dataUrlToBlob(dataUrl: string, expectedMime: string): Blob | null {
  const prefix = `data:${expectedMime};base64,`;
  if (!dataUrl.startsWith(prefix)) return null;
  try {
    const bin = globalThis.atob(dataUrl.slice(prefix.length));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: expectedMime });
  } catch {
    return null;
  }
}

async function defaultDecodeImageFile(file: File): Promise<DecodedImageSource | null> {
  if (typeof globalThis.createImageBitmap === 'function') {
    try {
      const bitmap = await globalThis.createImageBitmap(file);
      if (bitmap && bitmap.width > 0 && bitmap.height > 0) {
        return {
          width: bitmap.width,
          height: bitmap.height,
          draw(ctx, w, h) {
            ctx.drawImage(bitmap, 0, 0, w, h);
          },
          dispose() {
            try { bitmap.close?.(); } catch {}
          },
        };
      }
      try { bitmap?.close?.(); } catch {}
    } catch {
    }
  }

  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return null;
  }

  return await new Promise<DecodedImageSource | null>((resolve) => {
    let url = '';
    try {
      url = URL.createObjectURL(file);
    } catch {
      resolve(null);
      return;
    }
    const img = new Image();
    const cleanupUrl = () => {
      if (url) {
        try { URL.revokeObjectURL(url); } catch {}
        url = '';
      }
    };
    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      cleanupUrl();
      if (width <= 0 || height <= 0) {
        resolve(null);
        return;
      }
      resolve({
        width,
        height,
        draw(ctx, w, h) {
          ctx.drawImage(img, 0, 0, w, h);
        },
        dispose() {},
      });
    };
    img.onerror = () => {
      cleanupUrl();
      resolve(null);
    };
    img.src = url;
  });
}

async function defaultEncodeCanvas(
  source: DecodedImageSource,
  targetW: number,
  targetH: number,
  mime: 'image/webp' | 'image/jpeg',
  quality: number,
): Promise<Blob | null> {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return null;
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  if ('imageSmoothingQuality' in ctx) {
    (ctx as CanvasRenderingContext2D & { imageSmoothingQuality: string }).imageSmoothingQuality = 'high';
  }
  if (mime === 'image/jpeg') {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
  } else {
    ctx.clearRect(0, 0, targetW, targetH);
  }
  source.draw(ctx, targetW, targetH);

  if (typeof canvas.toBlob === 'function') {
    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((b) => resolve(b), mime, quality);
      } catch {
        resolve(null);
      }
    });
    if (blob && blob.size > 0 && blob.type.toLowerCase() === mime) {
      return blob;
    }
  }

  if (typeof canvas.toDataURL === 'function') {
    try {
      const dataUrl = canvas.toDataURL(mime, quality);
      const blob = dataUrlToBlob(dataUrl, mime);
      if (blob && blob.size > 0) return blob;
    } catch {
    }
  }
  return null;
}

export async function compressImageFileForUpload(
  file: File,
  deps: CompressImageDeps = {},
): Promise<CompressImageResult> {
  const originalBytes = file.size;
  if (!isImageUploadFile(file) || originalBytes <= 0) {
    return { file, compressed: false, originalBytes, outputBytes: originalBytes };
  }

  const decode = deps.decode ?? defaultDecodeImageFile;
  const encode = deps.encode ?? defaultEncodeCanvas;
  const source = await decode(file).catch(() => null);
  if (!source || source.width <= 0 || source.height <= 0) {
    return { file, compressed: false, originalBytes, outputBytes: originalBytes };
  }

  let bestBlob: Blob | null = null;
  let webpSupported = true;
  try {
    for (const pass of AI_IMAGE_COMPRESS_PASSES) {
      const { width, height } = computeFitDimensions(source.width, source.height, pass.maxEdge);
      let candidate: Blob | null = null;
      if (webpSupported) {
        candidate = await encode(source, width, height, 'image/webp', pass.webpQuality);
        if (!candidate) webpSupported = false;
      }
      if (!candidate) {
        candidate = await encode(source, width, height, 'image/jpeg', pass.jpegQuality);
      }
      if (candidate && candidate.size > 0 && (!bestBlob || candidate.size < bestBlob.size)) {
        bestBlob = candidate;
      }
      const budget = height > width * 2
        ? Math.max(pass.stopAtBytes, Math.min(TALL_MAX_BYTES, pass.stopAtBytes * width * height / (1440 * 810)))
        : pass.stopAtBytes;
      if (bestBlob && bestBlob.size <= budget) {
        break;
      }
    }
  } finally {
    source.dispose();
  }

  if (!bestBlob || bestBlob.size <= 0) {
    return { file, compressed: false, originalBytes, outputBytes: originalBytes };
  }

  const initial = computeFitDimensions(source.width, source.height, AI_IMAGE_COMPRESS_PASSES[0]!.maxEdge);
  const withinInitialFit = initial.width === source.width && initial.height === source.height;
  if (withinInitialFit && bestBlob.size >= originalBytes && originalBytes <= MAX_UPLOAD_BYTES) {
    return { file, compressed: false, originalBytes, outputBytes: originalBytes };
  }

  const outExt: 'webp' | 'jpg' = bestBlob.type.toLowerCase() === 'image/webp' ? 'webp' : 'jpg';
  const outName = replaceImageExtension(file.name, outExt);
  const outFile = new File([bestBlob], outName, {
    type: bestBlob.type,
    lastModified: file.lastModified || Date.now(),
  });
  return {
    file: outFile,
    compressed: true,
    originalBytes,
    outputBytes: outFile.size,
  };
}
