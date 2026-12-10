import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { DEFAULT_SELF_HEAL_REUSE_WINDOW_MS } from './policy';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { findLiveRexBlock, resolveRexBinary } from './rex-live';
import type { DaemonStoreApi } from './types';

export type SelfHealSessionState = 'running' | 'idle' | 'resolved' | 'closed';

export interface SelfHealActiveSessionInfo {
  readonly sessionId: string | null;
  readonly windowId: string | null;
  readonly blockId: string;
  readonly openedAt: string;
  readonly lastAppendedAt: string;
  readonly workOrderIds: readonly string[];
  readonly unresolvedWorkOrderIds: readonly string[];
  /** Whether the underlying Rex pane still exists (kept for backwards compatibility). */
  readonly alive: boolean;
  /** True only when the self-heal agent is actively running a repair turn. */
  readonly running: boolean;
  readonly state: SelfHealSessionState;
}

export interface SelfHealIncidentSummary {
  readonly filename: string;
  readonly briefPath: string;
  readonly detectedAt: string | null;
  readonly kind: string | null;
  readonly appId: string | null;
  readonly workOrderId: string | null;
  readonly errorPreview: string;
}

export interface SelfHealStatusSnapshot {
  readonly enabled: boolean;
  readonly activeSession: SelfHealActiveSessionInfo | null;
  readonly recentIncidents: readonly SelfHealIncidentSummary[];
  readonly recentIncidentCount: number;
}

export interface SelfHealFocusResult {
  readonly ok: boolean;
  readonly blockId: string | null;
  readonly sessionId: string | null;
  readonly windowId: string | null;
  readonly message: string;
}

export interface SelfHealDismissResult {
  readonly ok: boolean;
  readonly dismissed: boolean;
  readonly blockId: string | null;
  readonly message: string;
}

interface RawSelfHealState {
  activeSession?: {
    sessionId?: string | null;
    windowId?: string | null;
    blockId?: string;
    openedAtMs?: number;
    lastAppendedAtMs?: number;
    workOrderIds?: unknown;
  } | null;
  launchTimestampsMs?: unknown;
  cooldownByKey?: Record<string, unknown>;
}

const MAX_BRIEF_HEAD_BYTES = 2048;
const IDLE_GRACE_MS = 15_000;
const WORKING_STATUS_RE = /●\s*working\b/i;
const BRAILLE_SPINNER_LINE_RE = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+\S/m;
const AGY_IDLE_PROMPT_RE = /─{8,}\r?\n\s*>\s*\r?\n─{8,}/;
const SHELL_EXIT_RE = /\[Process exited(?:\s+with\s+code\s+\d+)?\]|logout\s*$/i;

function resolveStateDir(homeDir: string): string {
  return path.join(path.resolve(homeDir), '.local', 'state', 'shipbox');
}

