import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertNotLiveStateInTest, resolveHomeDir } from './env';
import type { WorkerOptions } from './acp-worker-accounts';
import { killProcessTree } from './exec';
import type { DaemonStoreApi, WorkOrderRecord } from './types';
import type { WorkerProgress } from './worker-runtime';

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
  /** Expected substring in the process command line to guard against OS PID reuse. */
  readonly processMatch?: string;
}

type Owner = Pick<SidecarWorkerRecord, 'workOrderId' | 'executionEpoch' | 'runId'>;

export function matchesSidecarOwner(record: Owner, wo: WorkOrderRecord | null): boolean {
  return !!wo?.activeRunId && record.workOrderId === wo.id && record.executionEpoch === wo.executionEpoch
    && record.runId === wo.activeRunId;
}

/** True while the sidecar is merging, deploying, or has already pushed/deployed. */
export function isSidecarPublishing(store: DaemonStoreApi | undefined, record: Pick<SidecarWorkerRecord, 'phase' | 'runId'>): boolean {
  if (record.phase === 'shipping') return true;
  if (!store) return false;
  const run = store.runs.get(record.runId);
  const delivery = run ? store.deliveries.latest(run) : null;
  return Boolean(delivery && (delivery.status === 'merging' || delivery.status === 'deploying' || delivery.pushed || delivery.deployed));
}

/** Null when the system cannot tell. Slim Linux images have no `ps`, and BusyBox has one without `-p`. */
function commandLine(pid: number): string | null {
  try {
    if (process.platform === 'linux') return readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    const res = Bun.spawnSync(['ps', '-p', String(pid), '-o', 'command='], { stdout: 'pipe', stderr: 'ignore' });
    return res.exitCode === 0 ? res.stdout.toString() : null;
  } catch {
    return null;
  }
}

/** `match` is a part of the expected command line, because the system reuses PIDs. */
export function isOwnedProcessAlive(pid: number, match?: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    // Both ESRCH (gone) and EPERM (reused by another user) mean this PID is not ours.
    return false;
  }
  const command = match ? commandLine(pid) : null;
  return command === null || command.includes(match!);
}

const isOwnedSidecarAlive = (record: Pick<SidecarWorkerRecord, 'pid' | 'processMatch'>) =>
  isOwnedProcessAlive(record.pid, record.processMatch);

// Keep process-local hooks, clients and the store out of the serialized spec.
const settings = [
  'runnerCommand', 'operatorPrompt', 'replyOnShip', 'allowAutoShip', 'autoRecover',
  'autoReplyNeedsInfo', 'shipCommand', 'deploymentCheckCommand', 'verifyCommand', 'bootstrapCommand', 'generateCommand', 'afterMergeCommand', 'language', 'highRiskReview',
  'highRiskReviewModel', 'reviewRunner', 'resumeWorkerSession', 'resumeAccountSlot', 'promptTimeoutMs', 'idleTimeoutMs', 'orphanedTaskSettleMs', 'killGraceMs', 'agyBin',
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
  const target = resolveSidecarStatePath(homeDir, record.workOrderId);
  assertNotLiveStateInTest(target);
  mkdirSync(resolveSidecarWorkersDir(homeDir), { recursive: true, mode: 0o700 });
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
  if (!isOwnedSidecarAlive(record)) {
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

// The agent has a separate process group. Never use an explicit force-kill of
// the supervisor as evidence that the worktree is safe to hand to a new writer.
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

export function createSidecarSpec(wo: WorkOrderRecord, opts: WorkerOptions, config: DetachedWorkerConfig): WorkerSidecarSpec {
  return {
    ...config, ...Object.fromEntries(settings.map(key => [key, opts[key]])),
    workOrderId: wo.id, executionEpoch: wo.executionEpoch, runId: wo.activeRunId!,
    repoRoot: opts.repoRoot, runner: opts.runner, workerModel: opts.workerModel, homeDir: opts.homeDir,
  };
}

export function spawnDetachedWorkerSidecar(spec: WorkerSidecarSpec) {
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
      workOrderId, executionEpoch, runId, pid: child.pid, processMatch: 'worker-run', startedAt, updatedAt: startedAt,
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
