import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import type { WorkOrderRecord } from './types';
import { resolveAgyTranscriptPath } from './worker-activity';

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

export interface TimelineSubagent {
  readonly sessionId: string;
  readonly shortId: string;
  readonly steps: number;
  readonly turns: number;
  readonly active: boolean;
  readonly durationSec: number | null;
  readonly startedAt: string | null;
  readonly updatedAt: string | null;
  readonly lastAction: string;
}

export interface WorkOrderActivityTimeline {
  readonly workOrderId: string;
  readonly acpSessionId: string | null;
  readonly found: boolean;
  readonly steps: readonly TimelineStepItem[];
  readonly milestones: readonly TimelineMilestone[];
  readonly subagents: readonly TimelineSubagent[];
  readonly changedFiles: readonly string[];
  readonly stats: {
    readonly turns: number;
    readonly totalSteps: number;
    readonly subagentCount: number;
    readonly activeSubagentCount: number;
    readonly lastTranscriptAt: string | null;
  };
}

interface RawTranscriptLine {
  readonly step_index?: unknown;
  readonly type?: unknown;
  readonly status?: unknown;
  readonly created_at?: unknown;
  readonly content?: unknown;
  readonly tool_calls?: unknown;
}

const MAX_READ_TAIL_BYTES = 2 * 1024 * 1024;
const SUBAGENT_ACTIVE_WINDOW_MS = 45_000;
const MAX_SUBAGENTS = 12;
const MAX_CHANGED_FILES = 20;
const BRAIN_REF_RE = /\.gemini\/antigravity-cli\/brain\/([a-zA-Z0-9_-]{8,120})\/\.system_generated\/(?:logs\/transcript|tasks\/)/g;
const VALID_STEP_STATUSES = new Set<TimelineStepStatus>(['pending', 'in_progress', 'done', 'skipped', 'failed']);

function readTailText(filePath: string, maxBytes = MAX_READ_TAIL_BYTES): string {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0) return '';
    const size = Math.min(st.size, maxBytes);
    const offset = Math.max(0, st.size - size);
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(size);
    const n = readSync(fd, buf, 0, size, offset);
    const text = buf.subarray(0, n).toString('utf8');
    if (offset > 0) {
      const nl = text.indexOf('\n');
      return nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text;
  } catch {
    return '';
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch {} }
  }
}

function locateSessionTranscript(
  homeDir: string,
  accountSlot: number | null | undefined,
  sessionId: string,
): { readonly slotHome: string; readonly transcriptPath: string } | null {
  const candidates: string[] = [];
  if (typeof accountSlot === 'number' && Number.isInteger(accountSlot)) {
    candidates.push(accountSlot > 1 ? path.join(homeDir, `.agy-${accountSlot}`) : homeDir);
  }
  candidates.push(homeDir);
  try {
    for (const ent of readdirSync(homeDir, { withFileTypes: true })) {
      if (ent.isDirectory() && /^\.agy-\d+$/.test(ent.name)) {
        const full = path.join(homeDir, ent.name);
        if (!candidates.includes(full)) candidates.push(full);
      }
    }
  } catch {}

  for (const slotHome of candidates) {
    const tp = resolveAgyTranscriptPath(slotHome, sessionId);
    if (tp && existsSync(tp)) return { slotHome, transcriptPath: tp };
  }
  return null;
}

function parseJsonLines(text: string): RawTranscriptLine[] {
  const out: RawTranscriptLine[] = [];
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try { out.push(JSON.parse(trimmed) as RawTranscriptLine); } catch {}
  }
  return out;
}

