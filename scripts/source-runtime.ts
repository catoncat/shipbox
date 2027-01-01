import { $ } from 'bun';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from '../packages/daemon/src/env';
import { resolveDaemonHttpPort } from '../packages/daemon/src/policy';
import { daemonService } from '../packages/daemon/src/service';
import { sourcePrefix } from '../packages/daemon/src/release-install';
import { replaceLink, stopDaemon } from '../packages/daemon/src/release-switch';
import { backUpDaemon } from '../packages/daemon/src/daemon-backup';
import { listLiveSidecarWorkers } from '../packages/daemon/src/worker-sidecar';
import { installLocalShims } from './install-local';

const home = resolveHomeDir();
export const prefix = sourcePrefix(home);
export const current = path.join(prefix, 'current');
const bin = path.join(home, '.local/bin');
const service = daemonService(home);
const api = `http://127.0.0.1:${resolveDaemonHttpPort(home)}/api`;
const cli = 'packages/cli/src/main.ts';

interface Health {
  runtimeRevision?: string | null;
  sseConnected: boolean;
  activeWorkers: string[];
  draining: boolean;
}

export async function health(): Promise<Health | null> {
  try {
    const res = await fetch(`${api}/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok ? await res.json() as Health : null;
  } catch { return null; }
}

export async function checkedRevision(root: string) {
  const revision = (await $`git rev-parse HEAD`.cwd(root).text()).trim();
  if ((await $`git status --porcelain`.cwd(root).text()).trim()) throw new Error(`Unpublished changes in ${root}`);
  return revision;
}

export async function preflight(migrateFrom?: string) {
  const root = migrateFrom ? path.resolve(migrateFrom) : current;
  const definition = readFileSync(service.file, 'utf8');
  if (!(await service.status()).running) throw new Error('The configured background service is not running');
  if (!definition.includes(path.join(root, cli)) || !readFileSync(path.join(bin, 'shipbox'), 'utf8').includes(path.join(root, cli))
    || !readFileSync(path.join(bin, 'dev-cost'), 'utf8').includes(path.join(root, 'packages/cli/src/dev-cost-bin.ts'))) {
    throw new Error(`Service and local commands must use ${root}. For the first release use --migrate-from <existing source checkout>.`);
  }
  const running = await health();
  if (!running || running.draining || !running.sseConnected || !Array.isArray(running.activeWorkers)) throw new Error('The daemon must be connected and accepting work');
  if (migrateFrom) {
    if (existsSync(current) || running.activeWorkers.length || listLiveSidecarWorkers(home).size) throw new Error('Migration requires an idle service and no previous source installation');
    return { previous: null, installed: null, root, definition };
  }
  const previous = await checkedRevision(current);
  const installed = /^versions\/([a-f0-9]{40}|[a-f0-9]{64})$/.exec(readlinkSync(current))?.[1];
  if (!installed || previous !== running.runtimeRevision || (installed !== previous &&
    (await $`git merge-base --is-ancestor ${installed} ${previous}`.cwd(current).quiet().nothrow()).exitCode !== 0)) {
    throw new Error('The running daemon differs from the installed revision. Preserve local repairs before releasing.');
  }
  return { previous, installed, root, definition };
}

export const inboxHost = async (root: string) => (await $`git config shipbox.inboxHost`.cwd(root).quiet().nothrow().text()).trim();

export async function stage(head: string, host: string) {
  const versions = path.join(prefix, 'versions');
  mkdirSync(versions, { recursive: true, mode: 0o700 });
  const target = path.join(versions, head);
  if (existsSync(target)) {
    if (await checkedRevision(target) !== head) throw new Error(`Unpublished commit in ${target}`);
    if (await inboxHost(target) !== host) throw new Error('The staged version targets a different inbox');
    return target;
  }
  const tmp = mkdtempSync(path.join(versions, '.stage-'));
  try {
    await $`git init -q ${tmp}`;
    await $`git -C ${tmp} fetch -q --no-tags ${process.cwd()} ${head}`;
    await $`git -C ${tmp} checkout -q -b runtime ${head}`;
    if (host) await $`git -C ${tmp} config shipbox.inboxHost ${host}`;
    await $`bun install --frozen-lockfile`.cwd(tmp).quiet();
    if (await checkedRevision(tmp) !== head) throw new Error('Staged revision changed');
    renameSync(tmp, target);
    return target;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

async function waitFor(head: string | null) {
  const deadline = Date.now() + 60_000;
  let confirmed = 0;
  while (Date.now() < deadline) {
    const h = await health();
    if (h?.sseConnected && !h.draining && (!head || h.runtimeRevision === head)) {
      if (++confirmed >= 3) return;
    } else confirmed = 0;
    await Bun.sleep(500);
  }
  throw new Error(`Could not verify the running daemon at ${head ?? 'the previous checkout'}`);
}

async function restartPreservingWorkers() {
  const response = await fetch(`${api}/daemon/restart`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Restart failed with HTTP ${response.status}`);
  if ((await response.json() as { state?: string }).state !== 'restarting') {
    await fetch(`${api}/daemon/restart`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"cancel":true}', signal: AbortSignal.timeout(5000),
    });
    throw new Error('The active workers cannot survive a restart');
  }
}

export async function activate(head: string, before: Awaited<ReturnType<typeof preflight>>) {
  const { previous, root, definition } = before;
  const fresh = await preflight(previous ? undefined : root);
  if (fresh.previous !== previous || fresh.installed !== before.installed || fresh.definition !== definition) throw new Error('Service changed while staging');
  if (previous === head) return;
  try {
    if (!previous) {
      await stopDaemon({ service });
      if (listLiveSidecarWorkers(home).size) {
        await service.start();
        throw new Error('Work started during migration. Retry after the service is idle.');
      }
      backUpDaemon(home, 'source');
    }
    replaceLink(current, `versions/${head}`);
    if (!previous) {
      await service.write(definition.replace(path.join(root, cli), path.join(current, cli)));
      installLocalShims(bin, current);
      await service.start();
    } else {
      await restartPreservingWorkers();
    }
    await waitFor(head);
  } catch (error) {
    if (before.installed) replaceLink(current, `versions/${before.installed}`);
    const running = await health();
    if (running?.activeWorkers.length || (running && listLiveSidecarWorkers(home).size)) {
      throw new Error(`Service still owns active work. Check the restart before retrying. ${error}`);
    }
    await stopDaemon({ service });
    if (!previous) {
      rmSync(current, { force: true });
      await service.write(definition);
      installLocalShims(bin, root);
    }
    await service.start();
    await waitFor(previous);
    throw new Error(`Restored the previous service. ${error}`);
  }
}
