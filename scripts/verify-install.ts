/**
 * Installs a real package as a real background service, upgrades it, and forces two failed upgrades.
 * macOS uses a temporary home. Linux needs a user without Shipbox data, because systemd reads that user's own home.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { packRelease, stageRelease } from './build-release';

const work = mkdtempSync(path.join(tmpdir(), 'shipbox-install-'));
const mac = process.platform === 'darwin';
const home = mac ? path.join(work, 'home') : homedir();
const config = path.join(home, '.config/shipbox');
const prefix = path.join(home, '.local/share/shipbox');
if (existsSync(config) || existsSync(prefix)) throw new Error(`${home} already has Shipbox. Use a clean user.`);

const freePort = () => { const probe = Bun.serve({ port: 0, fetch: () => new Response() }); const port = probe.port!; probe.stop(true); return port; };
const [inboxPort, daemonPort] = [freePort(), freePort()];
const token = 'verify-install-token';
const downloads = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req => new Response(Bun.file(path.join(work, 'downloads', new URL(req.url).pathname))) });
const env = {
  HOME: home, PATH: `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`, TERM: 'dumb', NO_PROXY: '127.0.0.1', SHIPBOX_ALLOW_ROOT: '1',
  ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
};

async function run(cmd: string[], version = '') {
  const proc = Bun.spawn(cmd, { cwd: work, env: { ...env, SHIPBOX_DOWNLOAD_URL: `${downloads.url}${version}` }, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, text: out + err };
}
async function ok(cmd: string[], version?: string) {
  const { code, text } = await run(cmd, version);
  if (code) throw new Error(`${cmd.join(' ')} exited ${code}:\n${text}`);
  return text;
}
function check(name: string, pass: unknown, detail: unknown = '') {
  if (!pass) throw new Error(`${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  console.log(`ok  ${name}`);
}
async function until<T>(name: string, read: () => Promise<T | null | false>): Promise<T> {
  for (let i = 0; i < 60; i++) {
    const value = await read().catch(() => null);
    if (value) return value;
    await Bun.sleep(500);
  }
  throw new Error(`Timed out: ${name}`);
}
const health = () => fetch(`http://127.0.0.1:${daemonPort}/api/health`).then(r => r.json()) as Promise<{ version: string; sseConnected: boolean }>;
const connected = (version: string) => until(`daemon ${version}`, async () => { const h = await health(); return h.version === version && h.sseConnected && h; });
const orders = async () => (JSON.parse(await ok(['shipbox', 'daemon', 'work-orders', '--json'])) as { items: { title: string }[] }).items.map(o => o.title).sort();
const report = async (message: string) => {
  const res = await fetch(`http://127.0.0.1:${inboxPort}/v1/admin/feedback`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: 'demo', title: message, message, route: '/' }),
  });
  if (!res.ok) throw new Error(`Report refused: ${res.status} ${await res.text()}`);
};
const arrives = (...titles: string[]) => until(`orders ${titles}`, async () => JSON.stringify(await orders()) === JSON.stringify(titles.sort()));

/** A package of the current code under another version, with its own service name, so a live Shipbox on this computer is not touched. */
async function build(version: string, startup = '') {
  const dir = path.join(work, `stage-${version}`);
  stageRelease(dir, version);
  for (const [file, from, to] of [
    ['launchd.ts', 'dev.shipbox.daemon', 'dev.shipbox.verify-install'], ['systemd.ts', 'shipboxd.service', 'shipboxd-verify-install.service'],
  ] as const) {
    const target = path.join(dir, 'packages/daemon/src', file);
    writeFileSync(target, readFileSync(target, 'utf8').replaceAll(from, to));
  }
  const main = path.join(dir, 'packages/cli/src/main.ts');
  writeFileSync(main, readFileSync(main, 'utf8').replace('if (import.meta.main) {', `if (import.meta.main) {\n${startup}`));
  await packRelease(dir, path.join(work, 'downloads', version));
}

let inbox: Bun.Subprocess | undefined;
async function startInbox() {
  inbox?.kill();
  await inbox?.exited;
  inbox = Bun.spawn(['shipbox', 'serve', '--port', String(inboxPort), '--data-dir', path.join(work, 'inbox')], {
    env: { ...env, SHIPBOX_ADMIN_TOKEN: token, SHIPBOX_BOOTSTRAP_APPS_JSON: JSON.stringify([{ appId: 'demo', name: 'Demo', allowedOrigins: ['*'] }]) },
    stdout: 'ignore', stderr: 'inherit',
  });
  await until('inbox', async () => (await fetch(`http://127.0.0.1:${inboxPort}/health`)).ok);
}

