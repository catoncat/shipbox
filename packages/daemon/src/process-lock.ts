import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertNotLiveStateInTest } from './env';

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function isProcessLockHeld(file: string) {
  try {
    const pid = Number.parseInt(readFileSync(file, 'utf8'), 10);
    // An empty file may still be between open(O_EXCL) and write. Never expire a live owner.
    return pid > 0 ? isPidAlive(pid) : Date.now() - statSync(file).mtimeMs < 30 * 60_000;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export async function acquireProcessLock(
  file: string, wait: boolean, assertOwner?: () => void,
): Promise<(() => void) | null> {
  assertNotLiveStateInTest(file);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const owner = `${process.pid}\n${crypto.randomUUID()}\n`;
  for (;;) {
    assertOwner?.();
    try {
      writeFileSync(file, owner, { flag: 'wx', mode: 0o600 });
      return () => {
        try { if (readFileSync(file, 'utf8') === owner) rmSync(file); } catch { /* already released */ }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!isProcessLockHeld(file)) rmSync(file, { force: true });
      else if (!wait) return null;
      else await Bun.sleep(80);
    }
  }
}
