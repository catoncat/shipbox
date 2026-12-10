import { spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { loadDaemonHooks } from './hooks';
import { createInboxAdminClient } from './plugin-acp-triage';
import { AcpWorkerManager } from './plugin-acp-worker';
import { loadDaemonLocalConfig, resolveDaemonConfigPath, resolveDaemonHttpPort, resolvePolicyForApp } from './policy';
import { ShipboxSelfHealer } from './self-heal';
import { isPidAlive } from './ship-isolated';
import { DaemonStore } from './store';
import type { AgentRunnerKind, DaemonLogger, DaemonStoreApi, SelfHealIncident, WorkerLivePhase, WorkerLiveProgress, WorkOrderRecord } from './types';
import type { AcpWorkerRunResult } from './worker-prompt';

const createSidecarLogger = (): DaemonLogger => {
  const emit = (level: 'info' | 'warn' | 'error', msg: string, meta?: Record<string, unknown>) => {
    process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level, msg, ...(meta ?? {}) })}\n`);
  };
  return { info: (m, d) => emit('info', m, d), warn: (m, d) => emit('warn', m, d), error: (m, d) => emit('error', m, d) };
};

export interface DetachedWorkerConfig {
  readonly enabled: boolean;
  readonly dbPath: string;
  readonly baseUrl?: string;
  readonly adminToken?: string;
  readonly bunPath?: string;
  readonly cliMainPath?: string;
}

export interface SidecarWorkerRecord {
  readonly workOrderId: string;
  readonly pid: number;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly heartbeatAtMs: number;
  readonly phase: WorkerLivePhase;
  readonly accountSlot: number | null;
  readonly model: string;
  readonly lastActivity: string | null;
}

export interface WorkerSidecarSpec {
  readonly workOrderId: string;
  readonly appId?: string;
  readonly repoRoot: string;
  readonly homeDir: string;
  readonly dbPath: string;
  readonly baseUrl?: string;
  readonly adminToken?: string;
  readonly runner?: AgentRunnerKind;
  readonly runnerCommand?: string | null;
  readonly workerModel?: string;
  readonly operatorPrompt?: string;
  readonly replyOnShip?: boolean;
  readonly allowAutoShip?: boolean;
  readonly autoReplyNeedsInfo?: boolean;
  readonly shipCommand?: string | null;
  readonly verifyCommand?: string | null;
  readonly bootstrapCommand?: string | null;
  readonly highRiskReview?: boolean;
  readonly highRiskReviewModel?: string;
  readonly promptTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly killGraceMs?: number;
  readonly agyBin?: string;
  readonly noRex?: boolean;
}

const VALID_PHASES = new Set<WorkerLivePhase>([
  'queued', 'worktree', 'resolving_account', 'starting_acp', 'running', 'resolving_conflict', 'shipping',
]);
const safeWoFilename = (workOrderId: string): string => workOrderId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96);

export function resolveSidecarWorkersDir(homeDir = resolveHomeDir()): string {
  return path.join(path.resolve(homeDir), '.local', 'state', 'shipbox', 'workers');
}

export function resolveSidecarStatePath(homeDir: string, workOrderId: string): string {
  return path.join(resolveSidecarWorkersDir(homeDir), `${safeWoFilename(workOrderId)}.json`);
}

export function writeSidecarWorkerRecord(homeDir: string, record: SidecarWorkerRecord): void {
  const dir = resolveSidecarWorkersDir(homeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = resolveSidecarStatePath(homeDir, record.workOrderId);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, target);
}

export function removeSidecarWorkerRecord(homeDir: string, workOrderId: string): void {
  try { unlinkSync(resolveSidecarStatePath(homeDir, workOrderId)); } catch {}
}

function parseSidecarRecord(filePath: string): SidecarWorkerRecord | null {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<SidecarWorkerRecord>;
    if (!raw || typeof raw.workOrderId !== 'string' || !raw.workOrderId.trim()) return null;
    if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
    const phase: WorkerLivePhase = typeof raw.phase === 'string' && VALID_PHASES.has(raw.phase as WorkerLivePhase)
      ? (raw.phase as WorkerLivePhase)
      : 'running';
    const startedAt = typeof raw.startedAt === 'string' && raw.startedAt ? raw.startedAt : new Date().toISOString();
    const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : startedAt;
    const heartbeatAtMs = typeof raw.heartbeatAtMs === 'number' && Number.isFinite(raw.heartbeatAtMs)
      ? raw.heartbeatAtMs
      : Date.now();
    return {
      workOrderId: raw.workOrderId.trim(),
      pid: raw.pid,
      startedAt,
      updatedAt,
      heartbeatAtMs,
      phase,
      accountSlot: typeof raw.accountSlot === 'number' && Number.isFinite(raw.accountSlot) ? raw.accountSlot : null,
      model: typeof raw.model === 'string' && raw.model ? raw.model : 'unknown',
      lastActivity: typeof raw.lastActivity === 'string' ? raw.lastActivity : null,
    };
  } catch {
    return null;
  }
}

export function listLiveSidecarWorkers(homeDir = resolveHomeDir()): Map<string, SidecarWorkerRecord> {
  const dir = resolveSidecarWorkersDir(homeDir);
  const live = new Map<string, SidecarWorkerRecord>();
  if (!existsSync(dir)) return live;
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return live; }
  for (const name of entries) {
    if (!name.endsWith('.json') || name.startsWith('spec-')) continue;
    const full = path.join(dir, name);
    const rec = parseSidecarRecord(full);
    if (!rec || !isPidAlive(rec.pid)) {
      try { unlinkSync(full); } catch {}
      continue;
    }
    live.set(rec.workOrderId, rec);
  }
  return live;
}

export function getLiveSidecarWorker(homeDir: string, workOrderId: string): SidecarWorkerRecord | null {
  const filePath = resolveSidecarStatePath(homeDir, workOrderId);
  if (!existsSync(filePath)) return null;
  const rec = parseSidecarRecord(filePath);
  if (!rec || !isPidAlive(rec.pid)) {
    try { unlinkSync(filePath); } catch {}
    return null;
  }
  return rec;
}

export function sidecarRecordToLiveProgress(rec: SidecarWorkerRecord, nowMs = Date.now()): WorkerLiveProgress {
  const startedMs = Date.parse(rec.startedAt);
  const elapsedSec = Number.isFinite(startedMs) ? Math.max(0, Math.floor((nowMs - startedMs) / 1000)) : 0;
  return {
    workOrderId: rec.workOrderId,
    phase: rec.phase,
    startedAt: rec.startedAt,
    updatedAt: rec.updatedAt,
    elapsedSec,
    accountSlot: rec.accountSlot,
    model: rec.model,
    lastActivity: rec.lastActivity,
  };
}

export async function signalSidecarWorker(
  homeDir: string,
  workOrderId: string,
  signal: 'SIGTERM' | 'SIGUSR1',
  waitMs = 3000,
): Promise<{ readonly signaled: boolean; readonly exited: boolean; readonly pid: number | null }> {
  const rec = getLiveSidecarWorker(homeDir, workOrderId);
  if (!rec) return { signaled: false, exited: true, pid: null };
  try {
    process.kill(rec.pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ESRCH') {
      removeSidecarWorkerRecord(homeDir, workOrderId);
      return { signaled: false, exited: true, pid: rec.pid };
    }
    return { signaled: false, exited: false, pid: rec.pid };
  }
  const deadline = Date.now() + Math.max(0, waitMs);
  while (Date.now() < deadline) {
    if (!isPidAlive(rec.pid) || !existsSync(resolveSidecarStatePath(homeDir, workOrderId))) {
      if (!isPidAlive(rec.pid)) removeSidecarWorkerRecord(homeDir, workOrderId);
      return { signaled: true, exited: true, pid: rec.pid };
    }
    await Bun.sleep(60);
  }
  return { signaled: true, exited: !isPidAlive(rec.pid), pid: rec.pid };
}

export async function cancelDetachedSidecarWorkOrder(
  homeDir: string,
  workOrderId: string,
  store: DaemonStoreApi,
  cancelledErrorText: string,
): Promise<{ readonly cancelled: boolean; readonly workOrder: WorkOrderRecord | null; readonly message: string } | null> {
  const sidecar = getLiveSidecarWorker(homeDir, workOrderId);
  if (!sidecar) return null;
  await signalSidecarWorker(homeDir, workOrderId, 'SIGTERM', 4000);
  const latest = store.getWorkOrder(workOrderId);
  if (latest && (latest.status === 'in_progress' || latest.status === 'queued' || latest.status === 'verifying')) {
    store.upsertWorkOrder({ id: latest.id, appId: latest.appId, title: latest.title, status: 'needs_human', track: latest.track, workerError: cancelledErrorText });
  }
  return { cancelled: true, workOrder: store.getWorkOrder(workOrderId), message: `已中止独立 Worker 进程 (${sidecar.pid}) 的运行` };
}

export function spawnDetachedWorkerSidecar(opts: {
  readonly spec: WorkerSidecarSpec;
  readonly modelLabel: string;
  readonly bunPath?: string;
  readonly cliMainPath?: string;
}): { readonly pid: number; readonly logPath: string } {
  const { spec, modelLabel } = opts;
  const dir = resolveSidecarWorkersDir(spec.homeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const safeId = safeWoFilename(spec.workOrderId);
  const specPath = path.join(dir, `spec-${safeId}-${Date.now()}-${process.pid}.json`);
  writeFileSync(specPath, `${JSON.stringify(spec)}\n`, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(specPath, 0o600); } catch {}

  const logPath = path.join(dir, `${safeId}.log`);
  const logFd = openSync(logPath, 'a', 0o600);
  const bunPath = opts.bunPath ?? process.execPath;
  const cliMainPath = opts.cliMainPath ?? path.resolve(import.meta.dir, '../../cli/src/main.ts');
  let childPid: number | undefined;
  try {
    const child = spawn(bunPath, [cliMainPath, 'daemon', 'worker-run', '--spec', specPath], {
      cwd: spec.repoRoot,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: process.env,
    });
    childPid = child.pid;
    child.unref();
  } finally {
    try { closeSync(logFd); } catch {}
  }

  if (!childPid || childPid <= 0) {
    try { unlinkSync(specPath); } catch {}
    throw new Error(`Failed to spawn detached worker sidecar for ${spec.workOrderId}`);
  }
  const nowIso = new Date().toISOString();
  writeSidecarWorkerRecord(spec.homeDir, {
    workOrderId: spec.workOrderId,
    pid: childPid,
    startedAt: nowIso,
    updatedAt: nowIso,
    heartbeatAtMs: Date.now(),
    phase: 'starting_acp',
    accountSlot: null,
    model: modelLabel,
    lastActivity: '独立 Worker 进程启动中…',
  });
  return { pid: childPid, logPath };
}

export async function launchAndWatchDetachedSidecar(opts: {
  readonly wo: WorkOrderRecord;
  readonly spec: WorkerSidecarSpec;
  readonly modelLabel: string;
  readonly bunPath?: string;
  readonly cliMainPath?: string;
  readonly store: DaemonStoreApi;
  readonly logger?: DaemonLogger;
  readonly shouldStopWaiting: () => boolean;
  readonly isDisposed: () => boolean;
  readonly canStartNow: (liveSidecarCount: number) => boolean;
  readonly onSpawned?: () => void;
}): Promise<AcpWorkerRunResult> {
  const { wo, spec, modelLabel, store, logger } = opts;
  while (!opts.shouldStopWaiting()) {
    if (opts.canStartNow(listLiveSidecarWorkers(spec.homeDir).size)) break;
    await Bun.sleep(250);
  }
  if (opts.shouldStopWaiting()) {
    const cur = opts.isDisposed() ? wo : (store.getWorkOrder(wo.id) ?? wo);
    return { outcome: 'completed', workOrderId: wo.id, workOrder: cur, worktreePath: cur.worktreePath, acpSessionId: cur.acpSessionId, costCny: null };
  }
  const { pid, logPath } = spawnDetachedWorkerSidecar({
    modelLabel, bunPath: opts.bunPath, cliMainPath: opts.cliMainPath, spec,
  });
  opts.onSpawned?.();
  logger?.info('Spawned detached ACP worker sidecar', {
    appId: wo.appId, workOrderId: wo.id, pid, model: modelLabel, logPath,
  });
  while (!opts.isDisposed() && getLiveSidecarWorker(spec.homeDir, wo.id) !== null) {
    await Bun.sleep(500);
  }
  const latest = opts.isDisposed() ? wo : (store.getWorkOrder(wo.id) ?? wo);
  return { outcome: 'completed', workOrderId: wo.id, workOrder: latest, worktreePath: latest.worktreePath, acpSessionId: latest.acpSessionId, costCny: null };
}

export function createTrackedIncidentHandler(
  handler: ((incident: SelfHealIncident) => void | Promise<unknown>) | undefined,
): {
  readonly onIncident: ((incident: SelfHealIncident) => Promise<unknown>) | undefined;
  readonly flush: (timeoutMs?: number) => Promise<void>;
} {
  if (!handler) {
    return { onIncident: undefined, flush: async () => {} };
  }
  const pending = new Set<Promise<unknown>>();
  return {
    onIncident: (inc: SelfHealIncident) => {
      const p = Promise.resolve().then(() => handler(inc)).finally(() => { pending.delete(p); });
      pending.add(p);
      return p;
    },
    flush: async (timeoutMs = 15_000) => {
      if (pending.size === 0) return;
      await Promise.race([
        Promise.allSettled([...pending]),
        Bun.sleep(timeoutMs),
      ]);
    },
  };
}

export async function runWorkerSidecarFromSpec(specPath: string): Promise<number> {
  const raw = readFileSync(specPath, 'utf8');
  try { unlinkSync(specPath); } catch {}
  const spec = JSON.parse(raw) as WorkerSidecarSpec;
  const homeDir = spec.homeDir || resolveHomeDir();
  const logger = createSidecarLogger();
  const store = new DaemonStore(spec.dbPath);
  const cfgPath = resolveDaemonConfigPath(homeDir);
  const inbox = spec.baseUrl && spec.adminToken ? createInboxAdminClient(spec.baseUrl, spec.adminToken) : null;
  const wo = store.getWorkOrder(spec.workOrderId);
  if (!wo) {
    removeSidecarWorkerRecord(homeDir, spec.workOrderId);
    store.close();
    logger.warn('Detached worker sidecar exited: WorkOrder not found', { workOrderId: spec.workOrderId });
    return 1;
  }

  const effectiveAppId = spec.appId?.trim() || wo.appId;
  const httpPort = resolveDaemonHttpPort(homeDir);
  const resolvedPolicy = resolvePolicyForApp(loadDaemonLocalConfig(cfgPath), effectiveAppId);
  const hooksPath = resolvedPolicy.hooksModule ?? resolvedPolicy.policyModule;
  const hooks = hooksPath
    ? await loadDaemonHooks(hooksPath, spec.repoRoot).catch(err => {
      logger.warn('Failed to load daemon hooks in sidecar', { error: err instanceof Error ? err.message : String(err) });
      return null;
    })
    : null;
  const healer = !spec.noRex
    ? new ShipboxSelfHealer({
      homeDir, store, logger,
      executionResolver: hooks?.resolveExecution,
      getPolicy: () => resolvePolicyForApp(loadDaemonLocalConfig(cfgPath), effectiveAppId).selfHeal,
      getDaemonRepoPaths: () => loadDaemonLocalConfig(cfgPath).repoPaths,
      getHttpPort: () => httpPort,
    })
    : null;
  const incidentTracker = createTrackedIncidentHandler(healer ? inc => healer.reportIncident(inc) : undefined);
  const manager = new AcpWorkerManager({
    homeDir, inbox, logger, maxConcurrentWorkers: 1,
    runner: spec.runner ?? resolvedPolicy.dispatch.runner,
    runnerCommand: spec.runnerCommand !== undefined ? spec.runnerCommand : resolvedPolicy.dispatch.runnerCommand,
    allowAutoShip: spec.allowAutoShip,
    autoReplyNeedsInfo: spec.autoReplyNeedsInfo,
    shipCommand: spec.shipCommand,
    verifyCommand: spec.verifyCommand,
    bootstrapCommand: spec.bootstrapCommand,
    highRiskReview: spec.highRiskReview,
    highRiskReviewModel: spec.highRiskReviewModel,
    promptTimeoutMs: spec.promptTimeoutMs,
    idleTimeoutMs: spec.idleTimeoutMs,
    killGraceMs: spec.killGraceMs,
    agyBin: spec.agyBin,
    executionResolver: hooks?.resolveExecution,
    onIncident: incidentTracker.onIncident,
  });

  let lastSig = '';
  let lastBeat = 0;
  const syncProgress = (force = false) => {
    const p = manager.getProgress(spec.workOrderId);
    if (!p) return;
    const sig = `${p.phase}|${p.accountSlot ?? ''}|${p.model}|${p.lastActivity ?? ''}|${p.updatedAt}`;
    const nowMs = Date.now();
    if (!force && sig === lastSig && nowMs - lastBeat < 2500) return;
    lastSig = sig;
    lastBeat = nowMs;
    try {
      writeSidecarWorkerRecord(homeDir, {
        workOrderId: spec.workOrderId,
        pid: process.pid,
        startedAt: p.startedAt,
        updatedAt: p.updatedAt,
        heartbeatAtMs: nowMs,
        phase: p.phase,
        accountSlot: p.accountSlot,
        model: p.model ?? spec.workerModel ?? 'unknown',
        lastActivity: p.lastActivity,
      });
    } catch {}
  };

  const onSigTerm = () => { void manager.cancelWorkOrder(spec.workOrderId, store).catch(() => {}); };
  const onSigUsr1 = () => { void manager.handoffWorkOrderToRex(spec.workOrderId).catch(() => {}); };
  process.on('SIGTERM', onSigTerm);
  process.on('SIGINT', onSigTerm);
  process.on('SIGUSR1', onSigUsr1);
  const timer = setInterval(() => syncProgress(false), 500);
  timer.unref?.();

  try {
    logger.info('Detached ACP worker sidecar started', { workOrderId: spec.workOrderId, pid: process.pid, model: spec.workerModel ?? null });
    const runPromise = manager.runWorkOrder(wo, {
      repoRoot: spec.repoRoot, store, logger, homeDir, inbox,
      runner: spec.runner ?? resolvedPolicy.dispatch.runner,
      runnerCommand: spec.runnerCommand !== undefined ? spec.runnerCommand : resolvedPolicy.dispatch.runnerCommand,
      workerModel: spec.workerModel,
      operatorPrompt: spec.operatorPrompt,
      replyOnShip: spec.replyOnShip,
      allowAutoShip: spec.allowAutoShip,
      autoReplyNeedsInfo: spec.autoReplyNeedsInfo,
      shipCommand: spec.shipCommand,
      verifyCommand: spec.verifyCommand,
      bootstrapCommand: spec.bootstrapCommand,
      highRiskReview: spec.highRiskReview,
      highRiskReviewModel: spec.highRiskReviewModel,
      promptTimeoutMs: spec.promptTimeoutMs,
      idleTimeoutMs: spec.idleTimeoutMs,
      killGraceMs: spec.killGraceMs,
      agyBin: spec.agyBin,
      executionResolver: hooks?.resolveExecution,
    });
    syncProgress(true);
    const res = await runPromise;
    logger.info('Detached ACP worker sidecar finished', { workOrderId: spec.workOrderId, pid: process.pid, outcome: res.outcome });
    return 0;
  } finally {
    await incidentTracker.flush(15_000);
    clearInterval(timer);
    process.off('SIGTERM', onSigTerm);
    process.off('SIGINT', onSigTerm);
    process.off('SIGUSR1', onSigUsr1);
    removeSidecarWorkerRecord(homeDir, spec.workOrderId);
    store.close();
  }
}
