import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { legacyWorkerResult } from './worker-directives';
import { parseReviewDecision, parseWorkerProtocol } from './worker-protocol';
import type { WorkOrderRun } from './types';

const MAX_TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const SESSION_REF_RE = /\.gemini\/antigravity-cli\/brain\/([a-zA-Z0-9_-]{4,120})\/\.system_generated\/(?:logs\/transcript|tasks\/)/g;
const TASK_ID_STARTED_RE = /Tool is running as a background task with task id:\s*([^\s]+)/i;
const SYS_MSG_SENDER_RE = /\bsender=([^\s\]]+)/;
const TASK_STATUS_BLOCK_RE = /(?:^|\n)Task:\s*([^\s]+)\r?\nStatus:\s*([A-Z_]+)/i;

const EMPTY_TAIL = { text: '', truncated: false, mtimeMs: 0 };

function readTailWithMeta(file: string | null, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES) {
  if (!file) return EMPTY_TAIL;
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const { size, mtimeMs } = fstatSync(fd);
    const buffer = Buffer.allocUnsafe(Math.min(size, maxBytes));
    const offset = size - buffer.length;
    const end = readSync(fd, buffer, 0, buffer.length, offset);
    return { text: buffer.toString('utf8', 0, end), truncated: offset > 0, mtimeMs };
  } catch {
    return EMPTY_TAIL;
  } finally {
    if (fd != null) closeSync(fd);
  }
}

export interface AgyStep {
  type?: string;
  status?: string;
  step_index?: number;
  created_at?: string;
  content?: string;
  truncated_fields?: unknown;
  tool_calls?: { name: string; args?: Record<string, unknown> }[];
}

// A reused transcript can contain several runs. Select the window before following
// links or interpreting task state. AGY's live prompt clock has whole seconds.
export function readAgyTranscript(file: string | null, opts: {
  run?: WorkOrderRun;
  promptStartedAtMs?: number;
  maxBytes?: number;
}) {
  const { run, promptStartedAtMs } = opts;
  const steps: AgyStep[] = [];
  const children = new Set<string>();
  const earlierTasks = new Set<string>();
  const start = run ? Date.parse(run.startedAt) : Math.floor((promptStartedAtMs ?? 0) / 1000) * 1000;
  const end = run?.endedAt ? Date.parse(run.endedAt) : Infinity;
  const { text, truncated, mtimeMs } = readTailWithMeta(file, opts.maxBytes);
  const lines = text.split('\n');
  for (let i = truncated ? 1 : 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    let step: AgyStep;
    try { step = JSON.parse(line); } catch { continue; } // A writer may still be appending.
    if (!step || typeof step !== 'object') continue;
    if (run || (promptStartedAtMs != null && step.created_at)) {
      const at = Date.parse(step.created_at ?? '');
      if (!(at >= start && at <= end)) {
        const task = startedTask(step);
        if (task) earlierTasks.add(task.split('/').at(-1)!);
        continue;
      }
    }
    if (!Array.isArray(step.tool_calls)) step.tool_calls = [];
    steps.push(step);
    if (line.includes('antigravity-cli')) {
      for (const match of line.replaceAll('\\/', '/').matchAll(SESSION_REF_RE)) children.add(match[1]);
    }
  }
  return { steps, children, earlierTasks, mtimeMs };
}

export function hasTerminalWorkerDirective(text: string): boolean {
  const protocol = parseWorkerProtocol(text);
  if (protocol.kind !== 'absent') return protocol.kind === 'valid';
  if (parseReviewDecision(text)) return true;
  const { question, summary, defer, noCode } = legacyWorkerResult(text);
  return Boolean(question || summary.length >= 2 || defer || noCode);
}

function toolArg(value: unknown) {
  return typeof value === 'string' ? value.trim().replace(/^"|"$/g, '') : '';
}

function startedTask(step: AgyStep) {
  return step.status === 'RUNNING' && TASK_ID_STARTED_RE.exec(step.content ?? '')?.[1];
}

function openTasks(steps: readonly AgyStep[]) {
  const tasks = new Set<string>();
  for (const step of steps) {
    const content = step.content ?? '';
    const started = startedTask(step);
    if (started) tasks.add(started);
    const sender = step.type === 'SYSTEM_MESSAGE' && SYS_MSG_SENDER_RE.exec(content)?.[1];
    if (sender) tasks.delete(sender);
    const status = TASK_STATUS_BLOCK_RE.exec(content);
    if (status && status[2].toUpperCase() !== 'RUNNING') tasks.delete(status[1]);
    for (const { name, args } of step.tool_calls ?? []) {
      if (name === 'manage_task' && args && toolArg(args.Action ?? args.action).toLowerCase() === 'kill') {
        tasks.delete(toolArg(args.TaskId ?? args.taskId));
      }
    }
  }
  return [...tasks];
}

export function inspectAgyOrphanedTaskCompletion(
  { steps, mtimeMs }: ReturnType<typeof readAgyTranscript>, fullTranscriptPath: string, promptStartedAtMs: number,
) {
  if (mtimeMs < promptStartedAtMs) return;
  const last = steps.at(-1);
  if (last?.type !== 'PLANNER_RESPONSE' || last.status !== 'DONE' || last.tool_calls?.length) return;
  if (!last.created_at || !Number.isFinite(Date.parse(last.created_at))) return;
  const unclosedTaskIds = openTasks(steps);
  if (!unclosedTaskIds.length) return;

  let text = last.content ?? '';
  if (last.truncated_fields !== undefined || !hasTerminalWorkerDirective(text)) {
    const full = readAgyTranscript(fullTranscriptPath, { promptStartedAtMs, maxBytes: 512 * 1024 }).steps.at(-1);
    if (full?.type === 'PLANNER_RESPONSE' && (last.step_index == null || full.step_index === last.step_index)
      && full.content && full.content.length >= text.length) text = full.content;
  }
  if (hasTerminalWorkerDirective(text)) return { text, unclosedTaskIds };
}
