/**
 * One chronological story for a work order: what the user said, each AI run
 * (model, time, cost, outcome), and the follow-ups in between. Replaces the old
 * 返工历程 / 对话 tabs so nobody has to stitch them together by hand.
 */
import { describeState, formatClock, formatCost, formatDuration, parseIsoMs, shortId, shortModelName } from './formatters';
import { Hairline, h, statusDot, tx } from './primitives';
import { ui } from './state';
import type { CloudThread, OperatorNote, ThreadMessage, VNode, VNodeChild, WorkOrderFields, WorkOrderRound } from './types';
import { cleanMessageBodyForEvidences, describeSpeaker, renderMessageEvidences } from './views-conversation';

/** A real AI run after folding away zero-cost "open" placeholder rounds. */
export interface StoryRun {
  readonly n: number;
  readonly round: WorkOrderRound;
  /** Trigger label of the placeholder that led to this run, if any. */
  readonly triggerLabel: string;
}

type StoryItem =
  | { readonly kind: 'msg'; readonly at: number; readonly order: number; readonly msg: ThreadMessage }
  | { readonly kind: 'run'; readonly at: number; readonly order: number; readonly run: StoryRun }
  | { readonly kind: 'note'; readonly at: number; readonly order: number; readonly note: OperatorNote };

function isPlaceholder(r: WorkOrderRound): boolean {
  return !r.runId && r.outcome === 'open' && !r.model && !(typeof r.costCny === 'number' && r.costCny > 0);
}

/** Fold "open" rounds (re-dispatch bookkeeping) into the run that actually did the work. */
export function collectRuns(rounds: readonly WorkOrderRound[]): StoryRun[] {
  const runs: StoryRun[] = [];
  let carried = '';
  rounds.forEach((r, i) => {
    const isLast = i === rounds.length - 1;
    if (isPlaceholder(r) && !isLast) {
      carried = carried || r.triggerLabel;
      return;
    }
    runs.push({ n: runs.length + 1, round: r, triggerLabel: carried || r.triggerLabel });
    carried = '';
  });
  return runs;
}

function threadMessages(thread: CloudThread | null, starter: string): readonly ThreadMessage[] {
  const raw = Array.isArray(thread?.messages) ? thread!.messages : [];
  if (raw.length) return raw;
  return thread?.message
    ? [{ id: 'init', role: 'reporter', author: starter || '用户', body: thread.message, createdAt: thread.createdAt || '' }]
    : [];
}

function runDotColor(outcome: string): string {
  if (outcome === 'failed') return 'danger';
  if (outcome === 'researched') return 'success';
  if (outcome === 'running') return 'accent';
  if (outcome === 'needs_info' || outcome === 'ready_review' || outcome === 'cancelled') return 'warning';
  return 'textMuted';
}

function runSec(r: WorkOrderRound, nowMs: number): number | null {
  if (typeof r.durationSec === 'number' && r.durationSec >= 0) return r.durationSec;
  if (r.outcome === 'running' || r.outcome === 'queued') {
    const s = parseIsoMs(r.startedAt);
    if (s > 0) return Math.max(0, Math.round((nowMs - s) / 1000));
  }
  return null;
}

/** Rail + content row. The rail is a marker with a hairline running to the next item. */
function StoryRow(key: string, marker: VNode, isLast: boolean, ...content: VNodeChild[]): VNode {
  return h(
    'Row',
    { key, gap: 12, alignItems: 'stretch', fillWidth: true },
    h(
      'Column',
      { width: 20, alignItems: 'center', shrink: 0 },
      h('Box', { height: 20, alignItems: 'center', justify: 'center' }, marker),
      isLast ? null : h('Box', { width: 1, grow: 1, minHeight: 8, background: 'border/70' }),
    ),
    h('Column', { gap: 5, grow: 1, minWidth: 0, paddingBottom: isLast ? 0 : 16 }, ...content),
  );
}

