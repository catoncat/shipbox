/**
 * Update the checkout that runs shipboxd to origin/main. Pages and the widget are read from disk on
 * every request, so only a change to code the running daemon has loaded needs a restart.
 *
 *   bun scripts/deploy-local.ts <checkout>
 */
import { $ } from 'bun';

const checkout = process.argv[2];
if (!checkout) throw new Error('usage: bun scripts/deploy-local.ts <checkout that runs shipboxd>');
const git = $.cwd(checkout);

await git`git pull --ff-only origin main`;

const { health } = await $`shipbox daemon status --json`.json() as { health: { uptimeSec: number } | null };
// Compare with the revision at process start, so a restart that an earlier deployment missed still happens.
// Two extra seconds cover the rounding of `uptimeSec` and the time it takes to load the code.
const loaded = health && (await git`git rev-parse ${`HEAD@{${new Date(Date.now() - (health.uptimeSec + 2) * 1000).toISOString()}}`}`.text()).trim();
const code = ['packages', 'package.json', 'bun.lock', ':!packages/widget', ':!packages/*/test/*', ':!*.md'];
const changed = loaded ? (await git`git diff --name-only ${loaded} HEAD -- ${code}`.text()).trim() : 'shipboxd does not answer';

if (changed) {
  console.log(changed);
  await $`shipbox daemon restart --drain`;
} else console.log('No restart: shipboxd already runs this code');
