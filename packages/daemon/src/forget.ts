import { Database } from 'bun:sqlite';
import { existsSync, globSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { listDaemonBackups } from './daemon-backup';
import { errMsg } from './env';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { isDiscussionActive } from './investigate';
import { resolveLaunchAgentPaths } from './launchd';
import type { AcpWorkerManager } from './plugin-acp-worker';
import { cleanupOrderCustomer } from './order-customer';
import { dropSupersededRefs } from './recovery-rebuild';
import { eraseOrderText } from './store-erase';
import type { DaemonEvent, DaemonLogger, DaemonStoreApi, WorkOrderRecord } from './types';
import { isUndoing } from './undo';
import { collectWorkOrderThreadIds } from './work-order-state';
import { isTerminalWorkOrderStatus, transitionWorkOrder } from './work-order-transitions';
import { readAgyTranscript } from './worker-orphaned-task';
import { discardWorktree, Git, resolveWorktreePath, sanitizeWorktreeBranch } from './worktree';

const PREFIX = 'forget:';
/** An agent may still write to a session that changed this recently. */
const QUIET_MS = 10 * 60_000;

interface Deleted {
  readonly threadId: string;
  /** The person only commented. The feedback belongs to somebody else and stays. */
  readonly remains: boolean;
  readonly assetIds: readonly string[];
}

export interface ForgetOptions {
  readonly store: DaemonStoreApi;
  readonly homeDir: string;
  readonly workerManager: Pick<AcpWorkerManager, 'cancelWorkOrder' | 'isRunning'>;
  readonly resolveRepoRoot: (appId: string) => string | null;
  readonly execCmd?: ExecCmdFn;
  readonly logger?: DaemonLogger;
}

/** The inbox deleted feedback. Written down, because an order may have to finish before its text can go. */
export function rememberDeletion(store: DaemonStoreApi, { threadId, payload }: DaemonEvent) {
  const deleted: Deleted = {
    threadId, remains: payload.remains === true,
    assetIds: Array.isArray(payload.assetIds) ? payload.assetIds.filter(id => typeof id === 'string') : [],
  };
  store.writeValue(PREFIX + threadId, JSON.stringify(deleted));
}

/** Removes what this computer keeps about deleted feedback. Orders that still need it are tried again with the next call. */
export async function forgetDeletedFeedback(opts: ForgetOptions): Promise<number> {
  const { store, homeDir, logger } = opts;
  const pending = store.listValues(PREFIX);
  if (!pending.length) return 0;
  const done: string[] = [];
  let erased = false;
  for (const [key, value] of pending) {
    try {
      const result = await forget(JSON.parse(value) as Deleted, opts);
      erased ||= result.erased;
      if (result.done) done.push(key);
    } catch (error) {
      logger?.warn('Could not remove deleted feedback yet', { threadId: key.slice(PREFIX.length), error: errMsg(error) });
    }
  }
  if (erased) {
    // Once for all of them. A retention time can delete hundreds at once.
    editBackups(homeDir, db => db.run('VACUUM'));
    store.compact();
  }
  for (const key of done) store.deleteValue(key);
  return done.length;
}

function editBackups(homeDir: string, change: (db: Database) => void) {
  for (const { dir } of listDaemonBackups(homeDir)) {
    const file = path.join(dir, 'daemon.db');
    if (!existsSync(file)) continue;
    const db = new Database(file);
    try { change(db); } finally { db.close(); }
  }
}

async function forget({ threadId, remains, assetIds }: Deleted, opts: ForgetOptions): Promise<{ readonly done: boolean; readonly erased: boolean }> {
  const { store, homeDir } = opts;
  const later = { done: false, erased: false };
  const orders = store.workOrderIdsForThread(threadId).map(id => store.getWorkOrder(id)!);
  let waiting = false;
  const ready: WorkOrderRecord[] = [];
  for (const order of orders) {
    const family = [order, ...store.listChildWorkOrders(order.id)];
    const shared = remains || collectWorkOrderThreadIds(order).some(id => id !== threadId);
    if (family.some(o => isUndoing(o.id) || isDiscussionActive(o.id) || isDeploying(store, o))
      || (!isTerminalWorkOrderStatus(order.status) && (shared || family.some(o => o.manualControl)))) {
      waiting = true;
      continue;
    }
    // Children first. An order with open children cannot close.
    for (const open of family.toReversed()) await dropOrder(open.id, opts);
    ready.push(...family);
  }
  const ids = ready.map(order => order.id);
  const recorded = store.agentSessions(ids);
  if (store.listOpenWorkOrders().some(order => order.acpSessionId && recorded.includes(order.acpSessionId))) return later;
  const sessions = sessionFiles(homeDir, recorded);
  if (sessions.some(isBeingWritten)) return later;
  for (const file of sessions) rmSync(file, { recursive: true, force: true });
  for (const order of ready) await discardCheckout(order, opts);
  removeStateFiles(homeDir, ids, threadId);
  removeCachedUploads(homeDir, [threadId, ...assetIds]);
  if (ids.length) {
    editBackups(homeDir, db => eraseOrderText(db, ids, remains ? null : threadId));
    store.eraseOrders(ids, remains ? null : threadId);
  }
  return { done: !waiting, erased: ids.length > 0 };
}

/** A directory only shows when files were added to it, and each agent also keeps a file it writes to all the time. */
function isBeingWritten(file: string) {
  const stat = statSync(file, { throwIfNoEntry: false });
  return !!stat?.isFile() && Date.now() - stat.mtimeMs < QUIET_MS;
}

function isDeploying(store: DaemonStoreApi, { activeRunId }: WorkOrderRecord) {
  const run = activeRunId && store.runs.get(activeRunId);
  return !!run && store.deliveries.latest(run)?.status === 'deploying';
}

async function dropOrder(id: string, { store, workerManager }: ForgetOptions) {
  if (workerManager.isRunning(id)) await workerManager.cancelWorkOrder(id, store);
  const { status, appId, title, track, executionEpoch } = store.getWorkOrder(id)!;
  if (isTerminalWorkOrderStatus(status)) return;
  transitionWorkOrder(store, { id, appId, title, track, status: 'dropped' }, { expectedEpoch: executionEpoch, skipParentSync: true });
}

async function discardCheckout({ id, appId, worktreePath }: WorkOrderRecord, { homeDir, resolveRepoRoot, execCmd = defaultExecCmd }: ForgetOptions) {
  const repoRoot = resolveRepoRoot(appId);
  if (!repoRoot || !existsSync(repoRoot)) return;
  const blocked = await cleanupOrderCustomer(homeDir, appId, id, repoRoot, execCmd);
  if (blocked) throw new Error('待删除工单的客户工作树仍有改动或无法核实，已保留现场。');
  const cwd = resolveWorktreePath(homeDir, appId, id), branch = sanitizeWorktreeBranch(id);
  const git = new Git(repoRoot, execCmd);
  if (worktreePath || existsSync(cwd) || await git.rev(`refs/heads/${branch}`)) await discardWorktree(repoRoot, cwd, branch, execCmd);
  await dropSupersededRefs(git, id);
}

/** Session logs of the agents that worked on these orders, in every account of this user. */
function sessionFiles(homeDir: string, recorded: readonly string[]): string[] {
  const homes = [homeDir, ...readdirSync(homeDir).filter(name => /^\.agy-\d+$/.test(name)).map(name => path.join(homeDir, name))];
  const ids = new Set(recorded.filter(id => /^[a-zA-Z0-9_-]{16,}$/.test(id)));
  const files = new Set<string>();
  // Set iteration also visits the sub-agents added on the way.
  for (const id of ids) {
    for (const home of homes) {
      const brain = path.join(home, '.gemini/antigravity-cli/brain', id);
      if (existsSync(brain)) {
        for (const child of readAgyTranscript(path.join(brain, '.system_generated/logs/transcript.jsonl'), { maxBytes: Infinity }).children) ids.add(child);
      }
      for (const pattern of [
        `.gemini/antigravity-cli/{annotations,brain,conversations}/${id}*`, `.claude/projects/*/${id}*`,
        `.codex/sessions/*/*/*/*${id}*`, `.pi/agent/sessions/*/*${id}*`,
      ]) for (const file of globSync(pattern, { cwd: home })) files.add(path.join(home, file));
    }
  }
  return [...files];
}

function removeStateFiles(homeDir: string, orderIds: readonly string[], threadId: string) {
  const { stateDir } = resolveLaunchAgentPaths(homeDir);
  // One id can be the beginning of another.
  const names = orderIds.map(id => new RegExp(`${id.replace(/[^a-zA-Z0-9_-]/g, '_')}(?![a-zA-Z0-9_])`));
  const list = (dir: string) => existsSync(dir) ? readdirSync(dir).map(name => path.join(dir, name)) : [];
  for (const file of ['proofs', 'note-files', 'failed-output', 'workers', 'research', 'incidents'].flatMap(dir => list(path.join(stateDir, dir)))) {
    if (names.some(name => name.test(path.basename(file)))) rmSync(file, { recursive: true, force: true });
  }
  // These describe several orders at once.
  for (const file of [...list(stateDir).filter(name => path.basename(name).startsWith('requirements-brief-')), ...list(path.join(stateDir, 'incidents'))]) {
    const text = readFileSync(file, 'utf8');
    if (text.includes(threadId) || names.some(name => name.test(text))) rmSync(file);
  }
}

/** The CLI keeps the screenshots it showed to an agent. */
function removeCachedUploads(homeDir: string, ids: readonly string[]) {
  const dir = process.env.SHIPBOX_CACHE_DIR?.trim() || path.join(homeDir, '.cache/shipbox/shots');
  for (const name of existsSync(dir) ? readdirSync(dir) : []) if (ids.includes(path.parse(name).name)) rmSync(path.join(dir, name));
}
