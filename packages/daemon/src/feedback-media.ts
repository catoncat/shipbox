import { createHash } from 'node:crypto';
import { isImageAssetExt, normalizeAssetExt, type FeedbackDetailRecord, type FeedbackEvidenceRecord } from '@shipbox/core';
import type { AcpContentBlock } from './acp-client';
import type { DaemonLogger } from './types';

export const DEFAULT_MAX_INLINE_IMAGES = 6;
export const DEFAULT_MAX_SINGLE_IMAGE_BYTES = 1_572_864;
export const DEFAULT_MAX_TOTAL_IMAGE_BYTES = 4_194_304;

export interface MediaAssetDownloader {
  downloadAssetBytes(assetId: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
  downloadScreenshotBytes(threadId: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
}

export interface ThreadAttachmentOccurrence {
  readonly messageIndex: number;
  readonly role: string;
  readonly author: string;
  readonly isInitial: boolean;
  readonly isLatestReporter: boolean;
  readonly kind: 'frame' | 'file' | 'text';
  readonly route: string;
  readonly note: string;
  readonly anchorLabel: string;
}

export interface ThreadAttachmentEntry {
  readonly assetId: string;
  readonly ext: string;
  readonly mime: string;
  readonly originalName: string;
  readonly sizeBytes: number;
  readonly isImage: boolean;
  readonly occurrences: ThreadAttachmentOccurrence[];
}

export interface FetchThreadImagesOptions {
  readonly maxImages?: number;
  readonly maxSingleBytes?: number;
  readonly maxTotalBytes?: number;
}

export interface ThreadImageMediaResult {
  readonly imageBlocks: readonly Extract<AcpContentBlock, { type: 'image' }>[];
  readonly manifestLines: readonly string[];
  readonly hasNonInlineAttachments: boolean;
}

const cleanOneLine = (raw: unknown, maxLen: number): string =>
  typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, maxLen) : '';

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isImageExtensionOrMime(ext: string | undefined, mime: string | undefined): boolean {
  const normExt = ext ? normalizeAssetExt(ext) : null;
  if (normExt && isImageAssetExt(normExt)) return true;
  return Boolean(mime && mime.trim().toLowerCase().startsWith('image/'));
}

function formatOccurrenceStage(occ: ThreadAttachmentOccurrence): string {
  if (occ.isInitial && occ.isLatestReporter) return '首次反馈';
  if (occ.isInitial) return '首次反馈';
  if (occ.isLatestReporter) return '最新用户补充';
  return occ.role === 'reporter' ? `用户补充 #${occ.messageIndex}` : `消息 #${occ.messageIndex}`;
}

function summarizeOccurrences(occurrences: readonly ThreadAttachmentOccurrence[]): string {
  const stages: string[] = [];
  const kinds: string[] = [];
  for (const occ of occurrences) {
    const stage = formatOccurrenceStage(occ);
    if (!stages.includes(stage)) stages.push(stage);
    const kindLabel = occ.kind === 'file' ? '上传文件' : (occ.kind === 'frame' ? '页面标注截图' : '附件');
    if (!kinds.includes(kindLabel)) kinds.push(kindLabel);
  }
  return `${stages.join(' + ')} · ${kinds.join('/')}`;
}

export function collectFeedbackAttachments(feedback: FeedbackDetailRecord | null | undefined): ThreadAttachmentEntry[] {
  if (!feedback) return [];
  const messages = feedback.messages ?? [];
  let lastReporterIdx = -1;
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i]!.role === 'reporter') lastReporterIdx = i;
  }

  const byId = new Map<string, ThreadAttachmentEntry>();
  const ordered: ThreadAttachmentEntry[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    for (const ev of msg.evidences ?? []) {
      const asset = ev.asset;
      if (!asset?.id) continue;
      const occ: ThreadAttachmentOccurrence = {
        messageIndex: i + 1,
        role: msg.role,
        author: cleanOneLine(msg.author, 60) || 'unknown',
        isInitial: i === 0,
        isLatestReporter: i === lastReporterIdx && i > 0,
        kind: ev.kind,
        route: cleanOneLine(ev.route, 160),
        note: cleanOneLine(ev.note, 200),
        anchorLabel: cleanOneLine(ev.anchorLabel, 120),
      };
      const existing = byId.get(asset.id);
      if (existing) {
        existing.occurrences.push(occ);
        continue;
      }
      const entry: ThreadAttachmentEntry = {
        assetId: asset.id,
        ext: asset.ext,
        mime: asset.mime,
        originalName: cleanOneLine(asset.originalName, 120) || `${asset.id}.${asset.ext}`,
        sizeBytes: asset.sizeBytes,
        isImage: isImageExtensionOrMime(asset.ext, asset.mime),
        occurrences: [occ],
      };
      byId.set(asset.id, entry);
      ordered.push(entry);
    }
  }

  const hasAnyImage = ordered.some(e => e.isImage);
  if (!hasAnyImage && feedback.primaryAssetId) {
    const ext = feedback.screenshotExt ?? 'png';
    const entry: ThreadAttachmentEntry = {
      assetId: feedback.primaryAssetId,
      ext,
      mime: `image/${ext}`,
      originalName: `screenshot.${ext}`,
      sizeBytes: 0,
      isImage: true,
      occurrences: [{
        messageIndex: 1,
        role: 'reporter',
        author: cleanOneLine(feedback.author, 60) || 'unknown',
        isInitial: true,
        isLatestReporter: false,
        kind: 'frame',
        route: cleanOneLine(feedback.route, 160),
        note: '',
        anchorLabel: '',
      }],
    };
    ordered.unshift(entry);
  }

  return ordered;
}

