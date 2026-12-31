import type { InboxClient } from './inbox-client';
import { feedbackRoute, type ElementAnchor, type FeedbackDetailRecord } from '@shipbox/core';

// A parent node and its child often repeat the same capture. Only deduplicate
// inside a frame. A later submission can confirm or correct the earlier one.
function capturedText(anchors: readonly ElementAnchor[] = [], label = '') {
  const texts = new Set<string>();
  for (const anchor of anchors) {
    const text = anchor.text?.trim() || anchor.ariaLabel?.trim();
    if (text) texts.add(text);
  }
  if (label.trim()) texts.add(label.trim());
  return texts.size ? [...texts] : undefined;
}

/** Page text is private, untrusted context and can include adjacent rows. It is not reporter speech. */
export async function reporterEvidence(feedback: FeedbackDetailRecord, client: Pick<InboxClient, 'downloadAsset'>,
  assetId?: string, cacheDir?: string) {
  const { id, appId, source, createdAt, message, route, messages } = feedback;
  const reports = messages?.filter(m => m.role === 'reporter');
  let assetLocalPath: string | undefined;
  if (assetId !== undefined) {
    // Never look up a supplied ID directly. It must belong to this reporter thread.
    const asset = reports?.flatMap(m => m.evidences ?? []).find(e => e.asset?.id === assetId)?.asset;
    if (!asset) throw new Error('Asset not found in the reporter messages for this feedback.');
    assetLocalPath = await client.downloadAsset(asset.id, asset.ext, cacheDir);
  }
  const entries = reports?.map(m => ({
    id: m.id, createdAt: m.createdAt, body: m.body,
    replyAction: m.replyAction,
    evidence: m.evidences?.map(e => ({
      id: e.id, kind: e.kind, route: feedbackRoute(e.route || route),
      note: e.note && e.note !== m.body ? e.note : undefined,
      capturedPageText: e.kind === 'file' ? undefined : capturedText(e.anchors, e.anchorLabel),
      fileName: e.kind === 'file' ? e.asset?.originalName || e.anchorLabel || undefined : undefined,
      assetLocalPath: assetId && assetId === e.asset?.id ? assetLocalPath : undefined,
      assetId: e.asset?.id,
    })),
  }));
  // Older inboxes can have only the original submission, or keep its anchors at thread level.
  const initial = new Set(entries?.[0]?.evidence?.flatMap(e => e.capturedPageText ?? []));
  const extra = capturedText(feedback.anchors)?.filter(value => !initial.has(value));
  return {
    id, appId, source, route: feedbackRoute(route),
    messages: messages?.length ? entries : [{ createdAt, body: message }],
    initialPageText: extra?.length ? extra : undefined,
    hasScreenshot: feedback.hasScreenshot,
  };
}
