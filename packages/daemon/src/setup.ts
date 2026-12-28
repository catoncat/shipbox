import { readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { findRepoConfig, parseAppId, saveGlobalConfig, type InboxConfig } from '@shipbox/core';
import { resolveAgyBinary } from './acp-client';
import { LOCAL_ORIGINS } from './console-feedback';
import { assertNotLiveStateInTest, loadDaemonGlobalConfig, resolveGlobalConfigPath, resolveHomeDir } from './env';
import { defaultExecCmd } from './exec';
import { HttpApiError } from './http-helpers';
import { createInboxAdminClient, InboxRejectedError, type InboxApp } from './inbox-client';
import { createLocalInbox } from './local-inbox';
import { bindDaemonRepo, loadDaemonLocalConfig, resolveDaemonConfigPath } from './policy';
import { listCloudFeedbackSummaries } from './reconciler';
import { existingDirectory, listConfiguredApps, resolveRepoRootForApp } from './repo';
import type { AgentRunnerKind } from './types';

export interface SetupInbox {
  readonly state: 'missing' | 'unreachable' | 'refused' | 'connected';
  readonly url: string | null;
  /** The daemon runs it, so only pages opened on this computer can reach it. */
  readonly local: boolean;
}

export interface SetupAgent {
  readonly runner: AgentRunnerKind;
  readonly command: string;
  /** Null when the agent offers no way to ask without starting a model call. */
  readonly signedIn: boolean | null;
}

export interface SetupProject {
  readonly appId: string;
  readonly repoPath: string | null;
  readonly problem: 'folder_missing' | 'not_git' | 'empty_repo' | 'not_registered' | null;
  /** The script tag for the web page. */
  readonly code: string | null;
  /** The inbox accepts only reporters that the page's server signed in. */
  readonly needsSignature: boolean;
  readonly reported: boolean;
}

export interface SetupState {
  readonly inbox: SetupInbox;
  readonly git: boolean;
  /** Agents installed on this computer, as the daemon finds them. */
  readonly agents: readonly SetupAgent[];
  /** Null until a person has chosen one. */
  readonly runner: AgentRunnerKind | null;
  readonly projects: readonly SetupProject[];
}

export interface AddProjectInput { readonly path: string; readonly appId?: string; readonly site?: string }

const TIMEOUT_MS = 8_000;
const AGENTS_TTL_MS = 30_000;
const MAX_FOLDERS = 40;

/** Asks the inbox for its apps, which also proves that the address and the token are right. */
async function readApps(inbox: Pick<InboxConfig, 'url' | 'adminToken'>, fetchImpl: typeof fetch = fetch): Promise<InboxApp[] | 'unreachable' | 'refused'> {
  const bounded = ((input: string, init?: RequestInit) => fetchImpl(input, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })) as typeof fetch;
  try { return await createInboxAdminClient(inbox.url, inbox.adminToken, bounded).listApps!(); } catch (error) {
    return error instanceof InboxRejectedError && /unauthorized|forbidden|HTTP 40[13]/i.test(`${error.code} ${error.message}`) ? 'refused' : 'unreachable';
  }
}

const loggedIn = async (command: string, args: readonly string[], read: (out: string) => boolean | null) => {
  const result = await defaultExecCmd(command, args, { timeoutMs: TIMEOUT_MS }).catch(() => null);
  return result && read(`${result.stdout}\n${result.stderr}`);
};

async function findAgents(homeDir: string): Promise<SetupAgent[]> {
  const find = (command: string, override: string) => Bun.which(process.env[override]?.trim() || command);
  const [claude, codex] = [find('claude', 'SHIPBOX_CLAUDE_BIN'), find('codex', 'SHIPBOX_CODEX_BIN')];
  const agent = async (runner: AgentRunnerKind, command: string, bin: string | null, signedIn?: () => Promise<boolean | null>) =>
    bin ? [{ runner, command, signedIn: await signedIn?.() ?? null }] : [];
  return (await Promise.all([
    agent('claude', 'claude', claude, () => loggedIn(claude!, ['auth', 'status'], out => {
      const answer = /"loggedIn"\s*:\s*(true|false)/.exec(out)?.[1];
      return answer ? answer === 'true' : null;
    })),
    agent('codex', 'codex', codex, () => loggedIn(codex!, ['login', 'status'], out => /not logged in/i.test(out) ? false : /logged in/i.test(out) ? true : null)),
    agent('agy-acp', 'agy', resolveAgyBinary(homeDir)),
    agent('pi', 'pi', find('pi', 'SHIPBOX_PI_BIN')),
    agent('amp-orb', 'amp', find('amp', 'SHIPBOX_AMP_BIN')),
  ])).flat();
}

