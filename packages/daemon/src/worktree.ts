import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, rmdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { parseRepoShipboxConfig } from '@shipbox/core';
import type { ExecCmdFn } from './exec';
import type { DaemonLogger } from './types';

export type WorktreeCleanupReason =
  | 'outside_managed_root'
  | 'already_removed'
  | 'merged_and_cleaned'
  | 'empty_and_cleaned'
  | 'kept_dirty'
  | 'kept_unmerged'
  | 'kept_error';

export interface WorktreeCleanupResult {
  readonly cleaned: boolean;
  readonly reason: WorktreeCleanupReason;
  readonly mergedIntoHead: boolean;
}

export const sanitizeWorktreeSeg = (raw: string): string => {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '');
  return cleaned || 'item';
};

export const sanitizeWorktreeBranch = (workOrderId: string): string => `shipbox/${sanitizeWorktreeSeg(workOrderId)}`;

export function resolveManagedWorktreesBase(homeDir: string): string {
  return path.resolve(homeDir, '.local', 'state', 'shipbox', 'worktrees');
}

export function resolveWorktreePath(homeDir: string, appId: string, workOrderId: string): string {
  const base = resolveManagedWorktreesBase(homeDir);
  const target = path.resolve(base, sanitizeWorktreeSeg(appId), sanitizeWorktreeSeg(workOrderId));
  if (!target.startsWith(`${base}${path.sep}`)) throw new Error(`Worktree path escapes base directory: ${target}`);
  return target;
}

export function isManagedWorktreePath(homeDir: string, worktreePath: string): boolean {
  const base = resolveManagedWorktreesBase(homeDir);
  const resolved = path.resolve(worktreePath);
  return resolved.startsWith(`${base}${path.sep}`);
}

export async function readGitRev(dir: string, rev: string, execCmd: ExecCmdFn): Promise<string | null> {
  if (!existsSync(dir)) return null;
  const res = await execCmd('git', ['rev-parse', '--verify', rev], { cwd: dir })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (res.exitCode !== 0) return null;
  const sha = res.stdout.trim();
  return sha || null;
}

export async function readGitHead(dir: string, execCmd: ExecCmdFn): Promise<string | null> {
  return readGitRev(dir, 'HEAD', execCmd);
}

export interface ResolvedMainTarget {
  readonly ref: string;
  readonly sha: string;
}

export async function resolveLatestMainTarget(opts: {
  readonly cwd: string;
  readonly mainBranch: string;
  readonly preferredRef?: string | null;
  readonly fetchOrigin?: boolean;
  readonly execCmd: ExecCmdFn;
}): Promise<ResolvedMainTarget | null> {
  const { cwd, mainBranch, preferredRef, execCmd } = opts;
  if (opts.fetchOrigin !== false) {
    const remoteRes = await execCmd('git', ['remote', 'get-url', 'origin'], { cwd })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (remoteRes.exitCode === 0 && remoteRes.stdout.trim()) {
      await execCmd('git', ['fetch', '--no-tags', 'origin', mainBranch], { cwd })
        .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    }
  }
  const originRef = `origin/${mainBranch}`;
  const [localSha, originSha, preferredSha] = await Promise.all([
    readGitRev(cwd, `refs/heads/${mainBranch}`, execCmd),
    readGitRev(cwd, `refs/remotes/${originRef}`, execCmd),
    preferredRef && preferredRef !== mainBranch && preferredRef !== originRef
      ? readGitRev(cwd, preferredRef, execCmd)
      : Promise.resolve(null),
  ]);
  if (preferredRef && preferredSha) return { ref: preferredRef, sha: preferredSha };
  if (!localSha && !originSha) return null;
  if (!localSha) return { ref: originRef, sha: originSha! };
  if (!originSha) return { ref: mainBranch, sha: localSha };
  if (localSha === originSha) {
    return { ref: preferredRef === originRef ? originRef : mainBranch, sha: localSha };
  }
  const countsRes = await execCmd('git', ['rev-list', '--left-right', '--count', `${localSha}...${originSha}`], { cwd })
    .catch(() => ({ exitCode: 1, stdout: '0 0', stderr: '' }));
  const [localAheadRaw = '0', originAheadRaw = '0'] = countsRes.stdout.trim().split(/\s+/);
  const localAhead = Number.parseInt(localAheadRaw, 10) || 0;
  const originAhead = Number.parseInt(originAheadRaw, 10) || 0;
  if (originAhead > 0 && localAhead === 0) return { ref: originRef, sha: originSha };
  if (localAhead > 0 && originAhead === 0) return { ref: mainBranch, sha: localSha };
  return preferredRef === originRef
    ? { ref: originRef, sha: originSha }
    : { ref: mainBranch, sha: localSha };
}

