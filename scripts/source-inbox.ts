import { $ } from 'bun';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const inboxPaths = ['package.json', 'deploy', 'tsconfig.json', 'packages/server/src', 'packages/core/src', 'packages/server/package.json', 'packages/core/package.json', 'bun.lock'];
const ssh = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10'];
const live = '/opt/shipbox-inbox/current';

export async function lockInbox(host: string) {
  const proc = Bun.spawn([...ssh, host, `flock -w 120 /opt/shipbox-inbox/release.lock sh -c 'echo locked; cat >/dev/null'`], {
    stdin: 'pipe', stdout: 'pipe', stderr: 'inherit',
  });
  const first = await proc.stdout.getReader().read();
  if (new TextDecoder().decode(first.value).trim() !== 'locked') {
    proc.stdin.end();
    throw new Error('Could not lock the inbox release directory');
  }
  return {
    check() { if (proc.exitCode !== null) throw new Error('Lost the inbox release lock'); },
    async release() { proc.stdin.end(); await proc.exited; },
  };
}

export async function inspectInbox(host: string, root: string, revision: string) {
  const cmd = `set -e; readlink ${live}; sha256sum ${live}/packages/widget/dist/widget.iife.js; curl -fsS --max-time 4 http://127.0.0.1:4190/health`;
  const [release, digest, body] = (await $`${ssh} ${host} ${cmd}`.text()).trim().split('\n');
  const short = release.match(/-([0-9a-f]{7,64})$/)?.[1];
  if (!short || JSON.parse(body).ok !== true) throw new Error('Cannot identify the active inbox');
  const head = (await $`git rev-parse --verify ${short + '^{commit}'}`.cwd(root).text()).trim();
  const changed = (await $`git diff --name-only ${head} ${revision} -- ${inboxPaths}`.cwd(root).text()).trim();
  const widget = createHash('sha256').update(readFileSync(path.join(root, 'dashboards/web/widget.js'))).digest('hex');
  return { head, changed, widgetMatches: digest.split(' ')[0] === widget };
}

export async function updateInbox(host: string, root: string, head: string, lock: Awaited<ReturnType<typeof lockInbox>>,
  phase: (name: 'inbox' | 'widget') => void) {
  const before = await inspectInbox(host, root, head);
  if ((await $`git merge-base --is-ancestor ${before.head} ${head}`.cwd(root).quiet().nothrow()).exitCode) {
    throw new Error('The inbox runs a different history or a later release');
  }
  const env = { ...process.env, HOST: host, APP_DIR: '/opt/shipbox-inbox', SERVICE_NAME: 'shipbox-inbox', HEALTH_URL: 'http://127.0.0.1:4190/health' };
  if (before.changed) {
    await $`bun test packages/server packages/core`.cwd(root);
    lock.check();
    await $`scripts/deploy-server.sh`.cwd(root).env(env);
  }
  if (before.changed || !before.widgetMatches) {
    phase('widget');
    lock.check();
    await $`scripts/deploy-widget.sh`.cwd(root).env(env);
  }
  const after = await inspectInbox(host, root, head);
  lock.check();
  if (after.changed) {
    phase('inbox');
    throw new Error('The inbox did not activate the requested code');
  }
  if (!after.widgetMatches) throw new Error('The served widget differs from the release');
  console.log(`Inbox verified at ${after.head}. Widget matches ${head}.`);
}