/** An app name from the folder, for a project that has none yet. */
export function appIdForFolder(repoRoot: string): string {
  const base = path.basename(repoRoot).toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+$/, '').slice(0, 48);
  return parseAppId(base.length >= 2 ? base : `app-${base || 'project'}`);
}

const git = async (dir: string, ...args: string[]) => {
  const result = await defaultExecCmd('git', ['-C', dir, ...args], { timeoutMs: TIMEOUT_MS }).catch(() => null);
  return result?.exitCode === 0 ? result.stdout.trim() : null;
};

/** Agents work in worktrees, which need a repository with at least one commit. */
async function inspectFolder(dir: string): Promise<{ root: string } | { problem: 'not_git' | 'empty_repo' }> {
  const root = await git(dir, 'rev-parse', '--show-toplevel');
  if (!root) return { problem: 'not_git' };
  return await git(dir, 'rev-parse', '--verify', 'HEAD') ? { root } : { problem: 'empty_repo' };
}

const attr = (value: string) => Bun.escapeHTML(value);
const widgetCode = (inboxUrl: string, app: InboxApp) =>
  `<script defer src="${attr(inboxUrl)}/widget.js" data-app="${attr(app.appId)}" data-key="${attr(app.ingestKey)}" data-error-reporting="false"></script>`;