function GapNote(key: string, sec: number, after: StoryItem): VNode {
  const why = after.kind === 'msg' ? '用户再次回复' : after.kind === 'note' ? '你补充了要求' : '再次派发';
  return h(
    'Row',
    { key, gap: 12, fillWidth: true },
    h('Column', { width: 20, alignItems: 'center', shrink: 0 }, h('Box', { width: 1, height: 18, background: 'border/70' })),
    h('Box', { padding: [1, 0, 0, 0], grow: 1 }, tx(`间隔 ${formatDuration(sec, true)} · ${why}`, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum' })),
  );
}

const CLAMP_LINES = 8;

function MessageBody(key: string, body: string, isReporter: boolean): VNode {
  const lineCount = body.split(/\r?\n/).length;
  const long = lineCount > CLAMP_LINES || body.length > 420;
  const open = ui.expandedMsgs.includes(key);
  return h(
    'Column',
    { gap: 4, fillWidth: true },
    tx(body, {
      fontSize: 13,
      textColor: isReporter ? 'text' : 'textMuted',
      singleLine: false,
      wrap: true,
      lineHeight: 1.55,
      ...(long && !open ? { maxLines: CLAMP_LINES } : {}),
    }),
    long
      ? h('Row', { fillWidth: true }, h(
          'ButtonBase',
          {
            key: 'msg-more-' + key,
            label: open ? '收起' : '展开全文',
            cursor: 'pointer',
            onClick: () => {
              ui.expandedMsgs = open ? ui.expandedMsgs.filter(k => k !== key) : [...ui.expandedMsgs, key];
              $metrix.invalidate();
            },
          },
          tx(open ? '收起' : `展开全文（${lineCount} 行）`, { fontSize: 12, textColor: 'accent' }),
        ), h('Spacer'))
      : null,
  );
}

function MessageItem(m: ThreadMessage, key: string, starter: string, isReq: boolean, isLast: boolean, extra: VNode | null): VNode {
  const sp = describeSpeaker(m, starter, isReq);
  const evidences = Array.isArray(m.evidences) ? m.evidences : [];
  const evNode = renderMessageEvidences(key, evidences);
  const body = cleanMessageBodyForEvidences(m.body || '', Boolean(evNode));
  return StoryRow(
    'story-' + key,
    h('Box', { width: 20, height: 20, radius: 10, background: 'surfaceHover', border: [1, 'border/60'], alignItems: 'center', justify: 'center' }, tx(Array.from(sp.name)[0] || '?', { fontSize: 10.5, fontWeight: 600, textColor: 'textMuted' })),
    isLast,
    h(
      'Row',
      { gap: 6, alignItems: 'center', fillWidth: true, minHeight: 20 },
      tx(sp.name, { fontSize: 12.5, fontWeight: 600, textColor: 'text', shrink: 0 }),
      sp.hint ? tx(sp.hint, { fontSize: 11.5, textColor: 'textMuted', shrink: 0 }) : null,
      h('Spacer'),
      tx(formatClock(m.createdAt), { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 }),
    ),
    body ? MessageBody(key, body, sp.isReporter) : null,
    evNode,
    extra,
  );
}

function NoteItem(note: OperatorNote, isLast: boolean): VNode {
  const status = note.delivery === 'live'
    ? '已发给 AI'
    : note.delivery === 'next_round'
      ? '已随返工发给 AI'
      : '待发送给 AI';
  return StoryRow(
    'story-note-' + note.id,
    h('Box', { width: 20, height: 20, radius: 10, background: 'surfaceHover', border: [1, 'border/60'], alignItems: 'center', justify: 'center' },
      tx('你', { fontSize: 10.5, fontWeight: 600, textColor: 'textMuted' })),
    isLast,
    h(
      'Row',
      { gap: 6, alignItems: 'center', fillWidth: true, minHeight: 20 },
      tx('你告诉 AI', { fontSize: 12.5, fontWeight: 600, textColor: 'text', shrink: 0 }),
      tx(status, { fontSize: 11.5, textColor: 'textMuted', shrink: 0 }),
      h('Spacer'),
      tx(formatClock(note.createdAt), { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 }),
    ),
    tx(note.body, { fontSize: 13, textColor: 'text', singleLine: false, wrap: true, lineHeight: 1.55 }),
  );
}

function RunItem(run: StoryRun, isLast: boolean, nowMs: number, showUserNote: boolean, live: VNode | null, admitted: boolean): VNode {
  const r = run.round;
  const sec = runSec(r, nowMs);
  const queued = r.outcome === 'queued';
  const running = r.outcome === 'running' || (queued && admitted);
  const trigger = run.triggerLabel === '上线后返工' ? '结单后返工'
    : run.triggerLabel === '失败重试' ? '重试' : run.triggerLabel;
  const activeLabel = running ? '执行中' : queued ? '排队中' : '';
  const headline = activeLabel
    ? `第 ${run.n} 轮 · ${activeLabel}`
    : (run.n === 1 && r.trigger === 'initial' ? `第 ${run.n} 轮` : `第 ${run.n} 轮 · ${trigger}`);
  const closed = r.outcome === 'shipped' ? describeState({ status: 'shipped', resolutionKind: r.resolutionKind }) : null;
  const meta = [
    closed ? closed.label : activeLabel ? '' : r.outcomeLabel,
    r.deliveries && r.deliveries.length > 1 ? `尝试交付 ${r.deliveries.length} 次` : '',
    shortModelName(r.model),
    typeof r.triageSec === 'number' && r.triageSec > 0 ? `分诊 ${formatDuration(r.triageSec)}` : '',
  ].filter(Boolean).join(' · ');
  const elapsed = sec === null ? '' : (running ? '已 ' : queued ? '等 ' : '') + formatDuration(sec);
  const right = [elapsed, formatCost(r.costCny)]
    .filter(Boolean)
    .join(' · ');
  const failed = r.outcome === 'failed';
  return StoryRow(
    'story-run-' + run.n,
    running ? h('Spinner', { width: 11, height: 11 }) : statusDot(closed?.dot || runDotColor(r.outcome), 8),
    isLast,
    h(
      'Row',
      { gap: 8, alignItems: 'center', fillWidth: true, minHeight: 20 },
      tx(headline, { fontSize: 12.5, fontWeight: 600, textColor: 'text', shrink: 0 }),
      h('Spacer'),
      right ? tx(right, { fontSize: 12, fontWeight: 500, textColor: 'text', fontFeatures: 'tnum', shrink: 0 }) : null,
    ),
    meta ? tx(meta, { fontSize: 11.5, textColor: 'textMuted', fontFeatures: 'tnum' }) : null,
    ...(r.deliveries ?? []).map(d => tx([
      d.label, `候选 ${shortId(d.candidateSha, 8)}`,
      d.proofCommitSha ? `验图 ${shortId(d.proofCommitSha, 8)}` : '',
    ].filter(Boolean).join(' · '), { fontSize: 11.5, textColor: 'textMuted', singleLine: false, wrap: true })),
    showUserNote && r.userNote
      ? tx(`“${r.userNote}”`, { fontSize: 12.5, textColor: 'text', singleLine: false, wrap: true, lineHeight: 1.5, maxLines: 4 })
      : null,
    r.resultNote
      ? tx(r.resultNote, { fontSize: 12.5, textColor: failed ? 'danger' : 'textMuted', singleLine: false, wrap: true, lineHeight: 1.5, maxLines: 4 })
      : null,
    r.error && r.error !== r.resultNote ? tx(r.error, { fontSize: 12, textColor: 'danger', singleLine: false, wrap: true, maxLines: 3 }) : null,
    live,
  );
}

export interface StoryOptions {
  readonly wo: WorkOrderFields;
  readonly thread: CloudThread | null;
  readonly runs: readonly StoryRun[];
  readonly isReq: boolean;
  readonly nowMs: number;
  /** Screenshot viewer, attached under the first user message. */
  readonly shots: VNode | null;
  /** Live step list, attached to the running round (or appended when no round is running). */
  readonly live: VNode | null;
  readonly composer: VNode | null;
  /** Operator notes to the AI, shown where they were added. */
  readonly notes?: readonly OperatorNote[];
}

const GAP_NOTE_MIN_SEC = 10 * 60;

export function StoryTimeline(o: StoryOptions): VNode {
  const starter = String(o.thread?.author || o.wo.author || '').trim();
  const msgs = threadMessages(o.thread, starter);
  const items: StoryItem[] = [];
  msgs.forEach((m, i) => items.push({ kind: 'msg', at: parseIsoMs(m.createdAt) || 0, order: i, msg: m }));
  o.runs.forEach((run, i) =>
    items.push({ kind: 'run', at: parseIsoMs(run.round.dispatchedAt || run.round.startedAt) || 0, order: 1000 + i, run }),
  );
  (o.notes ?? []).forEach((note, i) => items.push({ kind: 'note', at: parseIsoMs(note.createdAt) || 0, order: 2000 + i, note }));
  items.sort((a, b) => a.at - b.at || a.order - b.order);

  const hasMessages = msgs.length > 0;
  const runningIdx = items.findIndex(it => it.kind === 'run' && (it.run.round.outcome === 'running' || it.run.round.outcome === 'queued'));
  const phase = o.wo.liveProgress?.phase;
  const nodes: VNode[] = [];
  let shotsPlaced = false;
  items.forEach((it, i) => {
    const prev = items[i - 1];
    const prevEnd = prev
      ? prev.kind === 'run'
        ? parseIsoMs(prev.run.round.endedAt) || prev.at
        : prev.at
      : 0;
    if (prev && prevEnd > 0 && it.at - prevEnd >= GAP_NOTE_MIN_SEC * 1000) {
      nodes.push(GapNote('story-gap-' + i, Math.round((it.at - prevEnd) / 1000), it));
    }
    const isLast = i === items.length - 1 && !o.composer && !(o.live && runningIdx < 0);
    if (it.kind === 'note') {
      nodes.push(NoteItem(it.note, isLast));
    } else if (it.kind === 'msg') {
      const attachShots = !shotsPlaced && (it.msg.role === 'reporter' || it.msg.role === 'user' || !it.msg.role);
      if (attachShots) shotsPlaced = true;
      nodes.push(MessageItem(it.msg, String(it.msg.id || i), starter, o.isReq, isLast, attachShots ? o.shots : null));
    } else {
      const current = i === runningIdx;
      nodes.push(RunItem(it.run, isLast, o.nowMs, !hasMessages, current ? o.live : null, current && !!phase && phase !== 'queued'));
    }
  });

  return h(
    'Column',
    { key: 'detail-timeline', gap: 6, fillWidth: true },
    h('Row', { padding: [0, 4], fillWidth: true }, tx('时间线', { fontSize: 11.5, fontWeight: 600, textColor: 'textMuted' })),
    h(
      'Column',
      { gap: 0, padding: [14, 14], radius: 10, background: 'surface', border: [1, 'border/55'], fillWidth: true },
      !shotsPlaced && o.shots ? h('Box', { fillWidth: true, paddingBottom: 12 }, o.shots) : null,
      ...nodes,
      !nodes.length ? tx('还没有消息或执行记录', { fontSize: 12.5, textColor: 'textMuted' }) : null,
      o.live && runningIdx < 0 ? h('Box', { fillWidth: true, paddingTop: nodes.length ? 4 : 0, paddingLeft: 32 }, o.live) : null,
      o.composer ? h('Column', { gap: 12, fillWidth: true, paddingTop: nodes.length ? 4 : 0 }, nodes.length ? Hairline('border/50') : null, o.composer) : null,
    ),
  );
}