function parseUpdateStepsArg(rawArgs: unknown): TimelineStepItem[] | null {
  if (!rawArgs || typeof rawArgs !== 'object') return null;
  let stepsRaw = (rawArgs as Record<string, unknown>).steps;
  if (typeof stepsRaw === 'string') {
    try { stepsRaw = JSON.parse(stepsRaw); } catch { return null; }
  }
  if (!Array.isArray(stepsRaw) || stepsRaw.length === 0) return null;
  const items: TimelineStepItem[] = [];
  for (const s of stepsRaw.slice(0, 12)) {
    if (!s || typeof s !== 'object') continue;
    const o = s as Record<string, unknown>;
    const title = typeof o.title === 'string' ? o.title.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    const status = typeof o.status === 'string' && VALID_STEP_STATUSES.has(o.status as TimelineStepStatus)
      ? (o.status as TimelineStepStatus)
      : 'pending';
    if (title) items.push({ title, status });
  }
  return items.length > 0 ? items : null;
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

function extractToolNames(toolCalls: unknown): string[] {
  if (!Array.isArray(toolCalls)) return [];
  const names: string[] = [];
  for (const tc of toolCalls) {
    if (tc && typeof tc === 'object' && typeof (tc as { name?: unknown }).name === 'string') {
      const name = (tc as { name: string }).name.trim();
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names;
}

function extractChildIds(rawText: string, rootId: string): string[] {
  const normalized = rawText.includes('\\/') ? rawText.replaceAll('\\/', '/') : rawText;
  const found = new Set<string>();
  BRAIN_REF_RE.lastIndex = 0;
  for (let m = BRAIN_REF_RE.exec(normalized); m !== null; m = BRAIN_REF_RE.exec(normalized)) {
    const id = m[1];
    if (id && id !== rootId && found.size < MAX_SUBAGENTS) found.add(id);
  }
  return [...found];
}

function summarizeSubagent(slotHome: string, childId: string, nowMs: number): TimelineSubagent | null {
  const tp = resolveAgyTranscriptPath(slotHome, childId);
  if (!tp || !existsSync(tp)) return null;
  let mtimeMs = 0;
  try { mtimeMs = statSync(tp).mtimeMs; } catch { return null; }
  const text = readTailText(tp, 512 * 1024);
  if (!text) return null;
  const entries = parseJsonLines(text);
  if (entries.length === 0) return null;
  const firstAt = typeof entries[0]?.created_at === 'string' ? entries[0].created_at : null;
  const last = entries[entries.length - 1]!;
  const lastAt = typeof last.created_at === 'string' ? last.created_at : (mtimeMs > 0 ? new Date(mtimeMs).toISOString() : null);
  const startMs = firstAt ? Date.parse(firstAt) : NaN;
  const endMs = lastAt ? Date.parse(lastAt) : mtimeMs;
  const durationSec = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, Math.round((endMs - startMs) / 1000)) : null;
  let turns = 0;
  let lastAction = '';
  for (const e of entries) {
    if (e.type === 'PLANNER_RESPONSE') turns += 1;
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    const tools = extractToolNames(e.tool_calls);
    const prose = summarizeProse(e.content, 90);
    if (e.type === 'PLANNER_RESPONSE' && prose) { lastAction = prose; break; }
    if (tools.length > 0) { lastAction = `调用 ${tools.slice(0, 3).join(', ')}`; break; }
    if (prose && !prose.startsWith('Created At:')) { lastAction = prose; break; }
  }
  const lastIsFinalReply = last.type === 'PLANNER_RESPONSE' && extractToolNames(last.tool_calls).length === 0 && last.status === 'DONE';
  const active = !lastIsFinalReply && nowMs - mtimeMs <= SUBAGENT_ACTIVE_WINDOW_MS;
  const lastStepIdx = typeof last.step_index === 'number' && Number.isFinite(last.step_index) ? last.step_index + 1 : entries.length;
  return {
    sessionId: childId,
    shortId: childId.slice(0, 8),
    steps: Math.max(entries.length, lastStepIdx),
    turns,
    active,
    durationSec,
    startedAt: firstAt,
    updatedAt: lastAt,
    lastAction: lastAction || (active ? '运行中…' : '已完成'),
  };
}

export async function readWorkOrderActivityTimeline(opts: {
  readonly workOrder: Pick<WorkOrderRecord, 'id' | 'acpSessionId' | 'accountSlot' | 'worktreePath'>;
  readonly homeDir?: string;
  readonly execCmd?: ExecCmdFn;
  readonly maxMilestones?: number;
  readonly nowFn?: () => number;
}): Promise<WorkOrderActivityTimeline> {
  const { workOrder } = opts;
  const homeDir = path.resolve(opts.homeDir ?? resolveHomeDir());
  const nowMs = (opts.nowFn ?? Date.now)();
  const maxMilestones = Math.max(1, Math.min(20, opts.maxMilestones ?? 8));
  const execCmd = opts.execCmd ?? defaultExecCmd;

  const changedFiles: string[] = [];
  const wt = workOrder.worktreePath?.trim();
  if (wt && existsSync(wt)) {
    const st = await execCmd('git', ['status', '--short'], { cwd: wt })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (st.exitCode === 0 && st.stdout.trim()) {
      for (const line of st.stdout.split(/\r?\n/).filter(Boolean).slice(0, MAX_CHANGED_FILES)) {
        changedFiles.push(line.trim());
      }
    }
  }

  const sid = workOrder.acpSessionId?.trim() || null;
  if (!sid) {
    return {
      workOrderId: workOrder.id, acpSessionId: null, found: false,
      steps: [], milestones: [], subagents: [], changedFiles,
      stats: { turns: 0, totalSteps: 0, subagentCount: 0, activeSubagentCount: 0, lastTranscriptAt: null },
    };
  }

  const located = locateSessionTranscript(homeDir, workOrder.accountSlot, sid);
  if (!located) {
    return {
      workOrderId: workOrder.id, acpSessionId: sid, found: false,
      steps: [], milestones: [], subagents: [], changedFiles,
      stats: { turns: 0, totalSteps: 0, subagentCount: 0, activeSubagentCount: 0, lastTranscriptAt: null },
    };
  }

  const rawText = readTailText(located.transcriptPath);
  const entries = parseJsonLines(rawText);
  let latestSteps: TimelineStepItem[] = [];
  const milestones: TimelineMilestone[] = [];
  let turns = 0;
  let totalSteps = entries.length;
  let lastTranscriptAt: string | null = null;

  for (const e of entries) {
    if (typeof e.step_index === 'number' && Number.isFinite(e.step_index)) {
      totalSteps = Math.max(totalSteps, e.step_index + 1);
    }
    if (typeof e.created_at === 'string' && e.created_at) lastTranscriptAt = e.created_at;
    if (e.type !== 'PLANNER_RESPONSE') continue;
    turns += 1;
    if (Array.isArray(e.tool_calls)) {
      for (const tc of e.tool_calls) {
        if (tc && typeof tc === 'object' && (tc as { name?: unknown }).name === 'update_steps') {
          const parsed = parseUpdateStepsArg((tc as { args?: unknown }).args);
          if (parsed) latestSteps = parsed;
        }
      }
    }
    const summary = summarizeProse(e.content, 140);
    if (summary) {
      milestones.push({
        step: typeof e.step_index === 'number' ? e.step_index : turns,
        at: typeof e.created_at === 'string' ? e.created_at : null,
        summary,
        tools: extractToolNames(e.tool_calls).slice(0, 4),
      });
    }
  }

  const childIds = extractChildIds(rawText, sid);
  const subagents = childIds
    .map(cid => summarizeSubagent(located.slotHome, cid, nowMs))
    .filter((s): s is TimelineSubagent => s !== null);
  const activeSubagentCount = subagents.filter(s => s.active).length;

  return {
    workOrderId: workOrder.id,
    acpSessionId: sid,
    found: true,
    steps: latestSteps,
    milestones: milestones.slice(-maxMilestones),
    subagents,
    changedFiles,
    stats: {
      turns,
      totalSteps,
      subagentCount: subagents.length,
      activeSubagentCount,
      lastTranscriptAt,
    },
  };
}
