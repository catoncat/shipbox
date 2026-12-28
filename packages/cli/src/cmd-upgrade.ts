import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { daemonService, listLiveSidecarWorkers, readDaemonLogs, releaseInstall, switchRelease } from '@shipbox/daemon';
import { probeDaemonHealth, requestDaemonRestart } from './cmd-daemon-service';
import { CliUsageError, resolveHomeDir } from './shared';

const RELEASES = 'https://github.com/catoncat/shipbox/releases';

/** Each release brings its own installer, so the new version decides how to replace the old one. */
export async function runUpgradeCommand(argv: readonly string[]): Promise<number> {
  const { values, positionals: [version, ...extra] } = parseArgs({
    args: [...argv], allowPositionals: true, strict: true, options: { help: { type: 'boolean', short: 'h', default: false } },
  });
  if (values.help || extra.length) {
    process.stdout.write([
      'Usage: shipbox upgrade [version]',
      '',
      'Installs the latest version, or the given one. Running orders finish first. Orders and settings are',
      'backed up, and the previous version returns if the new one does not work.',
      '',
    ].join('\n'));
    return extra.length ? 1 : 0;
  }
  if (!releaseInstall()) {
    throw new CliUsageError(`This copy runs from source. Update it with git, or install the packaged version:\n  curl -fsSL ${RELEASES}/latest/download/install.sh | sh`);
  }
  const base = process.env.SHIPBOX_DOWNLOAD_URL?.trim() || `${RELEASES}/${version ? `download/v${version.replace(/^v/, '')}` : 'latest/download'}`;
  const res = await fetch(`${base}/install.sh`).catch(() => null);
  if (!res?.ok) throw new CliUsageError(`Could not download ${base}/install.sh${res ? ` (${res.status})` : ''}`);
  const dir = mkdtempSync(path.join(tmpdir(), 'shipbox-upgrade-'));
  // Ctrl+C reaches the installer too. It decides whether stopping is still safe.
  const wait = () => {};
  process.on('SIGINT', wait);
  try {
    const script = path.join(dir, 'install.sh');
    await Bun.write(script, res);
    return await Bun.spawn(['sh', script], { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }).exited;
  } finally {
    process.off('SIGINT', wait);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The last step of install.sh: make the unpacked version the current one. */
export async function runActivateCommand(): Promise<number> {
  const release = releaseInstall();
  if (!release) throw new CliUsageError('Only an unpacked release can be activated.');
  const homeDir = resolveHomeDir();
  const abort = new AbortController();
  process.on('SIGINT', () => abort.abort());
  process.on('SIGHUP', () => {});
  const log = (line: string) => void process.stdout.write(`${line}\n`);
  const result = await switchRelease({
    ...release, homeDir, log, signal: abort.signal, service: daemonService(homeDir),
    health: () => probeDaemonHealth(homeDir),
    drain: async cancel => (await requestDaemonRestart(homeDir, cancel ? { cancel } : { drain: true })).ok,
    liveWorkers: () => [...listLiveSidecarWorkers(homeDir).keys()],
  });
  if (result.outcome === 'rolled_back') {
    const { stderrLines } = readDaemonLogs({ homeDir, tail: 15 });
    process.stderr.write([
      `Shipbox ${release.version} did not work: ${result.reason}.`,
      result.recovered ? 'The previous version is running again.' : `The previous version did not start either. The backup is in ${result.backup}`,
      'Last daemon log lines:', ...stderrLines.map(line => `  ${line}`), '',
    ].join('\n'));
    return 1;
  }
  log(result.outcome === 'upgraded' ? `Shipbox ${release.version} is ready (was ${result.previous})` : `Shipbox ${release.version} is installed`);
  if (!(process.env.PATH ?? '').split(':').includes(path.join(homeDir, '.local/bin'))) {
    log('Add the command to your PATH: export PATH="$HOME/.local/bin:$PATH"');
  }
  return 0;
}
