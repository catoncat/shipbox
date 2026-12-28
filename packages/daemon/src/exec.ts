import { buildSanitizedChildEnv } from './env';

export interface ExecCmdResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ExecCmdOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}

export type ExecCmdFn = (
  cmd: string,
  args: readonly string[],
  options?: ExecCmdOptions,
) => Promise<ExecCmdResult>;

export function killProcessTree(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    if (process.platform !== 'win32') process.kill(-pid, signal);
    else process.kill(pid, signal);
  } catch {
    try { process.kill(pid, signal); } catch { /* already dead */ }
  }
}

export async function defaultExecCmd(
  cmd: string,
  args: readonly string[],
  options?: ExecCmdOptions,
): Promise<ExecCmdResult> {
  const timeoutMs = options?.timeoutMs;
  const useGroup = Boolean(timeoutMs && timeoutMs > 0 && process.platform !== 'win32');
  const proc = Bun.spawn([cmd, ...args], {
    cwd: options?.cwd,
    env: buildSanitizedChildEnv(options?.env),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    ...(useGroup ? { detached: true } : {}),
  });

  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(proc.pid, 'SIGTERM');
      killTimer = setTimeout(() => killProcessTree(proc.pid, 'SIGKILL'), 3000);
    }, timeoutMs);
  }

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error(`Command timed out after ${Math.round((timeoutMs ?? 0) / 1000)}s: ${cmd}`);
    }
    return { exitCode, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
  }
}
