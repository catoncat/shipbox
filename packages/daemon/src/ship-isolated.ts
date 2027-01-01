import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ShipFailure } from './ship-command';
import { acquireProcessLock, isProcessLockHeld } from './process-lock';
import type { DaemonLogger } from './types';
import { bootstrapWorktreeDependencies, Git } from './worktree';

function lockPath(root: string, home: string) {
  const hash = createHash('sha1').update(path.resolve(root)).digest('hex').slice(0, 12);
  return path.resolve(home, '.local/state/shipbox/locks', `ship-${hash}.lock`);
}

export const isRepoShipLockHeld = (root: string, home: string) => isProcessLockHeld(lockPath(root, home));
export const acquireCrossProcessRepoShipLock = (root: string, home: string, wait: boolean, assertOwner?: () => void) =>
  acquireProcessLock(lockPath(root, home), wait, assertOwner);

const localConfig = /^(?:shipbox\.inboxhost$|user\.|commit\.|gpg\.|core\.(?:sshcommand|autocrlf|quotepath|longpaths)$|https?\.|credential\.|lfs\.)/i;

/** Borrow objects only. Never import private branches, the developer's index, or their hooks. */
export async function withIsolatedCheckout<T>(
  repo: Git, home: string, main: string, origin: string, tip: string, assertOwner: () => void,
  run: (checkout: Git) => Promise<T>, logger?: DaemonLogger,
): Promise<T> {
  const base = path.resolve(home, '.local/state/shipbox/ship-tmp');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const tmp = mkdtempSync(path.join(base, 'ship-'));
  const checkout = new Git(tmp, repo.exec);
  const required = async (...args: string[]) => {
    assertOwner();
    const result = await checkout.run(...args);
    if (result.exitCode) {
      throw new ShipFailure('deploy_failed', '创建临时发布工作区失败。', { outputTail: (result.stderr || result.stdout).slice(-600) });
    }
  };
  const url = (raw: string) => /^[^/]+:/.test(raw) ? raw : path.resolve(repo.cwd, raw);
  try {
    const objects = await repo.output('rev-parse', '--git-path', 'objects');
    if (!objects) throw new ShipFailure('deploy_failed', '无法定位 Git 对象目录。');
    await required('init', '--quiet', '-b', main);
    writeFileSync(path.join(tmp, '.git/objects/info/alternates'), path.resolve(repo.cwd, objects) + '\n');
    const pushUrl = await repo.output('remote', 'get-url', '--push', 'origin');
    await required('remote', 'add', 'origin', url(origin));
    if (pushUrl && pushUrl !== origin) await required('remote', 'set-url', '--push', 'origin', url(pushUrl));
    const config = await repo.output('config', '--local', '--null', '--list');
    for (const entry of config?.split('\0') ?? []) {
      const split = entry.indexOf('\n');
      const key = entry.slice(0, split);
      if (split > 0 && localConfig.test(key)) await required('config', '--add', key, entry.slice(split + 1));
    }
    const exclude = await repo.output('rev-parse', '--git-path', 'info/exclude');
    if (exclude) {
      try { copyFileSync(path.resolve(repo.cwd, exclude), path.join(tmp, '.git/info/exclude')); } catch { /* optional */ }
    }
    await required('update-ref', `refs/remotes/origin/${main}`, tip);
    await required('checkout', '--quiet', '-B', main, '--track', `origin/${main}`);
    assertOwner();
    await bootstrapWorktreeDependencies(repo.cwd, tmp, repo.exec, logger);
    assertOwner();
    return await run(checkout);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); }
    catch (error) { logger?.warn('Could not remove temporary checkout', { tmp, error: String(error) }); }
  }
}
