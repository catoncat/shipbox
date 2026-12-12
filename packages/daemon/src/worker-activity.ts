import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ExecCmdFn } from './exec';
import {
  inspectAgyOrphanedTaskCompletion, MAX_TRANSCRIPT_TAIL_BYTES, readTailWithMeta,
  type AcpOrphanedTaskCompletion,
} from './worker-orphaned-task';

export { hasTerminalWorkerDirective, inspectAgyOrphanedTaskCompletion, type AcpOrphanedTaskCompletion } from './worker-orphaned-task';

export interface AcpExternalActivityProbeResult {
  readonly lastActivityMs: number;
  readonly activity?: string;
  readonly orphanedTaskCompletion?: AcpOrphanedTaskCompletion;
}

export interface ProbeAgySessionActivityOptions {
  readonly slotHome: string;
  readonly sessionId: string;
  readonly worktreePath?: string | null;
  readonly execCmd?: ExecCmdFn;
  readonly maxDepth?: number;
  readonly maxSessions?: number;
  readonly promptStartedAtMs?: number;
}

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{4,120}$/;
const BRAIN_REF_RE = /\.gemini\/antigravity-cli\/brain\/([a-zA-Z0-9_-]{4,120})\/\.system_generated\/(?:logs\/transcript|tasks\/)/g;
const MAX_TASK_FILES_PER_SESSION = 50;
const MAX_DIRTY_FILES_CHECKED = 60;

export function resolveAgyBrainDir(slotHome: string): string {
  return path.join(path.resolve(slotHome), '.gemini', 'antigravity-cli', 'brain');
}

export function resolveAgyTranscriptPath(slotHome: string, sessionId: string): string | null {
  const clean = sessionId.trim();
  if (!SAFE_SESSION_ID_RE.test(clean)) return null;
  return path.join(resolveAgyBrainDir(slotHome), clean, '.system_generated', 'logs', 'transcript.jsonl');
}

function safeMtimeMs(filePath: string): number | null {
  try {
    const st = statSync(filePath);
    return Number.isFinite(st.mtimeMs) ? st.mtimeMs : null;
  } catch {
    return null;
  }
}

function readTailUtf8(filePath: string, maxBytes = MAX_TRANSCRIPT_TAIL_BYTES): string {
  return readTailWithMeta(filePath, maxBytes).text;
}

function extractReferencedSessionIds(transcriptText: string): string[] {
  if (!transcriptText) return [];
  const normalized = transcriptText.includes('\\/') ? transcriptText.replaceAll('\\/', '/') : transcriptText;
  const found = new Set<string>();
  BRAIN_REF_RE.lastIndex = 0;
  for (let m = BRAIN_REF_RE.exec(normalized); m !== null; m = BRAIN_REF_RE.exec(normalized)) {
    const id = m[1];
    if (id && SAFE_SESSION_ID_RE.test(id)) found.add(id);
  }
  return [...found];
}

function resolveWorktreeGitDir(worktreePath: string): string | null {
  const dotGit = path.join(worktreePath, '.git');
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (!st.isFile()) return null;
    const raw = readFileSync(dotGit, 'utf8').trim();
    const match = /^gitdir:\s*(.+)$/i.exec(raw);
    if (!match?.[1]) return null;
    const target = match[1].trim();
    return path.isAbsolute(target) ? path.resolve(target) : path.resolve(worktreePath, target);
  } catch {
    return null;
  }
}

function parsePorcelainPath(line: string): string | null {
  if (line.length < 4) return null;
  let rel = line.slice(3).trim();
  const renameIdx = rel.lastIndexOf(' -> ');
  if (renameIdx >= 0) rel = rel.slice(renameIdx + 4).trim();
  if (rel.startsWith('"') && rel.endsWith('"') && rel.length >= 2) {
    try { rel = JSON.parse(rel) as string; } catch { rel = rel.slice(1, -1); }
  }
  if (!rel || rel.startsWith('node_modules/') || rel.includes('/node_modules/')) return null;
  return rel;
}