function readHeadUtf8(filePath: string, maxBytes = MAX_BRIEF_HEAD_BYTES): string {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0) return '';
    const size = Math.min(st.size, maxBytes);
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(size);
    const n = readSync(fd, buf, 0, size, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

function parseBriefSummary(filename: string, briefPath: string): SelfHealIncidentSummary {
  const head = readHeadUtf8(briefPath);
  const field = (key: string): string | null => {
    const m = new RegExp(`^-\\s+${key}:\\s*(.+)$`, 'm').exec(head);
    const val = m?.[1]?.trim() ?? '';
    return val && val !== '(none)' ? val : null;
  };
  const errMatch = /##\s+Error\s+```text\s+([\s\S]*?)(?:```|$)/.exec(head);
  const errorPreview = (errMatch?.[1] ?? '').replace(/\s+/g, ' ').trim().slice(0, 180);
  return {
    filename,
    briefPath,
    detectedAt: field('detectedAt'),
    kind: field('kind'),
    appId: field('appId'),
    workOrderId: field('workOrderId'),
    errorPreview,
  };
}

function listRecentIncidents(homeDir: string, limit: number): { readonly items: SelfHealIncidentSummary[]; readonly total: number } {
  const dir = path.join(resolveStateDir(homeDir), 'incidents');
  if (!existsSync(dir)) return { items: [], total: 0 };
  try {
    const files = readdirSync(dir)
      .filter(name => name.startsWith('incident-') && name.endsWith('.md'))
      .map(name => {
        const full = path.join(dir, name);
        const mtime = statSync(full).mtimeMs;
        return { name, full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);
    const items = files.slice(0, Math.max(0, limit)).map(f => parseBriefSummary(f.name, f.full));
    return { items, total: files.length };
  } catch {
    return { items: [], total: 0 };
  }
}

function readRawActiveSession(homeDir: string): {
  sessionId: string | null;
  windowId: string | null;
  blockId: string;
  openedAtMs: number;
  lastAppendedAtMs: number;
  workOrderIds: string[];
} | null {
  const statePath = path.join(resolveStateDir(homeDir), 'self-heal-state.json');
  if (!existsSync(statePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as RawSelfHealState;
    const act = raw.activeSession;
    if (!act || typeof act.blockId !== 'string' || !act.blockId.trim()) return null;
    if (typeof act.openedAtMs !== 'number' || !Number.isFinite(act.openedAtMs)) return null;
    const ids = new Set<string>();
    if (Array.isArray(act.workOrderIds)) {
      for (const item of act.workOrderIds) {
        if (typeof item === 'string' && item.trim()) ids.add(item.trim());
      }
    }
    if (ids.size === 0 && raw.cooldownByKey && typeof raw.cooldownByKey === 'object') {
      for (const [key, ts] of Object.entries(raw.cooldownByKey)) {
        if (typeof ts === 'number' && ts >= act.openedAtMs - 1000) {
          const scope = key.split(':')[1]?.trim();
          if (scope && scope.startsWith('wo_')) ids.add(scope);
        }
      }
    }
    return {
      sessionId: typeof act.sessionId === 'string' && act.sessionId.trim() ? act.sessionId.trim() : null,
      windowId: typeof act.windowId === 'string' && act.windowId.trim() ? act.windowId.trim() : null,
      blockId: act.blockId.trim(),
      openedAtMs: act.openedAtMs,
      lastAppendedAtMs: typeof act.lastAppendedAtMs === 'number' && Number.isFinite(act.lastAppendedAtMs) ? act.lastAppendedAtMs : act.openedAtMs,
      workOrderIds: [...ids],
    };
  } catch {
    return null;
  }
}

/** Classify the tail of a Rex terminal capture running an interactive `agy` self-heal session. */
export function classifyRexCaptureActivity(rawStdout: string): 'working' | 'idle' | 'unknown' {
  const trimmed = rawStdout.trimEnd();
  if (!trimmed) return 'unknown';
  const tailLines = trimmed.split(/\r?\n/).slice(-18);
  const tail = tailLines.join('\n');
  if (WORKING_STATUS_RE.test(tail)) return 'working';
  const lastTen = tailLines.slice(-10).join('\n');
  if (BRAILLE_SPINNER_LINE_RE.test(lastTen)) return 'working';
  if (SHELL_EXIT_RE.test(lastTen)) return 'idle';
  if (AGY_IDLE_PROMPT_RE.test(tail)) return 'idle';
  return 'unknown';
}

async function probeRexBlockActivity(
  rexBin: string,
  sessionId: string | null,
  blockId: string,
  homeDir: string,
  execCmd: ExecCmdFn,
): Promise<'working' | 'idle' | 'unknown'> {
  try {
    const args = ['capture', ...(sessionId ? ['-s', sessionId] : []), '-b', blockId, '--trim', '--unwrap'];
    const res = await execCmd(rexBin, args, { cwd: homeDir });
    if (res.exitCode !== 0 || !res.stdout.trim()) return 'unknown';
    return classifyRexCaptureActivity(res.stdout);
  } catch {
    return 'unknown';
  }
}

function classifyWorkOrderResolution(
  workOrderIds: readonly string[],
  store?: Pick<DaemonStoreApi, 'getWorkOrder'>,
): { readonly unresolved: string[]; readonly allResolved: boolean } {
  if (!store || workOrderIds.length === 0) {
    return { unresolved: [...workOrderIds], allResolved: false };
  }
  const unresolved: string[] = [];
  let knownCount = 0;
  for (const id of workOrderIds) {
    const wo = store.getWorkOrder(id);
    if (!wo) {
      unresolved.push(id);
      continue;
    }
    knownCount += 1;
    if (wo.status !== 'shipped' && wo.status !== 'dropped') {
      unresolved.push(id);
    }
  }
  return { unresolved, allResolved: knownCount > 0 && unresolved.length === 0 };
}

export async function readSelfHealStatus(opts: {
  readonly homeDir?: string;
  readonly enabled: boolean;
  readonly rexBin?: string | null;
  readonly execCmd?: ExecCmdFn;
  readonly checkLive?: boolean;
  readonly maxIncidents?: number;
  readonly store?: Pick<DaemonStoreApi, 'getWorkOrder'>;
  readonly reuseWindowMs?: number;
  readonly nowFn?: () => number;
}): Promise<SelfHealStatusSnapshot> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const nowMs = (opts.nowFn ?? Date.now)();
  const reuseWindowMs = typeof opts.reuseWindowMs === 'number' && Number.isFinite(opts.reuseWindowMs) && opts.reuseWindowMs > 0
    ? opts.reuseWindowMs
    : DEFAULT_SELF_HEAL_REUSE_WINDOW_MS;
  const rawAct = readRawActiveSession(homeDir);
  let activeSession: SelfHealActiveSessionInfo | null = null;
  if (rawAct) {
    let alive = false;
    let sessionId = rawAct.sessionId;
    let windowId = rawAct.windowId;
    let captureState: 'working' | 'idle' | 'unknown' = 'unknown';
    const execCmd = opts.execCmd ?? defaultExecCmd;
    if (opts.checkLive !== false) {
      const rexBin = opts.rexBin !== undefined ? opts.rexBin : resolveRexBinary(homeDir);
      if (rexBin) {
        const found = await findLiveRexBlock(rexBin, rawAct.blockId, 'shipbox', homeDir, execCmd)
          .catch(() => null);
        if (found?.alive) {
          alive = true;
          if (found.sessionId) sessionId = found.sessionId;
          if (found.windowId) windowId = found.windowId;
          captureState = await probeRexBlockActivity(rexBin, sessionId, rawAct.blockId, homeDir, execCmd);
        }
      }
    }
    const { unresolved, allResolved } = classifyWorkOrderResolution(rawAct.workOrderIds, opts.store);
    const elapsedSinceAppendMs = Math.max(0, nowMs - rawAct.lastAppendedAtMs);
    let state: SelfHealSessionState;
    if (!alive) {
      state = 'closed';
    } else if (captureState === 'working') {
      state = 'running';
    } else if (allResolved) {
      state = 'resolved';
    } else if (captureState === 'idle' && elapsedSinceAppendMs >= IDLE_GRACE_MS) {
      state = 'idle';
    } else if (elapsedSinceAppendMs >= reuseWindowMs) {
      state = 'idle';
    } else {
      state = 'running';
    }
    activeSession = {
      sessionId,
      windowId,
      blockId: rawAct.blockId,
      openedAt: new Date(rawAct.openedAtMs).toISOString(),
      lastAppendedAt: new Date(rawAct.lastAppendedAtMs).toISOString(),
      workOrderIds: rawAct.workOrderIds,
      unresolvedWorkOrderIds: unresolved,
      alive,
      running: state === 'running',
      state,
    };
  }
  const { items, total } = listRecentIncidents(homeDir, opts.maxIncidents ?? 8);
  return {
    enabled: opts.enabled,
    activeSession,
    recentIncidents: items,
    recentIncidentCount: total,
  };
}

export function dismissSelfHealSession(opts: { readonly homeDir?: string } = {}): SelfHealDismissResult {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const statePath = path.join(resolveStateDir(homeDir), 'self-heal-state.json');
  if (!existsSync(statePath)) {
    return { ok: true, dismissed: false, blockId: null, message: '当前没有可清除的自愈会话记录' };
  }
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as RawSelfHealState;
    const prevBlockId = typeof raw.activeSession?.blockId === 'string' && raw.activeSession.blockId.trim()
      ? raw.activeSession.blockId.trim()
      : null;
    if (!prevBlockId) {
      return { ok: true, dismissed: false, blockId: null, message: '当前没有可清除的自愈会话记录' };
    }
    const next: RawSelfHealState = { ...raw, activeSession: null };
    const dir = path.dirname(statePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try { chmodSync(tmpPath, 0o600); } catch {}
    renameSync(tmpPath, statePath);
    try { chmodSync(statePath, 0o600); } catch {}
    return { ok: true, dismissed: true, blockId: prevBlockId, message: '已清除自愈状态提示（未关闭 Rex 窗口）' };
  } catch {
    return { ok: false, dismissed: false, blockId: null, message: '清除自愈状态记录失败' };
  }
}

export async function focusSelfHealSession(opts: {
  readonly homeDir?: string;
  readonly rexBin?: string | null;
  readonly execCmd?: ExecCmdFn;
}): Promise<SelfHealFocusResult> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const rawAct = readRawActiveSession(homeDir);
  if (!rawAct) {
    return { ok: false, blockId: null, sessionId: null, windowId: null, message: '当前没有活跃的自愈 Rex 会话' };
  }
  const rexBin = opts.rexBin !== undefined ? opts.rexBin : resolveRexBinary(homeDir);
  if (!rexBin) {
    return { ok: false, blockId: rawAct.blockId, sessionId: rawAct.sessionId, windowId: rawAct.windowId, message: '未找到 rex 命令' };
  }
  const execCmd = opts.execCmd ?? defaultExecCmd;
  const found = await findLiveRexBlock(rexBin, rawAct.blockId, 'shipbox', homeDir, execCmd)
    .catch(() => ({ alive: false, blockId: rawAct.blockId, sessionId: rawAct.sessionId, windowId: rawAct.windowId }));
  if (!found.alive) {
    return { ok: false, blockId: rawAct.blockId, sessionId: rawAct.sessionId, windowId: rawAct.windowId, message: '自愈 Rex 窗口已关闭' };
  }
  const sid = found.sessionId ?? rawAct.sessionId;
  const focusRes = await execCmd(rexBin, ['block', 'focus', found.blockId, ...(sid ? ['-s', sid] : [])], { cwd: homeDir });
  if (focusRes.exitCode !== 0) {
    return { ok: false, blockId: found.blockId, sessionId: sid, windowId: found.windowId ?? rawAct.windowId, message: `切到自愈窗口失败: ${focusRes.stderr.trim() || `exit ${focusRes.exitCode}`}` };
  }
  return { ok: true, blockId: found.blockId, sessionId: sid, windowId: found.windowId ?? rawAct.windowId, message: '已切到自愈 Rex 窗口' };
}
