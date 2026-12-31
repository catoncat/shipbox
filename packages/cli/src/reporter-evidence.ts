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
export function reporterEvidence(feedback: FeedbackDetailRecord) {
  const { id, appId, source, createdAt, message, route, messages } = feedback;
  const entries = messages?.filter(m => m.role === 'reporter').map(m => ({
    id: m.id, createdAt: m.createdAt, body: m.body,
    replyAction: m.replyAction,
    evidence: m.evidences?.map(e => ({
      id: e.id, kind: e.kind, route: feedbackRoute(e.route || route),
      note: e.note && e.note !== m.body ? e.note : undefined,
      capturedPageText: capturedText(e.anchors, e.anchorLabel),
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
