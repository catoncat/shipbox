import { runWorkOrderAction } from './actions';
import { REPLY_STATUS_OPTIONS } from './constants';
import { formatClock, isRequirementOrder } from './formatters';
import { Card, TonePill, chip, h, icon, tx } from './primitives';
import { resolveAssetUrl, ui } from './state';
import type { CloudThread, ThreadMessage, ThreadMessageEvidence, VNode, WorkOrderFields } from './types';

const IMAGE_EVIDENCE_EXTS = new Set(['png', 'jpeg', 'jpg', 'webp']);
const PLACEHOLDER_FILE_LINE_RE =
  /^(?:\d+\.\s*)?(?:[^/\r\n]+\.(?:png|jpe?g|webp|pdf|xlsx|xls|csv|txt|log|md|markdown|docx|pptx)\s*·\s*\d+(?:\.\d+)?\s*(?:B|KB|MB)|补充截图或附件)$/i;
const OPAQUE_FILENAME_RE = /^(?:[0-9a-f-]{16,}|image|screenshot|clipboard|paste)\.[a-z0-9]+$/i;

function isImageEvidence(ev: ThreadMessageEvidence): boolean {
  const assetId = String(ev.assetId || '').trim();
  if (!assetId) return false;
  const ext = String(ev.ext || '').trim().toLowerCase();
  if (ext) return IMAGE_EVIDENCE_EXTS.has(ext);
  return ev.kind === 'frame' || ev.kind === 'file' || !ev.kind;
}

function formatAttachmentBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function cleanMessageBodyForEvidences(body: string, hasEvidences: boolean): string {
  const trimmed = String(body || '').trim();
  if (!trimmed || !hasEvidences) return trimmed;
  return trimmed
    .split(/\r?\n/)
    .filter(line => !PLACEHOLDER_FILE_LINE_RE.test(line.trim()))
    .join('\n')
    .trim();
}

function formatImageEvidenceLabel(ev: ThreadMessageEvidence): string {
  const note = String(ev.note || '').trim();
  if (note) return note;
  const size = formatAttachmentBytes(ev.sizeBytes);
  const name = String(ev.originalName || '').trim();
  if (ev.kind === 'file') {
    if (!name || OPAQUE_FILENAME_RE.test(name)) {
      return size ? `上传图片 · ${size}` : '上传图片';
    }
    return size ? `${name} · ${size}` : name;
  }
  return size ? `反馈截图 · ${size}` : '反馈截图';
}

function formatFileEvidenceLabel(ev: ThreadMessageEvidence): string {
  const name = String(ev.originalName || ev.note || '附件').trim();
  const size = formatAttachmentBytes(ev.sizeBytes);
  return size ? `${name} · ${size}` : name;
}

function renderMessageEvidences(msgKey: string, evidences: readonly ThreadMessageEvidence[]): VNode | null {
  if (!evidences.length) return null;
  const seenAssets = new Set<string>();
  const imageEvs: ThreadMessageEvidence[] = [];
  const fileEvs: ThreadMessageEvidence[] = [];

  for (const ev of evidences) {
    const assetId = String(ev.assetId || '').trim();
    if (isImageEvidence(ev) && assetId) {
      if (seenAssets.has(assetId)) continue;
      seenAssets.add(assetId);
      imageEvs.push(ev);
    } else if (ev.kind === 'file' || ev.originalName || assetId) {
      fileEvs.push(ev);
    }
  }

  if (!imageEvs.length && !fileEvs.length) return null;

  return h(
    'Column',
    { key: `${msgKey}-evs`, gap: 6, fillWidth: true },
    ...imageEvs.map((ev, idx) => {
      const assetId = String(ev.assetId || '').trim();
      const src = resolveAssetUrl(`/api/assets/${encodeURIComponent(assetId)}`);
      if (!src) return null;
      const zoomed = ui.chatZoomAssetId === assetId;
      const hDip = zoomed ? 380 : 170;
      const label = formatImageEvidenceLabel(ev);
      const tooltipParts = [ev.originalName, formatAttachmentBytes(ev.sizeBytes), zoomed ? '点击还原' : '点击放大']
        .filter(Boolean)
        .join(' · ');
      return h(
        'ButtonBase',
        {
          key: `chat-ev-${msgKey}-${ev.id || assetId || idx}`,
          label,
          tooltip: tooltipParts || (zoomed ? '点击还原' : '点击放大'),
          fillWidth: true,
          padding: 7,
          radius: 8,
          background: 'background',
          border: [1, zoomed ? 'accent/50' : 'border/55'],
          cursor: 'pointer',
          onClick: () => {
            ui.chatZoomAssetId = zoomed ? null : assetId;
            $metrix.invalidate();
          },
        },
        h(
          'Column',
          { gap: 5, fillWidth: true },
          h(
            'Box',
            {
              fillWidth: true,
              height: hDip,
              radius: 6,
              background: 'surface',
              alignItems: 'center',
              justify: 'center',
              clip: true,
            },
            h('Image', {
              key: `chat-img-${assetId}-${hDip}`,
              src,
              height: hDip,
              fillWidth: true,
              fit: 'contain',
              radius: 6,
            }),
          ),
          h(
            'Row',
            { gap: 6, alignItems: 'center', fillWidth: true },
            icon('image', 11, 'textMuted'),
            tx(label, { fontSize: 11, textColor: 'textMuted', grow: 1 }),
            tx(zoomed ? '还原' : '放大', { fontSize: 10.5, textColor: 'accent', shrink: 0 }),
          ),
        ),
      );
    }),
    fileEvs.length
      ? h(
          'Row',
          { key: `${msgKey}-files`, gap: 5, wrap: true, fillWidth: true },
          ...fileEvs.map((ev, fi) => chip(formatFileEvidenceLabel(ev), { key: `${msgKey}-f-${ev.id || fi}` })),
        )
      : null,
  );
}

