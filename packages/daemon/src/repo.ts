import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { GlobalShipboxConfig } from '@shipbox/core';
import { resolveHomeDir } from './env';
import type { DaemonLocalConfig, DaemonStoreApi } from './types';

export function existingDirectory(raw?: string | null, home?: string): string | null {
  if (!raw?.trim()) return null;
  const dir = raw.startsWith('~/') ? path.join(home ?? resolveHomeDir(), raw.slice(2)) : path.resolve(raw);
  try { return statSync(dir).isDirectory() ? dir : null; } catch { return null; }
}

export function resolveRepoRootForApp(appId: string, opts: {
  readonly globalConfig: GlobalShipboxConfig;
  readonly daemonConfig: DaemonLocalConfig;
  readonly store?: DaemonStoreApi;
  readonly homeDir?: string;
  readonly workspaceSearchDirs?: readonly string[];
}): string | null {
  const home = opts.homeDir ?? resolveHomeDir();
  if (typeof opts.daemonConfig.agentFind?.[appId] === 'object') {
    return existingDirectory(opts.daemonConfig.repoPaths?.[appId], home);
  }
  const projects = opts.globalConfig.projects;
  const preset = Object.entries(projects).find(([key, p]) => key === appId || p.appId === appId)?.[1];
  const configured = existingDirectory(opts.daemonConfig.repoPaths?.[appId]?.trim(), home)
    ?? existingDirectory(preset?.repoPath, home);
  if (configured) return configured;

  const roots = opts.workspaceSearchDirs ?? [path.join(home, 'src'), path.join(home, 'projects'), home];
  for (const ws of preset?.matchWorkspaces ?? []) {
    if (path.isAbsolute(ws) || ws.startsWith('~/')) {
      const explicit = existingDirectory(ws, home);
      if (explicit) return explicit;
      continue;
    }
    for (const root of roots) {
      const direct = existingDirectory(path.join(root, ws));
      if (direct) return direct;
      try {
        for (const child of readdirSync(root, { withFileTypes: true })) {
          if (!child.isDirectory() || child.name.startsWith('.')) continue;
          const nested = existingDirectory(path.join(root, child.name, ws));
          if (nested) return nested;
        }
      } catch { /* Search roots are optional. */ }
    }
  }
  return existingDirectory(opts.store?.getOrchestrator(appId)?.repoRoot, home);
}

/** App ids with a resolvable local repository in daemon.json repoPaths or config.json projects. */
export function listConfiguredApps(opts: {
  readonly globalConfig?: GlobalShipboxConfig;
  readonly daemonConfig: DaemonLocalConfig;
  readonly homeDir?: string;
}): string[] {
  const candidates = new Set<string>(Object.keys(opts.daemonConfig.repoPaths ?? {}));
  for (const [key, preset] of Object.entries(opts.globalConfig?.projects ?? {})) {
    const id = (preset.appId?.trim() || key).trim();
    if (id) candidates.add(id);
  }
  if (!opts.globalConfig) return [...candidates].sort();
  return [...candidates]
    .filter(appId => Boolean(resolveRepoRootForApp(appId, { globalConfig: opts.globalConfig!, daemonConfig: opts.daemonConfig, homeDir: opts.homeDir })))
    .sort();
}
