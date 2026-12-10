import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { defaultExecCmd, type ExecCmdFn } from './exec';

export const LAUNCH_AGENT_LABEL = 'dev.shipbox.daemon';
export const SYSTEMD_USER_SERVICE_NAME = 'shipboxd.service';

export interface BuildLaunchAgentPlistOptions {
  readonly bunPath?: string;
  readonly cliMainPath?: string;
  readonly homeDir?: string;
  readonly username?: string;
  readonly noRex?: boolean;
  readonly extraArgs?: readonly string[];
}

export interface LaunchdManagerOptions {
  readonly homeDir?: string;
  readonly uid?: number;
  readonly execCmd?: ExecCmdFn;
}

export interface LaunchAgentStatus {
  readonly label: string;
  readonly plistPath: string;
  readonly plistExists: boolean;
  readonly loaded: boolean;
  readonly running: boolean;
  readonly pid: number | null;
  readonly stdoutLogPath: string;
  readonly stderrLogPath: string;
}

const escapeXml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

const resolveUid = (explicit?: number): number =>
  explicit ?? (typeof process.getuid === 'function' ? process.getuid() : 501);

export function resolveLaunchAgentPaths(homeDir = resolveHomeDir()) {
  const resolvedHome = path.resolve(homeDir);
  const stateDir = path.join(resolvedHome, '.local', 'state', 'shipbox');
  return {
    homeDir: resolvedHome,
    plistPath: path.join(resolvedHome, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`),
    stateDir,
    stdoutLogPath: path.join(stateDir, 'shipboxd.log'),
    stderrLogPath: path.join(stateDir, 'shipboxd.err.log'),
  };
}

export function buildLaunchAgentPlist(opts: BuildLaunchAgentPlistOptions = {}): string {
  const paths = resolveLaunchAgentPaths(opts.homeDir);
  const bunPath = opts.bunPath ?? process.execPath;
  const cliMainPath = opts.cliMainPath ?? path.resolve(import.meta.dir, '../../cli/src/main.ts');
  const username = opts.username ?? (os.userInfo().username || 'user');
  const userHome = paths.homeDir.startsWith('/Users/') ? paths.homeDir : `/Users/${username}`;
  const pathParts = [
    ...(paths.homeDir !== userHome ? [`${paths.homeDir}/.local/bin`, `${paths.homeDir}/.bun/bin`] : []),
    `${userHome}/.local/bin`,
    `${userHome}/.bun/bin`,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    `${userHome}/.local/share/pnpm`,
    `${userHome}/Library/pnpm`,
    `${userHome}/.volta/bin`,
    `${userHome}/.fnm/current/bin`,
    '/usr/bin',
    '/bin',
  ];
  const programArgs = [bunPath, cliMainPath, 'daemon', 'run', ...(opts.noRex ? ['--no-rex'] : []), ...(opts.extraArgs ?? [])];

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${LAUNCH_AGENT_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...programArgs.map(arg => `    <string>${escapeXml(arg)}</string>`),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${escapeXml(paths.homeDir)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>AbandonProcessGroup</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(paths.stdoutLogPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(paths.stderrLogPath)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>HOME</key>',
    `    <string>${escapeXml(paths.homeDir)}</string>`,
    '    <key>PATH</key>',
    `    <string>${escapeXml(pathParts.join(':'))}</string>`,
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function plistHasAbandonProcessGroup(homeDir = resolveHomeDir()): boolean {
  const { plistPath } = resolveLaunchAgentPaths(homeDir);
  if (!existsSync(plistPath)) return false;
  try {
    const xml = readFileSync(plistPath, 'utf8');
    return /<key>\s*AbandonProcessGroup\s*<\/key>\s*<true\s*\/>/i.test(xml);
  } catch {
    return false;
  }
}

export async function installLaunchAgent(
  opts: BuildLaunchAgentPlistOptions & LaunchdManagerOptions & { readonly dryRun?: boolean } = {},
) {
  const paths = resolveLaunchAgentPaths(opts.homeDir);
  const plistXml = buildLaunchAgentPlist(opts);
  if (opts.dryRun) return { plistPath: paths.plistPath, plistXml, loaded: false, dryRun: true };

  mkdirSync(path.dirname(paths.plistPath), { recursive: true });
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const tmpPath = `${paths.plistPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, plistXml, { encoding: 'utf8', mode: 0o644 });
  chmodSync(tmpPath, 0o644);
  renameSync(tmpPath, paths.plistPath);

  const exec = opts.execCmd ?? defaultExecCmd;
  const domain = `gui/${resolveUid(opts.uid)}`;
  await exec('launchctl', ['bootout', `${domain}/${LAUNCH_AGENT_LABEL}`]);
  let boot = await exec('launchctl', ['bootstrap', domain, paths.plistPath]);
  // macOS launchctl bootout tears down asynchronously; retry transient errno 5 races briefly.
  for (let i = 0; i < 4 && boot.exitCode === 5; i += 1) {
    await Bun.sleep(250);
    boot = await exec('launchctl', ['bootstrap', domain, paths.plistPath]);
  }
  if (boot.exitCode !== 0) throw new Error(`launchctl bootstrap failed (${boot.exitCode}): ${boot.stderr.trim() || boot.stdout.trim()}`);
  return { plistPath: paths.plistPath, plistXml, loaded: true, dryRun: false };
}

export async function uninstallLaunchAgent(opts: LaunchdManagerOptions = {}) {
  const paths = resolveLaunchAgentPaths(opts.homeDir);
  const exec = opts.execCmd ?? defaultExecCmd;
  await exec('launchctl', ['bootout', `gui/${resolveUid(opts.uid)}/${LAUNCH_AGENT_LABEL}`]);
  const existed = existsSync(paths.plistPath);
  if (existed) unlinkSync(paths.plistPath);
  return { plistPath: paths.plistPath, removed: existed };
}

export async function startLaunchAgent(opts: LaunchdManagerOptions = {}): Promise<void> {
  const paths = resolveLaunchAgentPaths(opts.homeDir);
  if (!existsSync(paths.plistPath)) throw new Error(`LaunchAgent plist not found at ${paths.plistPath}. Run 'shipbox daemon install' first.`);
  const exec = opts.execCmd ?? defaultExecCmd;
  const domain = `gui/${resolveUid(opts.uid)}`;
  const target = `${domain}/${LAUNCH_AGENT_LABEL}`;
  const probe = await exec('launchctl', ['print', target]);
  const res = probe.exitCode !== 0 ? await exec('launchctl', ['bootstrap', domain, paths.plistPath]) : await exec('launchctl', ['kickstart', '-k', target]);
  if (res.exitCode !== 0) throw new Error(`launchctl start failed: ${res.stderr.trim() || res.stdout.trim()}`);
}

export async function stopLaunchAgent(opts: LaunchdManagerOptions = {}): Promise<void> {
  await (opts.execCmd ?? defaultExecCmd)('launchctl', ['bootout', `gui/${resolveUid(opts.uid)}/${LAUNCH_AGENT_LABEL}`]);
}

export async function getLaunchAgentStatus(opts: LaunchdManagerOptions = {}): Promise<LaunchAgentStatus> {
  const paths = resolveLaunchAgentPaths(opts.homeDir);
  if (process.platform !== 'darwin' && !opts.execCmd) {
    return {
      label: LAUNCH_AGENT_LABEL,
      plistPath: paths.plistPath,
      plistExists: existsSync(paths.plistPath),
      loaded: false,
      running: false,
      pid: null,
      stdoutLogPath: paths.stdoutLogPath,
      stderrLogPath: paths.stderrLogPath,
    };
  }
  const res = await (opts.execCmd ?? defaultExecCmd)('launchctl', ['print', `gui/${resolveUid(opts.uid)}/${LAUNCH_AGENT_LABEL}`]);
  const loaded = res.exitCode === 0;
  const pidMatch = loaded ? /\bpid\s*=\s*(\d+)/.exec(res.stdout) : null;
  const pid = pidMatch ? Number(pidMatch[1]) : null;
  return {
    label: LAUNCH_AGENT_LABEL,
    plistPath: paths.plistPath,
    plistExists: existsSync(paths.plistPath),
    loaded,
    running: loaded && (pid !== null || /\bstate\s*=\s*running\b/i.test(res.stdout)),
    pid,
    stdoutLogPath: paths.stdoutLogPath,
    stderrLogPath: paths.stderrLogPath,
  };
}

export function readDaemonLogs(opts: { readonly homeDir?: string; readonly tail?: number } = {}) {
  const paths = resolveLaunchAgentPaths(opts.homeDir);
  const tail = opts.tail ?? 50;
  const tailFile = (p: string): string[] => {
    if (!existsSync(p)) return [];
    const lines = readFileSync(p, 'utf8').split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    return lines.slice(-tail);
  };
  return { stdoutLines: tailFile(paths.stdoutLogPath), stderrLines: tailFile(paths.stderrLogPath), stdoutLogPath: paths.stdoutLogPath, stderrLogPath: paths.stderrLogPath };
}

export function buildSystemdUserUnit(opts: BuildLaunchAgentPlistOptions = {}): string {
  const paths = resolveLaunchAgentPaths(opts.homeDir);
  const bunPath = opts.bunPath ?? process.execPath;
  const cliMainPath = opts.cliMainPath ?? path.resolve(import.meta.dir, '../../cli/src/main.ts');
  const args = [bunPath, cliMainPath, 'daemon', 'run', ...(opts.noRex ? ['--no-rex'] : []), ...(opts.extraArgs ?? [])]
    .map(a => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a))
    .join(' ');
  return [
    '[Unit]',
    'Description=Shipbox Local Daemon (shipboxd)',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${paths.homeDir}`,
    `ExecStart=${args}`,
    'Restart=on-failure',
    'RestartSec=3',
    `Environment=HOME=${paths.homeDir}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}
