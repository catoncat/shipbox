import {
  formatClock,
  formatCost,
  formatDuration,
  formatSlotHash,
  formatTimeRange,
  parseIsoMs,
  shortId,
  shortModelName,
  truncateOneLine,
} from './formatters';
import { Card, Hairline, SectionTitle, TonePill, chip, h, icon, statusDot, tx } from './primitives';
import { copyText } from './state';
import type { VNode, WorkOrderFields, WorkOrderMetrics, WorkOrderRound } from './types';

type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

function roundTone(outcome: string): Tone {
  if (outcome === 'shipped') return 'success';
  if (outcome === 'running' || outcome === 'queued') return 'accent';
  if (outcome === 'failed') return 'danger';
  if (outcome === 'cancelled' || outcome === 'needs_info' || outcome === 'ready_review') return 'warning';
  return 'neutral';
}

function triggerTone(trigger: string): Tone {
  if (trigger === 'rework') return 'warning';
  if (trigger === 'retry') return 'danger';
  if (trigger === 'followup' || trigger === 'rex') return 'accent';
  return 'neutral';
}

function liveRoundSec(r: WorkOrderRound, nowMs: number): number | null {
  if (typeof r.durationSec === 'number' && Number.isFinite(r.durationSec) && r.durationSec >= 0) return r.durationSec;
  if (r.outcome === 'running' || r.outcome === 'queued') {
    const startMs = parseIsoMs(r.startedAt);
    if (startMs > 0) return Math.max(0, Math.round((nowMs - startMs) / 1000));
  }
  return null;
}

interface BarSegment {
  readonly key: string;
  readonly sec: number;
  readonly color: string;
  readonly label: string;
  readonly tip: string;
}

