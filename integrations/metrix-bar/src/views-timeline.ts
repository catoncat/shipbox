import { formatClock, formatDuration } from './formatters';
import { Card, chip, h, statusDot, tx } from './primitives';
import { ui } from './state';
import type { VNode, WorkOrderActivityTimeline, WorkOrderFields } from './types';

function stepMarker(status: string): { readonly glyph: string; readonly color: string } {
  if (status === 'done') return { glyph: '✓', color: 'success' };
  if (status === 'in_progress') return { glyph: '●', color: 'accent' };
  if (status === 'failed') return { glyph: '✗', color: 'danger' };
  if (status === 'skipped') return { glyph: '−', color: 'textMuted' };
  return { glyph: '○', color: 'textMuted' };
}

export function ActivityTimelineCard(
  wo: WorkOrderFields,
  activity: WorkOrderActivityTimeline | null | undefined,
  opts: { readonly alwaysExpanded?: boolean } = {},
): VNode | null {
  if (!activity) return null;
  const steps = Array.isArray(activity.steps) ? activity.steps : [];
  const milestones = Array.isArray(activity.milestones) ? activity.milestones : [];
  const subagents = Array.isArray(activity.subagents) ? activity.subagents : [];
  const changedFiles = Array.isArray(activity.changedFiles) ? activity.changedFiles : [];
  if (!activity.found && changedFiles.length === 0) return null;
  if (!steps.length && !milestones.length && !subagents.length && !changedFiles.length) return null;

  const isRunning = wo.status === 'in_progress' || wo.status === 'verifying' || Boolean(wo.liveProgress && wo.liveProgress.phase !== 'queued');
  const stats = activity.stats || {};
  const metaParts = [
    stats.turns ? `${stats.turns} 轮` : '',
    subagents.length ? `${subagents.length} 子代理${stats.activeSubagentCount ? ` (${stats.activeSubagentCount} 活跃)` : ''}` : '',
    changedFiles.length ? `${changedFiles.length} 文件改动` : '',
  ].filter(Boolean);
  const summaryText = metaParts.join(' · ');

  const shownMilestones = opts.alwaysExpanded ? milestones.slice(-12) : isRunning ? milestones.slice(-4) : milestones.slice(-8);
  const bodyNodes: Array<VNode | null> = [
    steps.length
      ? h(
          'Column',
          { key: 'tl-steps', gap: 4, fillWidth: true },
          tx('执行步骤', { fontSize: 11, fontWeight: 600, textColor: 'textMuted' }),
          ...steps.map((st, idx) => {
            const mk = stepMarker(st.status);
            return h(
              'Row',
              { key: `tl-st-${idx}`, gap: 7, alignItems: 'center', fillWidth: true },
              tx(mk.glyph, { fontSize: 11, fontWeight: 600, textColor: mk.color, width: 12, textAlign: 'center', shrink: 0 }),
              tx(st.title, {
                fontSize: 12,
                textColor: st.status === 'in_progress' ? 'text' : st.status === 'done' ? 'textMuted' : 'textMuted',
                fontWeight: st.status === 'in_progress' ? 500 : 400,
                grow: 1,
                maxLines: 1,
              }),
            );
          }),
        )
      : null,
    subagents.length
      ? h(
          'Column',
          { key: 'tl-subs', gap: 4, fillWidth: true },
          tx('子代理实况', { fontSize: 11, fontWeight: 600, textColor: 'textMuted' }),
          ...subagents.map(sub =>
            h(
              'Row',
              {
                key: `tl-sub-${sub.sessionId}`,
                gap: 6,
                padding: [5, 8],
                radius: 7,
                background: 'background',
                border: [1, 'border/45'],
                alignItems: 'center',
                fillWidth: true,
              },
              statusDot(sub.active ? 'accent' : 'success', 5.5),
              tx(sub.shortId, { fontSize: 11, fontWeight: 600, textColor: 'text', fontFeatures: 'tnum', shrink: 0 }),
              tx(
                [`${sub.steps} 步`, formatDuration(sub.durationSec, true), sub.active ? '运行中' : '已完成'].filter(Boolean).join(' · '),
                { fontSize: 10.5, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 },
              ),
              sub.lastAction ? tx('· ' + sub.lastAction, { fontSize: 11, textColor: 'textMuted', grow: 1, maxLines: 1 }) : null,
            ),
          ),
        )
      : null,
    shownMilestones.length
      ? h(
          'Column',
          { key: 'tl-ms', gap: 5, fillWidth: true },
          tx('阶段播报', { fontSize: 11, fontWeight: 600, textColor: 'textMuted' }),
          ...shownMilestones.map((m, idx) =>
            h(
              'Row',
              { key: `tl-m-${m.step}-${idx}`, gap: 8, alignItems: 'start', fillWidth: true },
              tx(m.at ? formatClock(m.at) : `#${m.step}`, { fontSize: 10.5, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 }),
              tx(m.summary, { fontSize: 11.5, textColor: 'text', grow: 1, singleLine: false, wrap: true, lineHeight: 1.45 }),
            ),
          ),
        )
      : null,
    changedFiles.length
      ? h(
          'Column',
          { key: 'tl-files', gap: 5, fillWidth: true },
          tx('工作区改动文件', { fontSize: 11, fontWeight: 600, textColor: 'textMuted' }),
          h('Row', { gap: 4, wrap: true, fillWidth: true }, ...changedFiles.slice(0, 14).map((f, i) => chip(f, { key: `tl-f-${i}` }))),
        )
      : null,
  ];

  if (isRunning || opts.alwaysExpanded) {
    return Card(
      { key: isRunning ? 'activity-timeline-live' : 'activity-timeline-full', gap: 10, padding: [12, 14] },
      h(
        'Row',
        { gap: 7, alignItems: 'center', fillWidth: true },
        statusDot(isRunning ? 'accent' : 'textMuted', 6),
        tx(isRunning ? '实时执行步骤' : '执行时间线', { fontSize: 12, fontWeight: 600, textColor: 'text' }),
        h('Spacer'),
        summaryText ? tx(summaryText, { fontSize: 11, textColor: 'textMuted', fontFeatures: 'tnum', shrink: 0 }) : null,
      ),
      ...bodyNodes,
    );
  }

  const woKey = String(wo.id || wo.workOrderId || 'wo');
  return h(
    'Collapsible',
    {
      key: 'activity-timeline-' + woKey,
      open: ui.timelineOpen,
      fillWidth: true,
      label: summaryText ? `执行时间线 (${summaryText})` : '执行时间线',
      onChange: (open: unknown) => {
        ui.timelineOpen = Boolean(open);
        $metrix.invalidate();
      },
    },
    h('Column', { gap: 10, padding: [12, 14], radius: 10, background: 'surface', border: [1, 'border/60'], fillWidth: true }, ...bodyNodes),
  );
}
