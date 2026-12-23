import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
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

export function resolveLaunchAgentPaths(homeDir = resolveHomeDir()) {
  const home = path.resolve(homeDir);
  const stateDir = path.join(home, '.local', 'state', 'shipbox');
  return {
    homeDir: home,
    plistPath: path.join(home, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`),
    stateDir,
    stdoutLogPath: path.join(stateDir, 'shipboxd.log'),
    stderrLogPath: path.join(stateDir, 'shipboxd.err.log'),
  };
}

function programArgs(opts: BuildLaunchAgentPlistOptions) {
  return [
    opts.bunPath ?? process.execPath, opts.cliMainPath ?? path.resolve(import.meta.dir, '../../cli/src/main.ts'),
    'daemon', 'run', ...(opts.noRex ? ['--no-rex'] : []), ...(opts.extraArgs ?? []),
  ];
}

export function buildLaunchAgentPlist(opts: BuildLaunchAgentPlistOptions = {}) {
  const { homeDir, stdoutLogPath, stderrLogPath } = resolveLaunchAgentPaths(opts.homeDir);
  const userHome = homeDir.startsWith('/Users/') ? homeDir : '/Users/' + (opts.username ?? userInfo().username);
  const searchPath = [
    ...[...new Set([homeDir, userHome])].flatMap(dir => [dir + '/.local/bin', dir + '/.bun/bin']),
    '/opt/homebrew/bin', '/usr/local/bin', userHome + '/.local/share/pnpm', userHome + '/Library/pnpm',
    userHome + '/.volta/bin', userHome + '/.fnm/current/bin', '/usr/bin', '/bin',
  ];
  const string = (s: string) => `<string>${Bun.escapeHTML(s)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(LAUNCH_AGENT_LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${programArgs(opts).map(string).join('\n    ')}
  </array>
  <key>WorkingDirectory</key>${string(homeDir)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key>${string(stdoutLogPath)}
  <key>StandardErrorPath</key>${string(stderrLogPath)}
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>${string(homeDir)}
    <key>PATH</key>${string(searchPath.join(':'))}
  </dict>
</dict>
</plist>
`;
}

export function plistHasAbandonProcessGroup(homeDir = resolveHomeDir()) {
  try {
    const xml = readFileSync(resolveLaunchAgentPaths(homeDir).plistPath, 'utf8');
    return /<key>\s*AbandonProcessGroup\s*<\/key>\s*<true\s*\/>/i.test(xml);
  } catch {
    return false;
  }
}

function launchctl({ homeDir, uid, execCmd = defaultExecCmd }: LaunchdManagerOptions) {
  const domain = `gui/${uid ?? process.getuid?.() ?? 501}`;
  const target = `${domain}/${LAUNCH_AGENT_LABEL}`;
  const run = (...args: string[]) => execCmd('launchctl', args);
  return { ...resolveLaunchAgentPaths(homeDir), domain, target, run };
}

async function bootstrap({ domain, plistPath, run }: ReturnType<typeof launchctl>) {
  // bootout tears down asynchronously. Retry only the transient errno 5.
  for (let attempt = 0; ; attempt++) {
    const result = await run('bootstrap', domain, plistPath);
    if (!result.exitCode) return;
    if (result.exitCode !== 5 || attempt === 4) {
      throw new Error(`launchctl bootstrap failed (${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`);
    }
    await Bun.sleep(250);
  }
}

export async function installLaunchAgent(
  opts: BuildLaunchAgentPlistOptions & LaunchdManagerOptions & { readonly dryRun?: boolean } = {},
) {
  const service = launchctl(opts);
  const { plistPath, stateDir } = service;
  const plistXml = buildLaunchAgentPlist(opts);
  if (opts.dryRun) return { plistPath, plistXml, loaded: false, dryRun: true };

  mkdirSync(path.dirname(plistPath), { recursive: true });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const temp = `${plistPath}.${process.pid}.tmp`;
  writeFileSync(temp, plistXml, { mode: 0o644 });
  renameSync(temp, plistPath);
  await service.run('bootout', service.target);
  await bootstrap(service);
  return { plistPath, plistXml, loaded: true, dryRun: false };
}

export async function uninstallLaunchAgent(opts: LaunchdManagerOptions = {}) {
  const { plistPath } = resolveLaunchAgentPaths(opts.homeDir);
  await stopLaunchAgent(opts);
  const removed = existsSync(plistPath);
  if (removed) unlinkSync(plistPath);
  return { plistPath, removed };
}

export async function startLaunchAgent(opts: LaunchdManagerOptions = {}) {
  const service = launchctl(opts);
  const { plistPath, run, target } = service;
  if (!existsSync(plistPath)) throw new Error(`LaunchAgent plist not found at ${plistPath}. Run 'shipbox daemon install' first.`);
  if ((await run('print', target)).exitCode !== 0) return bootstrap(service);
  const result = await run('kickstart', '-k', target);
  if (result.exitCode) throw new Error(`launchctl start failed: ${result.stderr.trim() || result.stdout.trim()}`);
}

export async function stopLaunchAgent(opts: LaunchdManagerOptions = {}) {
  const { run, target } = launchctl(opts);
  await run('bootout', target);
}

export type LaunchAgentStatus = Awaited<ReturnType<typeof getLaunchAgentStatus>>;

export async function getLaunchAgentStatus(opts: LaunchdManagerOptions = {}) {
  const { run, target, plistPath, stdoutLogPath, stderrLogPath } = launchctl(opts);
  const result = process.platform === 'darwin' || opts.execCmd ? await run('print', target) : null;
  const loaded = result?.exitCode === 0;
  const output = loaded ? result.stdout : '';
  const pid = Number(/\bpid\s*=\s*(\d+)/.exec(output)?.[1]) || null;
  return {
    label: LAUNCH_AGENT_LABEL, plistPath, plistExists: existsSync(plistPath), stdoutLogPath, stderrLogPath,
    loaded, pid, running: pid !== null || /\bstate\s*=\s*running\b/i.test(output),
  };
}

/** Returns the active macOS Aqua GUI audit session ID (changes on logout / WindowServer crash, stays constant on daemon restart). */
export async function readCurrentMacosGuiSessionId(
  opts: Pick<LaunchdManagerOptions, 'uid' | 'execCmd'> = {},
): Promise<string | null> {
  if (process.platform !== 'darwin' && !opts.execCmd) return null;
  const { run, domain } = launchctl(opts);
  const manager = await run('managername').catch(() => null);
  if (!manager || manager.exitCode !== 0 || manager.stdout.trim() !== 'Aqua') return null;
  const info = await run('print', domain).catch(() => null);
  if (!info || info.exitCode !== 0) return null;
  return /\basid\s*=\s*(\d+)/.exec(info.stdout)?.[1] ?? null;
}

export function readDaemonLogs(opts: { readonly homeDir?: string; readonly tail?: number } = {}) {
  const { stdoutLogPath, stderrLogPath } = resolveLaunchAgentPaths(opts.homeDir);
  function tail(file: string) {
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    if (lines.at(-1) === '') lines.pop();
    return lines.slice(-(opts.tail ?? 50));
  }
  return { stdoutLogPath, stderrLogPath, stdoutLines: tail(stdoutLogPath), stderrLines: tail(stderrLogPath) };
}

export function buildSystemdUserUnit(opts: BuildLaunchAgentPlistOptions = {}) {
  const home = resolveHomeDir(opts.homeDir);
  const args = programArgs(opts).map(arg => /\s/.test(arg) ? JSON.stringify(arg) : arg);
  return `[Unit]
Description=Shipbox Local Daemon (shipboxd)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${home}
ExecStart=${args.join(' ')}
Restart=on-failure
RestartSec=3
Environment=HOME=${home}

[Install]
WantedBy=default.target
`;
}
