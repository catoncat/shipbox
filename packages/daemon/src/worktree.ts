import { constants, existsSync, globSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import path from 'node:path';
import { parseRepoShipboxConfig } from '@shipbox/core';
import { requiresCustomer } from './customer-binding';
import { classifyDeployFailure } from './deploy-classifier';
import type { ExecCmdFn } from './exec';
import { handoffProbe, resolveHandoffHost } from './handoff-host';
import { isTerminalRef, withdrawTerminal } from './handoff-terminal';
import { isHandoffRef, type HandoffHost } from './handoff-window';
import { describeInstallFailure } from './install-failure';
import type { DaemonLogger } from './types';

export const sanitizeWorktreeSeg = (raw: string) =>
  raw.trim().replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '') || 'item';
export const sanitizeWorktreeBranch = (id: string) => `shipbox/${sanitizeWorktreeSeg(id)}`;
export const resolveManagedWorktreesBase = (home: string) => path.resolve(home, '.local/state/shipbox/worktrees');
export const resolveWorktreePath = (home: string, appId: string, id: string) =>
  path.join(resolveManagedWorktreesBase(home), sanitizeWorktreeSeg(appId), sanitizeWorktreeSeg(id));
export const isManagedWorktreePath = (home: string, dir: string) =>
  path.resolve(dir).startsWith(resolveManagedWorktreesBase(home) + path.sep);

export const mainBranches = ['main', 'master'];

/** An empty result is meaningful (clean status). Only a failed command returns null. */
export class Git {
  constructor(readonly cwd: string, readonly exec: ExecCmdFn) {}

  run(...args: string[]) {
    return this.exec('git', args, { cwd: this.cwd })
      .catch(error => ({ stdout: '', stderr: String(error), exitCode: 1 }));
  }

  async output(...args: string[]) {
    const result = await this.run(...args);
    return result.exitCode === 0 ? result.stdout.trimEnd() : null;
  }

  async rev(ref = 'HEAD'): Promise<string | null> {
    return await this.output('rev-parse', '--verify', ref) || null;
  }

  status() { return this.output('status', '--porcelain', '--untracked-files=normal'); }