try {
  const isDaemon = `process.argv.slice(2, 4).join(' ') === 'daemon run'`;
  await build('0.0.1');
  await build('0.0.2');
  await build('0.0.3', `if (${isDaemon}) { console.error('broken on purpose'); process.exit(1); }`);
  await build('0.0.4', `if (${isDaemon}) { await Bun.write(${JSON.stringify(path.join(config, 'daemon.db'))}, 'not a database'); process.exit(1); }`);

  mkdirSync(home, { recursive: true });
  const installer = path.join(work, 'install.sh');
  await Bun.write(installer, await fetch(`${downloads.url}0.0.1/install.sh`));
  chmodSync(installer, 0o755);
  await ok(['sh', installer], '0.0.1');
  check('install without Bun', (await ok(['shipbox', '--version'])).trim() === '0.0.1');

  await startInbox();
  await ok(['shipbox', 'init', '--app', 'demo', '--inbox', `http://127.0.0.1:${inboxPort}`]);
  const settings = JSON.parse(readFileSync(path.join(config, 'config.json'), 'utf8'));
  settings.inbox = { url: `http://127.0.0.1:${inboxPort}`, adminToken: token };
  writeFileSync(path.join(config, 'config.json'), JSON.stringify(settings));
  writeFileSync(path.join(config, 'daemon.json'), JSON.stringify({ httpPort: daemonPort }));
  console.log((await ok(['shipbox', 'daemon', 'install'])).trim());
  await connected('0.0.1');
  await report('first');
  await arrives('first');
  check('background service receives reports', true);
  await ok(['shipbox', 'daemon', 'restart', '--drain']);
  await connected('0.0.1');
  await ok(['shipbox', 'daemon', 'stop']);
  await until('stopped', async () => (await ok(['shipbox', 'daemon', 'status'])).includes('stopped'));
  await ok(['shipbox', 'daemon', 'start']);
  await connected('0.0.1');
  check('restart, stop and start', true);

  console.log((await ok(['shipbox', 'upgrade'], '0.0.2')).trim());
  await connected('0.0.2');
  check('orders survive an upgrade', (await orders()).join() === 'first', await orders());
  await startInbox();
  check('the inbox backs up before a new version', readdirSync(path.join(work, 'inbox/backups')).length === 1);
  await connected('0.0.2');
  await report('second');
  await arrives('first', 'second');
  check('reports arrive after the upgrade', true);

  const broken = await run(['shipbox', 'upgrade'], '0.0.3');
  check('a version that does not start is refused', broken.code === 1 && broken.text.includes('broken on purpose') && broken.text.includes('running again'), broken.text);
  await connected('0.0.2');
  check('the old version and its orders are back', (await orders()).join() === 'first,second', await orders());

  const damaged = await run(['shipbox', 'upgrade'], '0.0.4');
  check('a version that damages the data is refused', damaged.code === 1 && damaged.text.includes('restoring the backup') && damaged.text.includes('running again'), damaged.text);
  await connected('0.0.2');
  check('the orders come back from the backup', (await orders()).join() === 'first,second', await orders());

  await ok(['shipbox', 'upgrade'], '0.0.2');
  check('only used versions stay on disk', readdirSync(path.join(prefix, 'versions')).sort().join() === '0.0.2', readdirSync(path.join(prefix, 'versions')));
  appendFileSync(path.join(work, 'downloads/0.0.1/shipbox-0.0.1.tar.gz'), 'x');
  const bad = await run(['shipbox', 'upgrade'], '0.0.1');
  check('a damaged download changes nothing', bad.code !== 0 && bad.text.includes('damaged') && (await health()).version === '0.0.2', bad.text);
} finally {
  await run(['shipbox', 'daemon', 'uninstall']);
  inbox?.kill();
  downloads.stop(true);
  if (!mac) for (const dir of [config, prefix, path.join(home, '.local/state/shipbox')]) rmSync(dir, { recursive: true, force: true });
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
}
