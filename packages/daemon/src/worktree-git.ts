import path from 'node:path';
import { classifyDeployFailure } from './deploy-classifier';
import type { ExecCmdFn } from './exec';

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

const worktreeOps = new Map<string, Promise<unknown>>();

export async function withRepoWorktreeLock<T>(root: string, fn: () => Promise<T>) {
  const key = path.resolve(root);
  const previous = worktreeOps.get(key) ?? Promise.resolve();
  const current = previous.then(fn, fn);
  worktreeOps.set(key, current);
  try { return await current; }
  finally { if (worktreeOps.get(key) === current) worktreeOps.delete(key); }
}