  /** A single Git snapshot names the branch and commit, including otherwise hidden untracked work. */
  async cleanHead(branch: string) {
    const state = await this.output('status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--untracked-files=normal');
    const lines = state?.split('\n');
    if (!lines?.includes(`# branch.head ${branch}`) || lines.some(line => !line.startsWith('# '))) return null;
    return lines[0].match(/^# branch\.oid ([a-f0-9]+)$/)?.[1] ?? null;
  }

  origin() { return this.output('remote', 'get-url', 'origin'); }
  branch() { return this.output('rev-parse', '--abbrev-ref', 'HEAD'); }
  /** A dropped connection gets two more tries. Anything else fails at once. */
  async fetch(branch: string, delaysMs: readonly number[] = [1_000, 4_000]) {
    for (let attempt = 0; ; attempt++) {
      const result = await this.run('fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
      if (!result.exitCode || attempt >= delaysMs.length) return result;
      if (classifyDeployFailure({ message: result.stderr }).recovery !== 'retry_environment') return result;
      await Bun.sleep(delaysMs[attempt]!);
    }
  }

  async contains(sha: string, ref = 'HEAD') {
    return (await this.run('merge-base', '--is-ancestor', sha, ref)).exitCode === 0;
  }

  async conflicts() {
    const names = await this.output('diff', '--name-only', '--diff-filter=U', '-z');
    return names?.split('\0').filter(Boolean) ?? [];
  }

  async main(current: string) {
    if (mainBranches.includes(current)) return current;
    const remote = (await this.output('symbolic-ref', '--short', 'refs/remotes/origin/HEAD'))?.replace(/^origin\//, '');
    if (remote && mainBranches.includes(remote)) return remote;
    for (const branch of mainBranches) if (await this.rev(`refs/remotes/origin/${branch}`)) return branch;
    return 'main';
  }
}

export const readGitHead = (cwd: string, exec: ExecCmdFn) => new Git(cwd, exec).rev();

/** A clean local main can still contain somebody else's unpublished work. */
export async function resolveLatestMainTarget(git: Git, main: string, refresh = true) {
  if (await git.origin()) {
    if (refresh) await git.fetch(main);
    const ref = `origin/${main}`;
    const sha = await git.rev(`refs/remotes/${ref}`);
    if (sha) return { ref, sha };
  }
  const local = await git.rev(`refs/heads/${main}`);
  return local ? { ref: main, sha: local } : null;
}

export const ORB_LOCAL_WORK = '远端工具无法接续本地改动或未合入的提交，请先在本地继续。';

/** The orb starts at main and cannot see the local checkout. Check again after preparing it and before importing results. */
export async function canTransferToOrb(
  worktreePath: string, branch: string, exec: ExecCmdFn, baseHead?: string | null,
) {
  const git = new Git(worktreePath, exec);
  const head = await git.cleanHead(branch);
  if (!head) return false;
  if (baseHead !== undefined) return head === baseHead;
  const base = await resolveLatestMainTarget(git, await git.main(branch), false);
  return Boolean(base && await git.contains(head, base.sha));
}

const worktreeOps = new Map<string, Promise<unknown>>();

async function withRepoWorktreeLock<T>(root: string, fn: () => Promise<T>) {
  const key = path.resolve(root);
  const previous = worktreeOps.get(key) ?? Promise.resolve();
  const current = previous.then(fn, fn);
  worktreeOps.set(key, current);
  try { return await current; }
  finally { if (worktreeOps.get(key) === current) worktreeOps.delete(key); }
}

interface BootstrapWorktreeOptions {
  readonly bootstrapCommand?: string | null;
}

function trustedLinks(root: string): readonly string[] {
  try {
    const raw = JSON.parse(readFileSync(path.join(root, '.shipbox.json'), 'utf8'));
    return parseRepoShipboxConfig(raw).worktree?.linkIgnoredPaths ?? [];
  } catch { return []; }
}

async function linkIgnoredPaths(repoRoot: string, git: Git, links: string[]) {
  const root = realpathSync(repoRoot);
  const tree = realpathSync(git.cwd);
  const database = /\.(?:sqlite3?|db)(?:-wal|-shm)?$/i;
  for (const rel of new Set(links)) {
    if (database.test(rel)) continue;
    const src = path.resolve(root, rel);
    const dst = path.resolve(tree, rel);
    if (!src.startsWith(root + path.sep) || !dst.startsWith(tree + path.sep) || !existsSync(src) || existsSync(dst)) continue;
    if ((await git.run('check-ignore', '-q', '--', rel)).exitCode !== 0) continue;
    try {
      const target = realpathSync(src);
      if (!target.startsWith(root + path.sep) || database.test(target)) continue;
      const parent = path.dirname(dst);
      mkdirSync(parent, { recursive: true });
      const actual = realpathSync(parent);
      if (actual === tree || actual.startsWith(tree + path.sep)) symlinkSync(target, dst);
    } catch { /* Optional local link. Never replace an existing entry. */ }
  }
}

/** `npm ci` deletes node_modules first, so a shared copy would only cost time. */
const installers = [
  { manager: 'pnpm', locks: ['pnpm-lock.yaml'], args: ['install', '--frozen-lockfile', '--prefer-offline'], reuses: true },
  { manager: 'bun', locks: ['bun.lock', 'bun.lockb'], args: ['install', '--frozen-lockfile'], reuses: true },
  { manager: 'npm', locks: ['package-lock.json'], args: ['ci', '--prefer-offline', '--no-audit', '--no-fund'], reuses: false },
] as const;

/** The copy shares its disk blocks with the original until one side changes. Filesystems without that start from an empty folder. */
async function shareInstalled(from: string, to: string) {
  if (!lstatSync(from, { throwIfNoEntry: false })?.isDirectory()) return;
  await cp(from, to, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE_FORCE })
    .catch(() => rmSync(to, { recursive: true, force: true }));
}

/** Clone ignored dependency folders with copy-on-write so each checkout keeps its own caches even under trailing-slash ignore rules. */
async function cloneIgnoredDirectories(repoRoot: string, git: Git, dirs: readonly string[]) {
  const root = realpathSync(repoRoot);
  const tree = realpathSync(git.cwd);
  for (const rel of new Set(dirs)) {
    const src = path.resolve(root, rel);
    const dst = path.resolve(tree, rel);
    if (!src.startsWith(root + path.sep) || !dst.startsWith(tree + path.sep)) continue;
    if (!lstatSync(src, { throwIfNoEntry: false })?.isDirectory() || lstatSync(dst, { throwIfNoEntry: false })) continue;
    const parent = path.dirname(dst);
    if (!existsSync(parent)) continue;
    const actual = realpathSync(parent);
    if (actual !== tree && !actual.startsWith(tree + path.sep)) continue;
    // A real directory matches trailing-slash .gitignore rules such as `**/node_modules/` before `dst` exists.
    if ((await git.run('check-ignore', '-q', '--', `${rel.replace(/\/+$/, '')}/`)).exitCode !== 0) continue;
    const target = realpathSync(src);
    if (!target.startsWith(root + path.sep)) continue;
    await shareInstalled(target, dst);
  }
}

/** Returns what went wrong, or null. The caller decides whether that matters, because a setup script can be optional. */
export async function bootstrapWorktreeDependencies(
  repoRoot: string, cwd: string, exec: ExecCmdFn, logger?: DaemonLogger, opts?: BootstrapWorktreeOptions,
): Promise<string | null> {
  const git = new Git(cwd, exec);
  const shared = requiresCustomer(repoRoot) || requiresCustomer(cwd);
  if (shared && ['.env', '.env.local'].some(name => lstatSync(path.join(cwd, name), { throwIfNoEntry: false }))) {
    throw new Error('共享产品工作树中存在实例环境文件，请使用独立的工作树。');
  }
  const links = shared ? [] : ['.env', '.env.local', ...trustedLinks(repoRoot)];
  const configured = opts?.bootstrapCommand?.trim();
  const run = (cmd: string, ...args: string[]) => exec(cmd, args, { cwd })
    .catch(error => ({ exitCode: 1, stdout: '', stderr: String(error) }));
  const hook = 'scripts/ensure-worktree.ts';
  const hasHook = existsSync(path.join(repoRoot, hook)) && existsSync(path.join(cwd, hook));
  // A project's own setup script decides for itself, except that pnpm has always gone first.
  const installer = installers.find(({ manager, locks }) =>
    (manager === 'pnpm' || !hasHook) && locks.some(lock => existsSync(path.join(cwd, lock))));
  let result;
  let step = 'bootstrapCommand';
  if (configured) {
    result = await run('sh', '-lc', configured);
  } else if (installer) {
    // Every checkout owns its folder. A failed installation can leave an incomplete one behind.
    const { manager, args, reuses } = installer;
    const modules = path.join(cwd, 'node_modules');
    const incomplete = path.join(modules, '.shipbox-install-failed');
    if (!existsSync(modules) || existsSync(incomplete)) {
      step = `${manager} ${args[0]}`;
      if (reuses && !existsSync(modules)) await shareInstalled(path.join(repoRoot, 'node_modules'), modules);
      result = await run(manager, ...args);
      if (result.exitCode && /not found|enoent/i.test(result.stderr + result.stdout)) {
        result = await run('sh', '-lc', [manager, ...args].join(' '));
      }
      if (!result.exitCode) rmSync(incomplete, { force: true });
      else if (existsSync(modules)) writeFileSync(incomplete, '');
    }
  } else {
    const modules = globSync(['node_modules', '*/node_modules', '{apps,packages,services}/*/node_modules'], { cwd: repoRoot });
    await cloneIgnoredDirectories(repoRoot, git, modules);
    if (hasHook) {
      const bun = /bun/i.test(path.basename(process.execPath)) ? process.execPath : Bun.which('bun') ?? 'bun';
      step = hook;
      result = await run(bun, hook);
    }
    links.push(...modules);
  }
  const failure = result?.exitCode ? describeInstallFailure(step, result) : null;
  if (failure) logger?.warn('Worktree bootstrap failed', { cwd, detail: failure });
  await linkIgnoredPaths(repoRoot, git, links);
  return failure;
}

export function ensureWorktree(
  repoRoot: string, worktreePath: string, branchName: string, execCmd: ExecCmdFn,
  logger?: DaemonLogger, opts?: BootstrapWorktreeOptions,
) {
  return withRepoWorktreeLock(repoRoot, async () => {
    const repo = new Git(repoRoot, execCmd);
    const wt = new Git(worktreePath, execCmd);
    const created = !existsSync(path.join(worktreePath, '.git')) || !await wt.rev();
    if (!created && requiresCustomer(repoRoot)) await checkCustomerWorktree(repo, worktreePath, branchName);
    const main = await repo.main(await repo.branch() ?? '');
    const baseHead = (await resolveLatestMainTarget(repo, main, created))?.sha ?? await repo.rev();
    if (created) {
      if (!baseHead) throw new Error('Cannot determine the worktree base commit');
      mkdirSync(path.dirname(worktreePath), { recursive: true });
      await repo.run('worktree', 'prune');
      const existing = await repo.rev(`refs/heads/${branchName}`);
      const add = existing && !await repo.contains(existing, baseHead)
        ? await repo.run('worktree', 'add', worktreePath, branchName)
        : await repo.run('worktree', 'add', '-B', branchName, worktreePath, baseHead);
      if (add.exitCode) throw new Error(`git worktree add failed (${add.exitCode}): ${add.stderr.trim() || add.stdout.trim()}`);
    } else if (baseHead && await wt.branch() === branchName && await wt.status() === '') {
      const wtHead = await wt.rev();
      if (wtHead && wtHead !== baseHead && await repo.contains(wtHead, baseHead)) {
        await wt.run('reset', '--hard', baseHead);
      }
    }
    const installError = await bootstrapWorktreeDependencies(repoRoot, worktreePath, execCmd, logger, opts);
    return { created, baseHead, installError };
  });
}

/** Removes a checkout that only the daemon writes to, whatever it holds. */
export function discardWorktree(repoRoot: string, worktreePath: string, branchName: string, execCmd: ExecCmdFn) {
  return withRepoWorktreeLock(repoRoot, async () => {
    const repo = new Git(repoRoot, execCmd);
    if (existsSync(worktreePath)) await repo.run('worktree', 'remove', '--force', worktreePath);
    rmSync(worktreePath, { recursive: true, force: true });
    await repo.run('worktree', 'prune');
    if (await repo.rev(`refs/heads/${branchName}`)) await repo.run('branch', '-D', branchName);
  });
}

export async function capturePartialWorktreeSummary(worktreePath: string, execCmd: ExecCmdFn) {
  const status = await new Git(worktreePath, execCmd).status();
  return status ? `[Partial worktree edits preserved at ${worktreePath}]\n\ngit status:\n${status.slice(0, 1000)}` : null;
}

type CleanupReason = 'outside_managed_root' | 'already_removed' | 'merged_and_cleaned' | 'empty_and_cleaned'
  | 'kept_dirty' | 'kept_unmerged' | 'kept_in_use' | 'kept_error';

export interface WorktreeCleanupResult {
  readonly cleaned: boolean;
  readonly reason: CleanupReason;
  readonly mergedIntoHead: boolean;
  readonly dirtyStatus?: string;
}

interface CleanupWorktreeOptions {
  readonly homeDir: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branchName?: string;
  readonly baseHead?: string | null;
  readonly expectedHead?: string | null;
  readonly sessionRef?: string | null;
  readonly handoffHost?: HandoffHost | null;
  readonly assertOwner?: () => void;
  readonly execCmd: ExecCmdFn;
  readonly logger?: DaemonLogger;
}

/** A developer's current checkout may be a feature branch. Only a mainline ref proves delivery. */
async function containingMain(repo: Git, head: string) {
  for (const prefix of ['refs/heads/', 'refs/remotes/origin/']) {
    for (const branch of mainBranches) {
      const tip = await repo.rev(prefix + branch);
      if (tip && await repo.contains(head, tip)) return { tip, remote: prefix === 'refs/remotes/origin/' };
    }
  }
  return null;
}

export async function cleanupWorktreeIfSafe(opts: CleanupWorktreeOptions): Promise<WorktreeCleanupResult> {
  const { homeDir, repoRoot, worktreePath, branchName, execCmd, expectedHead, assertOwner } = opts;
  const keep = (reason: CleanupReason, mergedIntoHead = false) => ({ cleaned: false, reason, mergedIntoHead });
  if (!isManagedWorktreePath(homeDir, worktreePath)) return keep('outside_managed_root');
  // An agent in a handoff window still needs its working directory after the ship command returns.
  const ref = opts.sessionRef ?? null;
  // Nobody ran the command for a day, so nobody is in the directory of this finished order.
  if (isTerminalRef(ref)) withdrawTerminal(homeDir, ref, 24 * 60 * 60_000);
  if (isHandoffRef(ref) && await handoffProbe(resolveHandoffHost(opts), homeDir)(ref, null) !== 'closed') {
    return keep('kept_in_use');
  }
  return withRepoWorktreeLock<WorktreeCleanupResult>(repoRoot, async () => {
    const repo = new Git(repoRoot, execCmd);
    let reason: CleanupReason = 'already_removed';
    let remote = false;
    if (existsSync(worktreePath)) {
      const wt = new Git(worktreePath, execCmd);
      const dirtyStatus = await wt.status();
      if (dirtyStatus === null) return keep('kept_error');
      if (dirtyStatus) return { ...keep('kept_dirty'), dirtyStatus };
      if (branchName && await wt.branch() !== branchName) return keep('kept_error');
      const head = await wt.rev();
      if (!head || (expectedHead && head !== expectedHead)) return keep('kept_error');
      const main = await containingMain(repo, head);
      if (!main) return keep('kept_unmerged');
      assertOwner?.();
      await repo.run('worktree', 'remove', worktreePath);
      if (existsSync(worktreePath)) return keep('kept_error', true);
      reason = head === opts.baseHead || head === main.tip ? 'empty_and_cleaned' : 'merged_and_cleaned';
      remote = main.remote;
    } else {
      assertOwner?.();
      await repo.run('worktree', 'prune');
    }
    if (branchName && (!expectedHead || await repo.rev(`refs/heads/${branchName}`) === expectedHead)) {
      assertOwner?.();
      await repo.run('branch', remote ? '-D' : '-d', branchName);
    }
    assertOwner?.();
    const parent = path.dirname(worktreePath);
    if (isManagedWorktreePath(homeDir, parent)) {
      try { rmdirSync(parent); } catch { /* Other worktrees still exist. */ }
    }
    return { cleaned: true, reason, mergedIntoHead: true };
  });
}

export async function findBranchWorktree(repo: Git, branchName: string): Promise<string | null> {
  const raw = await repo.output('worktree', 'list', '--porcelain');
  if (!raw) return null;
  const target = `branch refs/heads/${branchName}`;
  for (const stanza of raw.split(/\r?\n\r?\n/)) {
    const lines = stanza.split(/\r?\n/);
    const wtLine = lines.find(line => line.startsWith('worktree '));
    if (wtLine && lines.includes(target)) {
      const wtPath = wtLine.slice('worktree '.length);
      if (existsSync(wtPath)) return wtPath;
    }
  }
  return null;
}

export async function checkCustomerWorktree(repo: Git, cwd: string, branch: string) {
  const registered = await findBranchWorktree(repo, branch);
  if (!registered || realpathSync(registered) !== realpathSync(cwd)) {
    throw new Error('工单分支不属于当前产品仓的工作树。');
  }
}

export async function findWorkOrderMergeCommit(
  root: string, sha: string | null, exec: ExecCmdFn,
): Promise<{ readonly mergeSha: string; readonly committedAtSec: number | null } | null> {
  const git = new Git(root, exec);
  if (!sha || !mainBranches.includes(await git.branch() ?? '')) return null;
  const merges = await git.output('rev-list', '--merges', '--parents', '-n', '50', 'HEAD');
  const match = merges?.split('\n').find(line => line.split(' ').slice(2).includes(sha));
  if (!match) return null;
  const mergeSha = match.split(' ')[0]!;
  const rawTs = await git.output('show', '-s', '--format=%ct', mergeSha);
  const parsed = rawTs && /^\d+$/.test(rawTs.trim()) ? Number(rawTs.trim()) : null;
  return { mergeSha, committedAtSec: parsed };
}

/** Whether a later revision still carries the change that `head` merged. */
export async function liveRevisionMatch(
  repo: Git, head: string, observedSha: string,
): Promise<'exact' | 'descendant' | 'reverted' | 'overwritten' | false> {
  if (observedSha === head) return 'exact';
  if (!await repo.contains(head, observedSha)) return false;
  const parent = await repo.rev(`${head}^1`);
  if (!parent) return false;
  const [headTree, parentTree, observedTree] = await Promise.all([
    repo.rev(`${head}^{tree}`), repo.rev(`${parent}^{tree}`), repo.rev(`${observedSha}^{tree}`),
  ]);
  if (!headTree || !parentTree || !observedTree) return false;
  if (headTree !== parentTree) {
    const res = await repo.run('merge-tree', '--write-tree', `--merge-base=${head}`, observedSha, parent);
    if (res.exitCode !== 0) return 'overwritten';
    if (res.stdout.trim() === observedTree) return 'reverted';
  }
  return 'descendant';
}
