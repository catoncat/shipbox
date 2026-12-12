import { closeSync, openSync, readSync, statSync } from 'node:fs';

export interface AcpOrphanedTaskCompletion {
  readonly text: string;
  readonly completedAtMs: number;
  readonly unclosedTaskIds: readonly string[];
}

export const MAX_TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const PLACEHOLDER_DIRECTIVE_VALUE_RE = /^(?:<.+>|none|null|n\/a|无|tbd|todo)$/i;
const TASK_ID_STARTED_RE = /Tool is running as a background task with task id:\s*([^\s]+)/i;
const SYS_MSG_SENDER_RE = /\bsender=([^\s\]]+)/;
const TASK_STATUS_BLOCK_RE = /(?:^|\n)Task:\s*([^\s]+)\r?\nStatus:\s*([A-Z_]+)/i;

export function readTailWithMeta(filePath: string, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES): { readonly text: string; readonly truncated: boolean } {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0) return { text: '', truncated: false };
    const size = Math.min(st.size, maxBytes);
    const offset = Math.max(0, st.size - size);
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(size);
    const bytesRead = readSync(fd, buf, 0, size, offset);
    return { text: buf.subarray(0, bytesRead).toString('utf8'), truncated: offset > 0 };
  } catch {
    return { text: '', truncated: false };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function hasTerminalWorkerDirective(text: string): boolean {
  if (!text) return false;
  let inFence = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('```')) { inFence = !inFence; continue; }
    if (inFence || !line) continue;
    const summaryOrQuestion = /^(?:[-*]\s*)?\**(?:USER_SUMMARY|QUESTION)\**\s*[:：]\s*\**\s*(.+)$/i.exec(line);
    if (summaryOrQuestion?.[1]) {
      const value = summaryOrQuestion[1].replace(/\*+$/, '').trim();
      if (value.length >= 2 && !PLACEHOLDER_DIRECTIVE_VALUE_RE.test(value)) return true;
      continue;
    }
    if (/^(?:[-*]\s*)?\**(?:DEFER_TO_REQUIREMENT|NO_CODE_CHANGE)\**\s*[:：]\s*\**\s*(?:true|yes|1)\s*\**$/i.test(line)) {
      return true;
    }
    if (/^(?:[-*]\s*)?\**RESOLUTION\**\s*[:：]\s*\**\s*no_code_change\s*\**$/i.test(line)) {
      return true;
    }
    if (/^(?:[-*]\s*)?\**RISK_REVIEW_VERDICT\**\s*[:：]\s*\**\s*(?:PASS|BLOCK)\b/i.test(line)) {
      return true;
    }
  }
  return false;
}

function unwrapToolArg(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'string') return parsed.trim();
    } catch {}
  }
  return trimmed;
}

function parseJsonLinesFromTail(rawTail: string, startedMidFile: boolean): Record<string, unknown>[] {
  if (!rawTail) return [];
  const text = startedMidFile ? rawTail.slice(Math.max(0, rawTail.indexOf('\n') + 1)) : rawTail;
  const out: Record<string, unknown>[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.push(parsed as Record<string, unknown>);
    } catch {}
  }
  return out;
}

export function inspectAgyOrphanedTaskCompletion(opts: {
  readonly transcriptPath: string;
  readonly fullTranscriptPath?: string;
  readonly transcriptMtimeMs?: number | null;
  readonly promptStartedAtMs: number;
}): AcpOrphanedTaskCompletion | undefined {
  const { transcriptPath, fullTranscriptPath, transcriptMtimeMs, promptStartedAtMs } = opts;
  let mtimeMs = transcriptMtimeMs ?? null;
  if (mtimeMs === null) {
    try {
      const st = statSync(transcriptPath);
      mtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : null;
    } catch {
      mtimeMs = null;
    }
  }
  if (mtimeMs === null || mtimeMs < promptStartedAtMs) return undefined;
  const tail = readTailWithMeta(transcriptPath);
  const steps = parseJsonLinesFromTail(tail.text, tail.truncated);
  if (steps.length === 0) return undefined;

  const startedTasks = new Set<string>();
  const closedTasks = new Set<string>();
  for (const step of steps) {
    const type = typeof step.type === 'string' ? step.type : '';
    const status = typeof step.status === 'string' ? step.status : '';
    const content = typeof step.content === 'string' ? step.content : '';
    if (status === 'RUNNING' && content) {
      const m = TASK_ID_STARTED_RE.exec(content);
      if (m?.[1]) startedTasks.add(m[1].trim());
    }
    if (type === 'SYSTEM_MESSAGE' && content) {
      const m = SYS_MSG_SENDER_RE.exec(content);
      if (m?.[1]) closedTasks.add(m[1].trim());
    }
    if (content) {
      const m = TASK_STATUS_BLOCK_RE.exec(content);
      if (m?.[1] && m?.[2] && m[2].toUpperCase() !== 'RUNNING') closedTasks.add(m[1].trim());
    }
    if (Array.isArray(step.tool_calls)) {
      for (const rawCall of step.tool_calls) {
        if (!rawCall || typeof rawCall !== 'object') continue;
        const call = rawCall as Record<string, unknown>;
        if (call.name !== 'manage_task' || !call.args || typeof call.args !== 'object') continue;
        const args = call.args as Record<string, unknown>;
        const action = unwrapToolArg(args.Action ?? args.action).toLowerCase();
        const taskId = unwrapToolArg(args.TaskId ?? args.taskId);
        if (action === 'kill' && taskId) closedTasks.add(taskId);
      }
    }
  }

  const unclosedTaskIds = [...startedTasks].filter(id => !closedTasks.has(id));
  if (unclosedTaskIds.length === 0) return undefined;

  const last = steps[steps.length - 1]!;
  if (last.type !== 'PLANNER_RESPONSE' || last.status !== 'DONE') return undefined;
  if (Array.isArray(last.tool_calls) && last.tool_calls.length > 0) return undefined;

  const createdMs = typeof last.created_at === 'string' ? Date.parse(last.created_at) : NaN;
  const minAllowedMs = Math.floor(promptStartedAtMs / 1000) * 1000;
  if (!Number.isFinite(createdMs) || createdMs < minAllowedMs) return undefined;

  let text = typeof last.content === 'string' ? last.content : '';
  if (fullTranscriptPath && (last.truncated_fields !== undefined || !hasTerminalWorkerDirective(text))) {
    const fullTail = readTailWithMeta(fullTranscriptPath, 512 * 1024);
    const fullSteps = parseJsonLinesFromTail(fullTail.text, fullTail.truncated);
    const fullLast = fullSteps[fullSteps.length - 1];
    if (
      fullLast
      && fullLast.type === 'PLANNER_RESPONSE'
      && (last.step_index === undefined || fullLast.step_index === last.step_index)
      && typeof fullLast.content === 'string'
      && fullLast.content.length >= text.length
    ) {
      text = fullLast.content;
    }
  }
  if (!hasTerminalWorkerDirective(text)) return undefined;
  return { text, completedAtMs: Math.max(createdMs, mtimeMs), unclosedTaskIds };
}
