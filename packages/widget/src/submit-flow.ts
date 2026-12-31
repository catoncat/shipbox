import { submissionPage } from './page-version.ts';
import { isPlaceholderFeedbackText } from '../../core/src/placeholder.ts';
import type {
  FeedbackContext,
  FeedbackDiagnostics,
  FeedbackEvidenceInput,
  FeedbackViewport,
  ReporterThreadDetail,
} from '../../core/src/types.ts';
import { formatApiError, WidgetApiError, type WidgetApiClient } from './api-client.ts';
import type { DraftStore } from './draft-store.ts';
import { DEFAULT_WIDGET_I18N, type WidgetI18n } from './i18n.ts';
import {
  compressImageFileForUpload,
  getFileExtLower,
  isImageUploadFile,
  MAX_RAW_IMAGE_INPUT_BYTES,
} from './image-compress.ts';
import {
  ALLOWED_UPLOAD_EXTS,
  type CartItem,
  currentPageLabel,
  currentRouteString,
  formatBytes,
  makeClientId,
  MAX_UPLOAD_BYTES,
} from './types-local.ts';

function parseRgbLuminance(color: string): number | null {
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)/i.exec(color);
  if (!m) return null;
  const alpha = m[4] !== undefined ? Number(m[4]) : 1;
  if (!Number.isFinite(alpha) || alpha < 0.2) return null;
  const r = Number(m[1]) / 255;
  const g = Number(m[2]) / 255;
  const b = Number(m[3]) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function isDarkPreferred(theme: 'auto' | 'light' | 'dark'): boolean {
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  const docEl = document.documentElement;
  if (docEl.dataset.theme === 'dark' || docEl.classList.contains('dark')) return true;
  if (docEl.dataset.theme === 'light') return false;
  const bodyLum = document.body ? parseRgbLuminance(window.getComputedStyle(document.body).backgroundColor) : null;
  if (bodyLum !== null) return bodyLum < 0.45;
  const htmlLum = parseRgbLuminance(window.getComputedStyle(docEl).backgroundColor);
  if (htmlLum !== null) return htmlLum < 0.45;
  return Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
}

export function attachThemeSync(
  host: HTMLElement,
  theme: 'auto' | 'light' | 'dark',
): () => void {
  const apply = (): void => {
    host.toggleAttribute('data-theme', false);
    if (isDarkPreferred(theme)) host.setAttribute('data-theme', 'dark');
  };
  apply();
  if (theme !== 'auto') return () => {};
  const observer = new MutationObserver(apply);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
  const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  mq?.addEventListener?.('change', apply);
  return () => {
    observer.disconnect();
    mq?.removeEventListener?.('change', apply);
  };
}

export function mergeContext(
  fromCallback: FeedbackContext | undefined,
  fromSetter: FeedbackContext | undefined,
): FeedbackContext | undefined {
  if (!fromCallback && !fromSetter) return undefined;
  const extra = fromCallback?.extra || fromSetter?.extra
    ? { ...fromCallback?.extra, ...fromSetter?.extra }
    : undefined;
  return { ...fromCallback, ...fromSetter, ...(extra ? { extra } : {}) };
}

