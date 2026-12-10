import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectFastVerifyCommand } from '../src/conflict-resolve';
import { createDaemonHttpApp } from '../src/http-api';
import { detectPackageManager } from '../src/package-manager';
import { resolvePolicyForApp, sanitizeDaemonConfigPatch } from '../src/policy';
import { extractUserFacingResolutionNote, resolveShipCommand } from '../src/ship';
import { DaemonStore } from '../src/store';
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
  test('detectPackageManager & resolveShipCommand respect pnpm/npm/yarn/bun', async () => {
    const pnpmDir = makeTmp('shipbox-pm-pnpm-');
    writeFileSync(
      path.join(pnpmDir, 'package.json'),
      JSON.stringify({ name: 'demo-portal', packageManager: 'pnpm@12.18.0', scripts: { sync: 'git push', build: 'next build' } }),
    );
    expect(detectPackageManager(pnpmDir)).toBe('pnpm');
    expect((await resolveShipCommand(pnpmDir, null, 'main')).cmd).toBe('pnpm run sync');
    expect(detectFastVerifyCommand(pnpmDir)).toBe('pnpm run build');
    expect(detectFastVerifyCommand(pnpmDir, 'pytest -q')).toBe('pytest -q');

    const bunDir = makeTmp('shipbox-pm-bun-');
    writeFileSync(path.join(bunDir, 'package.json'), JSON.stringify({ name: 'demo-app', scripts: { sync: 'echo ok' } }));
    writeFileSync(path.join(bunDir, 'bun.lock'), '');
    expect(detectPackageManager(bunDir)).toBe('bun');
    expect((await resolveShipCommand(bunDir, null, 'main')).cmd).toBe('bun run sync');
  });

  test('policy resolves perApp verifyCommand and bootstrapCommand', () => {
    const patch = sanitizeDaemonConfigPatch({
      perApp: {
        pyapp: { dispatch: { verifyCommand: 'uv run pytest', bootstrapCommand: 'uv sync --offline' } },
      },
    });
    const resolved = resolvePolicyForApp(patch, 'pyapp');
    expect(resolved.dispatch.verifyCommand).toBe('uv run pytest');
    expect(resolved.dispatch.bootstrapCommand).toBe('uv sync --offline');
  });

  test('extractUserFacingResolutionNote keeps English summaries while prefixing Chinese ones', () => {
    expect(extractUserFacingResolutionNote('USER_SUMMARY: Export button now aligns cleanly.', 'Fallback', true)).toBe(
      'Export button now aligns cleanly.',
    );
    expect(extractUserFacingResolutionNote('USER_SUMMARY: 修复了裁切按钮重叠问题', 'Fallback', true)).toBe(
      '已上线：修复了裁切按钮重叠问题',
    );
  });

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

  test('/api/health and /api/inbox expose bound repoPaths apps even with zero work orders', async () => {
    const stateDir = makeTmp('shipbox-http-apps-');
    const store = new DaemonStore(path.join(stateDir, 'daemon.db'));
    try {
      const app = createDaemonHttpApp({
        store,
        port: 0,
        getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now(), lastEventAt: null }),
        loadConfig: () => ({ repoPaths: { 'demo-hub': '/tmp/demo-hub', 'demo-portal': '/tmp/demo-portal' } }),
        saveConfig: () => {},
        onTriageWorkOrder: async () => { throw new Error('unused'); },
        onRunAcpWorker: async () => { throw new Error('unused'); },
        onAttachRex: async () => { throw new Error('unused'); },
        onShipWorkOrder: async () => { throw new Error('unused'); },
      }, () => 4195);

      const healthRes = await app.request('/api/health');
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { apps: string[] };
      expect(health.apps).toEqual(['demo-hub', 'demo-portal']);

      const inboxRes = await app.request('/api/inbox?bucket=actionable');
      expect(inboxRes.status).toBe(200);
      const inbox = (await inboxRes.json()) as { apps: string[] };
      expect(inbox.apps).toEqual(['demo-hub', 'demo-portal']);
    } finally {
      store.close();
    }
  });
});
