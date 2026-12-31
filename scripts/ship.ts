/**
 * The one way to release Shipbox from a checkout. It pushes HEAD to main, then brings every place that
 * runs Shipbox to that revision: the inbox server with its widget, and the checkout that runs shipboxd.
 * Each place is compared with what it runs now, so this also catches up on a release that was missed.
 *
 *   bun scripts/ship.ts [--daemon-only] [checkout that runs shipboxd, by default the main worktree]
 *
 * `git config shipbox.inboxHost <ssh host>` names the inbox server.
 */
import { $ } from 'bun';
import { parseArgs } from 'node:util';

const INBOX = ['packages/server/src', 'packages/core/src', 'packages/server/package.json', 'packages/core/package.json', 'bun.lock'];
const DAEMON = ['packages', 'package.json', 'bun.lock', ':!packages/widget', ':!packages/*/test/*', ':!*.md'];

const { values, positionals } = parseArgs({ options: { 'daemon-only': { type: 'boolean' } }, allowPositionals: true });
if (positionals.length > 1) throw new Error('Provide at most one daemon checkout');
const checkout = positionals[0] ?? /^worktree (.+)$/m.exec(await $`git worktree list --porcelain`.text())![1]!;
const env = { ...process.env, SHIPBOX_SHIP: '1' };
/** What differs between a revision that runs somewhere and the one that should. A revision unknown here counts as different. */
const outdated = (running: string | undefined, paths: string[]) => running
  ? $`git diff --name-only ${running} HEAD -- ${paths}`.cwd(checkout).quiet().text().then(text => text.trim(), () => `unknown revision ${running}`)
  : Promise.resolve('unknown revision');

await $`git push origin HEAD:main`.env(env);
await $`git pull --ff-only origin main`.cwd(checkout);

const host = (await $`git config shipbox.inboxHost`.cwd(checkout).nothrow().text()).trim();
if (values['daemon-only']) {
  console.log('Daemon only. Leaving the inbox server and hosted widget untouched.');
} else if (host) {
  const release = (await $`ssh -o BatchMode=yes -o ConnectTimeout=15 ${host} readlink /opt/shipbox-inbox/current`.text()).trim();
  const changed = await outdated(release.split('-').at(-1), INBOX);
  if (changed) {
    console.log(`Inbox server is behind:\n${changed}`);
    await $`bun test packages/server packages/core`.cwd(checkout);
    await $`scripts/deploy-server.sh`.cwd(checkout).env({ ...env, HOST: host });
  } else console.log('Inbox server already runs this code');
  await $`scripts/deploy-widget.sh`.cwd(checkout).env({ ...env, HOST: host });
} else console.log('No inbox server is set, so only this computer is updated. Set it with: git config shipbox.inboxHost <ssh host>');

// Pages and the widget are read from disk on every request, so only code the running daemon has loaded needs a restart.
const { health } = await $`shipbox daemon status --json`.json() as { health: { uptimeSec: number } | null };
// Two extra seconds cover the rounding of `uptimeSec` and the time it takes to load the code.
const loaded = health && (await $`git rev-parse ${`HEAD@{${new Date(Date.now() - (health.uptimeSec + 2) * 1000).toISOString()}}`}`.cwd(checkout).text()).trim();
const changed = await outdated(loaded || undefined, DAEMON);
if (changed) {
  console.log(`shipboxd is behind:\n${changed}`);
  await $`shipbox daemon restart --drain`;
} else console.log('shipboxd already runs this code');
console.log(`Released ${values['daemon-only'] ? 'daemon only ' : ''}${(await $`git log -1 --format=${'%h %s'}`.cwd(checkout).text()).trim()}`);