export function ConversationSection(woId: string, thread: CloudThread | null, wo?: WorkOrderFields | null): VNode {
  const isReq = isRequirementOrder(wo);
  const starter = String(thread?.author || wo?.author || '').trim();
  const rawMsgs = Array.isArray(thread?.messages) ? thread!.messages : [];
  const msgs: readonly ThreadMessage[] = rawMsgs.length
    ? rawMsgs
    : thread?.message
      ? [{ id: 'init', role: 'reporter', author: starter || '用户', body: thread.message, createdAt: thread.createdAt || '' }]
      : [];

  return h(
    'Column',
    { key: 'conv-section', gap: 12, fillWidth: true },
    msgs.length
      ? h(
          'Column',
          { gap: 8, fillWidth: true },
          ...msgs.map((m, i) => {
            const msgKey = String(m.id || i);
            const isReporter = m.role === 'reporter' || m.role === 'user';
            const qrs = Array.isArray(m.quickReplies) ? m.quickReplies : [];
            const evidences = Array.isArray(m.evidences) ? m.evidences : [];
            const evidenceNode = renderMessageEvidences(msgKey, evidences);
            const displayBody = cleanMessageBodyForEvidences(m.body || '', Boolean(evidenceNode));
            const rawAuthor = typeof m.author === 'string' ? m.author.trim() : '';
            const speaker = rawAuthor || (isReporter ? starter || '用户' : m.role === 'system' ? 'Shipbox' : 'Agent');
            const isPeerAppend = Boolean(isReporter && rawAuthor && starter && rawAuthor !== starter);
            const roleLabel = isReporter
              ? isPeerAppend
                ? '参与补充'
                : isReq
                  ? '发起人'
                  : '反馈人'
              : m.role === 'system'
                ? 'Shipbox'
                : m.role === 'assistant' || m.role === 'agent' || !m.role
                  ? 'Agent'
                  : m.role;
            return Card(
              {
                key: 'msg-' + msgKey,
                gap: 7,
                padding: [11, 14],
                radius: 10,
                background: isReporter ? 'surface' : 'surfaceHover/65',
                border: [1, isReporter ? 'border/65' : 'border/45'],
              },
              h(
                'Row',
                { gap: 8, alignItems: 'center', fillWidth: true },
                h('Avatar', { name: speaker, width: 22, height: 22, shrink: 0 }),
                tx(speaker, { fontSize: 12, fontWeight: 600, textColor: 'text' }),
                TonePill(roleLabel, isReporter ? (isPeerAppend ? 'success' : 'accent') : 'neutral', { fontSize: 10 }),
                h('Spacer'),
                tx(formatClock(m.createdAt), { fontSize: 10.5, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 }),
              ),
              displayBody
                ? tx(displayBody, { fontSize: 12.5, textColor: 'text', singleLine: false, wrap: true, lineHeight: 1.55 })
                : null,
              evidenceNode,
              qrs.length ? h('Row', { gap: 4, wrap: true }, ...qrs.map((q, qi) => chip(q, { key: 'qr-' + qi }))) : null,
            );
          }),
        )
      : Card(
          { padding: 18, alignItems: 'center', gap: 4 },
          tx('暂无对话消息记录', { fontSize: 12.5, fontWeight: 500, textColor: 'textMuted' }),
        ),
    Card(
      { key: 'reply-composer', padding: 12, gap: 9 },
      h('TextArea', {
        key: 'reply-input-' + woId,
        value: ui.replyBody,
        placeholder: isReq ? '输入需求补充说明或回复参与人…' : '输入回复内容，发送后同步给用户并更新工单状态…',
        lines: [3, 6],
        fillWidth: true,
        onChange: (val: unknown) => {
          ui.replyBody = String(val || '');
          $metrix.invalidate();
        },
      }),
      h(
        'Row',
        { gap: 8, alignItems: 'center', fillWidth: true },
        h('Select', {
          key: 'reply-status',
          value: ui.replyStatus,
          items: REPLY_STATUS_OPTIONS,
          width: 170,
          onChange: (val: unknown) => {
            ui.replyStatus = String(val || 'needs_info');
            $metrix.invalidate();
          },
        }),
        h('Spacer'),
        h('PrimaryButton', {
          key: 'send-reply',
          text: ui.busy === 'reply' ? '发送中…' : '发送回复',
          disabled: !ui.replyBody.trim() || Boolean(ui.busy),
          onClick: () =>
            runWorkOrderAction(
              woId,
              'reply',
              `/api/work-orders/${encodeURIComponent(woId)}/reply`,
              { body: ui.replyBody.trim(), status: ui.replyStatus, quickReplies: [] },
              '回复已发送',
            ),
        }),
      ),
    ),
  );
}
