import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { programArgs, resolveLaunchAgentPaths, serviceSearchPath, type BuildLaunchAgentPlistOptions } from './launchd';

export const SYSTEMD_USER_SERVICE_NAME = 'shipboxd.service';

export interface SystemdOptions { readonly homeDir?: string; readonly execCmd?: ExecCmdFn }

export function systemdUnitPath(homeDir?: string) {
  return path.join(resolveLaunchAgentPaths(homeDir).homeDir, '.config/systemd/user', SYSTEMD_USER_SERVICE_NAME);
}

/** Systemd expands `%` in every value. */
const literal = (value: string) => value.replaceAll('%', '%%');

export function buildSystemdUserUnit(opts: BuildLaunchAgentPlistOptions = {}) {
  const { homeDir, stdoutLogPath, stderrLogPath } = resolveLaunchAgentPaths(opts.homeDir);
  const args = programArgs(opts).map(arg => literal(/\s/.test(arg) ? JSON.stringify(arg) : arg));
  return `[Unit]
Description=Shipbox Local Daemon (shipboxd)
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
WorkingDirectory=${literal(homeDir)}
ExecStart=${args.join(' ')}
Restart=always
RestartSec=3
# Workers are separate processes that outlive a restart of the daemon.
KillMode=process
StandardOutput=append:${literal(stdoutLogPath)}
StandardError=append:${literal(stderrLogPath)}
Environment="HOME=${literal(homeDir)}"
Environment="PATH=${literal(serviceSearchPath(homeDir).join(':'))}"

[Install]
WantedBy=default.target
`;
}

async function systemctl({ execCmd = defaultExecCmd }: SystemdOptions, ...args: string[]) {
  const result = await execCmd('systemctl', ['--user', ...args]).catch(() => null);
  if (!result) throw new Error('systemctl was not found. Run `shipbox daemon run` under your own service manager.');
  if (result.exitCode) throw new Error(`systemctl --user ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout;
}

export async function writeSystemdUnit(unit: string, opts: SystemdOptions = {}) {
  const file = systemdUnitPath(opts.homeDir);
  mkdirSync(path.dirname(file), { recursive: true });
  mkdirSync(resolveLaunchAgentPaths(opts.homeDir).stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(file, unit, { mode: 0o644 });
  await systemctl(opts, 'daemon-reload');
}

/** Returns a note for the person when the service would stop at logout. */
export async function installSystemdUnit(unit: string, opts: SystemdOptions = {}): Promise<string | null> {
  await systemctl(opts, 'show-environment');
  await writeSystemdUnit(unit, opts);
  await systemctl(opts, 'enable', SYSTEMD_USER_SERVICE_NAME);
  await startSystemdUnit(opts);
  const linger = await (opts.execCmd ?? defaultExecCmd)('loginctl', ['enable-linger']).catch(() => null);
  return linger?.exitCode === 0 ? null
    : `The service stops when you log out. To keep it running, use: sudo loginctl enable-linger ${userInfo().username}`;
}

export async function startSystemdUnit(opts: SystemdOptions = {}) {
  if (!existsSync(systemdUnitPath(opts.homeDir))) throw new Error("Service not found. Run 'shipbox daemon install' first.");
  await systemctl(opts, 'restart', SYSTEMD_USER_SERVICE_NAME);
}

export async function stopSystemdUnit(opts: SystemdOptions = {}) {
  await systemctl(opts, 'stop', SYSTEMD_USER_SERVICE_NAME);
}

export async function uninstallSystemdUnit(opts: SystemdOptions = {}) {
  const file = systemdUnitPath(opts.homeDir);
  if (!existsSync(file)) return false;
  await systemctl(opts, 'disable', '--now', SYSTEMD_USER_SERVICE_NAME);
  rmSync(file);
  await systemctl(opts, 'daemon-reload');
  return true;
}

export async function getSystemdStatus(opts: SystemdOptions = {}) {
  const output = await systemctl(opts, 'show', '-p', 'ActiveState,MainPID', SYSTEMD_USER_SERVICE_NAME).catch(() => '');
  const pid = Number(/^MainPID=(\d+)/m.exec(output)?.[1]) || null;
  return { loaded: /^ActiveState=(?:active|activating|deactivating)/m.test(output), pid, running: pid !== null };
}

export function systemdKeepsWorkers(homeDir?: string) {
  try { return /^KillMode=process$/m.test(readFileSync(systemdUnitPath(homeDir), 'utf8')); } catch { return false; }
}
