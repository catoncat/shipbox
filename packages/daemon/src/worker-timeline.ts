import { existsSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import type { WorkOrderRecord, WorkOrderRun } from './types';
import { readAgyTranscript, type AgyStep } from './worker-orphaned-task';
import { resolveAgyTranscriptPath } from './worker-activity';
import { Git } from './worktree';

export type TimelineStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

export interface TimelineStepItem {
  readonly title: string;
  readonly status: TimelineStepStatus;
}

export interface TimelineMilestone {
  readonly step: number;
  readonly at: string | null;
  readonly summary: string;
  readonly tools: readonly string[];
}

export type WorkOrderActivityTimeline = Awaited<ReturnType<typeof readWorkOrderActivityTimeline>>;
export type TimelineSubagent = NonNullable<ReturnType<typeof subagent>>;

const STATUSES = new Set<TimelineStepStatus>(['pending', 'in_progress', 'done', 'skipped', 'failed']);

function plan(raw: unknown) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return; }
  }
  if (!Array.isArray(raw)) return;
  const steps: TimelineStepItem[] = [];
  for (const step of raw.slice(0, 12)) {
    const title = typeof step?.title === 'string' && step.title.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (title) steps.push({ title, status: STATUSES.has(step.status) ? step.status : 'pending' });
  }
  if (steps.length) return steps;
}

function summarizeProse(content: unknown, maxLen = 140): string {
  if (typeof content !== 'string') return '';
  const cleaned = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*`#>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
}

function toolNames(e: AgyStep) {
  return [...new Set(e.tool_calls?.map(call => call.name).filter(Boolean))];
}

function subagent(home: string, sessionId: string, now: number, run?: WorkOrderRun) {
  const file = resolveAgyTranscriptPath(home, sessionId);
  if (!file) return;
  const { steps: entries, mtimeMs } = readAgyTranscript(file, { run, maxBytes: 512 * 1024 });
  const last = entries.at(-1);
  if (!last) return;
  const startedAt = entries[0].created_at ?? null;
  const updatedAt = last.created_at ?? new Date(mtimeMs).toISOString();
  const end = Date.parse(updatedAt);
  const done = last.type === 'PLANNER_RESPONSE' && last.status === 'DONE' && !last.tool_calls?.length;
  const active = !run?.endedAt && !done && now - (run ? end : mtimeMs) <= 45_000;
  let lastAction = active ? '运行中…' : '已完成';
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const prose = summarizeProse(e.content, 90);
    if (e.type === 'PLANNER_RESPONSE' && prose) lastAction = prose;
    else if (e.tool_calls?.length) lastAction = `调用 ${toolNames(e).slice(0, 3).join(', ')}`;
    else if (prose && !prose.startsWith('Created At:')) lastAction = prose;
    else continue;
    break;
  }
  return {
    sessionId, shortId: sessionId.slice(0, 8), active, startedAt, updatedAt, lastAction,
    turns: entries.filter(e => e.type === 'PLANNER_RESPONSE').length,
    steps: run ? entries.length : Math.max(entries.length, (last.step_index ?? 0) + 1),
    durationSec: startedAt ? Math.max(0, Math.round((end - Date.parse(startedAt)) / 1000)) : null,
  };
}

async function changedFiles(cwd: string | null | undefined, exec: ExecCmdFn) {
  if (!cwd || !existsSync(cwd)) return [];
  const status = await new Git(cwd, exec).output('--no-optional-locks', 'status', '--short');
  return status ? status.split(/\r?\n/, 20).map(line => line.trim()) : [];
}

export async function readWorkOrderActivityTimeline(opts: {
  readonly workOrder: Pick<WorkOrderRecord, 'id' | 'acpSessionId' | 'accountSlot' | 'worktreePath'>;
  readonly run?: WorkOrderRun;
  readonly homeDir?: string;
  readonly execCmd?: ExecCmdFn;
  readonly maxMilestones?: number;
  readonly nowFn?: () => number;
}) {
  const { workOrder, run } = opts;
  const now = (opts.nowFn ?? Date.now)();
  const { acpSessionId, accountSlot } = run ?? workOrder;
  const id = acpSessionId?.trim() || null;
  const home = path.resolve(opts.homeDir ?? resolveHomeDir());
  const slotHome = accountSlot && accountSlot > 1 ? path.join(home, `.agy-${accountSlot}`) : home;
  const file = id && resolveAgyTranscriptPath(slotHome, id);
  const { steps: entries, children } = readAgyTranscript(file, { run });
  const milestones: TimelineMilestone[] = [];
  let steps: TimelineStepItem[] = [];
  let turns = 0;
  let totalSteps = entries.length;
  let lastTranscriptAt: string | null = null;
  for (const e of entries) {
    if (!run && e.step_index != null) totalSteps = Math.max(totalSteps, e.step_index + 1);
    lastTranscriptAt = e.created_at ?? lastTranscriptAt;
    if (e.type !== 'PLANNER_RESPONSE') continue;
    turns++;
    for (const call of e.tool_calls ?? []) {
      if (call.name === 'update_steps') steps = plan(call.args?.steps) ?? steps;
    }
    const summary = summarizeProse(e.content);
    if (summary) milestones.push({
      step: e.step_index ?? turns, at: e.created_at ?? null, summary, tools: toolNames(e).slice(0, 4),
    });
  }
  if (id) children.delete(id);
  const subagents = [...children].slice(0, 12)
    .map(child => subagent(slotHome, child, now, run))
    .filter(child => child != null);
  return {
    workOrderId: workOrder.id, acpSessionId: id, found: !!entries.length, steps, subagents,
    milestones: milestones.slice(-Math.max(1, Math.min(20, opts.maxMilestones ?? 8))),
    // Git status is a live view; a closed or queued run has no working copy of its own.
    changedFiles: run && run.status !== 'running' ? [] : await changedFiles(workOrder.worktreePath, opts.execCmd ?? defaultExecCmd),
    stats: {
      turns, totalSteps, lastTranscriptAt,
      subagentCount: subagents.length, activeSubagentCount: subagents.filter(s => s.active).length,
    },
  };
}