function originsOf(raw = ''): string[] {
  return raw.split(/[\s,，]+/).filter(Boolean).map(entry => {
    const url = URL.parse(/^https?:\/\//i.test(entry) ? entry : `https://${entry}`);
    if (!url?.hostname || url.username) throw new HttpApiError(400, 'invalid_site', '网站地址格式不正确');
    return url.origin;
  });
}

const refusals = {
  folder_missing: '找不到这个文件夹', not_git: '文件夹不是 Git 仓库', empty_repo: '仓库还没有提交', app_taken: '项目名已用于另一个文件夹',
  inbox_unreachable: '无法连接收件箱', inbox_refused: '管理密钥不正确',
} as const;
const refuse = (code: keyof typeof refusals, status: 400 | 409 | 502 = 400) => new HttpApiError(status, code, refusals[code]);

export interface SetupOptions {
  readonly homeDir?: string;
  /** Null while no inbox is configured. */
  readonly inbox: InboxConfig | null;
  readonly onConnected?: (inbox: InboxConfig) => void;
  readonly fetchImpl?: typeof fetch;
}

export type Setup = ReturnType<typeof createSetup>;

/** What a working Shipbox needs: an inbox, a project, an agent and a first report. The console and `shipbox doctor` show the same answers. */
export function createSetup(options: SetupOptions) {
  const { inbox, fetchImpl } = options;
  const homeDir = resolveHomeDir(options.homeDir);
  const configPath = resolveDaemonConfigPath(homeDir);
  const url = inbox?.url.trim().replace(/\/+$/, '') ?? null;
  const healthy = new Set<string>();
  const reported = new Set<string>();
  let agents: { at: number; found: Promise<SetupAgent[]> } | undefined;

  async function project(appId: string, apps: readonly InboxApp[] | null): Promise<SetupProject> {
    const daemonConfig = loadDaemonLocalConfig(configPath);
    const repoPath = resolveRepoRootForApp(appId, { globalConfig: loadDaemonGlobalConfig(false, homeDir), daemonConfig, homeDir });
    const app = apps?.find(item => item.appId === appId);
    let problem: SetupProject['problem'] = repoPath ? null : 'folder_missing';
    if (repoPath && !healthy.has(repoPath)) {
      const result = await inspectFolder(repoPath);
      if ('problem' in result) problem = result.problem;
      else healthy.add(repoPath);
    }
    if (inbox && app && !reported.has(appId)) {
      const [first] = await listCloudFeedbackSummaries(inbox.url, inbox.adminToken, { appId, source: 'all', limit: 1 }, fetchImpl).catch(() => []);
      if (first) reported.add(appId);
    }
    return {
      appId, repoPath: repoPath ?? daemonConfig.repoPaths?.[appId] ?? null, problem: problem ?? (apps && !app ? 'not_registered' : null),
      code: url && app ? widgetCode(url, app) : null, needsSignature: app?.requireAssertion ?? false, reported: reported.has(appId),
    };
  }

  return {
    /** With `app`, reads only that project. */
    async read({ app, fresh }: { readonly app?: string; readonly fresh?: boolean } = {}): Promise<SetupState> {
      if (fresh) healthy.clear();
      if (!agents || fresh || Date.now() - agents.at > AGENTS_TTL_MS) agents = { at: Date.now(), found: findAgents(homeDir) };
      const daemonConfig = loadDaemonLocalConfig(configPath);
      const ids = app ? [app] : [...new Set([
        ...Object.keys(daemonConfig.repoPaths ?? {}), ...listConfiguredApps({ globalConfig: loadDaemonGlobalConfig(false, homeDir), daemonConfig, homeDir }),
      ])].sort();
      const answer = inbox && await readApps(inbox, fetchImpl);
      const apps = Array.isArray(answer) ? answer : null;
      const [found, version, projects] = await Promise.all([
        agents.found, defaultExecCmd('git', ['--version'], { timeoutMs: TIMEOUT_MS }).catch(() => null), Promise.all(ids.map(id => project(id, apps))),
      ]);
      return {
        inbox: { state: typeof answer === 'string' ? answer : apps ? 'connected' : 'missing', url, local: inbox?.local ?? false },
        git: version?.exitCode === 0, agents: found, runner: daemonConfig.dispatch?.runner ?? null, projects,
      };
    },

    /** Folders that complete a typed path. Names only: looking inside some folders makes macOS ask for permission. */
    folders(typed: string): string[] {
      const text = typed.trim() || '~/';
      if (!/^(?:~\/|\/)/.test(text)) return [];
      const parent = text.slice(0, text.lastIndexOf('/') + 1);
      const start = text.slice(parent.length).toLowerCase();
      try {
        return readdirSync(parent.startsWith('~/') ? path.join(homeDir, parent.slice(2)) : parent, { withFileTypes: true })
          .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith('.') && entry.name.toLowerCase().startsWith(start))
          .map(entry => parent + entry.name).sort().slice(0, MAX_FOLDERS);
      } catch { return []; }
    },

    /** Saves an inbox that was checked first, or starts one on this computer when no address is given. */
    async connect(target: { readonly url: string; readonly adminToken: string } | null): Promise<void> {
      if (inbox) throw new HttpApiError(409, 'inbox_configured', '收件箱已连接');
      const next: InboxConfig = target ? { url: target.url.trim().replace(/\/+$/, ''), adminToken: target.adminToken.trim() } : createLocalInbox(homeDir);
      if (target) {
        const answer = /^https?:\/\//i.test(next.url) ? await readApps(next, fetchImpl) : 'unreachable';
        if (typeof answer === 'string') throw refuse(`inbox_${answer}`, 502);
      }
      const file = resolveGlobalConfigPath(homeDir);
      assertNotLiveStateInTest(file);
      saveGlobalConfig({ ...loadDaemonGlobalConfig(false, homeDir), inbox: next }, file);
      options.onConnected?.(next);
    },

    /** Registers the project with the inbox and remembers where its code is. Adding the same folder again changes nothing. */
    async addProject(input: AddProjectInput): Promise<SetupProject> {
      if (!inbox) throw refuse('inbox_unreachable', 409);
      const sites = originsOf(input.site);
      const dir = existingDirectory(input.path, homeDir);
      if (!dir) throw refuse('folder_missing');
      const folder = await inspectFolder(dir);
      if ('problem' in folder) throw refuse(folder.problem);
      const { root } = folder;
      const same = (other: string | null) => { try { return !!other && realpathSync(other) === realpathSync(root); } catch { return false; } };
      const bound = loadDaemonLocalConfig(configPath).repoPaths ?? {};
      const appId = parseAppId(input.appId?.trim() || Object.keys(bound).find(id => same(existingDirectory(bound[id], homeDir))) || findRepoConfig(root)?.config.appId || appIdForFolder(root));
      const taken = existingDirectory(bound[appId], homeDir);
      if (taken && !same(taken)) throw refuse('app_taken', 409);

      const apps = await readApps(inbox, fetchImpl);
      if (typeof apps === 'string') throw refuse(`inbox_${apps}`, 502);
      const existing = apps.find(item => item.appId === appId);
      const app = await createInboxAdminClient(inbox.url, inbox.adminToken, fetchImpl).upsertApp!({
        appId, name: existing?.name || appId, allowedOrigins: [...new Set([...LOCAL_ORIGINS, ...(existing?.allowedOrigins ?? []), ...sites])],
      });
      bindDaemonRepo(appId, root, configPath);
      return project(appId, [app]);
    },
  };
}