function decodeBase64UrlUtf8(encoded: string): string | null {
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const padLen = (4 - (encoded.length % 4)) % 4;
  const normalized = `${encoded.replace(/-/g, '+').replace(/_/g, '/')}${'='.repeat(padLen)}`;
  try {
    const binary = globalThis.atob(normalized);
    if (typeof TextDecoder !== 'undefined') {
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new TextDecoder().decode(bytes);
    }
    return binary;
  } catch {
    return null;
  }
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

export function buildFileCartItems(
  files: FileList | File[],
  onWarning: (msg: string) => void,
  i18n: WidgetI18n = DEFAULT_WIDGET_I18N,
): CartItem[] {
  const created: CartItem[] = [];
  for (const f of Array.from(files)) {
    const ext = getFileExtLower(f.name);
    const isImage = isImageUploadFile(f);
    if (!ALLOWED_UPLOAD_EXTS.has(ext) && !isImage) {
      onWarning(i18n.formatUnsupportedFile(ext));
      continue;
    }
    const maxInputBytes = isImage ? MAX_RAW_IMAGE_INPUT_BYTES : MAX_UPLOAD_BYTES;
    if (f.size > maxInputBytes) {
      onWarning(i18n.formatFileTooLarge(f.name, isImage ? '20 MB' : '5 MB'));
      continue;
    }
    created.push({
      id: makeClientId('file'),
      kind: 'file',
      route: currentRouteString(),
      pageTitle: isImage ? i18n.strings.uploadedImageLabel : i18n.strings.attachmentLabel,
      anchorLabel: `${f.name} · ${formatBytes(f.size)}`,
      note: '',
      ts: new Date().toTimeString().slice(0, 5),
      file: f,
      ext: ext === 'markdown' ? 'MD' : (ext || 'IMG').toUpperCase(),
      sizeBytes: f.size,
      previewUrl: isImage ? URL.createObjectURL(f) : null,
    });
  }
  return created;
}

/** Groups the signed reporter belongs to (`memberOf`), or undefined when the host did not say. */
export function resolveReporterMemberOf(assertion: string | undefined): string[] | undefined {
  const parts = assertion?.trim().split('.') ?? [];
  if (parts.length !== 3 || parts[0] !== 'sba1' || !parts[1]) return undefined;
  const decoded = decodeBase64UrlUtf8(parts[1]);
  if (!decoded) return undefined;
  try {
    const parsed = JSON.parse(decoded) as { memberOf?: unknown };
    return Array.isArray(parsed.memberOf) ? parsed.memberOf.filter((g): g is string => typeof g === 'string' && Boolean(g.trim())) : undefined;
  } catch {
    return undefined;
  }
}

export function resolveReporterScope(assertion: string | undefined): string {
  const trimmed = assertion?.trim();
  if (!trimmed) return 'anon';
  const parts = trimmed.split('.');
  if (parts.length === 3 && parts[0] === 'sba1' && parts[1] && parts[2]) {
    const decoded = decodeBase64UrlUtf8(parts[1]);
    if (decoded) {
      try {
        const parsed = JSON.parse(decoded) as { sub?: unknown };
        if (typeof parsed.sub === 'string' && parsed.sub.trim()) {
          return `sub:${parsed.sub.trim().slice(0, 64)}`;
        }
      } catch {
      }
    }
  }
  return `tok:${fnv1aHex(trimmed)}`;
}

export interface SubmissionToken {
  readonly isStale: () => boolean;
  readonly isCurrentEpoch: () => boolean;
  readonly release: () => void;
}

export interface SubmissionGuard {
  isActive(): boolean;
  begin(): SubmissionToken | null;
  cancel(): void;
}

export function createSubmissionGuard(
  getEpoch: () => number,
  isDestroyed: () => boolean,
): SubmissionGuard {
  let nextSeq = 0;
  let activeSeq = 0;
  return {
    isActive: () => activeSeq !== 0,
    begin(): SubmissionToken | null {
      if (activeSeq !== 0) return null;
      const reqEpoch = getEpoch();
      const mySeq = ++nextSeq;
      activeSeq = mySeq;
      return {
        isStale: () => isDestroyed() || reqEpoch !== getEpoch() || mySeq !== activeSeq,
        isCurrentEpoch: () => !isDestroyed() && reqEpoch === getEpoch(),
        release: () => {
          if (activeSeq === mySeq) activeSeq = 0;
        },
      };
    },
    cancel(): void {
      if (activeSeq !== 0) {
        nextSeq += 1;
        activeSeq = 0;
      }
    },
  };
}

export async function uploadCartItemsToEvidences(
  api: WidgetApiClient,
  items: readonly CartItem[],
  shouldAbort?: () => boolean,
  runPerfMuted?: <T>(fn: () => Promise<T>) => Promise<T>,
): Promise<FeedbackEvidenceInput[] | null> {
  const evidences: FeedbackEvidenceInput[] = [];
  for (const it of items) {
    if (shouldAbort?.()) return null;
    let assetId: string | undefined;
    let anchorLabel = it.anchorLabel;
    if (it.kind === 'frame' && it.shotDataUrl) {
      assetId = (await api.uploadScreenshotDataUrl(it.shotDataUrl, 'screenshot.webp')).id;
    } else if (it.kind === 'file' && it.file) {
      const fileToCompress = it.file;
      const compress = () => compressImageFileForUpload(fileToCompress);
      const prepared = await (runPerfMuted ? runPerfMuted(compress) : compress());
      if (shouldAbort?.()) return null;
      if (prepared.file.size > MAX_UPLOAD_BYTES) {
        throw new WidgetApiError('File exceeds 5 MB limit', 413, 'asset_size_invalid');
      }
      assetId = (await api.uploadFile(prepared.file)).id;
      if (prepared.compressed) {
        anchorLabel = `${prepared.file.name} · ${formatBytes(prepared.file.size)}`;
      }
    }
    if (shouldAbort?.()) return null;
    evidences.push({
      kind: it.kind,
      route: it.route,
      pageTitle: it.pageTitle,
      anchorLabel,
      note: it.note,
      ...(it.viewport ? { viewport: it.viewport } : {}),
      ...(it.rect ? { annotation: { kind: 'box', ...it.rect } } : {}),
      ...(it.anchors ? { anchors: it.anchors } : {}),
      ...(it.diagnostics ? { diagnostics: it.diagnostics } : {}),
      ...(assetId ? { assetId } : {}),
    });
  }
  return evidences;
}

export type CartValidationResult =
  | { readonly ok: true; readonly items: CartItem[]; readonly droppedEmptyTextIds: string[] }
  | { readonly ok: false; readonly reason: 'empty_cart' | 'empty_text' | 'missing_note'; readonly message: string; readonly focusItemId: string | null };

export function validateCartSubmission(
  items: readonly CartItem[],
  overallNote: string,
  i18n: WidgetI18n = DEFAULT_WIDGET_I18N,
): CartValidationResult {
  const s = i18n.strings;
  if (items.length === 0) {
    return { ok: false, reason: 'empty_cart', message: s.validationEmptyCart, focusItemId: null };
  }
  const trimmedOverall = overallNote.trim();
  const hasMeaningfulOverall = trimmedOverall.length > 0 && !isPlaceholderFeedbackText(trimmedOverall);
  const droppedEmptyTextIds: string[] = [];
  const effectiveItems: CartItem[] = [];
  for (const it of items) {
    if (it.kind === 'text' && isPlaceholderFeedbackText(it.note, it.pageTitle)) {
      droppedEmptyTextIds.push(it.id);
    } else {
      effectiveItems.push(it);
    }
  }
  if (effectiveItems.length === 0) {
    if (hasMeaningfulOverall) {
      const firstText = items[0]!;
      return {
        ok: true,
        items: [{ ...firstText, note: trimmedOverall }],
        droppedEmptyTextIds: items.slice(1).map(i => i.id),
      };
    }
    return {
      ok: false,
      reason: 'empty_text',
      message: s.validationEmptyText,
      focusItemId: items[0]?.id ?? null,
    };
  }
  const hasMeaningfulText = hasMeaningfulOverall
    || effectiveItems.some(i => !isPlaceholderFeedbackText(i.note, i.pageTitle));
  if (!hasMeaningfulText) {
    return {
      ok: false,
      reason: 'missing_note',
      message: s.validationMissingNote,
      focusItemId: effectiveItems[0]?.id ?? null,
    };
  }
  return { ok: true, items: effectiveItems, droppedEmptyTextIds };
}

export function deriveThreadTitleAndMessage(
  items: readonly CartItem[],
  overallNote: string,
  i18n: WidgetI18n = DEFAULT_WIDGET_I18N,
): { readonly title: string; readonly message: string; readonly viewport: FeedbackViewport } {
  const nonEmpty = items.filter(it => !(it.kind === 'text' && isPlaceholderFeedbackText(it.note, it.pageTitle)));
  const source = nonEmpty.length > 0 ? nonEmpty : items;
  const first = source[0]!;
  const trimmedOverall = overallNote.trim();
  const meaningfulOverall = isPlaceholderFeedbackText(trimmedOverall) ? '' : trimmedOverall;
  const firstNote = source.find(i => !isPlaceholderFeedbackText(i.note, i.pageTitle))?.note.trim() || '';
  const title = (meaningfulOverall || firstNote || i18n.formatFeedbackTitle(first.pageTitle)).slice(0, 72);
  const labelForItem = (x: CartItem): string => {
    const note = x.note.trim();
    if (note && !isPlaceholderFeedbackText(note, x.pageTitle)) return note;
    if (x.kind === 'text') return '';
    return x.anchorLabel || x.pageTitle;
  };
  const message =
    meaningfulOverall
    || (source.length === 1
      ? (labelForItem(first) || first.pageTitle)
      : source.map((x, i) => `${i + 1}. ${labelForItem(x) || x.pageTitle}`).join('\n'));
  const viewport: FeedbackViewport = first.viewport ?? {
    width: Math.max(1, Math.round(window.innerWidth)),
    height: Math.max(1, Math.round(window.innerHeight)),
    dpr: Math.round((window.devicePixelRatio || 1) * 100) / 100,
  };
  return { title, message, viewport };
}

function mergeSubmissionDiagnostics(
  base: FeedbackDiagnostics,
  items: readonly CartItem[],
): FeedbackDiagnostics {
  if (base.captureWarning) return base;
  const warning = items.find(it => Boolean(it.diagnostics?.captureWarning))?.diagnostics?.captureWarning;
  return warning ? { ...base, captureWarning: warning } : base;
}

export async function submitCartItems(
  deps: {
    readonly api: WidgetApiClient;
    readonly drafts: DraftStore;
    readonly submitGuard: SubmissionGuard;
    readonly isDestroyed: () => boolean;
    readonly getContext: () => FeedbackContext | undefined;
    readonly getDiagnostics: () => FeedbackDiagnostics;
    readonly getAdminsOnly?: () => boolean;
    readonly syncUi: () => void;
    readonly showToast: (msg: string) => void;
    readonly onValidationError?: (res: Extract<CartValidationResult, { ok: false }>) => void;
    readonly onClearOverallInput: (expectedTrimmed: string) => void;
    readonly onSubmitSuccess: (res: { id: string; thread: ReporterThreadDetail }, cartEmpty: boolean) => void;
    readonly runPerfMuted?: <T>(fn: () => Promise<T>) => Promise<T>;
    readonly i18n?: WidgetI18n;
  },
  items: CartItem[],
  overallNote: string,
): Promise<void> {
  const i18n = deps.i18n ?? DEFAULT_WIDGET_I18N;
  const validation = validateCartSubmission(items, overallNote, i18n);
  if (!validation.ok) {
    if (validation.reason !== 'empty_cart') {
      deps.showToast(validation.message);
      deps.onValidationError?.(validation);
    }
    return;
  }
  const token = deps.submitGuard.begin();
  if (!token) return;
  deps.syncUi();
  const submitStorageKey = deps.drafts.getCartStorageKey();
  const { context: submitContext } = submissionPage(deps.getContext(), validation.items);
  const trimmedOverall = overallNote.trim();
  const effectiveItems = validation.items;
  const allConsumedIds = new Set<string>([
    ...effectiveItems.map(i => i.id),
    ...validation.droppedEmptyTextIds,
  ]);
  const clientMessageId = deps.drafts.getOrCreateCartClientMsgId();

  try {
    const evidences = await uploadCartItemsToEvidences(deps.api, effectiveItems, token.isStale, deps.runPerfMuted);
    if (!evidences || token.isStale()) return;
    const { title, message, viewport } = deriveThreadTitleAndMessage(effectiveItems, trimmedOverall, i18n);
    const res = await deps.api.submitFeedback({
      title,
      message,
      route: effectiveItems[0]!.route,
      pageTitle: effectiveItems[0]!.pageTitle,
      viewport,
      items: evidences,
      context: submitContext,
      diagnostics: mergeSubmissionDiagnostics(deps.getDiagnostics(), effectiveItems),
      clientMessageId,
      ...(deps.getAdminsOnly?.() ? { adminsOnly: true } : {}),
    });

    if (!token.isCurrentEpoch()) {
      deps.drafts.removeSentItemsFromStoredScope(submitStorageKey, allConsumedIds);
      return;
    }
    deps.drafts.commitSentCartItems(allConsumedIds);
    deps.onClearOverallInput(trimmedOverall);
    deps.onSubmitSuccess(res, deps.drafts.getCartCount() === 0);
  } catch (err) {
    if (token.isCurrentEpoch()) deps.showToast(formatApiError(err, i18n));
  } finally {
    token.release();
    if (!deps.isDestroyed()) deps.syncUi();
  }
}

export async function submitRequirementEntry(
  deps: {
    readonly api: WidgetApiClient;
    readonly drafts: DraftStore;
    readonly submitGuard: SubmissionGuard;
    readonly isDestroyed: () => boolean;
    readonly getContext: () => FeedbackContext | undefined;
    readonly getDiagnostics: () => FeedbackDiagnostics;
    readonly getAdminsOnly?: () => boolean;
    readonly syncUi: () => void;
    readonly showToast: (msg: string) => void;
    readonly onValidationError?: () => void;
    readonly onClearInputs: (expectedTitle: string, expectedBody: string) => void;
    readonly onSubmitSuccess: (res: { id: string; thread: ReporterThreadDetail }) => void;
    readonly runPerfMuted?: <T>(fn: () => Promise<T>) => Promise<T>;
    readonly i18n?: WidgetI18n;
  },
  rawTitle: string,
  rawBody: string,
): Promise<void> {
  const i18n = deps.i18n ?? DEFAULT_WIDGET_I18N;
  const trimmedTitle = rawTitle.trim();
  const trimmedBody = rawBody.trim();
  const staged = deps.drafts.getReqStaged();
  const hasMeaningfulReqText = !isPlaceholderFeedbackText(trimmedTitle) || !isPlaceholderFeedbackText(trimmedBody);
  if (!hasMeaningfulReqText) {
    deps.showToast(staged.length > 0 ? i18n.strings.validationReqMissingWithFiles : i18n.strings.validationReqEmpty);
    deps.onValidationError?.();
    return;
  }
  const token = deps.submitGuard.begin();
  if (!token) return;
  deps.syncUi();
  const snapshotStaged = [...staged];
  const sentIds = new Set(snapshotStaged.map(i => i.id));
  const { context: submitContext } = submissionPage(deps.getContext(), snapshotStaged);
  const clientMessageId = deps.drafts.getOrCreateReqClientMsgId();
  const submitStorageKey = deps.drafts.getCartStorageKey();
  const firstFrame = snapshotStaged.find(i => i.viewport);
  const viewport: FeedbackViewport = firstFrame?.viewport ?? {
    width: Math.max(1, Math.round(window.innerWidth)),
    height: Math.max(1, Math.round(window.innerHeight)),
    dpr: Math.round((window.devicePixelRatio || 1) * 100) / 100,
  };
  const route = snapshotStaged[0]?.route || currentRouteString();
  const pageTitle = snapshotStaged.find(i => i.kind === 'frame')?.pageTitle || currentPageLabel(i18n);
  const message = trimmedBody || trimmedTitle;
  const title = (trimmedTitle || trimmedBody).slice(0, 72);

  try {
    const evidences = await uploadCartItemsToEvidences(deps.api, snapshotStaged, token.isStale, deps.runPerfMuted);
    if (!evidences || token.isStale()) return;
    const res = await deps.api.submitFeedback({
      kind: 'requirement',
      title,
      message,
      route,
      pageTitle,
      viewport,
      items: evidences,
      context: submitContext,
      diagnostics: mergeSubmissionDiagnostics(deps.getDiagnostics(), snapshotStaged),
      clientMessageId,
      ...(deps.getAdminsOnly?.() ? { adminsOnly: true } : {}),
    });
    if (!token.isCurrentEpoch()) {
      deps.drafts.removeSentReqText(submitStorageKey, trimmedTitle, trimmedBody);
      return;
    }
    deps.drafts.commitSentReqItems(sentIds);
    deps.onClearInputs(trimmedTitle, trimmedBody);
    deps.onSubmitSuccess(res);
  } catch (err) {
    if (token.isCurrentEpoch()) deps.showToast(formatApiError(err, i18n));
  } finally {
    token.release();
    if (!deps.isDestroyed()) deps.syncUi();
  }
}
