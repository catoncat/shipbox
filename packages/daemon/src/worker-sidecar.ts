import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import type { WorkerOptions } from './acp-worker-accounts';
import { defaultExecCmd, killProcessTree } from './exec';
import { isPidAlive } from './process-lock';
import type { DaemonStoreApi, WorkOrderRecord } from './types';
import { persistWorkerFailure } from './worker-result';
import { workerResult, WorkOrderHandedOffError, type AcpWorkerRunResult, type WorkerProgress } from './worker-runtime';
import { assertExecutionOwner, ExecutionOwnershipError } from './work-order-transitions';

export { createTrackedIncidentHandler, runWorkerSidecarFromSpec } from './worker-sidecar-runner';

export interface DetachedWorkerConfig {
  readonly noRex?: boolean;
  readonly dbPath: string;
  readonly baseUrl?: string;
  readonly adminToken?: string;
  readonly guiSessionId?: string | null;
}

export interface SidecarWorkerRecord extends WorkerProgress {
  readonly executionEpoch: number;
  readonly runId: string;
  readonly pid: number;
  readonly guiSessionId?: string | null;
}

type Owner = Pick<SidecarWorkerRecord, 'workOrderId' | 'executionEpoch' | 'runId'>;

export function matchesSidecarOwner(record: Owner, wo: WorkOrderRecord | null): boolean {
  return !!wo?.activeRunId && record.workOrderId === wo.id && record.executionEpoch === wo.executionEpoch
    && record.runId === wo.activeRunId;
}

// Keep process-local hooks, clients and the store out of the serialized spec.
const settings = [
  'runnerCommand', 'operatorPrompt', 'replyOnShip', 'allowAutoShip',
  'autoReplyNeedsInfo', 'shipCommand', 'deploymentCheckCommand', 'verifyCommand', 'bootstrapCommand', 'highRiskReview',
  'highRiskReviewModel', 'promptTimeoutMs', 'idleTimeoutMs', 'orphanedTaskSettleMs', 'killGraceMs', 'agyBin',
] as const;

export type WorkerSidecarSpec = Owner &
  Pick<WorkerOptions, 'runner' | 'workerModel' | 'repoRoot' | 'homeDir' | typeof settings[number]> &
  DetachedWorkerConfig;

const safeWoFilename = (workOrderId: string): string => workOrderId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 96);

export function resolveSidecarWorkersDir(homeDir = resolveHomeDir()): string {
  return path.join(path.resolve(homeDir), '.local', 'state', 'shipbox', 'workers');
}

export function resolveSidecarStatePath(homeDir: string, workOrderId: string): string {
  return path.join(resolveSidecarWorkersDir(homeDir), `${safeWoFilename(workOrderId)}.json`);
}

export function resolveSidecarLogPath(homeDir: string, workOrderId: string): string {
  return path.join(resolveSidecarWorkersDir(homeDir), `${safeWoFilename(workOrderId)}.log`);
}

export function writeSidecarWorkerRecord(homeDir: string, record: SidecarWorkerRecord): void {
  mkdirSync(resolveSidecarWorkersDir(homeDir), { recursive: true, mode: 0o700 });
  const target = resolveSidecarStatePath(homeDir, record.workOrderId);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, target);
}

export function removeSidecarWorkerRecord(homeDir: string, workOrderId: string, pid: number, runId: string): void {
  const file = resolveSidecarStatePath(homeDir, workOrderId);
  const current = parseSidecarRecord(file);
  if (current?.workOrderId !== workOrderId || current.pid !== pid || current.runId !== runId) return;
  try { unlinkSync(file); } catch {}
}

function parseSidecarRecord(file: string): SidecarWorkerRecord | null {
  try {
    const rec: SidecarWorkerRecord = JSON.parse(readFileSync(file, 'utf8'));
    return rec.workOrderId && Number.isInteger(rec.pid) && rec.pid > 0 ? rec : null;
  } catch {
    return null;
  }
}

function readLive(home: string, file: string, store?: DaemonStoreApi): SidecarWorkerRecord | null {
  const record = parseSidecarRecord(file);
  if (!record) return null;
  if (!isPidAlive(record.pid)) {
    removeSidecarWorkerRecord(home, record.workOrderId, record.pid, record.runId);
    return null;
  }
  return !store || matchesSidecarOwner(record, store.getWorkOrder(record.workOrderId)) ? record : null;
}

export function getLiveSidecarWorker(home: string, id: string, store?: DaemonStoreApi) {
  const record = readLive(home, resolveSidecarStatePath(home, id), store);
  return record?.workOrderId === id ? record : null;
}

export function listLiveSidecarWorkers(home = resolveHomeDir(), store?: DaemonStoreApi) {
  const dir = resolveSidecarWorkersDir(home);
  const live = new Map<string, SidecarWorkerRecord>();
  let names: string[];
  try { names = readdirSync(dir); } catch { return live; }
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('spec-')) continue;
    const record = readLive(home, path.join(dir, name), store);
    if (record) live.set(record.workOrderId, record);
  }
  return live;
}

