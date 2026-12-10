import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  findRepoConfig,
  type GlobalShipboxConfig,
  parseAppId,
  type ProjectPreset,
  type RepoShipboxConfig,
} from '@shipbox/core';
import {
  CliUsageError,
  getGitRoot,
  loadCliGlobalConfig,
  resolveConfigPath,
  saveCliGlobalConfig,
  writeJson,
} from './shared';

function deriveAppIdFromDir(repoRoot: string): string {
  const base = path.basename(repoRoot)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 48);
  const candidate = base.length >= 2 ? base : `app-${base || 'project'}`;
  return parseAppId(candidate);
}

function validateInboxUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliUsageError(`Invalid --inbox URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliUsageError(`--inbox URL must start with http:// or https:// (got '${raw}')`);
  }
  return trimmed;
}

const DEFAULT_WATCH_CANDIDATES = ['web/src', 'src', 'app', 'server', 'backend', 'cmd', 'internal'] as const;

function detectDefaultWatchPaths(repoRoot: string): string[] {
  const detected = DEFAULT_WATCH_CANDIDATES.filter(rel => existsSync(path.join(repoRoot, rel)));
  return detected.length > 0 ? [...detected] : ['src'];
}

export function runInitCommand(argv: readonly string[]): number {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      app: { type: 'string' },
      inbox: { type: 'string' },
      cwd: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const cwd = path.resolve(parsed.values.cwd || process.cwd());
  const repoRoot = getGitRoot(cwd) ?? cwd;
  const existingMatch = findRepoConfig(repoRoot);
  const existingRepoCfg = existingMatch?.repoRoot === repoRoot ? existingMatch.config : null;
  const globalCfg = loadCliGlobalConfig(true);

  const appId = parsed.values.app
    ? parseAppId(parsed.values.app)
    : existingRepoCfg?.appId ?? deriveAppIdFromDir(repoRoot);

  const inboxUrl = parsed.values.inbox
    ? validateInboxUrl(parsed.values.inbox)
    : existingRepoCfg?.inboxUrl ?? globalCfg.inbox?.url;

  const nextRepoConfig: RepoShipboxConfig = {
    appId,
    ...(inboxUrl ? { inboxUrl } : {}),
    ...(existingRepoCfg?.cost ? { cost: existingRepoCfg.cost } : {}),
    releaseNotes: {
      dir: existingRepoCfg?.releaseNotes?.dir || 'release-notes',
      watchPaths: existingRepoCfg?.releaseNotes?.watchPaths ?? detectDefaultWatchPaths(repoRoot),
      ...(existingRepoCfg?.releaseNotes?.exports ? { exports: existingRepoCfg.releaseNotes.exports } : {}),
    },
    ...(existingRepoCfg?.worktree ? { worktree: existingRepoCfg.worktree } : {}),
  };

  const repoConfigPath = path.join(repoRoot, '.shipbox.json');
  writeFileSync(repoConfigPath, `${JSON.stringify(nextRepoConfig, null, 2)}\n`, 'utf8');

  const existingPreset = globalCfg.projects[appId];
  const baseWs = path.basename(repoRoot);
  const nextMatchWorkspaces = existingPreset && existingPreset.matchWorkspaces.length > 0
    ? existingPreset.matchWorkspaces
    : [baseWs];

  const nextPreset: ProjectPreset = {
    appId,
    repoPath: repoRoot,
    ...(inboxUrl ? { inboxUrl } : existingPreset?.inboxUrl ? { inboxUrl: existingPreset.inboxUrl } : {}),
    matchWorkspaces: nextMatchWorkspaces,
    matchTitles: existingPreset?.matchTitles ?? [],
    excludeWorkspaces: existingPreset?.excludeWorkspaces ?? [],
    historicalBaselineCny: existingPreset?.historicalBaselineCny ?? 0,
    historicalBaselineNote: existingPreset?.historicalBaselineNote ?? '',
  };

  const updatedGlobal: GlobalShipboxConfig = {
    ...globalCfg,
    projects: {
      ...globalCfg.projects,
      [appId]: nextPreset,
    },
  };
  saveCliGlobalConfig(updatedGlobal);

  const globalConfigPath = resolveConfigPath();
  if (parsed.values.json) {
    writeJson({
      appId,
      repoRoot,
      repoConfigPath,
      globalConfigPath,
      inboxUrl: inboxUrl ?? null,
    });
    return 0;
  }

  process.stdout.write(
    [
      `Initialized Shipbox project '${appId}'`,
      `  repo config  : ${repoConfigPath}`,
      `  global config: ${globalConfigPath}`,
      ...(inboxUrl ? [`  inbox URL    : ${inboxUrl}`] : []),
      '',
    ].join('\n'),
  );
  return 0;
}

export async function runServeCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      'data-dir': { type: 'string' },
      'admin-token': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (parsed.values.help) {
    process.stdout.write(
      [
        'Usage: shipbox serve [--host 127.0.0.1] [--port 4190] [--data-dir ./data] [--admin-token <token>]',
        '',
        'Delegates to packages/server/src/main.ts with the corresponding environment variables.',
        '',
      ].join('\n'),
    );
    return 0;
  }

  const serverMain = path.resolve(import.meta.dir, '../../server/src/main.ts');
  const env: Record<string, string | undefined> = { ...process.env };
  if (parsed.values.host) env.HOST = parsed.values.host;
  if (parsed.values.port) env.PORT = parsed.values.port;
  if (parsed.values['data-dir']) env.SHIPBOX_DATA_DIR = parsed.values['data-dir'];
  if (parsed.values['admin-token']) env.SHIPBOX_ADMIN_TOKEN = parsed.values['admin-token'];

  const proc = Bun.spawn([process.execPath, 'run', serverMain], {
    env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });

  const onSigInt = () => proc.kill('SIGINT');
  const onSigTerm = () => proc.kill('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    return await proc.exited;
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
  }
}