export function formatEvidenceTags(evidences: readonly FeedbackEvidenceRecord[] | undefined): string {
  if (!evidences?.length) return '';
  const tags: string[] = [];
  for (const ev of evidences) {
    if (ev.asset) {
      const name = cleanOneLine(ev.asset.originalName, 80) || `${ev.asset.id}.${ev.asset.ext}`;
      const size = ev.asset.sizeBytes > 0 ? `, ${formatByteSize(ev.asset.sizeBytes)}` : '';
      tags.push(`${ev.kind} "${name}" (${ev.asset.ext}${size}, id=${ev.asset.id})`);
    } else if (ev.kind === 'file' && ev.anchorLabel) {
      tags.push(`file "${cleanOneLine(ev.anchorLabel, 80)}"`);
    }
  }
  return tags.length > 0 ? ` [附件: ${tags.join('; ')}]` : '';
}

export function formatFeedbackConversationLines(
  feedback: FeedbackDetailRecord | null | undefined,
  opts: { readonly maxMessages?: number; readonly maxBodyChars?: number; readonly header?: string } = {},
): string[] {
  const msgs = feedback?.messages;
  if (!msgs?.length) return [];
  const maxMessages = opts.maxMessages ?? 8;
  const maxBodyChars = opts.maxBodyChars ?? 360;
  const sliced = msgs.slice(-maxMessages);
  const lines = [opts.header ?? 'recentMessages:'];
  for (const m of sliced) {
    const body = cleanOneLine(m.body, maxBodyChars);
    const evTags = formatEvidenceTags(m.evidences);
    lines.push(`- [${m.role}/${cleanOneLine(m.author, 60) || 'unknown'}] ${body}${evTags}`);
  }
  return lines;
}

export function formatFeedbackAttachmentsLines(feedback: FeedbackDetailRecord | null | undefined): string[] {
  const attachments = collectFeedbackAttachments(feedback);
  if (attachments.length === 0) return [];
  const lines = [`attachments (${attachments.length}):`];
  for (const att of attachments) {
    const stage = summarizeOccurrences(att.occurrences);
    const sizePart = att.sizeBytes > 0 ? `, ${formatByteSize(att.sizeBytes)}` : '';
    const route = att.occurrences.find(o => o.route)?.route;
    const routePart = route ? `, route=${route}` : '';
    const typeTag = att.isImage ? `image/${att.ext}` : `file/${att.ext}`;
    lines.push(`- [${stage}] ${att.originalName} (${typeTag}${sizePart}${routePart}, id=${att.assetId})`);
  }
  return lines;
}