export async function signalSidecarWorker(
  homeDir: string, { workOrderId, pid, runId }: SidecarWorkerRecord, signal: 'SIGTERM' | 'SIGUSR1' | 'SIGKILL',
) {
  // The parent may already have revoked the run. Match the process on disk.
  const ownsRecord = () => {
    const live = getLiveSidecarWorker(homeDir, workOrderId);
    return live?.pid === pid && live.runId === runId;
  };
  if (!ownsRecord()) return true;
  if (signal === 'SIGKILL') {
    killProcessTree(pid, 'SIGKILL');
  } else {
    try {
      process.kill(pid, signal);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }
  const deadline = Date.now() + (signal === 'SIGTERM' ? 4000 : signal === 'SIGKILL' ? 1500 : 3000);
  while (ownsRecord()) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(60);
  }
  return true;
}

function spawnDetachedWorkerSidecar(spec: WorkerSidecarSpec) {
  const { workOrderId, executionEpoch, runId, homeDir, workerModel } = spec;
  const dir = resolveSidecarWorkersDir(homeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const safeId = safeWoFilename(workOrderId);
  const specPath = path.join(dir, `spec-${safeId}-${safeWoFilename(runId)}.json`);
  const logPath = resolveSidecarLogPath(homeDir, workOrderId);
  const fd = openSync(logPath, 'a', 0o600);
  const cli = path.resolve(import.meta.dir, '../../cli/src/main.ts');
  try {
    writeFileSync(specPath, JSON.stringify(spec), { mode: 0o600 });
    const child = Bun.spawn([process.execPath, cli, 'daemon', 'worker-run', '--spec', specPath], {
      cwd: spec.repoRoot, detached: true, stdin: 'ignore', stdout: fd, stderr: fd,
    });
    child.unref();
    const startedAt = new Date().toISOString();
    writeSidecarWorkerRecord(homeDir, {
      workOrderId, executionEpoch, runId, pid: child.pid, startedAt, updatedAt: startedAt,
      ...(spec.guiSessionId ? { guiSessionId: spec.guiSessionId } : {}),
      phase: 'starting_acp', accountSlot: null, model: workerModel,
      lastActivity: '独立 Worker 进程启动中…',
    });
    return { pid: child.pid, exited: child.exited, logPath };
  } catch (error) {
    rmSync(specPath, { force: true });
    throw error;
  } finally {
    closeSync(fd);
  }
}

export async function launchAndWatchDetachedSidecar(input: {
  readonly wo: WorkOrderRecord;
  readonly opts: WorkerOptions;
  readonly config: DetachedWorkerConfig;
  readonly signal: AbortSignal;
  readonly isDisposed: () => boolean;
  readonly acquireSlot: () => Promise<void> | null;
  readonly onSpawned: () => void;
}): Promise<AcpWorkerRunResult> {
  const { wo, opts, config, signal } = input;
  const { homeDir, store, logger, workerModel } = opts;
  const spec: WorkerSidecarSpec = {
    ...config, ...Object.fromEntries(settings.map(key => [key, opts[key]])),
    workOrderId: wo.id, executionEpoch: wo.executionEpoch, runId: wo.activeRunId!,
    repoRoot: opts.repoRoot, runner: opts.runner, workerModel, homeDir,
  };
  try {
    const waiting = input.acquireSlot();
    if (waiting) await waiting;
    signal.throwIfAborted();
    const { pid, exited, logPath } = store.atomic(() => {
      assertExecutionOwner(store, wo.id, wo.executionEpoch);
      return spawnDetachedWorkerSidecar(spec);
    });
    input.onSpawned();
    logger.info('Spawned detached ACP worker sidecar', { appId: wo.appId, workOrderId: wo.id, pid, model: workerModel, logPath });
    // The spawning daemon can await the OS directly. Only a successor needs
    // the on-disk record to discover this worker.
    const stopWatching = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    await Promise.race([exited, stopWatching]);
    if (input.isDisposed()) return workerResult(wo);
    const current = store.getWorkOrder(wo.id) ?? wo;
    if (!signal.aborted && current.activeRunId === wo.activeRunId) throw new Error('后台任务意外停止');
    if (current.status === 'needs_human' && current.workerError) return workerResult(current, 'failed', null, current.workerError);
    return workerResult(current);
  } catch (error) {
    if (error instanceof ExecutionOwnershipError || signal.reason instanceof WorkOrderHandedOffError) {
      return workerResult(store.getWorkOrder(wo.id) ?? wo);
    }
    return persistWorkerFailure({
      repoRoot: opts.repoRoot, logger, onIncident: signal.aborted ? undefined : opts.onIncident,
      wo, store, worktreePath: null, execCmd: defaultExecCmd, wasCancelled: signal.aborted && !input.isDisposed(),
      errorMsg: error instanceof Error ? error.message : String(error),
    });
  }
}
