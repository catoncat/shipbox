import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { $ } from 'bun';
import { createDefaultGlobalConfig } from '../packages/core/src/config';

if (process.platform !== 'darwin') throw new Error('This test creates a private macOS LaunchAgent.');
const root = mkdtempSync(path.join(tmpdir(), 'verify-ship-'));
const home = path.join(root, 'home');
const config = path.join(home, '.config/shipbox');
const developer = path.join(root, 'developer');
const publisher = path.join(root, 'publisher');
const origin = path.join(root, 'origin.git');
const label = `dev.shipbox.verify-${process.pid}`;
const port = () => {
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
  const value = s.port!;
  s.stop(true);
  return value;
};
const httpPort = port();
const inbox = port();
const token = crypto.randomUUID();
const env = { HOME: home, PATH: `${home}/.local/bin:${process.env.PATH}`, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  BUN_INSTALL_CACHE_DIR: (await $`bun pm cache`.text()).trim(), NO_PROXY: '127.0.0.1' };
const run = async (cwd: string, ...args: string[]) => (await $`${args}`.cwd(cwd).env(env).quiet().text()).trim();
const git = (cwd: string, ...args: string[]) => run(cwd, 'git', ...args);
const revision = (cwd: string) => git(cwd, 'rev-parse', 'HEAD');
const commit = async (cwd: string, file: string) => {
  writeFileSync(path.join(cwd, file), 'test\n');
  await git(cwd, 'add', file);
  await git(cwd, 'commit', '-qm', file);
  return revision(cwd);
};
const setup = async (cwd: string) => {
  await git(cwd, 'config', 'user.name', 'Test');
  await git(cwd, 'config', 'user.email', 'test@example.com');
  await run(cwd, process.execPath, 'install', '--frozen-lockfile');
};
const ship = (...args: string[]) => run(publisher, process.execPath, 'scripts/ship.ts', ...args);
let server: Bun.Subprocess | undefined;
try {
  mkdirSync(config, { recursive: true });
  writeFileSync(path.join(config, 'daemon.json'), JSON.stringify({ httpPort }));
  writeFileSync(path.join(config, 'config.json'), JSON.stringify({ ...createDefaultGlobalConfig(), inbox: { url: `http://127.0.0.1:${inbox}`, adminToken: token } }));
  mkdirSync(developer);
  await $`git ls-files -z | tar --null -T - -cf - | tar -xf - -C ${developer}`.quiet();
  const launch = path.join(developer, 'packages/daemon/src/launchd.ts');
  writeFileSync(launch, readFileSync(launch, 'utf8').replaceAll('dev.shipbox.daemon', label));
  assert(readFileSync(launch, 'utf8').includes(`LAUNCH_AGENT_LABEL = '${label}'`));
  await git(developer, 'init', '-qb', 'main');
  await setup(developer);
  await git(developer, 'add', '.');
  await git(developer, 'commit', '-qm', 'initial');
  await git(root, 'clone', '--bare', developer, origin);
  await git(root, 'clone', origin, publisher);
  await setup(publisher);
  const draft = await commit(developer, 'private.md');
  await run(developer, process.execPath, 'scripts/install-local.ts');
  server = Bun.spawn([process.execPath, 'packages/cli/src/main.ts', 'serve', '--port', String(inbox), '--data-dir', path.join(root, 'inbox')], {
    cwd: developer, env: { ...env, SHIPBOX_ADMIN_TOKEN: token }, stdout: 'ignore', stderr: 'inherit',
  });
  await run(developer, process.execPath, 'packages/cli/src/main.ts', 'daemon', 'install', '--no-rex');
  for (let i = 0; i < 60; i++) {
    const response = await fetch(`http://127.0.0.1:${httpPort}/api/health`).catch(() => null);
    if (response && (await response.json() as { sseConnected: boolean }).sseConnected) break;
    await Bun.sleep(250);
  }
  await git(developer, 'remote', 'add', 'origin', origin);
  const original = await revision(origin);
  await assert.rejects(run(developer, process.execPath, 'scripts/ship.ts', '--migrate-from', developer));
  assert.equal(await revision(origin), original);
  console.log('ok  migration could not publish the development checkout');
  const a = await commit(publisher, 'a.md');
  assert.match(await ship('--migrate-from', developer), new RegExp(`Released ${a}`));
  const probe = () => run(root, path.join(home, '.local/share/shipbox/source/current/scripts/probe-release.ts'));
  assert.equal(await probe(), a);
  assert.equal(await revision(developer), draft);
  console.log('ok  migrated without moving the private commit');
  const b = await commit(publisher, 'b.md');
  const releases = await Promise.all([ship('--daemon-only'), ship('--daemon-only')]);
  for (const output of releases) assert.match(output, new RegExp(`Released daemon only ${b}`));
  await assert.rejects(probe());
  assert.match(await ship(), new RegExp(`Released ${b}`));
  assert.equal(await probe(), b);
  console.log('ok  concurrent releases serialized and daemon-only release required full verification');
  await git(publisher, 'switch', '--detach', a);
  assert.match(await ship(), /already present/);
  assert.equal(await probe(), b);
  assert.equal(await revision(origin), b);
  console.log('ok  late retry kept the newer revision');
  await git(publisher, 'switch', 'main');
  const installed = path.join(home, '.local/share/shipbox/source/current');
  const draftFile = path.join(installed, 'pending-repair.txt');
  writeFileSync(draftFile, 'private');
  await assert.rejects(ship());
  assert.equal(readFileSync(draftFile, 'utf8'), 'private');
  rmSync(draftFile);
  assert.equal(await probe(), b);
  console.log('ok  pending local repair stayed intact');
  const entry = path.join(publisher, 'packages/cli/src/main.ts');
  writeFileSync(entry, readFileSync(entry, 'utf8').replace('if (import.meta.main) {', `if (import.meta.main) {\n  if (process.argv.includes('run')) process.exit(1);`));
  await git(publisher, 'commit', '-am', 'break daemon startup');
  const bad = await revision(publisher);
  const failed = await $`${process.execPath} scripts/ship.ts`.cwd(publisher).env(env).quiet().nothrow();
  assert.notEqual(failed.exitCode, 0);
  assert(failed.stderr.toString().includes('SHIPBOX_RELEASE_FAILED ' + JSON.stringify({ phase: 'runtime', target: 'daemon', head: bad })), failed.stderr.toString());
  assert.equal(await probe(), b);
  assert.equal(await revision(origin), bad);
  assert.equal(await revision(developer), draft);
  console.log('ok  failed activation reported the pushed version and restored the prior service');
  await git(publisher, 'revert', '--no-edit', bad);
  const repaired = await revision(publisher);
  assert.match(await ship(), new RegExp(`Released ${repaired}`));
  assert.equal(await probe(), repaired);
  assert.equal(await revision(developer), draft);
  console.log('ok  a later release recovered without replaying the failed version');

  assert.equal(await git(installed, 'branch', '--show-current'), 'runtime');
  await git(installed, 'config', 'user.name', 'Repair');
  await git(installed, 'config', 'user.email', 'test@example.com');
  const local = await commit(installed, 'repair.md');
  await run(root, path.join(home, '.local/bin/shipbox'), 'daemon', 'restart', '--drain');
  const running = async () => {
    const response = await fetch(`http://127.0.0.1:${httpPort}/api/health`).catch(() => null);
    const h = response?.ok ? await response.json() as { runtimeRevision: string; sseConnected: boolean } : null;
    return h?.sseConnected ? h.runtimeRevision : null;
  };
  for (let i = 0; i < 120 && await running() !== local; i++) await Bun.sleep(250);
  assert.equal(await running(), local);
  await commit(publisher, 'next.md');
  await assert.rejects(ship());
  assert.equal(await revision(origin), repaired);
  assert.equal(await revision(installed), local);
  await git(publisher, 'fetch', installed, 'refs/heads/runtime');
  await git(publisher, 'merge', '--no-edit', 'FETCH_HEAD');
  const integrated = await revision(publisher);
  assert.match(await ship(), new RegExp(`Released ${integrated}`));
  assert.equal(await probe(), integrated);
  assert.equal(await revision(developer), draft);
  console.log('ok  release waited for the running repair to be included in main');
} catch (error) {
  console.error(error, (error as { stderr?: Buffer }).stderr?.toString());
  try { console.error(readFileSync(path.join(home, '.local/state/shipbox/shipboxd.err.log'), 'utf8').slice(-1200)); } catch {}
  process.exitCode = 1;
} finally {
  await $`launchctl bootout ${'gui/' + process.getuid!() + '/' + label}`.quiet().nothrow();
  server?.kill();
  await server?.exited;
  rmSync(root, { recursive: true, force: true });
}
