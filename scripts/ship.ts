#!/usr/bin/env bun
import { $ } from 'bun';
import { readFileSync, realpathSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { resolveHomeDir } from '../packages/daemon/src/env';
import { withSourceSwitch } from '../packages/daemon/src/release-install';
import { acquireProcessLock } from '../packages/daemon/src/process-lock';
import { defaultExecCmd } from '../packages/daemon/src/exec';
import { releaseTargets, type ReleasePhase } from '../packages/daemon/src/release-fault';
import { Git, liveRevisionMatch } from '../packages/daemon/src/worktree';
import { inspectInbox, lockInbox, updateInbox } from './source-inbox';
import { activate, checkedRevision, current, inboxHost, preflight, prefix, stage } from './source-runtime';

const checkpoint = path.join(prefix, 'active.json');

export async function probeRelease() {
  const { previous } = await preflight();
  const saved = JSON.parse(readFileSync(checkpoint, 'utf8'));
  if (!previous || saved.head !== previous || !saved.full) throw new Error('No confirmed full release');
  const host = await inboxHost(current);
  if (host) {
    const inbox = await inspectInbox(host, current, previous);
    if (inbox.changed || !inbox.widgetMatches) throw new Error('Hosted assets do not match the daemon');
  }
  return previous;
}

async function release() {
  const { values } = parseArgs({ options: { 'daemon-only': { type: 'boolean' }, 'migrate-from': { type: 'string' } } });
  const daemonOnly = values['daemon-only'];
  const repo = new Git(process.cwd(), defaultExecCmd);
  const head = await checkedRevision(repo.cwd);
  const migration = values['migrate-from'];
  if (migration && realpathSync(migration) === realpathSync(repo.cwd)) {
    throw new Error('Publish the migration from a separate worktree based on origin/main');
  }
  const before = await preflight(migration);
  const host = await inboxHost(repo.cwd);
  if (before.previous && host !== await inboxHost(current)) throw new Error('The configured inbox differs from the running installation');
  const saved = existsSync(checkpoint) ? JSON.parse(readFileSync(checkpoint, 'utf8')) : null;
  if (saved && saved.head !== before.previous && saved.head !== before.installed && !(saved.activating === before.previous && head === before.previous)) {
    throw new Error('The active version changed outside the release command. Check for an intentional rollback.');
  }
  const remote = !daemonOnly && host ? await lockInbox(host) : null;
  let phase: ReleasePhase = 'runtime';
  let published = false;
  try {
    const tip = async () => {
      await $`git fetch --quiet --no-tags origin +refs/heads/main:refs/remotes/origin/main`;
      return (await $`git rev-parse refs/remotes/origin/main`.text()).trim();
    };
    const main = await tip();
    if (migration) {
      const local = await new Git(before.root, defaultExecCmd).rev();
      if (!local || (await repo.contains(local, head) && !await repo.contains(local, main))) {
        throw new Error('The candidate includes unpublished work from the development checkout');
      }
    }
    if (head !== main && await repo.contains(head, main)) {
      const match = before.previous && await liveRevisionMatch(repo, head, before.previous);
      if (before.previous && (match === 'exact' || match === 'descendant') && await repo.contains(before.previous, main)) {
        if (!daemonOnly) await probeRelease();
        console.log(`Released ${head} already present in ${before.previous}`);
        return;
      }
      throw new Error('Main has advanced. Release the checked main revision instead of replaying an older one.');
    }
    if (!await repo.contains(main, head)) throw new Error('Cannot fast-forward origin/main to this candidate');
    if (before.previous && !await repo.contains(before.previous, head)) throw new Error('Cannot replace a newer or divergent installation');
    const root = await stage(head, host);
    remote?.check();
    if (head !== main) await $`git push --no-follow-tags origin ${head + ':refs/heads/main'}`.env({ ...process.env, SHIPBOX_SHIP: '1' });
    published = true;
    if (await tip() !== head) throw new Error('Main changed during release');
    if (remote) {
      phase = 'inbox';
      await updateInbox(host, root, head, remote, p => { phase = p; });
    }
    phase = 'runtime';
    if (await checkedRevision(root) !== head) throw new Error('Release files changed before activation');
    const record = (state: object) => {
      writeFileSync(`${checkpoint}.tmp`, JSON.stringify(state), { mode: 0o600 });
      renameSync(`${checkpoint}.tmp`, checkpoint);
    };
    if (before.previous !== head) record({ head: before.previous, ...saved, activating: head });
    await activate(head, before);
    remote?.check();
    record({ head, full: !daemonOnly || (saved?.head === head && saved.full === true) });
    console.log(`Released ${daemonOnly ? 'daemon only ' : ''}${head}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    if (published) console.error('SHIPBOX_RELEASE_FAILED ' + JSON.stringify({ phase, target: releaseTargets[phase], head }));
    process.exitCode = 1;
  } finally { await remote?.release(); }
}

if (import.meta.main) {
  const unlock = await acquireProcessLock(path.join(prefix, 'release.lock'), true);
  try { await withSourceSwitch(resolveHomeDir(), release); } finally { unlock?.(); }
}
