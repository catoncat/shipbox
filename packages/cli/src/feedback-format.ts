import { isClosedFeedbackStatus, isUnconfirmedObservation, type FeedbackDetailRecord, type FeedbackSummaryItem } from '@shipbox/core';
import type { DownloadFeedbackMediaResult } from './inbox-client';

function sourceBadge(item: FeedbackSummaryItem) {
  if (!isUnconfirmedObservation(item)) return item.source;
  return item.source + (isClosedFeedbackStatus(item.status) ? ' · unconfirmed' : ' · pending review');
}

export function formatFeedbackListLine(item: FeedbackSummaryItem): string {
  const day = item.createdAt.slice(0, 16).replace('T', ' ');
  const shot = item.hasScreenshot ? '[shot]' : '      ';
  const badges: string[] = [];
  if (item.source) badges.push('[' + sourceBadge(item) + ']');
  if (item.delivery) badges.push('[' + item.delivery.topic + ' · ' + item.delivery.state + ']');
  if (item.kind === 'requirement') {
    badges.push('[req]');
    if (item.topic) badges.push(`[${item.topic}]`);
  }
  const badgeStr = badges.length > 0 ? `${badges.join(' ')} ` : '';
  const contribCount = item.contributors?.length ?? 0;
  const authorStr = contribCount > 1 ? `${item.author}, ${contribCount} contributors` : item.author;
  return `${item.id}  ${item.status.padEnd(11)}  ${day}  ${shot}  ${badgeStr}${item.route}  (${authorStr})  ${item.messagePreview}`;
}

export function formatFeedbackDetailLines(
  feedback: FeedbackDetailRecord,
  media: DownloadFeedbackMediaResult,
): string[] {
  const { screenshotLocalPath, assetLocalPaths } = media;
  const lines = [
    `ID        : ${feedback.id}`,
    `App       : ${feedback.appId}`,
    `Status    : ${feedback.status}`,
    ...(feedback.source ? ['Source    : ' + sourceBadge(feedback)] : []),
    `Title     : ${feedback.title}`,
    `Created   : ${feedback.createdAt}`,
    `Route     : ${feedback.route}${feedback.pageTitle ? ` (${feedback.pageTitle})` : ''}`,
    `Author    : ${feedback.author}`,
    `Viewport  : ${feedback.viewport.width}x${feedback.viewport.height} @${feedback.viewport.dpr}x`,
    `Message   : ${feedback.message}`,
  ];
  if (screenshotLocalPath) lines.push(`Screenshot: ${screenshotLocalPath}`);
  if (feedback.kind) lines.push(`Kind      : ${feedback.kind}`);
  if (feedback.topic) lines.push(`Topic     : ${feedback.topic}`);
  if (feedback.priority) lines.push(`Priority  : ${feedback.priority}`);
  if (feedback.contributors && feedback.contributors.length > 0) {
    lines.push(`Contributors: ${feedback.contributors.join(', ')}`);
  }
  if (feedback.aiSummary) lines.push(`AI Summary: ${feedback.aiSummary}`);
  if (feedback.relatedIds && feedback.relatedIds.length > 0) {
    lines.push(`Related   : ${feedback.relatedIds.join(', ')}`);
  }
  if (feedback.digestUpdatedAt) lines.push(`Digested  : ${feedback.digestUpdatedAt}`);
  if (feedback.progressNote) lines.push(`Progress  : ${feedback.progressNote}`);
  if (feedback.anchors.length > 0) {
    lines.push(`Anchors   : ${feedback.anchors.map(a => `${a.tag}(${a.text || a.selector})`).join(', ')}`);
  }
  if (feedback.diagnostics.consoleErrors.length > 0 || feedback.diagnostics.failedRequests.length > 0) {
    lines.push(
      `Diagnostics: ${feedback.diagnostics.consoleErrors.length} console error(s), `
      + `${feedback.diagnostics.failedRequests.length} failed request(s)`,
    );
  }
  if (feedback.messages && feedback.messages.length > 0) {
    lines.push(`Messages  : ${feedback.messages.length}`);
    for (const m of feedback.messages) {
      lines.push(`  [${m.role}] ${m.author} (${m.createdAt.slice(0, 16).replace('T', ' ')}): ${m.body}`);
      if (m.quickReplies.length > 0) {
        lines.push(`    quickReplies: ${m.quickReplies.join(' | ')}`);
      }
      for (const ev of m.evidences) {
        const local = ev.asset ? assetLocalPaths[ev.asset.id] : undefined;
        lines.push(`    - (${ev.kind}) ${ev.route} ${ev.anchorLabel || ev.note}${local ? ` -> ${local}` : ''}`);
      }
    }
  }
  if (feedback.resolutionNote) lines.push(`Resolution: ${feedback.resolutionNote}`);
  if (feedback.resolvedCommit) lines.push(`Commit    : ${feedback.resolvedCommit}`);
  if (feedback.releaseNoteId) lines.push(`Note ID   : ${feedback.releaseNoteId}`);
  for (const failure of media.downloadErrors) {
    lines.push(`Warning   : Failed to download ${failure.kind} ${failure.id}: ${failure.error}`);
  }
  if (media.skippedAssetIds.length > 0) {
    lines.push(`Skipped   : ${media.skippedAssetIds.length} asset(s) exceeded --max-assets limit`);
  }
  return lines;
}
