import { realpathSync } from 'node:fs';
import path from 'node:path';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { releaseInstall, SHIPBOX_ROOT } from './release-install';

const FULL_GIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_TIMEOUT_MS = 5_000;

function canonicalPath(value: string): string {
  try { return realpathSync(value); } catch { return path.resolve(value); }
}

export interface StartupRevisionOptions {
  readonly root?: string;
  readonly execCmd?: ExecCmdFn;
}

/** The commit the daemon started from, or null when it does not run from a source checkout. */
export async function readStartupRevision(options: StartupRevisionOptions = {}): Promise<string | null> {
  const root = path.resolve(options.root ?? SHIPBOX_ROOT);
  if (releaseInstall(root)) return null;
  const git = options.execCmd ?? defaultExecCmd;
  try {
    const top = await git('git', ['rev-parse', '--show-toplevel'], { cwd: root, timeoutMs: GIT_TIMEOUT_MS });
    if (top.exitCode !== 0 || canonicalPath(top.stdout.trim()) !== canonicalPath(root)) return null;
    const head = await git('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd: root, timeoutMs: GIT_TIMEOUT_MS });
    const sha = head.stdout.trim();
    return head.exitCode === 0 && FULL_GIT_SHA.test(sha) ? sha : null;
  } catch { return null; }
}