async function probeWorktreeActivityInternal(
  worktreePath: string | null | undefined,
  execCmd: ExecCmdFn | undefined,
  record: (ms: number | null, label: string) => void,
): Promise<void> {
  const wt = worktreePath?.trim();
  if (!wt || !existsSync(wt)) return;
  const gitDir = resolveWorktreeGitDir(wt);
  if (!gitDir) return;
  record(safeMtimeMs(path.join(gitDir, 'index')), 'worktree Git 索引更新');
  record(safeMtimeMs(path.join(gitDir, 'logs', 'HEAD')), 'worktree 提交更新');
  if (!execCmd) return;
  try {
    const st = await execCmd('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: wt });
    if (st.exitCode === 0 && st.stdout.trim()) {
      const lines = st.stdout.split(/\r?\n/).filter(Boolean).slice(0, MAX_DIRTY_FILES_CHECKED);
      for (const line of lines) {
        const rel = parsePorcelainPath(line);
        if (!rel) continue;
        const abs = path.resolve(wt, rel);
        if (!abs.startsWith(`${path.resolve(wt)}${path.sep}`)) continue;
        record(safeMtimeMs(abs), `worktree 文件更新 (${path.basename(rel)})`);
      }
    }
  } catch {}
}

export async function probeWorktreeActivity(
  worktreePath: string | null | undefined,
  execCmd?: ExecCmdFn,
): Promise<AcpExternalActivityProbeResult | null> {
  let newestMs = -1;
  let newestActivity: string | undefined;
  await probeWorktreeActivityInternal(worktreePath, execCmd, (ms, label) => {
    if (ms !== null && ms > newestMs) {
      newestMs = ms;
      newestActivity = label;
    }
  });
  return newestMs > 0 ? { lastActivityMs: newestMs, activity: newestActivity } : null;
}

export function resolveClaudeTranscriptPath(homeDir: string, cwd: string, sessionId: string): string | null {
  const clean = sessionId.trim();
  if (!SAFE_SESSION_ID_RE.test(clean)) return null;
  const encodedCwd = path.resolve(cwd).replace(/[^a-zA-Z0-9-]/g, '-');
  return path.join(path.resolve(homeDir), '.claude', 'projects', encodedCwd, `${clean}.jsonl`);
}

export async function probeCliRunnerActivity(opts: {
  readonly runner: string;
  readonly cwd: string;
  readonly homeDir?: string;
  readonly sessionId?: string | null;
  readonly execCmd?: ExecCmdFn;
}): Promise<AcpExternalActivityProbeResult | null> {
  let newestMs = -1;
  let newestActivity: string | undefined;
  const record = (ms: number | null, label: string) => {
    if (ms !== null && ms > newestMs) {
      newestMs = ms;
      newestActivity = label;
    }
  };
  if (opts.runner === 'claude' && opts.homeDir && opts.sessionId) {
    const transcriptPath = resolveClaudeTranscriptPath(opts.homeDir, opts.cwd, opts.sessionId);
    if (transcriptPath) record(safeMtimeMs(transcriptPath), 'Claude 会话日志活跃');
  }
  await probeWorktreeActivityInternal(opts.cwd, opts.execCmd, record);
  return newestMs > 0 ? { lastActivityMs: newestMs, activity: newestActivity } : null;
}

export async function probeAgySessionActivity(opts: ProbeAgySessionActivityOptions): Promise<AcpExternalActivityProbeResult | null> {
  const rootSessionId = opts.sessionId.trim();
  const maxDepth = Math.max(0, Math.min(5, Math.trunc(opts.maxDepth ?? 3)));
  const maxSessions = Math.max(1, Math.min(64, Math.trunc(opts.maxSessions ?? 24)));
  const brainDir = resolveAgyBrainDir(opts.slotHome);

  let newestMs = -1;
  let newestActivity: string | undefined;
  let orphanedTaskCompletion: AcpOrphanedTaskCompletion | undefined;
  const record = (ms: number | null, label: string) => {
    if (ms !== null && ms > newestMs) {
      newestMs = ms;
      newestActivity = label;
    }
  };

  if (SAFE_SESSION_ID_RE.test(rootSessionId) && existsSync(brainDir)) {
    const visited = new Set<string>([rootSessionId]);
    const queue: Array<{ readonly id: string; readonly depth: number }> = [{ id: rootSessionId, depth: 0 }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      const sysGenDir = path.join(brainDir, current.id, '.system_generated');
      const transcriptPath = path.join(sysGenDir, 'logs', 'transcript.jsonl');
      const fullTranscriptPath = path.join(sysGenDir, 'logs', 'transcript_full.jsonl');
      const isRoot = current.id === rootSessionId;
      const logLabel = isRoot ? '主会话日志活跃' : `子代理 ${current.id.slice(0, 8)} 运行中`;
      const transcriptMtime = safeMtimeMs(transcriptPath);
      record(transcriptMtime, logLabel);
      record(safeMtimeMs(fullTranscriptPath), logLabel);

      if (isRoot && typeof opts.promptStartedAtMs === 'number' && Number.isFinite(opts.promptStartedAtMs)) {
        orphanedTaskCompletion = inspectAgyOrphanedTaskCompletion({
          transcriptPath,
          fullTranscriptPath,
          transcriptMtimeMs: transcriptMtime,
          promptStartedAtMs: opts.promptStartedAtMs,
        });
      }

      const tasksDir = path.join(sysGenDir, 'tasks');
      try {
        const entries = readdirSync(tasksDir).slice(0, MAX_TASK_FILES_PER_SESSION);
        for (const name of entries) {
          record(safeMtimeMs(path.join(tasksDir, name)), isRoot ? `后台任务 ${name} 运行中` : `子代理后台任务 ${name} 运行中`);
        }
      } catch {}

      if (current.depth < maxDepth && transcriptMtime !== null && visited.size < maxSessions) {
        for (const childId of extractReferencedSessionIds(readTailUtf8(transcriptPath))) {
          if (visited.has(childId) || visited.size >= maxSessions) continue;
          visited.add(childId);
          queue.push({ id: childId, depth: current.depth + 1 });
        }
      }
    }
  }

  await probeWorktreeActivityInternal(opts.worktreePath, opts.execCmd, record);

  return newestMs > 0
    ? {
      lastActivityMs: newestMs,
      activity: newestActivity,
      ...(orphanedTaskCompletion ? { orphanedTaskCompletion } : {}),
    }
    : null;
}

export interface PromptIdleWatchdog {
  readonly touch: () => void;
  readonly stop: () => void;
  readonly getStalledError: () => Error | null;
  readonly getSettledCompletion: () => AcpOrphanedTaskCompletion | null;
}

export function createPromptIdleWatchdog(opts: {
  readonly sessionId: string;
  readonly idleMs: number;
  readonly startedAtMs: number;
  readonly isClosed: () => boolean;
  readonly stalledMessage?: string;
  readonly unrefTimer?: boolean;
  readonly orphanedTaskSettleMs?: number;
  readonly hasTerminalHint?: () => boolean;
  readonly probeActivity?: () => Promise<AcpExternalActivityProbeResult | null> | AcpExternalActivityProbeResult | null;
  readonly onExtended?: (activity: string | undefined, remainingMs: number) => void;
  readonly onOrphanedTaskCompleted?: (completion: AcpOrphanedTaskCompletion) => void;
  readonly onStalled: (err: Error) => void;
}): PromptIdleWatchdog {
  const { idleMs, isClosed, probeActivity, onExtended, onOrphanedTaskCompleted, onStalled } = opts;
  const minRecheckMs = Math.max(10, Math.min(1000, Math.ceil(idleMs / 4)));
  const settleMs = opts.orphanedTaskSettleMs && opts.orphanedTaskSettleMs > 0
    ? Math.min(opts.orphanedTaskSettleMs, idleMs)
    : 0;
  const minSettleRecheckMs = settleMs > 0 ? Math.max(10, Math.min(1000, Math.ceil(settleMs / 4))) : minRecheckMs;
  const canEarlySettle = () => Boolean(settleMs > 0 && onOrphanedTaskCompleted && probeActivity && opts.hasTerminalHint?.());
  const nextWaitMs = () => (canEarlySettle() ? settleMs : idleMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stalledErr: Error | null = null;
  let settledCompletion: AcpOrphanedTaskCompletion | null = null;
  let lastActivityMs = opts.startedAtMs;
  let stopped = false;
  let probing = false;

  const schedule = (delayMs: number) => {
    if (stopped || isClosed()) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { void check(); }, Math.max(1, delayMs));
    if (opts.unrefTimer) timer.unref?.();
  };

  const check = async () => {
    if (stopped || isClosed() || probing) return;
    const thresholdMs = canEarlySettle() ? settleMs : idleMs;
    const elapsed = Date.now() - lastActivityMs;
    if (elapsed < thresholdMs) { schedule(thresholdMs - elapsed); return; }
    if (probeActivity) {
      probing = true;
      const activityBeforeProbe = lastActivityMs;
      let probeTimer: ReturnType<typeof setTimeout> | undefined;
      let probed: AcpExternalActivityProbeResult | null = null;
      try {
        probed = await Promise.race([
          Promise.resolve(probeActivity()).catch(() => null),
          new Promise<null>(r => { probeTimer = setTimeout(() => r(null), 5_000); probeTimer.unref?.(); }),
        ]);
      } finally {
        if (probeTimer) clearTimeout(probeTimer);
        probing = false;
      }
      if (stopped || isClosed()) return;
      if (lastActivityMs > activityBeforeProbe) {
        const wait = nextWaitMs();
        schedule(Math.max(1, wait - (Date.now() - lastActivityMs)));
        return;
      }
      if (probed && Number.isFinite(probed.lastActivityMs) && probed.lastActivityMs > lastActivityMs) {
        lastActivityMs = probed.lastActivityMs;
        const activeThreshold = canEarlySettle() ? settleMs : idleMs;
        const remaining = activeThreshold - (Date.now() - lastActivityMs);
        if (remaining > 0) {
          onExtended?.(probed.activity, remaining);
          schedule(Math.max(activeThreshold === settleMs ? minSettleRecheckMs : minRecheckMs, remaining));
          return;
        }
      }
      const afterElapsed = Date.now() - lastActivityMs;
      const settleRequiredMs = settleMs > 0 ? settleMs : idleMs;
      if (probed?.orphanedTaskCompletion && onOrphanedTaskCompleted && afterElapsed >= settleRequiredMs) {
        settledCompletion = probed.orphanedTaskCompletion;
        stopped = true;
        if (timer) clearTimeout(timer);
        onOrphanedTaskCompleted(settledCompletion);
        return;
      }
      if (afterElapsed < idleMs) { schedule(Math.max(minRecheckMs, idleMs - afterElapsed)); return; }
    }
    const finalElapsed = Date.now() - lastActivityMs;
    if (finalElapsed < idleMs) { schedule(Math.max(minRecheckMs, idleMs - finalElapsed)); return; }
    stalledErr = new Error(opts.stalledMessage || `ACP prompt stalled (no activity for ${idleMs}ms)`);
    onStalled(stalledErr);
  };

  schedule(nextWaitMs());
  return {
    touch: () => { lastActivityMs = Date.now(); if (!probing) schedule(nextWaitMs()); },
    stop: () => { stopped = true; if (timer) clearTimeout(timer); },
    getStalledError: () => stalledErr,
    getSettledCompletion: () => settledCompletion,
  };
}
