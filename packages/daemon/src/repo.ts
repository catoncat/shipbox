import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { GlobalShipboxConfig } from '@shipbox/core';
import { resolveHomeDir } from './env';
import type { DaemonLocalConfig, DaemonStoreApi } from './types';

const isDir = (p: string): boolean => {
  try { return statSync(p).isDirectory(); } catch { return false; }
};

export function resolveRepoRootForApp(
  appId: string,
  opts: {
    readonly globalConfig: GlobalShipboxConfig;
    readonly daemonConfig: DaemonLocalConfig;
    readonly store?: DaemonStoreApi;
    readonly homeDir?: string;
    readonly workspaceSearchDirs?: readonly string[];
  },
): string | null {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const expand = (raw: string) => (raw.startsWith('~/') ? path.join(homeDir, raw.slice(2)) : path.resolve(raw));

  const bound = opts.daemonConfig.repoPaths?.[appId]?.trim();
  if (bound && isDir(expand(bound))) return expand(bound);

  const preset = Object.entries(opts.globalConfig.projects).find(([k, v]) => k === appId || v.appId === appId)?.[1];
  if (preset?.repoPath && isDir(expand(preset.repoPath))) return expand(preset.repoPath);

  const roots = opts.workspaceSearchDirs ?? [path.join(homeDir, 'src'), path.join(homeDir, 'projects'), homeDir];
  for (const ws of preset?.matchWorkspaces ?? []) {
    if ((ws.startsWith('/') || ws.startsWith('~/')) && isDir(expand(ws))) return expand(ws);
    for (const root of roots) {
      if (isDir(path.join(root, ws))) return path.join(root, ws);
      if (!isDir(root)) continue;
      try {
        for (const child of readdirSync(root, { withFileTypes: true })) {
          if (child.isDirectory() && !child.name.startsWith('.') && isDir(path.join(root, child.name, ws))) {
            return path.join(root, child.name, ws);
          }
        }
      } catch {}
    }
  }

  const fromOrch = opts.store?.getOrchestrator(appId)?.repoRoot;
  return fromOrch && isDir(fromOrch) ? path.resolve(fromOrch) : null;
}