/** Sleek horizontal lifecycle proportion bar separating active repair rounds from user wait gaps. */
export function LifecycleBar(
  rounds: readonly WorkOrderRound[],
  metrics: WorkOrderMetrics | null | undefined,
  wo: WorkOrderFields,
  nowMs = Date.now(),
): VNode | null {
  const segs: BarSegment[] = [];
  if (rounds.length > 0) {
    for (const r of rounds) {
      if (typeof r.waitBeforeSec === 'number' && r.waitBeforeSec >= 10) {
        const wText = formatDuration(r.waitBeforeSec, true);
        segs.push({
          key: `seg-wait-${r.round}`,
          sec: r.waitBeforeSec,
          color: 'border',
          label: `等待 ${wText}`,
          tip: `第 ${r.round - 1} 轮结束后间隔 ${formatDuration(r.waitBeforeSec)} 等待用户反馈`,
        });
      }
      const dSec = liveRoundSec(r, nowMs);
      if (dSec !== null && (dSec > 0 || rounds.length === 1)) {
        const tone = roundTone(r.outcome);
        const color = tone === 'neutral' ? 'textMuted/50' : tone;
        const dText = formatDuration(Math.max(1, dSec), true);
        const tag = rounds.length === 1 ? '处理耗时' : `#${r.round} ${r.trigger === 'rework' ? '返工' : r.trigger === 'retry' ? '重试' : '处理'}`;
        segs.push({
          key: `seg-r-${r.round}`,
          sec: Math.max(1, dSec),
          color,
          label: `${tag} ${dText}`,
          tip: `第 ${r.round} 轮（${r.triggerLabel}）· ${r.outcomeLabel} · ${formatDuration(dSec)}`,
        });
      }
    }
  } else if (metrics && typeof metrics.activeWorkSec === 'number' && metrics.activeWorkSec > 0) {
    segs.push({
      key: 'seg-active',
      sec: metrics.activeWorkSec,
      color: wo.status === 'shipped' ? 'success' : 'accent',
      label: `处理 ${formatDuration(metrics.activeWorkSec, true)}`,
      tip: `纯处理耗时 ${formatDuration(metrics.activeWorkSec)}`,
    });
    if (typeof metrics.userWaitSec === 'number' && metrics.userWaitSec >= 10) {
      segs.push({
        key: 'seg-wait',
        sec: metrics.userWaitSec,
        color: 'border',
        label: `等待 ${formatDuration(metrics.userWaitSec, true)}`,
        tip: `等待用户耗时 ${formatDuration(metrics.userWaitSec)}`,
      });
    }
  }

  if (segs.length <= 1) return null;
  const totalSec = segs.reduce((acc, s) => acc + s.sec, 0);
  if (totalSec <= 0) return null;

  // Compress extreme aspect ratios slightly (min 4% share visually) so fast rounds stay clearly visible.
  const weights = segs.map(s => Math.max(Math.round(totalSec * 0.04), s.sec));
  return h(
    'Column',
    { key: 'lifecycle-bar', gap: 6, fillWidth: true },
    h(
      'Row',
      { gap: 2, height: 6, fillWidth: true, alignItems: 'center' },
      ...segs.map((s, i) =>
        h('Box', {
          key: s.key,
          grow: weights[i]!,
          height: 6,
          radius: 3,
          background: s.color,
          tooltip: s.tip,
        }),
      ),
    ),
    h(
      'Row',
      { gap: 12, wrap: true, alignItems: 'center', fillWidth: true },
      ...segs.map(s =>
        h(
          'Row',
          { key: s.key + '-lg', gap: 5, alignItems: 'center', shrink: 0 },
          statusDot(s.color, 6),
          tx(s.label, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum' }),
        ),
      ),
    ),
  );
}

/** Compact multi-round preview rendered inside the default Overview tab when a ticket has >1 round. */
export function RoundsPreviewCard(
  rounds: readonly WorkOrderRound[],
  onOpenFull: () => void,
  nowMs = Date.now(),
): VNode | null {
  if (rounds.length <= 1) return null;
  const reworkCount = rounds.filter(r => r.trigger === 'rework').length;
  const heading = reworkCount > 0 ? `多轮返工记录（${rounds.length} 轮 · 返工 ${reworkCount} 次）` : `处理历程（共 ${rounds.length} 轮）`;
  return Card(
    { key: 'rounds-preview', gap: 8, padding: [12, 14] },
    SectionTitle(
      heading,
      h(
        'ButtonBase',
        {
          key: 'btn-open-rounds',
          label: '查看完整返工历程',
          padding: [2, 6],
          radius: 5,
          cursor: 'pointer',
          hover: { background: 'surfaceHover' },
          onClick: onOpenFull,
        },
        tx('完整历程 →', { fontSize: 11.5, fontWeight: 500, textColor: 'accent' }),
      ),
    ),
    ...rounds.map((r, idx) => {
      const tone = roundTone(r.outcome);
      const dur = formatDuration(liveRoundSec(r, nowMs));
      const preview = r.userNote
        ? truncateOneLine(r.userNote, 68)
        : r.resultNote
          ? truncateOneLine(r.resultNote, 68)
          : formatClock(r.startedAt);
      return h(
        'Column',
        { key: `rp-${r.round}`, gap: 4, fillWidth: true },
        r.waitBeforeSec && r.waitBeforeSec >= 60
          ? h(
              'Row',
              { gap: 6, padding: [1, 0, 1, 8], alignItems: 'center' },
              h('Box', { width: 1, height: 10, background: 'border' }),
              tx(`间隔 ${formatDuration(r.waitBeforeSec, true)}${r.trigger === 'rework' ? ' 后用户提出返工' : r.trigger === 'followup' ? ' 后用户回复' : ''}`, {
                fontSize: 10.5,
                textColor: 'textMuted',
                fontFeatures: 'tnum',
              }),
            )
          : null,
        h(
          'Row',
          { gap: 8, padding: [6, 9], radius: 8, background: 'surfaceHover/70', alignItems: 'center', fillWidth: true },
          h(
            'Box',
            { width: 20, height: 20, radius: 10, background: tone === 'neutral' ? 'surfacePressed' : `${tone}/18`, alignItems: 'center', justify: 'center', shrink: 0 },
            tx(String(r.round), { fontSize: 10.5, fontWeight: 650, textColor: tone === 'neutral' ? 'textMuted' : tone, fontFeatures: 'tnum' }),
          ),
          tx(r.triggerLabel, { fontSize: 11.5, fontWeight: 600, textColor: 'text', shrink: 0 }),
          tx(preview, { fontSize: 11.5, textColor: 'textMuted', grow: 1, maxLines: 1 }),
          dur ? tx(dur, { fontSize: 11, fontWeight: 500, textColor: 'text', fontFeatures: 'tnum', shrink: 0 }) : null,
          TonePill(r.outcomeLabel, tone, { fontSize: 10.5 }),
        ),
        idx < rounds.length - 1 && !(rounds[idx + 1]?.waitBeforeSec && rounds[idx + 1]!.waitBeforeSec! >= 60)
          ? h('Box', { paddingLeft: 18 }, h('Box', { width: 1, height: 6, background: 'border/70' }))
          : null,
      );
    }),
  );
}

/** Full round-by-round rework ledger shown inside the dedicated "返工历程" tab. */
export function RoundsTimelineView(
  wo: WorkOrderFields,
  rounds: readonly WorkOrderRound[],
  defaultAuthor: string | null | undefined,
  nowMs = Date.now(),
): VNode {
  if (!rounds.length) {
    return Card(
      { key: 'rounds-empty', padding: 18, alignItems: 'center', gap: 6 },
      icon('repeat', 18, 'textMuted'),
      tx('暂无分段轮次记录', { fontSize: 13, fontWeight: 600 }),
      tx('该工单尚未产生多轮执行事件，新派发与返工会自动按轮次归档。', { fontSize: 12, textColor: 'textMuted', singleLine: false, wrap: true, textAlign: 'center' }),
    );
  }
  const authorLabel = defaultAuthor || wo.author || '用户';
  return h(
    'Column',
    { key: 'rounds-ledger', gap: 0, fillWidth: true },
    ...rounds.map((r, idx) => {
      const tone = roundTone(r.outcome);
      const tTone = triggerTone(r.trigger);
      const dur = formatDuration(liveRoundSec(r, nowMs));
      const costText = formatCost(r.costCny);
      const timeRange = formatTimeRange(r.startedAt, r.endedAt);
      const triageHint = typeof r.triageSec === 'number' && r.triageSec > 0 ? `分诊 ${formatDuration(r.triageSec, true)}` : '';
      const metaBits = [shortModelName(r.model), formatSlotHash(r.accountSlot), triageHint].filter(Boolean).join(' · ');
      const waitLine = idx > 0 && r.waitBeforeSec && r.waitBeforeSec >= 10
        ? h(
            'Row',
            { key: `rl-gap-${r.round}`, gap: 10, padding: [6, 0, 6, 10], alignItems: 'center', fillWidth: true },
            h('Box', { width: 2, height: 22, radius: 1, background: 'border', shrink: 0 }),
            h(
              'Row',
              { gap: 5, padding: [3, 9], radius: 99, background: 'surfaceHover', alignItems: 'center' },
              icon('clock', 11, 'textMuted'),
              tx(
                `间隔 ${formatDuration(r.waitBeforeSec)} · ${
                  r.trigger === 'rework'
                    ? '用户上线验收后提出返工'
                    : r.trigger === 'followup'
                      ? '用户补充信息后继续'
                      : r.trigger === 'retry'
                        ? '失败后重新尝试'
                        : '进入下一轮处理'
                }`,
                { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum' },
              ),
            ),
          )
        : idx > 0
          ? h('Box', { key: `rl-sp-${r.round}`, padding: [2, 0, 2, 10] }, h('Box', { width: 2, height: 12, radius: 1, background: 'border/70' }))
          : null;

      return h(
        'Column',
        { key: `rl-wrap-${r.round}`, fillWidth: true, gap: 0 },
        waitLine,
        Card(
          { key: `rl-card-${r.round}`, gap: 10, padding: [13, 15], radius: 11 },
          h(
            'Row',
            { gap: 8, alignItems: 'center', fillWidth: true },
            h(
              'Box',
              {
                width: 24,
                height: 24,
                radius: 12,
                background: tone === 'neutral' ? 'surfaceHover' : `${tone}/16`,
                border: [1, tone === 'neutral' ? 'border' : `${tone}/45`],
                alignItems: 'center',
                justify: 'center',
                shrink: 0,
              },
              tx(String(r.round), { fontSize: 11.5, fontWeight: 700, textColor: tone === 'neutral' ? 'textMuted' : tone, fontFeatures: 'tnum' }),
            ),
            tx(`第 ${r.round} 轮`, { fontSize: 13, fontWeight: 650, textColor: 'text', shrink: 0 }),
            TonePill(r.triggerLabel, tTone, { fontSize: 10.5 }),
            TonePill(r.outcomeLabel, tone, { dot: true, fontSize: 10.5 }),
            h('Spacer'),
            costText ? tx(costText, { fontSize: 11.5, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 }) : null,
            dur
              ? tx(r.endedAt ? `用时 ${dur}` : `已 ${dur}`, {
                  fontSize: 12,
                  fontWeight: 600,
                  textColor: r.outcome === 'running' ? 'accent' : 'text',
                  fontFeatures: 'tnum',
                  shrink: 0,
                })
              : null,
          ),
          h(
            'Row',
            { gap: 8, alignItems: 'center', fillWidth: true },
            tx(timeRange, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum' }),
            metaBits ? tx('·  ' + metaBits, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum', grow: 1 }) : h('Spacer'),
            r.acpSessionId
              ? h(
                  'ButtonBase',
                  {
                    key: `rl-copy-${r.round}`,
                    label: '复制会话 ID',
                    tooltip: `点击复制 ACP 会话：${r.acpSessionId}`,
                    radius: 5,
                    cursor: 'pointer',
                    onClick: () => copyText(r.acpSessionId, '已复制 ACP Session ID'),
                  },
                  chip(shortId(r.acpSessionId, 8)),
                )
              : null,
          ),
          r.userNote
            ? h(
                'Row',
                { gap: 9, padding: [8, 10], radius: 8, background: 'background', border: [1, 'border/50'], alignItems: 'stretch', fillWidth: true },
                h('Box', { width: 2.5, fillHeight: true, minHeight: 18, radius: 1.5, background: 'accent/70', shrink: 0 }),
                h(
                  'Column',
                  { gap: 2, grow: 1, minWidth: 0 },
                  tx(`${authorLabel}：`, { fontSize: 10.5, fontWeight: 600, textColor: 'textMuted' }),
                  tx(r.userNote, { fontSize: 12, textColor: 'text', singleLine: false, wrap: true, lineHeight: 1.48 }),
                ),
              )
            : null,
          r.resultNote
            ? h(
                'Column',
                { gap: 3, fillWidth: true },
                tx(r.outcome === 'failed' ? '失败原因' : r.outcome === 'needs_info' ? '向用户追问' : '本轮交付结论', {
                  fontSize: 10.5,
                  fontWeight: 600,
                  textColor: r.outcome === 'failed' ? 'danger' : 'textMuted',
                }),
                tx(r.resultNote, {
                  fontSize: 12.5,
                  textColor: r.outcome === 'failed' ? 'danger' : 'text',
                  singleLine: false,
                  wrap: true,
                  lineHeight: 1.5,
                }),
              )
            : r.outcome === 'running' || r.outcome === 'queued'
              ? tx(r.outcome === 'queued' ? '正在排队等待可用执行槽位…' : 'AI 工程师正在本轮修复与验证中…', {
                  fontSize: 12,
                  textColor: 'textMuted',
                })
              : null,
          r.error && r.error !== r.resultNote
            ? h(
                'Column',
                { gap: 4, fillWidth: true },
                Hairline('border/40'),
                tx(r.error, { fontSize: 11.5, textColor: 'danger', singleLine: false, wrap: true, lineHeight: 1.4 }),
              )
            : null,
        ),
      );
    }),
  );
}
