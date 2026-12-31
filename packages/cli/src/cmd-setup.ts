import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { AGENT_RUNNERS, resolveDaemonHttpPort, type SetupProject, type SetupState } from '@shipbox/daemon';
import { ensureService, probeDaemonHealth } from './cmd-daemon-service';
import { agents, checkSetup, printChecks } from './cmd-doctor';
import { api, changeSettings, getSettings } from './daemon-client';
import { CliUsageError, resolveHomeDir, writeJson } from './shared';

const HELP = `Usage: shipbox setup [--path <folder>] [--local-inbox] [--agent <name>] [--site <address>] [--app <name>] [--json]
       shipbox setup --guide

Connects the project in this folder to Shipbox: starts the background service, registers the project and
prints the line for its web page. It asks nothing, so a coding agent can run it. Running it again is safe.

  --guide         Print the instructions for a coding agent that does the whole setup
  --path          Folder with the code. Default: the current folder
  --local-inbox   If there is no inbox yet, run one here. It only receives reports from pages opened on this computer
  --agent         Who changes the code of this project: ${Object.values(agents).map(agent => agent.command).join(', ')}
                  --agent amp runs locally. --agent amp-orb runs remotely in Amp Orb.
  --site          Live address of the page, if it has one
  --app           Name of the project. Default: the folder name
`;

async function waitFor<T>(read: () => Promise<T | null | false | undefined>, problem: string): Promise<T> {
  for (let i = 0; i < 80; i++) {
    const value = await read();
    if (value) return value;
    await Bun.sleep(250);
  }
  throw new CliUsageError(problem);
}

export async function runSetupCommand(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv], strict: true,
    options: {
      path: { type: 'string' }, 'local-inbox': { type: 'boolean' }, agent: { type: 'string' }, site: { type: 'string' }, app: { type: 'string' },
      guide: { type: 'boolean' }, json: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) { process.stdout.write(HELP); return 0; }
  if (values.guide) {
    process.stdout.write(readFileSync(path.join(import.meta.dir, '../../../skills/shipbox-setup/SKILL.md'), 'utf8'));
    return 0;
  }
  const runner = values.agent === 'amp-orb' ? 'amp-orb'
    : AGENT_RUNNERS.find(id => agents[id] && (values.agent === agents[id].command || values.agent === id));
  if (values.agent && !runner) throw new CliUsageError(`Unknown --agent '${values.agent}'. Expected one of: ${Object.values(agents).map(agent => agent.command).join(', ')}`);

  const homeDir = resolveHomeDir();
  if (!await probeDaemonHealth(homeDir)) {
    await ensureService(homeDir);
    await waitFor(() => probeDaemonHealth(homeDir), 'The background service does not answer. Read its log with: shipbox daemon logs');
  }
  let state = await api<SetupState>('/api/setup');
  if (state.inbox.state === 'missing' && values['local-inbox']) {
    await api('/api/setup/inbox', { local: true });
    // The daemon replaces its setup server with the full one.
    state = await waitFor(async () => {
      const next = await api<SetupState>('/api/setup').catch(() => null);
      return next?.inbox.state === 'connected' && next;
    }, 'The inbox did not start. Read the log with: shipbox daemon logs');
  }

  let project: SetupProject | undefined;
  if (state.inbox.state === 'connected') {
    ({ project } = await api<{ project: SetupProject }>('/api/setup/projects', { path: path.resolve(values.path ?? '.'), appId: values.app, site: values.site }));
    if (runner) {
      // The first choice counts for every project. Later ones must not change the others.
      if (!state.runner) await changeSettings({ dispatch: { runner } });
      else if ((await getSettings(project.appId)).resolved.dispatch.runner !== runner) await changeSettings({ dispatch: { runner } }, project.appId);
    }
  }
  const { ok, checks } = await checkSetup(project?.appId);
  if (values.json) writeJson({ ok, checks, project: project ?? null, console: `http://127.0.0.1:${resolveDaemonHttpPort(homeDir)}/` });
  else printChecks(checks);
  return ok ? 0 : 1;
}
