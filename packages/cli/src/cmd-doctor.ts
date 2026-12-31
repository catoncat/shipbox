import { parseArgs } from 'node:util';
import {
  createSetup, daemonService, loadDaemonLocalConfig, resolveDaemonConfigPath, resolveDaemonHttpPort, resolvePolicyForApp,
  type AgentRunnerKind, type SetupProject, type SetupState,
} from '@shipbox/daemon';
import { daemonUrl, probeDaemonHealth } from './cmd-daemon-service';
import { loadCliGlobalConfig, resolveConfigPath, resolveHomeDir, resolveInboxConnection, writeJson } from './shared';

export interface Check { readonly name: string; readonly state: 'ok' | 'todo' | 'fail'; readonly detail: string; readonly fix?: string }

export const agents: Readonly<Partial<Record<AgentRunnerKind, { readonly name: string; readonly command: string; readonly signIn?: string }>>> = {
  claude: { name: 'Claude Code', command: 'claude', signIn: 'claude auth login' }, codex: { name: 'Codex', command: 'codex', signIn: 'codex login' },
  'agy-acp': { name: 'agy', command: 'agy' }, pi: { name: 'pi', command: 'pi' }, amp: { name: 'Amp (local)', command: 'amp' },
};

const folderProblems: Readonly<Record<NonNullable<SetupProject['problem']>, readonly [detail: string, fix: (p: SetupProject, console: string) => string]>> = {
  folder_missing: ['the folder is gone', p => `If it moved, run: shipbox daemon bind-repo ${p.appId} <path>`],
  not_git: ['the folder is not a Git repository', p => `Run: git -C '${p.repoPath}' init`],
  empty_repo: ['the repository has no commit yet', () => 'Make a first commit. Agents work on a copy of it.'],
  not_registered: ['the inbox does not know this project', (_, url) => `Add its folder again at ${url}`],
};

function checkAgent(runner: AgentRunnerKind, state: SetupState, daemonAnswered: boolean, inTerminal: SetupState['agents']): Check {
  const local = runner === 'amp-orb' ? 'amp' : runner;
  const agent = agents[local];
  if (!agent) return { name: 'Agent', state: 'ok', detail: 'your own command' };
  const found = state.agents.find(item => item.runner === local || item.runner === runner);
  if (!found) {
    // The service keeps the PATH of the terminal that installed it.
    const here = daemonAnswered && Bun.which(agent.command);
    const name = runner === 'amp-orb' ? 'the Amp CLI for Amp Orb (remote)' : agent.name;
    return {
      name: 'Agent', state: 'fail', detail: here ? `the background service cannot find ${agent.command}, but this terminal can` : `${name} is not installed`,
      fix: here ? 'Run here: shipbox daemon install' : `Install ${name}, or choose another agent in the console`,
    };
  }
  if (runner === 'amp-orb') return { name: 'Agent', state: 'ok', detail: 'Amp Orb (remote). The Amp CLI is installed. Orb access was not checked.' };
  // The service gets no other variables of the terminal, so a key that is only exported there does not reach it.
  if (found.signedIn === false && inTerminal.some(item => item.runner === runner && item.signedIn)) return {
    name: 'Agent', state: 'fail', detail: `${agent.name} is signed in for this terminal, but not for the background service`,
    fix: `The service does not see variables exported here. ${runner === 'claude' ? 'Put them under "env" in ~/.claude/settings.json, or sign in without them' : 'Sign in without them'}: ${agent.signIn}`,
  };
  if (found.signedIn === false) return { name: 'Agent', state: 'fail', detail: `${agent.name} is not signed in`, fix: `Run: ${agent.signIn}` };
  return { name: 'Agent', state: 'ok', detail: found.signedIn ? `${agent.name}, signed in` : `${agent.name}. Shipbox cannot check whether it is signed in` };
}

