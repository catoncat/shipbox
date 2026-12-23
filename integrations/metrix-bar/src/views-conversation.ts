import { runWorkOrderAction } from './actions';
import { REPLY_STATUS_OPTIONS } from './constants';
import { can, isRequirementOrder, isRexOwned } from './formatters';
import { chip, h, tx } from './primitives';
import { getReplyDrafts, ui, updateReplyDrafts } from './state';
import { ImageTile } from './views-images';
import type { ThreadMessage, ThreadMessageEvidence, VNode, WorkOrderFields } from './types';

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

export function cleanMessageBodyForEvidences(body: string, hasEvidences: boolean): string {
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

export function renderMessageEvidences(msgKey: string, evidences: readonly ThreadMessageEvidence[]): VNode | null {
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
      return ImageTile(`chat-ev-${msgKey}-${ev.id || assetId || idx}`, {
        label: formatImageEvidenceLabel(ev), url: `/api/assets/${encodeURIComponent(assetId)}`,
      }, 170);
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

export interface MessageSpeaker {
  readonly name: string;
  /** Short muted role hint; empty for the original reporter. */
  readonly hint: string;
  readonly isReporter: boolean;
}

export function describeSpeaker(m: ThreadMessage, starter: string, isReq: boolean): MessageSpeaker {
  const isReporter = m.role === 'reporter' || m.role === 'user';
  const rawAuthor = typeof m.author === 'string' ? m.author.trim() : '';
  if (isReporter) {
    const name = rawAuthor || starter || '用户';
    const isPeer = Boolean(rawAuthor && starter && rawAuthor !== starter);
    return { name, hint: isPeer ? '参与补充' : isReq ? '发起人' : '', isReporter };
  }
  if (m.role === 'system') return { name: rawAuthor || 'Shipbox', hint: '系统', isReporter };
  return { name: rawAuthor || 'Agent', hint: '回复用户', isReporter };
}

function defaultReplyStatusFor(wo: WorkOrderFields | null | undefined): string {
  const st = wo?.status;
  if (st === 'needs_info' || st === 'needs_human') return 'needs_info';
  return '';
}

/**
 * Box at the end of the timeline. Two targets: "告诉 AI" steers a running agent, forwards to a live
 * Rex session, or automatically dispatches rework on an idle/closed feedback order (never reaches the
 * reporter); "回复用户" replies to the reporter without forcing unnecessary status transitions.
 */
export function ReplyComposer(woId: string, wo: WorkOrderFields | null | undefined, isRunning: boolean): VNode {
  const isReq = isRequirementOrder(wo);
  const isClosed = wo?.status === 'shipped' || wo?.status === 'dropped';
  const manual = wo?.manualControl === true;
  const rexOwned = isRexOwned(wo);
  const focus = ui.focusReply;
  if (focus) ui.focusReply = false;
  const defaultTarget = isReq || wo?.status === 'needs_info' ? 'user' : 'ai';
  const drafts = getReplyDrafts(woId);
  // Split children have no reporter to answer.
  const canReply = !wo || can(wo, 'reply');
  const target = canReply ? drafts.target ?? defaultTarget : 'ai';
  const draft = drafts[target];
  const toAi = target === 'ai';
  const defaultStatus = defaultReplyStatusFor(wo);
  const replyStatus = drafts.user.status ?? defaultStatus;
  const enc = encodeURIComponent(woId);
  const stillSelected = () => ui.selectedId === woId;
  const send = () => {
    const current = getReplyDrafts(woId);
    const body = current[target].body.trim();
    if (!stillSelected() || current.target !== target || !body) return;
    return toAi
      ? runWorkOrderAction(woId, 'note', `/api/work-orders/${enc}/notes`, { body }, res => {
          if (res?.delivery === 'rex') return '已发到当前 Rex 会话继续处理';
          if (res?.delivery === 'dispatched' || res?.dispatched) {
            return isClosed ? '已发给 AI，正在后台返工重修' : '已发给 AI，正在后台继续处理';
          }
          if (res?.delivery === 'queued' && res?.running) return '已记下，等待当前会话接收';
          if (res?.delivery === 'live' || res?.running) return '已发给正在处理的 AI';
          return res?.message || '已记下，下一轮处理时会带上';
        })
      : runWorkOrderAction(
          woId,
          'reply',
          `/api/work-orders/${enc}/reply`,
          {
            body,
            ...(current.user.status ? { status: current.user.status } : {}),
            quickReplies: [],
          },
          '回复已发送',
        );
  };
  const aiHint = isRunning
    ? '会直接插进 AI 当前的对话，用户看不到'
    : rexOwned
      ? '会直接发到当前 Rex 会话，用户看不到'
      : manual
        ? '会先记下，恢复 Rex 或交还自动开发后带上'
        : isReq
          ? '仅作内部备注，用户看不到'
          : isClosed
            ? '发送后自动重新打开工单并让 AI 返工（用户看不到）'
            : '发送后自动让 AI 继续处理（用户看不到）';
  const userLabel = isReq ? '回复参与人' : '回复用户';
  const sendLabel = toAi
    ? (!isRunning && !rexOwned && !manual && !isReq ? (isClosed ? '发给 AI 返工' : '发给 AI 处理') : '发给 AI')
    : userLabel;
  const sendText = ui.busy === (toAi ? 'note' : 'reply') ? '发送中…' : sendLabel;
  return h(
    'Column',
    { key: 'reply-composer', gap: 8, fillWidth: true },
    h(
      'Row',
      { gap: 8, alignItems: 'center', fillWidth: true },
      h('Segmented', {
        key: 'compose-target',
        value: target,
        items: [
          { label: '告诉 AI', value: 'ai' },
          ...(canReply ? [{ label: userLabel, value: 'user' }] : []),
        ],
        onChange: (val: unknown) => {
          if (!stillSelected()) return;
          updateReplyDrafts(woId, { target: val === 'ai' ? 'ai' : 'user' });
          $metrix.invalidate();
        },
      }),
      h('Spacer'),
      toAi
        ? tx(aiHint, {
            fontSize: 11.5,
            textColor: 'textMuted',
            shrink: 1,
          })
        : null,
    ),
    h('TextArea', {
      key: 'reply-input-' + woId + '-' + target,
      value: draft.body,
      placeholder: toAi
        ? isClosed
          ? '说明哪里修错了或要补什么，发送后 AI 会自动返工…'
          : '比如：按钮别用蓝色，用灰色；先别动数据库'
        : isReq
          ? '补充说明，或回复参与人…'
          : '回复用户…',
      lines: [2, 6],
      fillWidth: true,
      ...(focus ? { focus: true } : {}),
      onChange: (val: unknown) => {
        const current = getReplyDrafts(woId);
        if (!stillSelected() || (current.target !== null && current.target !== target)) return;
        const body = String(val || '');
        updateReplyDrafts(woId, toAi
          ? { target: 'ai', ai: { body } }
          : { target: 'user', user: { body, status: current.user.status ?? defaultStatus } });
        $metrix.invalidate();
      },
    }),
    h(
      'Row',
      { gap: 8, alignItems: 'center', fillWidth: true },
      toAi ? null : tx('发送后状态', { fontSize: 11.5, textColor: 'textMuted', shrink: 0 }),
      toAi
        ? null
        : h('Select', {
            key: 'reply-status',
            value: replyStatus,
            items: REPLY_STATUS_OPTIONS,
            width: 150,
            onChange: (val: unknown) => {
              const current = getReplyDrafts(woId);
              if (!stillSelected() || (current.target !== null && current.target !== 'user')) return;
              const status = val === null || val === undefined ? '' : String(val);
              updateReplyDrafts(woId, { target: 'user', user: { ...current.user, status } });
              $metrix.invalidate();
            },
          }),
      h('Spacer'),
      h('Button', {
        key: 'send-reply',
        text: sendText,
        disabled: !draft.body.trim() || Boolean(ui.busy),
        onClick: send,
      }),
    ),
  );
}
