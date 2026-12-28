import '../../../scripts/test-preload';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
export const SHIPBOX_BIN = path.join(REPO_ROOT, 'packages/cli/src/main.ts');
export const ADMIN_TOKEN = 'cli-test-admin-token-778899';

const REAL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
export const REAL_PNG_BYTES = new Uint8Array(Buffer.from(REAL_PNG_BASE64, 'base64'));

export function buildIsolatedEnv(homeDir: string, extraEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: homeDir,
  };
  const testGuardHome = process.env.SHIPBOX_TEST_GUARD_REAL_HOME;
  for (const key of Object.keys(env)) {
    if (key.startsWith('SHIPBOX_')) delete env[key];
  }
  if (testGuardHome) env.SHIPBOX_TEST_GUARD_REAL_HOME = testGuardHome;
  delete env.AGY_COST_EXTRA_DIRS;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.AGY_CONVERSATION_ID;
  delete env.AMP_CURRENT_THREAD_ID;
  delete env.PI_SESSION_ID;
  return extraEnv ? { ...env, ...extraEnv } : env;
}

export function createTestHarness() {
  const cleanups: Array<() => void> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), `shipbox-daemon-${prefix}-`));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  const cleanupAll = () => {
    while (cleanups.length > 0) cleanups.pop()!();
  };

  return { makeTempDir, cleanupAll };
}

export async function runBin(
  binPath: string,
  args: readonly string[],
  options: { cwd?: string; homeDir: string; extraEnv?: Record<string, string> },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, 'run', binPath, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: buildIsolatedEnv(options.homeDir, options.extraEnv),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}
