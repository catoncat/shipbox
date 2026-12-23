import { setTimeout as delay } from 'node:timers/promises';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ExecCmdFn } from './exec';
import type { AgentRunnerKind, DaemonLogger } from './types';
import { inspectAgyOrphanedTaskCompletion, readAgyTranscript } from './worker-orphaned-task';

type OrphanedTaskCompletion = NonNullable<ReturnType<typeof inspectAgyOrphanedTaskCompletion>>;
export type ActivityProbe = (startedAtMs: number) => ReturnType<typeof probeWorkerActivity>;

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{4,120}$/;

export function resolveAgyTranscriptPath(home: string, id: string): string | null {
  if (!SAFE_SESSION_ID_RE.test(id.trim())) return null;
  return path.resolve(home, '.gemini/antigravity-cli/brain', id.trim(), '.system_generated/logs/transcript.jsonl');
}

class Activity {
  latest: { lastActivityMs: number; activity: string } | null = null;

  record(file: string, activity: string) {
    this.observe(statSync(file, { throwIfNoEntry: false })?.mtimeMs, activity);
  }

  observe(lastActivityMs: number | undefined, activity: string) {
    if (lastActivityMs && lastActivityMs > (this.latest?.lastActivityMs ?? 0)) {
      this.latest = { lastActivityMs, activity };
    }
  }

  async worktree(cwd?: string | null, exec?: ExecCmdFn) {
    if (!cwd) return;
    try {
      let git = path.join(cwd, '.git');
      if (statSync(git).isFile()) {
        git = path.resolve(cwd, readFileSync(git, 'utf8').trim().replace(/^gitdir:\s*/, ''));
      }
      this.record(path.join(git, 'index'), 'worktree Git 索引更新');
      this.record(path.join(git, 'logs/HEAD'), 'worktree 提交更新');
      if (!exec) return;
      // A probe must not refresh the index and keep itself alive.
      const status = await exec('git', ['--no-optional-locks', 'status', '--porcelain', '-z'], { cwd, timeoutMs: 4000 });
      if (status.exitCode) return;
      const files = status.stdout.split('\0', 60);
      for (let i = 0; i < files.length && files[i]; i++) {
        const rel = files[i].slice(3);
        this.record(path.join(cwd, rel), `worktree 文件更新 (${path.basename(rel)})`);
        if (/^[RC]/.test(files[i])) i++; // -z gives the old path next.
      }
    } catch { /* The worktree may already have been removed. */ }
  }
}

export async function probeWorkerActivity(opts: {
  runner: AgentRunnerKind;
  sessionId: string | null;
  slotHome: string;
  promptStartedAtMs: number;
  worktreePath?: string;
  execCmd?: ExecCmdFn;
}) {
  const { runner, slotHome, worktreePath, promptStartedAtMs } = opts;
  const activity = new Activity();
  const session = opts.sessionId?.trim();
  if (runner === 'claude' && session && worktreePath && SAFE_SESSION_ID_RE.test(session)) {
    const project = path.resolve(worktreePath).replace(/[^a-zA-Z0-9-]/g, '-');
    activity.record(path.join(slotHome, '.claude/projects', project, session + '.jsonl'), 'Claude 会话日志活跃');
  }
  const sessions = new Map<string, number>();
  if (runner === 'agy-acp' && session) sessions.set(session, 0);
  let orphanedTaskCompletion: OrphanedTaskCompletion | undefined;
  // Map iteration also visits newly discovered children, once each.
  for (const [id, depth] of sessions) {
    const transcriptPath = resolveAgyTranscriptPath(slotHome, id);
    if (!transcriptPath) continue;
    const logs = path.dirname(transcriptPath);
    const fullTranscriptPath = path.join(logs, 'transcript_full.jsonl');
    const label = depth ? `子代理 ${id.slice(0, 8)} 运行中` : '主会话日志活跃';
    const transcript = readAgyTranscript(transcriptPath, { promptStartedAtMs });
    activity.observe(transcript.mtimeMs, label);
    activity.record(fullTranscriptPath, label);
    const tasks = path.join(logs, '../tasks');
    try {
      for (const file of readdirSync(tasks).slice(0, 50)) {
        if (!transcript.earlierTasks.has(path.parse(file).name)) activity.record(path.join(tasks, file), `后台任务 ${file} 运行中`);
      }
    } catch { /* Sessions without background tasks have no tasks directory. */ }
    if (!depth) orphanedTaskCompletion = inspectAgyOrphanedTaskCompletion(transcript, fullTranscriptPath, promptStartedAtMs);
    if (depth >= 3 || sessions.size >= 24) continue;
    for (const child of transcript.children) {
      if (!sessions.has(child)) sessions.set(child, depth + 1);
      if (sessions.size >= 24) break;
    }
  }
  await activity.worktree(worktreePath, opts.execCmd);
  return activity.latest && { ...activity.latest, orphanedTaskCompletion };
}

export function createPromptIdleWatchdog(opts: {
  readonly idleMs?: number;
  readonly startedAtMs?: number;
  readonly signal?: AbortSignal;
  readonly stalledMessage?: string;
  readonly orphanedTaskSettleMs?: number;
  readonly hasTerminalHint?: () => boolean;
  readonly probeActivity?: ActivityProbe;
  readonly onActivity?: (activity: string) => void;
  readonly logger?: DaemonLogger;
  readonly onOrphanedTaskCompleted?: (completion: OrphanedTaskCompletion) => void;
  readonly onStalled: (err: Error) => void;
}) {
  const { idleMs = 0, startedAtMs = Date.now(), probeActivity, onOrphanedTaskCompleted } = opts;
  if (idleMs <= 0) return;
  const settleMs = opts.orphanedTaskSettleMs && opts.orphanedTaskSettleMs > 0 ? Math.min(opts.orphanedTaskSettleMs, idleMs) : idleMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = startedAtMs;

  function schedule(ms = settleMs) {
    clearTimeout(timer);
    timer = setTimeout(check, ms).unref();
  }

  async function check() {
    const current = timer;
    if (!current || opts.signal?.aborted) return;
    const threshold = opts.hasTerminalHint?.() ? settleMs : idleMs;
    const wait = last + threshold - Date.now();
    if (wait > 0) return schedule(wait);
    const probe = probeActivity && await Promise.race([
      probeActivity(startedAtMs), delay(5000, null, { ref: false }),
    ]).catch(() => null);
    if (timer !== current || opts.signal?.aborted) return; // Progress or cancellation during I/O.
    if (probe && probe.lastActivityMs > last) {
      last = probe.lastActivityMs;
      const remaining = last + threshold - Date.now();
      if (remaining > 0) {
        opts.onActivity?.(probe.activity);
        opts.logger?.info('Agent still active outside the prompt stream', { activity: probe.activity, remaining });
        return schedule(remaining);
      }
    }
    if (probe?.orphanedTaskCompletion && onOrphanedTaskCompleted) {
      return onOrphanedTaskCompleted(probe.orphanedTaskCompletion);
    }
    const remaining = last + idleMs - Date.now();
    if (remaining > 0) return schedule(remaining);
    opts.onStalled(new Error(opts.stalledMessage || `ACP prompt stalled (no activity for ${idleMs}ms)`));
  }

  schedule();
  return {
    touch() { if (timer) { last = Date.now(); schedule(); } },
    stop() { clearTimeout(timer); timer = undefined; },
  };
}
