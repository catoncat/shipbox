import { readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { DEFAULT_SELF_HEAL_REUSE_WINDOW_MS } from './policy';
import { rexClient, type RexOptions, type RexWindow } from './rex-live';
import { incidentFiles } from './self-heal';
import { readHealState, saveHealState } from './self-heal-state';
import { isTerminalWorkOrderStatus } from './work-order-transitions';
import type { DaemonStoreApi } from './types';

export type SelfHealSessionState = 'running' | 'idle' | 'resolved' | 'closed';

export type SelfHealStatusSnapshot = Awaited<ReturnType<typeof readSelfHealStatus>>;
export type SelfHealFocusResult = Awaited<ReturnType<typeof focusSelfHealSession>>;
export type SelfHealDismissResult = ReturnType<typeof dismissSelfHealSession>;

const IDLE_GRACE_MS = 15_000;
const WORKING_STATUS_RE = /●\s*working\b/i;
const BRAILLE_SPINNER_LINE_RE = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+\S/m;
const AGY_IDLE_PROMPT_RE = /─{8,}\r?\n\s*>\s*\r?\n─{8,}/;
const SHELL_EXIT_RE = /\[Process exited(?:\s+with\s+code\s+\d+)?\]|logout\s*$/i;

function parseBriefSummary(briefPath: string) {
  const head = readFileSync(briefPath, 'utf8').slice(0, 4096);
  const [metadata, body = ''] = head.split(/## Error\s+```text\s+/);
  const field = (name: string) => {
    const value = new RegExp(`^- ${name}: (.+)$`, 'm').exec(metadata)?.[1]?.trim();
    return value && value !== '(none)' ? value : null;
  };
  return {
    filename: path.basename(briefPath), briefPath,
    detectedAt: field('detectedAt'), kind: field('kind'),
    appId: field('appId'), workOrderId: field('workOrderId'),
    errorPreview: body.split('```', 1)[0].replace(/\s+/g, ' ').trim().slice(0, 180),
  };
}

/** Classify the tail of a Rex terminal capture running an interactive `agy` self-heal session. */
export function classifyRexCaptureActivity(rawStdout: string): 'working' | 'idle' | 'unknown' {
  const tailLines = rawStdout.trimEnd().split(/\r?\n/).slice(-18);
  const tail = tailLines.join('\n');
  const lastTen = tailLines.slice(-10).join('\n');
  if (WORKING_STATUS_RE.test(tail) || BRAILLE_SPINNER_LINE_RE.test(lastTen)) return 'working';
  if (SHELL_EXIT_RE.test(lastTen) || AGY_IDLE_PROMPT_RE.test(tail)) return 'idle';
  return 'unknown';
}

export async function readSelfHealStatus(opts: RexOptions & {
  readonly enabled: boolean;
  readonly checkLive?: boolean;
  readonly maxIncidents?: number;
  readonly store?: Pick<DaemonStoreApi, 'getWorkOrder'>;
  readonly reuseWindowMs?: number;
  readonly nowFn?: () => number;
}) {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const active = readHealState(homeDir).activeSession;
  let activeSession = null;
  if (active) {
    const { workOrderIds = [], blockId, lastAppendedAtMs = active.openedAtMs } = active;
    const unresolved = workOrderIds.filter(id => {
      const order = opts.store?.getWorkOrder(id);
      if (!order) return true;
      if (isTerminalWorkOrderStatus(order.status)) return false;
      return Boolean(order.workerError)
        || order.status === 'triaging'
        || order.status === 'queued'
        || order.status === 'in_progress'
        || order.status === 'verifying';
    });
    let target;
    let activity: ReturnType<typeof classifyRexCaptureActivity> = 'unknown';
    if (opts.checkLive !== false) {
      try {
        const rex = rexClient(opts, homeDir, 'shipbox');
        target = (await rex.find(blockId)).target;
        if (target) activity = classifyRexCaptureActivity(await rex.capture(target));
      } catch { /* Rex may be offline. */ }
    }
    const elapsed = (opts.nowFn ?? Date.now)() - lastAppendedAtMs;
    const idleAfter = activity === 'idle' ? IDLE_GRACE_MS : opts.reuseWindowMs ?? DEFAULT_SELF_HEAL_REUSE_WINDOW_MS;
    let state: SelfHealSessionState = 'running';
    if (!target) state = 'closed';
    else if (activity !== 'working') {
      if (workOrderIds.length && !unresolved.length) state = 'resolved';
      else if (elapsed >= idleAfter) state = 'idle';
    }
    activeSession = {
      blockId, sessionId: target?.sessionId ?? active.sessionId, windowId: target?.windowId ?? active.windowId,
      openedAt: new Date(active.openedAtMs).toISOString(), lastAppendedAt: new Date(lastAppendedAtMs).toISOString(),
      workOrderIds, unresolvedWorkOrderIds: unresolved, alive: !!target, running: state === 'running', state,
    };
  }
  const files = incidentFiles(homeDir);
  const repair = readHealState(homeDir).repairs.at(-1);
  return {
    enabled: opts.enabled, activeSession, recentIncidentCount: files.length,
    lastRepair: repair ? {
      workOrderId: repair.workOrderId, outcome: repair.outcome, commit: repair.commit ?? null, note: repair.note ?? null,
      startedAt: new Date(repair.startedAtMs).toISOString(), endedAt: repair.endedAtMs ? new Date(repair.endedAtMs).toISOString() : null,
    } : null,
    recentIncidents: files.slice(0, Math.max(0, opts.maxIncidents ?? 8)).map(parseBriefSummary),
  };
}

export function dismissSelfHealSession(opts: { readonly homeDir?: string } = {}) {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  try {
    const state = readHealState(homeDir);
    const blockId = state.activeSession?.blockId;
    if (!blockId) return { ok: true, dismissed: false, blockId: null, message: '当前没有可清除的排查会话记录' };
    saveHealState(homeDir, { ...state, activeSession: null });
    return { ok: true, dismissed: true, blockId, message: '已清除排查状态提示（未关闭 Rex 窗口）' };
  } catch {
    return { ok: false, dismissed: false, blockId: null, message: '清除排查状态记录失败' };
  }
}

export async function focusSelfHealSession(opts: RexOptions = {}) {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const active = readHealState(homeDir).activeSession;
  const result = (ok: boolean, message: string, ids: RexWindow | null = active) => ({
    ok, message, blockId: ids?.blockId ?? null, sessionId: ids?.sessionId ?? null, windowId: ids?.windowId ?? null,
  });
  if (!active) return result(false, '当前没有活跃的排查 Rex 会话');
  try {
    const rex = rexClient(opts, homeDir, 'shipbox');
    const { target } = await rex.find(active.blockId);
    if (!target) return result(false, '排查 Rex 窗口已关闭');
    const { exitCode, stderr } = await rex.focus(target);
    return result(exitCode === 0, exitCode ? `切到排查窗口失败：${stderr.trim() || exitCode}` : '已切到排查 Rex 窗口', target);
  } catch {
    return result(false, '无法连接 Rex');
  }
}