function selectImageEntries(
  images: readonly ThreadAttachmentEntry[],
  maxImages: number,
): { readonly selected: readonly ThreadAttachmentEntry[]; readonly skipped: readonly ThreadAttachmentEntry[] } {
  if (images.length <= maxImages) return { selected: images, skipped: [] };
  if (maxImages <= 1) return { selected: images.slice(-1), skipped: images.slice(0, -1) };
  const tailCount = maxImages - 1;
  const selected = [images[0]!, ...images.slice(-tailCount)];
  const skipped = images.slice(1, images.length - tailCount);
  return { selected, skipped };
}

export async function fetchThreadImageBlocks(
  inbox: MediaAssetDownloader,
  threadId: string,
  feedback: FeedbackDetailRecord,
  logger: DaemonLogger | undefined,
  opts: FetchThreadImagesOptions = {},
): Promise<ThreadImageMediaResult> {
  const maxImages = Math.max(1, Math.trunc(opts.maxImages ?? DEFAULT_MAX_INLINE_IMAGES));
  const maxSingleBytes = Math.max(1, Math.trunc(opts.maxSingleBytes ?? DEFAULT_MAX_SINGLE_IMAGE_BYTES));
  const maxTotalBytes = Math.max(maxSingleBytes, Math.trunc(opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_IMAGE_BYTES));

  const attachments = collectFeedbackAttachments(feedback);
  const imageEntries = attachments.filter(a => a.isImage);
  const nonImageEntries = attachments.filter(a => !a.isImage);

  const imageBlocks: Extract<AcpContentBlock, { type: 'image' }>[] = [];
  const manifestItems: Array<{
    readonly sha256: string;
    readonly assetIds: string[];
    readonly names: string[];
    readonly occurrences: ThreadAttachmentOccurrence[];
    readonly sizeBytes: number;
    readonly mime: string;
  }> = [];
  const bySha256 = new Map<string, number>();
  const skippedNotes: string[] = [];
  let totalBytes = 0;

  if (imageEntries.length === 0 && feedback.hasScreenshot) {
    try {
      const img = await inbox.downloadScreenshotBytes(threadId);
      if (img && img.mime.startsWith('image/')) {
        if (img.bytes.byteLength > maxSingleBytes) {
          logger?.warn('Skipping oversized screenshot for ACP prompt', { threadId, sizeBytes: img.bytes.byteLength });
          skippedNotes.push(`legacy screenshot (${formatByteSize(img.bytes.byteLength)}): omitted from inline preview (exceeds ${formatByteSize(maxSingleBytes)} limit)`);
        } else {
          imageBlocks.push({ type: 'image', mimeType: img.mime, data: Buffer.from(img.bytes).toString('base64') });
          manifestItems.push({
            sha256: '',
            assetIds: [],
            names: [`screenshot.${feedback.screenshotExt ?? 'png'}`],
            occurrences: [{
              messageIndex: 1,
              role: 'reporter',
              author: cleanOneLine(feedback.author, 60) || 'unknown',
              isInitial: true,
              isLatestReporter: false,
              kind: 'frame',
              route: cleanOneLine(feedback.route, 160),
              note: '',
              anchorLabel: '',
            }],
            sizeBytes: img.bytes.byteLength,
            mime: img.mime,
          });
        }
      }
    } catch (err) {
      logger?.warn('Failed to fetch legacy screenshot for ACP prompt', {
        threadId, error: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (imageEntries.length > 0) {
    const { selected, skipped } = selectImageEntries(imageEntries, maxImages);
    for (const s of skipped) {
      skippedNotes.push(`${s.originalName} (id=${s.assetId}): omitted from inline preview (exceeded max ${maxImages} inline images)`);
    }

    // Prioritize initial context image + newest follow-up images when enforcing total byte budget,
    // then emit kept images in chronological order so Image #1..#N match conversation flow.
    const indexedSelected = selected.map((entry, order) => ({ entry, order }));
    const fetchOrder = indexedSelected.length > 2
      ? [indexedSelected[0]!, ...indexedSelected.slice(1).reverse()]
      : indexedSelected;

    const kept: Array<{
      order: number;
      readonly sha256: string;
      readonly assetIds: string[];
      readonly names: string[];
      readonly occurrences: ThreadAttachmentOccurrence[];
      readonly sizeBytes: number;
      readonly mime: string;
      readonly block: Extract<AcpContentBlock, { type: 'image' }>;
    }> = [];

    for (const { entry, order } of fetchOrder) {
      try {
        let img = await inbox.downloadAssetBytes(entry.assetId);
        if ((!img || !img.mime.startsWith('image/')) && entry.assetId === feedback.primaryAssetId && feedback.hasScreenshot) {
          img = await inbox.downloadScreenshotBytes(threadId);
        }
        if (!img || !img.mime.startsWith('image/')) {
          skippedNotes.push(`${entry.originalName} (id=${entry.assetId}): unavailable or non-image response`);
          continue;
        }
        if (img.bytes.byteLength > maxSingleBytes) {
          logger?.warn('Skipping oversized image asset for ACP prompt', {
            threadId, assetId: entry.assetId, sizeBytes: img.bytes.byteLength,
          });
          skippedNotes.push(`${entry.originalName} (${formatByteSize(img.bytes.byteLength)}, id=${entry.assetId}): omitted from inline preview (exceeds ${formatByteSize(maxSingleBytes)} limit)`);
          continue;
        }
        const sha = createHash('sha256').update(img.bytes).digest('hex');
        const existingIdx = bySha256.get(sha);
        if (existingIdx !== undefined) {
          const item = kept[existingIdx]!;
          item.order = Math.min(item.order, order);
          if (!item.assetIds.includes(entry.assetId)) item.assetIds.push(entry.assetId);
          if (!item.names.includes(entry.originalName)) item.names.push(entry.originalName);
          item.occurrences.push(...entry.occurrences);
          continue;
        }
        if (totalBytes + img.bytes.byteLength > maxTotalBytes) {
          logger?.warn('Skipping image asset due to total inline byte budget', {
            threadId, assetId: entry.assetId, sizeBytes: img.bytes.byteLength, totalBytes,
          });
          skippedNotes.push(`${entry.originalName} (${formatByteSize(img.bytes.byteLength)}, id=${entry.assetId}): omitted from inline preview (total byte budget reached)`);
          continue;
        }
        totalBytes += img.bytes.byteLength;
        bySha256.set(sha, kept.length);
        kept.push({
          order,
          sha256: sha,
          assetIds: [entry.assetId],
          names: [entry.originalName],
          occurrences: [...entry.occurrences],
          sizeBytes: img.bytes.byteLength,
          mime: img.mime,
          block: { type: 'image', mimeType: img.mime, data: Buffer.from(img.bytes).toString('base64') },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger?.warn('Failed to fetch image asset for ACP prompt', { threadId, assetId: entry.assetId, error: msg });
        skippedNotes.push(`${entry.originalName} (id=${entry.assetId}): failed to download inline`);
      }
    }

    kept.sort((a, b) => a.order - b.order);
    for (const item of kept) {
      item.occurrences.sort((a, b) => a.messageIndex - b.messageIndex);
      imageBlocks.push(item.block);
      manifestItems.push({
        sha256: item.sha256,
        assetIds: item.assetIds,
        names: item.names,
        occurrences: item.occurrences,
        sizeBytes: item.sizeBytes,
        mime: item.mime,
      });
    }
  }

  const manifestLines: string[] = [];
  if (manifestItems.length > 0) {
    manifestLines.push(
      `attachedImages (${manifestItems.length} image block(s) attached below in exact order — inspect ALL of them):`,
    );
    manifestItems.forEach((item, idx) => {
      const stage = summarizeOccurrences(item.occurrences);
      const route = item.occurrences.find(o => o.route)?.route;
      const routePart = route ? `, route=${route}` : '';
      const idPart = item.assetIds.length > 0 ? `, id=${item.assetIds.join('/')}` : '';
      manifestLines.push(
        `- Image #${idx + 1}: [${stage}] ${item.names.join(' / ')} (${formatByteSize(item.sizeBytes)}${routePart}${idPart})`,
      );
    });
  }
  if (skippedNotes.length > 0) {
    manifestLines.push('omittedImages:', ...skippedNotes.map(n => `- ${n}`));
  }

  return {
    imageBlocks,
    manifestLines,
    hasNonInlineAttachments: nonImageEntries.length > 0 || skippedNotes.length > 0,
  };
}
