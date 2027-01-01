import { parseArgs } from 'node:util';
import { daemonService, DaemonUsageError, resolveDaemonHttpPort, resolveLaunchAgentPaths } from '@shipbox/daemon';
import { CliUsageError, loadCliGlobalConfig, resolveHomeDir, writeJson } from './shared';

export interface DaemonHealth {
  readonly version: string;
  readonly runtimeRevision: string | null;
  readonly uptimeSec: number;
  readonly sseConnected: boolean;
  readonly draining: boolean;
  readonly activeWorkers?: string[];
  readonly counts?: { readonly needsHuman?: number; readonly readyReview?: number };
}

export const daemonUrl = (homeDir: string) => `http://127.0.0.1:${resolveDaemonHttpPort(homeDir)}/api`;

export async function probeDaemonHealth(homeDir: string): Promise<DaemonHealth | null> {
  const res = await fetch(`${daemonUrl(homeDir)}/health`, { signal: AbortSignal.timeout(4000) }).catch(() => null);
  return res?.ok ? await res.json().catch(() => null) as DaemonHealth | null : null;
}

export const requestDaemonRestart = (homeDir: string, body: { readonly drain?: boolean; readonly cancel?: boolean }) =>
  fetch(`${daemonUrl(homeDir)}/daemon/restart`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000),
  });

function flags<const T extends readonly string[]>(argv: readonly string[], ...names: T) {
  const options = Object.fromEntries([...names, 'json'].map(name => [name, { type: 'boolean', default: false }] as const));
  return parseArgs({ args: [...argv], allowPositionals: false, strict: true, options }).values as Record<T[number] | 'json', boolean>;
}

const print = (json: boolean, data: unknown, text: string) => json ? writeJson(data) : void process.stdout.write(`${text}\n`);

async function install(argv: readonly string[]): Promise<number> {
  const values = flags(argv, 'dry-run', 'no-rex');
  const service = daemonService(resolveHomeDir());
  const definition = service.define({ noRex: values['no-rex'] });
  if (values['dry-run']) {
    print(values.json, { name: service.name, file: service.file, definition, dryRun: true }, definition.trimEnd());
    return 0;
  }
  assertInboxSaved();
  const next = loadCliGlobalConfig(false).inbox ? null : `Open http://127.0.0.1:${resolveDaemonHttpPort(resolveHomeDir())}/ to finish the setup`;
  const note = [await service.install(definition), next].filter(Boolean).join('\n') || null;
  print(values.json, { name: service.name, file: service.file, note, dryRun: false }, `Installed and started ${service.name} (${service.file})${note ? `\n${note}` : ''}`);
  return 0;
}

/** Starts the service, and installs it first if needed. */
export async function ensureService(homeDir: string) {
  const service = daemonService(homeDir);
  // A running daemon that is slow to answer must not be restarted.
  if (service.installed()) return (await service.status()).running ? undefined : service.start();
  if (process.env.SHIPBOX_NO_SERVICE) throw new CliUsageError('Shipbox is not running and SHIPBOX_NO_SERVICE is set. Start it with: shipbox daemon run');
  assertInboxSaved();
  const note = await service.install(service.define());
  if (note) process.stderr.write(`${note}\n`);
}

function assertInboxSaved() {
  if (!loadCliGlobalConfig(false).inbox && (process.env.SHIPBOX_INBOX_URL?.trim() || process.env.SHIPBOX_ADMIN_TOKEN?.trim())) {
    throw new CliUsageError(
      'The background service does not see your shell environment. Save inbox.url and inbox.adminToken in ~/.config/shipbox/config.json, or unset the variables and connect the inbox in the console.',
    );
  }
}

async function uninstall(argv: readonly string[]): Promise<number> {
  const { json } = flags(argv);
  const service = daemonService(resolveHomeDir());
  const removed = await service.uninstall();
  print(json, { file: service.file, removed }, removed ? `Removed ${service.name} (${service.file})` : `${service.name} is not installed`);
  return 0;
}

const control = (action: 'start' | 'stop') => async (argv: readonly string[]): Promise<number> => {
  const { json } = flags(argv);
  const service = daemonService(resolveHomeDir());
  await service[action]();
  print(json, { ok: true, action }, `${action === 'start' ? 'Started' : 'Stopped'} ${service.name}`);
  return 0;
};

async function restart(argv: readonly string[]): Promise<number> {
  const { json, force, drain, cancel } = flags(argv, 'drain', 'force', 'cancel');
  const homeDir = resolveHomeDir();
  const service = daemonService(homeDir);
  if (force) {
    await service.start();
    print(json, { ok: true, state: 'restarting', forced: true }, `Force-restarted ${service.name}`);
    return 0;
  }
  const res = await requestDaemonRestart(homeDir, { cancel, drain }).catch((error: Error & { code?: string }) => error);
  if (res instanceof Response && res.ok) {
    const body = await res.json() as { state?: string; activeWorkers?: string[]; preservedWorkers?: string[]; message?: string };
    const list = body.preservedWorkers?.length ? body.preservedWorkers : body.activeWorkers;
    print(json, body, `${body.message || `state=${body.state}`}${list?.length ? ` [${list.join(', ')}]` : ''}`);
    return 0;
  }
  if (res instanceof Response && res.status === 404) {
    throw new DaemonUsageError('Running shipboxd predates graceful drain-restart; wait until idle and run `shipbox daemon restart --force`.', 1);
  }
  // Starting the service kills a running daemon at once, and with it a merge or a deployment. Only a closed port and an idle service prove that it stopped.
  const refused = !(res instanceof Response) && /ConnectionRefused|ECONNREFUSED/.test(res.code ?? '');
  if (!refused || (await service.status()).running) {
    const reason = res instanceof Response ? `HTTP ${res.status}` : res.message;
    throw new DaemonUsageError(`shipboxd is running but did not confirm the request (${reason}). Nothing was killed. Check \`shipbox daemon status\` and try again, or stop running work with \`shipbox daemon restart --force\`.`, 1);
  }
  if (cancel) {
    print(json, { ok: true, state: 'idle', message: 'shipboxd is not running' }, 'shipboxd is not running; nothing to cancel');
    return 0;
  }
  await service.start();
  print(json, { ok: true, state: 'started' }, `shipboxd was stopped; started ${service.name}`);
  return 0;
}

async function status(argv: readonly string[]): Promise<number> {
  const { json } = flags(argv);
  const homeDir = resolveHomeDir();
  const service = daemonService(homeDir);
  const [state, health] = await Promise.all([service.status(), probeDaemonHealth(homeDir)]);
  const installed = service.installed();
  const { stdoutLogPath, stderrLogPath } = resolveLaunchAgentPaths(homeDir);
  const httpPort = resolveDaemonHttpPort(homeDir);
  const { loaded, pid, running } = state;
  const api = health
    ? `api=http://127.0.0.1:${httpPort} version=${health.version} sse=${health.sseConnected}${health.draining ? ' draining=true' : ''} actionable=${(health.counts?.needsHuman ?? 0) + (health.counts?.readyReview ?? 0)}`
    : 'api=unreachable';
  print(json, { name: service.name, file: service.file, installed, loaded, pid, running, stdoutLogPath, stderrLogPath, httpPort, health },
    `${service.name}: ${running ? `running (pid ${pid ?? '?'})` : loaded ? 'loaded (idle)' : 'stopped'} | service=${installed ? service.file : 'missing'} | ${api}`);
  return 0;
}

export const SERVICE_COMMANDS = { install, uninstall, start: control('start'), stop: control('stop'), restart, status };