const worktreeOpChains = new Map<string, Promise<void>>();

async function withRepoWorktreeLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(repoRoot);
  const prev = worktreeOpChains.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const tail = prev.catch(() => {}).then(() => gate);
  worktreeOpChains.set(key, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (worktreeOpChains.get(key) === tail) worktreeOpChains.delete(key);
  }
}

const MAIN_BRANCH_NAMES = new Set(['main', 'master']);

async function resolveWorktreeStartRef(
  repoRoot: string,
  execCmd: ExecCmdFn,
  logger?: DaemonLogger,
): Promise<string> {
  const branchRes = await execCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  const current = branchRes.exitCode === 0 ? branchRes.stdout.trim() : '';
  const mainBranch = MAIN_BRANCH_NAMES.has(current) ? current : 'main';
  const remoteRes = await execCmd('git', ['remote', 'get-url', 'origin'], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (remoteRes.exitCode !== 0 || !remoteRes.stdout.trim()) return 'HEAD';

  const fetchRes = await execCmd('git', ['fetch', '--no-tags', 'origin', mainBranch], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (fetchRes.exitCode !== 0) return 'HEAD';

  const statusRes = await execCmd('git', ['status', '--porcelain'], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  const isCleanMain = MAIN_BRANCH_NAMES.has(current) && statusRes.exitCode === 0 && statusRes.stdout.trim().length === 0;
  if (!isCleanMain) {
    const verifyOrigin = await execCmd('git', ['rev-parse', '--verify', `origin/${mainBranch}`], { cwd: repoRoot })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    return verifyOrigin.exitCode === 0 ? `origin/${mainBranch}` : 'HEAD';
  }

  const countsRes = await execCmd('git', ['rev-list', '--left-right', '--count', `${mainBranch}...origin/${mainBranch}`], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (countsRes.exitCode !== 0) return 'HEAD';
  const [aheadRaw = '0', behindRaw = '0'] = countsRes.stdout.trim().split(/\s+/);
  const localAhead = Number.parseInt(aheadRaw, 10) || 0;
  const remoteBehind = Number.parseInt(behindRaw, 10) || 0;
  if (localAhead !== 0 || remoteBehind <= 0) return 'HEAD';

  const beforeHead = await readGitHead(repoRoot, execCmd);
  const ffRes = await execCmd('git', ['merge', '--ff-only', `origin/${mainBranch}`], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (ffRes.exitCode === 0) {
    const afterHead = await readGitHead(repoRoot, execCmd);
    logger?.info('Fast-forwarded local main before creating worktree', {
      repoRoot, mainBranch, remoteBehind, beforeHead, afterHead,
    });
  }
  return 'HEAD';
}

const ENSURE_WORKTREE_SCRIPT_REL = path.join('scripts', 'ensure-worktree.ts');
const DEFAULT_IGNORED_LINKS = ['.env', '.env.local'] as const;
const SQLITE_LIKE_RE = /\.(?:sqlite|sqlite3|db|db-wal|db-shm|sqlite-wal|sqlite-shm)$/i;
const MONOREPO_SUBDIRS = ['apps', 'packages', 'services'] as const;

export interface BootstrapWorktreeOptions {
  readonly bootstrapCommand?: string | null;
}

function resolveBunBinary(): string {
  if (path.basename(process.execPath).toLowerCase().includes('bun')) return process.execPath;
  return Bun.which('bun') ?? 'bun';
}

function realPathSafe(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function isContainedPath(target: string, ancestor: string): boolean {
  const rel = path.relative(ancestor, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function readTrustedWorktreeLinks(repoRoot: string): string[] {
  const cfgPath = path.join(repoRoot, '.shipbox.json');
  if (!existsSync(cfgPath)) return [];
  try {
    const cfg = parseRepoShipboxConfig(JSON.parse(readFileSync(cfgPath, 'utf8')) as unknown);
    return [...(cfg.worktree?.linkIgnoredPaths ?? [])];
  } catch {
    return [];
  }
}

async function linkSafeIgnoredPaths(
  repoRoot: string,
  worktreePath: string,
  relPaths: readonly string[],
  execCmd: ExecCmdFn,
  logger?: DaemonLogger,
): Promise<void> {
  const realRepo = realPathSafe(repoRoot);
  const realWt = realPathSafe(worktreePath);
  if (!realRepo || !realWt) return;

  const seen = new Set<string>();
  for (const rawRel of relPaths) {
    const rel = rawRel.trim();
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    if (SQLITE_LIKE_RE.test(rel)) {
      logger?.warn('Refusing to symlink SQLite database path into worktree', { rel, worktreePath });
      continue;
    }
    const src = path.resolve(realRepo, rel);
    const dst = path.resolve(realWt, rel);
    if (!isContainedPath(src, realRepo) || !isContainedPath(dst, realWt)) continue;
    if (!existsSync(src) || existsSync(dst)) continue;
    const realSrc = realPathSafe(src);
    if (!realSrc || !isContainedPath(realSrc, realRepo)) continue;

    const ignored = await execCmd('git', ['check-ignore', '-q', rel], { cwd: worktreePath })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (ignored.exitCode !== 0) continue;

    try {
      const dstParent = path.dirname(dst);
      mkdirSync(dstParent, { recursive: true });
      const realDstParent = realPathSafe(dstParent);
      if (!realDstParent || (realDstParent !== realWt && !isContainedPath(realDstParent, realWt))) continue;
      const st = lstatSync(realSrc);
      symlinkSync(realSrc, dst, st.isDirectory() ? 'dir' : 'file');
    } catch {}
  }
}

function collectNodeModuleCandidates(repoRoot: string): string[] {
  const candidates: string[] = ['node_modules'];
  try {
    for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (existsSync(path.join(repoRoot, entry.name, 'node_modules'))) {
        candidates.push(path.join(entry.name, 'node_modules'));
      }
      if ((MONOREPO_SUBDIRS as readonly string[]).includes(entry.name)) {
        try {
          for (const nested of readdirSync(path.join(repoRoot, entry.name), { withFileTypes: true })) {
            if (!nested.isDirectory() || nested.name.startsWith('.') || nested.name === 'node_modules') continue;
            if (existsSync(path.join(repoRoot, entry.name, nested.name, 'node_modules'))) {
              candidates.push(path.join(entry.name, nested.name, 'node_modules'));
            }
          }
        } catch {}
      }
    }
  } catch {}
  return candidates;
}

export async function bootstrapWorktreeDependencies(
  repoRoot: string,
  worktreePath: string,
  execCmd: ExecCmdFn,
  logger?: DaemonLogger,
  opts?: BootstrapWorktreeOptions,
): Promise<void> {
  const configuredBootstrap = opts?.bootstrapCommand?.trim();
  if (configuredBootstrap) {
    const res = await execCmd('sh', ['-lc', configuredBootstrap], { cwd: worktreePath })
      .catch(err => ({ exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }));
    if (res.exitCode !== 0) {
      logger?.warn('Configured worktree bootstrapCommand failed', {
        worktreePath,
        cmd: configuredBootstrap,
        exitCode: res.exitCode,
        detail: (res.stderr.trim() || res.stdout.trim()).slice(0, 300),
      });
    } else {
      logger?.info('Bootstrapped worktree via configured bootstrapCommand', { worktreePath, cmd: configuredBootstrap });
    }
  } else if (existsSync(path.join(worktreePath, 'pnpm-lock.yaml'))) {
    // Never symlink pnpm node_modules across out-of-repo worktrees (breaks Next.js Turbopack and risks mutating repoRoot).
    if (!existsSync(path.join(worktreePath, 'node_modules'))) {
      let res = await execCmd('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], { cwd: worktreePath })
        .catch(err => ({ exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }));
      if (res.exitCode !== 0 && /not found|enoent/i.test(`${res.stderr}\n${res.stdout}`)) {
        res = await execCmd('sh', ['-lc', 'pnpm install --frozen-lockfile --prefer-offline'], { cwd: worktreePath })
          .catch(err => ({ exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }));
      }
      if (res.exitCode !== 0) {
        logger?.warn('pnpm worktree install failed', {
          worktreePath,
          exitCode: res.exitCode,
          detail: (res.stderr.trim() || res.stdout.trim()).slice(0, 300),
        });
      } else {
        logger?.info('Bootstrapped pnpm worktree via pnpm install --frozen-lockfile --prefer-offline', { worktreePath });
      }
    }
  } else {
    const ensureScript = path.join(repoRoot, ENSURE_WORKTREE_SCRIPT_REL);
    if (existsSync(ensureScript) && existsSync(path.join(worktreePath, ENSURE_WORKTREE_SCRIPT_REL))) {
      const res = await execCmd(resolveBunBinary(), [ENSURE_WORKTREE_SCRIPT_REL], { cwd: worktreePath })
        .catch(err => ({ exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }));
      if (res.exitCode !== 0) {
        logger?.warn('Worktree ensure-worktree.ts hook failed; continuing with fallback links', {
          worktreePath,
          exitCode: res.exitCode,
          detail: (res.stderr.trim() || res.stdout.trim()).slice(0, 300),
        });
      } else {
        logger?.info('Bootstrapped worktree via scripts/ensure-worktree.ts', { worktreePath });
      }
    }

    await linkSafeIgnoredPaths(repoRoot, worktreePath, collectNodeModuleCandidates(repoRoot), execCmd, logger);
  }

  const ignoredLinks = [...DEFAULT_IGNORED_LINKS, ...readTrustedWorktreeLinks(repoRoot)];
  await linkSafeIgnoredPaths(repoRoot, worktreePath, ignoredLinks, execCmd, logger);
}

export async function ensureWorktree(
  repoRoot: string,
  worktreePath: string,
  branchName: string,
  execCmd: ExecCmdFn,
  logger?: DaemonLogger,
  opts?: BootstrapWorktreeOptions,
): Promise<void> {
  if (existsSync(path.join(worktreePath, '.git'))) {
    const check = await execCmd('git', ['-C', worktreePath, 'rev-parse', '--is-inside-work-tree'], { cwd: worktreePath });
    if (check.exitCode === 0) {
      await bootstrapWorktreeDependencies(repoRoot, worktreePath, execCmd, logger, opts);
      return;
    }
  }
  await withRepoWorktreeLock(repoRoot, async () => {
    if (existsSync(path.join(worktreePath, '.git'))) {
      const check = await execCmd('git', ['-C', worktreePath, 'rev-parse', '--is-inside-work-tree'], { cwd: worktreePath });
      if (check.exitCode === 0) {
        await bootstrapWorktreeDependencies(repoRoot, worktreePath, execCmd, logger, opts);
        return;
      }
    }
    const startRef = await resolveWorktreeStartRef(repoRoot, execCmd, logger);
    mkdirSync(path.dirname(worktreePath), { recursive: true });
    await execCmd('git', ['worktree', 'prune'], { cwd: repoRoot }).catch(() => ({ exitCode: 0, stdout: '', stderr: '' }));
    const add = await execCmd('git', ['worktree', 'add', '-B', branchName, worktreePath, startRef], { cwd: repoRoot });
    if (add.exitCode !== 0) {
      throw new Error(`git worktree add failed (${add.exitCode}): ${add.stderr.trim() || add.stdout.trim()}`);
    }
    await bootstrapWorktreeDependencies(repoRoot, worktreePath, execCmd, logger, opts);
  });
}

export async function capturePartialWorktreeSummary(worktreePath: string, execCmd: ExecCmdFn): Promise<string | null> {
  if (!existsSync(worktreePath)) return null;
  const [st, diff] = await Promise.all([
    execCmd('git', ['status', '-sb'], { cwd: worktreePath }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' })),
    execCmd('git', ['diff', '--stat'], { cwd: worktreePath }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' })),
  ]);
  const statusText = st.exitCode === 0 ? st.stdout.trim() : '';
  const diffText = diff.exitCode === 0 ? diff.stdout.trim() : '';
  const hasDirtyStatus = statusText.split(/\r?\n/).some(line => line.trim() !== '' && !line.startsWith('##'));
  if (!hasDirtyStatus && !diffText) return null;
  const parts = [`[Partial worktree edits preserved at ${worktreePath}]`];
  if (statusText) parts.push(`git status:\n${statusText.slice(0, 500)}`);
  if (diffText) parts.push(`git diff --stat:\n${diffText.slice(0, 500)}`);
  return parts.join('\n\n');
}

function removeEmptyParentDir(worktreePath: string, homeDir: string): void {
  const base = resolveManagedWorktreesBase(homeDir);
  const parent = path.dirname(path.resolve(worktreePath));
  if (!parent.startsWith(`${base}${path.sep}`)) return;
  try {
    if (existsSync(parent) && readdirSync(parent).length === 0) rmdirSync(parent);
  } catch {}
}

async function cleanupWorktreeUnlocked(opts: {
  readonly homeDir: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branchName?: string;
  readonly baseHead?: string | null;
  readonly execCmd: ExecCmdFn;
  readonly logger?: DaemonLogger;
}): Promise<WorktreeCleanupResult> {
  const { homeDir, repoRoot, worktreePath, branchName, baseHead, execCmd, logger } = opts;
  if (!isManagedWorktreePath(homeDir, worktreePath)) {
    logger?.warn('Refusing to clean unmanaged worktree path', { worktreePath });
    return { cleaned: false, reason: 'outside_managed_root', mergedIntoHead: false };
  }

  const safeDeleteBranch = async (forceAfterOriginVerify = false): Promise<void> => {
    if (!branchName) return;
    await execCmd('git', ['branch', forceAfterOriginVerify ? '-D' : '-d', branchName], { cwd: repoRoot })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  };

  if (!existsSync(worktreePath)) {
    await execCmd('git', ['worktree', 'prune'], { cwd: repoRoot }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    await safeDeleteBranch();
    removeEmptyParentDir(worktreePath, homeDir);
    return { cleaned: true, reason: 'already_removed', mergedIntoHead: true };
  }

  const porcelain = await execCmd('git', ['status', '--porcelain'], { cwd: worktreePath }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (porcelain.exitCode !== 0) {
    return { cleaned: false, reason: 'kept_error', mergedIntoHead: false };
  }
  if (porcelain.stdout.trim().length > 0) {
    return { cleaned: false, reason: 'kept_dirty', mergedIntoHead: false };
  }

  const [wtHead, mainHead] = await Promise.all([readGitHead(worktreePath, execCmd), readGitHead(repoRoot, execCmd)]);
  if (!wtHead || !mainHead) {
    return { cleaned: false, reason: 'kept_error', mergedIntoHead: false };
  }

  const ancestor = await execCmd('git', ['merge-base', '--is-ancestor', wtHead, mainHead], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  let mergedViaOrigin = false;
  if (ancestor.exitCode !== 0) {
    for (const remoteRef of ['refs/remotes/origin/main', 'refs/remotes/origin/master']) {
      const check = await execCmd('git', ['merge-base', '--is-ancestor', wtHead, remoteRef], { cwd: repoRoot })
        .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
      if (check.exitCode === 0) { mergedViaOrigin = true; break; }
    }
    if (!mergedViaOrigin) {
      return { cleaned: false, reason: 'kept_unmerged', mergedIntoHead: false };
    }
  }

  const rmRes = await execCmd('git', ['worktree', 'remove', '--force', worktreePath], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (rmRes.exitCode !== 0 && existsSync(worktreePath)) {
    try { rmSync(worktreePath, { recursive: true, force: true }); } catch {}
  }
  await execCmd('git', ['worktree', 'prune'], { cwd: repoRoot }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  await safeDeleteBranch(mergedViaOrigin);
  removeEmptyParentDir(worktreePath, homeDir);

  const cleaned = !existsSync(worktreePath);
  if (!cleaned) {
    logger?.warn('Managed worktree directory still exists after cleanup attempt', { worktreePath });
    return { cleaned: false, reason: 'kept_error', mergedIntoHead: true };
  }
  const isUntouchedEmpty = Boolean(baseHead && wtHead === baseHead) || wtHead === mainHead;
  const reason: WorktreeCleanupReason = isUntouchedEmpty ? 'empty_and_cleaned' : 'merged_and_cleaned';
  logger?.info('Cleaned managed Shipbox worktree', { worktreePath, branchName: branchName ?? null, reason });
  return { cleaned: true, reason, mergedIntoHead: true };
}

export type OriginSyncResult =
  | {
    readonly ok: true;
    readonly method: 'none' | 'ff' | 'merge';
    readonly beforeHead: string | null;
    readonly afterHead: string | null;
    readonly remoteBehind: number;
    readonly remoteSha: string | null;
  }
  | { readonly ok: false; readonly detail: string };

export async function abortMergeWithDetail(
  repoRoot: string,
  fallback: string,
  execCmd: ExecCmdFn,
  shouldAbort = true,
): Promise<string> {
  const { detail } = await abortMergeWithConflicts(repoRoot, fallback, execCmd, shouldAbort);
  return detail;
}

export async function abortMergeWithConflicts(
  repoRoot: string,
  fallback: string,
  execCmd: ExecCmdFn,
  shouldAbort = true,
): Promise<{ readonly detail: string; readonly conflictFiles: readonly string[] }> {
  const conflictRes = shouldAbort
    ? await execCmd('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: repoRoot }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }))
    : { exitCode: 1, stdout: '', stderr: '' };
  if (shouldAbort) {
    await execCmd('git', ['merge', '--abort'], { cwd: repoRoot }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  }
  const conflictFiles = conflictRes.exitCode === 0
    ? conflictRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    : [];
  return { detail: conflictFiles.join('\n') || fallback, conflictFiles };
}

export async function isCommitOnOrigin(
  repoRoot: string,
  mainBranch: string,
  sha: string | null,
  execCmd: ExecCmdFn,
): Promise<boolean> {
  if (!sha) return false;
  const res = await execCmd('git', ['merge-base', '--is-ancestor', sha, `refs/remotes/origin/${mainBranch}`], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  return res.exitCode === 0;
}

export async function rollbackMainIfAt(
  repoRoot: string,
  targetHead: string | null,
  expectedHead: string | null,
  execCmd: ExecCmdFn,
  logger: DaemonLogger | undefined,
  workOrderId: string,
): Promise<boolean> {
  if (!targetHead) return false;
  const currentHead = await readGitHead(repoRoot, execCmd);
  if (!currentHead || (expectedHead && currentHead !== expectedHead)) return false;
  const statusRes = await execCmd('git', ['status', '--porcelain'], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (statusRes.exitCode !== 0 || statusRes.stdout.trim().length > 0) {
    logger?.warn('Skipped main rollback because working tree became dirty during deploy', {
      workOrderId, preMergeHead: targetHead,
    });
    return false;
  }
  const resetRes = await execCmd('git', ['reset', '--hard', targetHead], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: 'reset failed' }));
  if (resetRes.exitCode === 0) return true;
  logger?.error('Failed to rollback main after deploy failure', {
    workOrderId, preMergeHead: targetHead, stderr: resetRes.stderr.trim(),
  });
  return false;
}

export async function syncMainWithOrigin(
  repoRoot: string,
  mainBranch: string,
  execCmd: ExecCmdFn,
  logger?: DaemonLogger,
  skipIfRemoteSha?: string | null,
): Promise<OriginSyncResult> {
  const beforeHead = await readGitHead(repoRoot, execCmd);
  const fetchRes = await execCmd('git', ['fetch', '--no-tags', 'origin', mainBranch], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: 'git fetch failed' }));
  if (fetchRes.exitCode !== 0) {
    logger?.warn('Failed to fetch origin before ship; checking local tracking ref', {
      repoRoot, mainBranch, detail: (fetchRes.stderr.trim() || fetchRes.stdout.trim()).slice(0, 300),
    });
  }
  const trackingVerify = await execCmd('git', ['rev-parse', '--verify', `refs/remotes/origin/${mainBranch}`], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  const trackingSha = trackingVerify.exitCode === 0 ? trackingVerify.stdout.trim() : '';
  const fetchVerify = fetchRes.exitCode === 0
    ? await execCmd('git', ['rev-parse', '--verify', 'FETCH_HEAD'], { cwd: repoRoot }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }))
    : { exitCode: 1, stdout: '', stderr: '' };
  const remoteSha = (fetchVerify.exitCode === 0 ? fetchVerify.stdout.trim() : '') || trackingSha || null;
  if (!remoteSha || (skipIfRemoteSha && remoteSha === skipIfRemoteSha)) {
    return { ok: true, method: 'none', beforeHead, afterHead: beforeHead, remoteBehind: 0, remoteSha };
  }

  const countsRes = await execCmd('git', ['rev-list', '--left-right', '--count', `${mainBranch}...${remoteSha}`], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (countsRes.exitCode !== 0) {
    return { ok: true, method: 'none', beforeHead, afterHead: beforeHead, remoteBehind: 0, remoteSha };
  }
  const [aheadRaw = '0', behindRaw = '0'] = countsRes.stdout.trim().split(/\s+/);
  const localAhead = Number.parseInt(aheadRaw, 10) || 0;
  const remoteBehind = Number.parseInt(behindRaw, 10) || 0;
  if (remoteBehind <= 0) {
    return { ok: true, method: 'none', beforeHead, afterHead: beforeHead, remoteBehind: 0, remoteSha };
  }

  const remoteRef = trackingSha && trackingSha === remoteSha ? `origin/${mainBranch}` : remoteSha;
  const mergeArgs = localAhead === 0
    ? ['merge', '--ff-only', remoteRef]
    : (remoteRef === remoteSha
      ? ['merge', '--no-edit', remoteRef, '-m', `merge(shipbox): sync origin/${mainBranch}`]
      : ['merge', '--no-edit', remoteRef]);
  const mergeRes = await execCmd('git', mergeArgs, { cwd: repoRoot })
    .catch(err => ({ exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }));
  if (mergeRes.exitCode !== 0) {
    const detail = await abortMergeWithDetail(repoRoot, mergeRes.stderr.trim() || mergeRes.stdout.trim(), execCmd, localAhead > 0);
    return { ok: false, detail };
  }
  const afterHead = await readGitHead(repoRoot, execCmd);
  const method = localAhead === 0 ? 'ff' : 'merge';
  logger?.info('Synced local main with origin before ship', {
    repoRoot, mainBranch, method, localAhead, remoteBehind, beforeHead, afterHead,
  });
  return { ok: true, method, beforeHead, afterHead, remoteBehind, remoteSha };
}

export async function isWorkOrderMergedIntoMain(
  repoRoot: string,
  workOrderId: string,
  branchSha: string | null,
  execCmd: ExecCmdFn,
  targetRef?: string,
): Promise<boolean> {
  const ref = targetRef?.trim() || 'HEAD';
  if (!targetRef) {
    const headBr = await execCmd('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (headBr.exitCode !== 0 || !MAIN_BRANCH_NAMES.has(headBr.stdout.trim())) return false;
  }
  if (branchSha) {
    const anc = await execCmd('git', ['merge-base', '--is-ancestor', branchSha, ref], { cwd: repoRoot })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (anc.exitCode !== 0) return false;
    const merges = await execCmd('git', ['rev-list', '--merges', '--parents', '-n', '50', ref], { cwd: repoRoot })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (merges.exitCode === 0 && merges.stdout.split(/\r?\n/).some(line => line.trim().split(/\s+/).slice(2).includes(branchSha))) {
      return true;
    }
  }
  const grep = await execCmd('git', ['log', '-n', '100', '--fixed-strings', `--grep=${workOrderId}`, '--format=%H', ref], { cwd: repoRoot })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  return grep.exitCode === 0 && Boolean(grep.stdout.trim());
}

export function cleanupWorktreeIfSafe(opts: {
  readonly homeDir: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branchName?: string;
  readonly baseHead?: string | null;
  readonly execCmd: ExecCmdFn;
  readonly logger?: DaemonLogger;
}): Promise<WorktreeCleanupResult> {
  if (!isManagedWorktreePath(opts.homeDir, opts.worktreePath)) {
    opts.logger?.warn('Refusing to clean unmanaged worktree path', { worktreePath: opts.worktreePath });
    return Promise.resolve({ cleaned: false, reason: 'outside_managed_root', mergedIntoHead: false });
  }
  return withRepoWorktreeLock(opts.repoRoot, () => cleanupWorktreeUnlocked(opts));
}
