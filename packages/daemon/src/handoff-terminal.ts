import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { TerminalTakeover } from './client';
import type { HandoffHost, HandoffState, HandoffTarget } from './handoff-window';
import { isOwnedProcessAlive } from './worker-sidecar';

/**
 * A takeover without a terminal program. Shipbox writes a script that a person runs in any terminal.
 * Whoever deletes `.ready` first wins: the script, or Shipbox when the order is handed back unused.
 * exec makes the agent take the script's PID. Losing a wrapper shell must not release a live writer.
 */
const PREFIX = 'handoff:terminal:';
const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
const takeoverId = (ref: string | null | undefined) => new RegExp(`^${PREFIX}([0-9a-f-]{36})$`).exec(ref ?? '')?.[1];

export const isTerminalRef = (ref: string | null | undefined): ref is string => Boolean(takeoverId(ref));

function files(homeDir: string, ref: string) {
  const id = takeoverId(ref)!;
  const base = path.join(homeDir, '.local/state/shipbox/takeovers', id);
  return { id, script: `${base}.sh`, ready: `${base}.ready`, pid: `${base}.pid` };
}

function remove(file: string): boolean {
  try { unlinkSync(file); return true; } catch { return false; }
}

export function terminalState(homeDir: string, ref: string): HandoffState {
  const { id, script, ready, pid } = files(homeDir, ref);
  if (existsSync(ready)) return 'open';
  const pending = existsSync(script);
  let record: string;
  try { record = readFileSync(pid, 'utf8').trim(); }
  catch (err) { return !pending && (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'closed' : 'unknown'; }
  if (!/^(?:exec:)?[1-9]\d*$/.test(record)) return 'unknown';
  // Commands issued before the upgrade still run under a shell named after the takeover.
  if (!record.startsWith('exec:')) return isOwnedProcessAlive(Number(record), id) ? 'open' : 'closed';
  const agent = Number(record.slice(5));
  if (isOwnedProcessAlive(agent)) return 'open';
  // A foreground job can outlive its launcher (for example a Node shim running a native CLI).
  if (process.platform !== 'win32') {
    try { process.kill(-agent, 0); return 'open'; }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') return 'unknown'; }
  }
  remove(pid);
  return 'closed';
}

/** What to show the person who took over: the command, and whether it is already running. */
export function terminalTakeover(homeDir: string, ref: string | null): TerminalTakeover | null {
  if (!isTerminalRef(ref) || terminalState(homeDir, ref) !== 'open') return null;
  const { script, ready } = files(homeDir, ref);
  return { command: `sh ${quote(script)}`, started: !existsSync(ready) };
}

/** Withdraw a command that nobody has run. False once it is running, or while it is younger than `minAgeMs`. */
export function withdrawTerminal(homeDir: string, ref: string, minAgeMs = 0): boolean {
  const { script, ready } = files(homeDir, ref);
  // Filesystem timestamps may be fractional milliseconds ahead of Date.now().
  // An explicit handback needs only the atomic claim, never a minimum age.
  if (minAgeMs > 0) {
    const written = statSync(ready, { throwIfNoEntry: false })?.mtimeMs;
    if (written === undefined || Date.now() - written < minAgeMs) return false;
  }
  if (!remove(ready)) return false;
  rmSync(script, { force: true });
  return true;
}

export function terminalHost(homeDir: string): HandoffHost {
  const target = (ref: string): HandoffTarget =>
    ({ sessionId: 'terminal', sessionLabel: 'terminal', windowId: null, blockId: ref, label: 'terminal' });
  return {
    name: '终端',
    connect: cwd => ({
      open: async (_label, command) => {
        const ref = PREFIX + crypto.randomUUID();
        const { script, ready, pid } = files(homeDir, ref);
        mkdirSync(path.dirname(script), { recursive: true, mode: 0o700 });
        writeFileSync(script, [
          '#!/bin/sh',
          `rm ${quote(ready)} 2>/dev/null || { echo '这条接管命令已失效，请在 Shipbox 重新接管。'; exit 1; }`,
          `echo exec:$$ > ${quote(pid)} || exit 1`,
          `rm ${quote(script)}`,
          `cd ${quote(cwd ?? homeDir)} && exec ${command.map(quote).join(' ')}`,
          '',
        ].join('\n'), { flag: 'wx', mode: 0o600 });
        writeFileSync(ready, '', { mode: 0o600 });
        return target(ref);
      },
      find: async ref => {
        const state = isTerminalRef(ref) ? terminalState(homeDir, ref) : 'unknown';
        return { target: state === 'open' ? target(ref) : undefined, complete: state !== 'unknown' };
      },
      send: async () => ({ ok: false }),
      focus: async () => ({ ok: true }),
      close: async ({ blockId }) => ({ ok: withdrawTerminal(homeDir, blockId) }),
    }),
    probe: () => async (sessionRef, ownerRef) => {
      const ref = [sessionRef, ownerRef].find(isTerminalRef);
      return ref ? terminalState(homeDir, ref) : undefined;
    },
  };
}