export async function runDoctorCommand(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({ args: [...argv], strict: true, options: { json: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h', default: false } } });
  if (values.help) {
    process.stdout.write('Usage: shipbox doctor [--json]\n\nChecks what Shipbox needs on this computer and says how to fix what is missing.\n');
    return 0;
  }
  const { ok, checks } = await checkSetup();
  if (values.json) writeJson({ ok, checks });
  else printChecks(checks);
  return ok ? 0 : 1;
}

export const printChecks = (checks: readonly Check[]) =>
  void process.stdout.write(checks.map(({ name, state, detail, fix }) => `${state.padEnd(5)} ${name}: ${detail}\n${fix ? `      ${fix}\n` : ''}`).join(''));

/** With `app`, checks only that project. */
export async function checkSetup(app?: string): Promise<{ readonly ok: boolean; readonly checks: readonly Check[] }> {
  const homeDir = resolveHomeDir();
  const service = daemonService(homeDir);
  const health = await probeDaemonHealth(homeDir);
  // The running daemon answers for itself: it has another PATH than this terminal.
  const answer = health && await fetch(`${daemonUrl(homeDir)}/setup?${new URLSearchParams({ fresh: '1', ...(app ? { app } : {}) })}`, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
  const conn = resolveInboxConnection(process.cwd(), loadCliGlobalConfig(false));
  const state = answer?.ok ? await answer.json() as SetupState
    : await createSetup({ homeDir, inbox: conn && { url: conn.baseUrl, adminToken: conn.adminToken } }).read({ app });
  const page = `http://127.0.0.1:${resolveDaemonHttpPort(homeDir)}/`;
  const config = loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir));
  const runners = new Set(state.projects.map(p => resolvePolicyForApp(config, p.appId).dispatch.runner));
  if (!runners.size) runners.add(resolvePolicyForApp(config).dispatch.runner);
  const inTerminal = answer?.ok && state.agents.some(item => item.signedIn === false && runners.has(item.runner))
    ? (await createSetup({ homeDir, inbox: null }).read({ app })).agents : [];

  const inbox = { name: 'Inbox', detail: state.inbox.url ?? '' };
  const checks: Check[] = [
    health ? { name: 'Daemon', state: 'ok', detail: `${health.version}, console at ${page}` }
      : { name: 'Daemon', state: 'fail', detail: 'not running', fix: `Run: shipbox daemon ${service.installed() ? 'start' : 'install'}` },
    state.git ? { name: 'Git', state: 'ok', detail: 'installed' } : { name: 'Git', state: 'fail', detail: 'not installed', fix: 'Install git' },
    {
      missing: { ...inbox, state: 'fail', detail: 'none yet', fix: `Open ${page} to connect one, or run one on this computer: shipbox setup --local-inbox` },
      unreachable: { ...inbox, state: 'fail', detail: `${inbox.detail} does not answer`, fix: `Check inbox.url in ${resolveConfigPath()}` },
      refused: { ...inbox, state: 'fail', detail: `${inbox.detail} refused the admin token`, fix: `Correct inbox.adminToken in ${resolveConfigPath()}, then run: shipbox daemon restart` },
      connected: { ...inbox, state: 'ok', detail: `${inbox.detail}${state.inbox.local ? ', on this computer only' : ''}` },
    }[state.inbox.state] as Check,
    ...[...runners].map(runner => checkAgent(runner, state, answer?.ok ?? false, inTerminal)),
    ...state.projects.map((p): Check => {
      const name = `Project ${p.appId}`;
      if (p.problem) return { name, state: 'fail', detail: folderProblems[p.problem][0], fix: folderProblems[p.problem][1](p, page) };
      if (state.inbox.state !== 'connected' || p.reported) return { name, state: 'ok', detail: p.repoPath ?? '' };
      return { name, state: 'todo', detail: `no report yet${p.needsSignature ? '. The backend of the page must sign its reporters' : ''}`, fix: `Paste into the web page${state.inbox.local ? ', in development only,' : ''} and send a report from it: ${p.code}` };
    }),
    ...(state.projects.length ? [] : [{ name: 'Project', state: 'fail', detail: 'none yet', fix: `Open ${page}, or run in its folder: shipbox setup` } as const]),
  ];
  return { ok: checks.every(check => check.state !== 'fail'), checks };
}
