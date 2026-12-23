import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bootstrapWorktreeDependencies } from '../src/worktree';

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('multi-project daemon generalization', () => {
  test('bootstrapWorktreeDependencies links safe ignored files from repoRoot only and refuses sqlite', async () => {
    const repo = makeTmp('shipbox-wt-repo-');
    const wt = makeTmp('shipbox-wt-branch-');
    const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
    git(repo, ['init']);
    writeFileSync(path.join(repo, '.gitignore'), '.env.local\n.demo-portal/\n');
    writeFileSync(
      path.join(repo, '.shipbox.json'),
      JSON.stringify({ appId: 'demo-portal', worktree: { linkIgnoredPaths: ['.env.local', '.demo-portal/demo-portal.sqlite'] } }),
    );
    writeFileSync(path.join(repo, '.env.local'), 'SECRET=1\n');
    mkdirSync(path.join(repo, '.demo-portal'), { recursive: true });
    writeFileSync(path.join(repo, '.demo-portal', 'demo-portal.sqlite'), 'sqlite-bytes');

    git(wt, ['init']);
    writeFileSync(path.join(wt, '.gitignore'), '.env.local\n.demo-portal/\n');
    await bootstrapWorktreeDependencies(repo, wt, async (cmd, args, opts) => {
      try {
        const out = execFileSync(cmd, [...args], { cwd: opts?.cwd, encoding: 'utf8', stdio: 'pipe' });
        return { exitCode: 0, stdout: out, stderr: '' };
      } catch (e) {
        return { exitCode: 1, stdout: '', stderr: String(e) };
      }
    });

    expect(lstatSync(path.join(wt, '.env.local')).isSymbolicLink()).toBe(true);
    expect(existsSync(path.join(wt, '.demo-portal', 'demo-portal.sqlite'))).toBe(false);
  });

  test('bootstrapWorktreeDependencies falls back to login shell when pnpm is missing from bare PATH', async () => {
    const repo = makeTmp('shipbox-wt-pnpm-repo-');
    const wt = makeTmp('shipbox-wt-pnpm-branch-');
    writeFileSync(path.join(wt, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    await bootstrapWorktreeDependencies(repo, wt, async (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === 'pnpm') {
        return { exitCode: 1, stdout: '', stderr: 'Executable not found in $PATH: "pnpm"' };
      }
      return { exitCode: 0, stdout: 'installed', stderr: '' };
    });
    expect(calls[0]).toEqual({ cmd: 'pnpm', args: ['install', '--frozen-lockfile', '--prefer-offline'] });
    expect(calls[1]).toEqual({ cmd: 'sh', args: ['-lc', 'pnpm install --frozen-lockfile --prefer-offline'] });
  });

  test('an incomplete pnpm installation is repeated until it succeeds', async () => {
    const wt = makeTmp('shipbox-wt-partial-');
    writeFileSync(path.join(wt, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    let installs = 0;
    const bootstrap = (exitCode: number) => bootstrapWorktreeDependencies(makeTmp('shipbox-wt-partial-repo-'), wt, async cmd => {
      if (cmd !== 'pnpm') return { exitCode: 1, stdout: '', stderr: '' };
      installs++;
      mkdirSync(path.join(wt, 'node_modules'), { recursive: true });
      return { exitCode, stdout: '', stderr: exitCode ? 'Connection refused' : '' };
    });
    expect(await bootstrap(1)).toBe('依赖安装失败（pnpm install，退出码 1）\nConnection refused');
    expect(await bootstrap(1)).not.toBeNull();
    expect(await bootstrap(0)).toBeNull();
    expect(await bootstrap(1)).toBeNull();
    expect(installs).toBe(3);
  });
});
