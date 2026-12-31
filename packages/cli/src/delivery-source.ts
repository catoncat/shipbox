import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { existingDirectory, loadDaemonLocalConfig, type deliveryEvidence } from '@shipbox/daemon';

export interface LocalSource {
  readonly repo: string;
  readonly parents: readonly string[];
}

type Attempt = ReturnType<typeof deliveryEvidence>;
const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// Keep the lookup local to this CLI process. No checkout, path discovery or lazy fetch.
// A matching object is a place to inspect the code, not evidence of a deployment.
export function withLocalSources(appId: string, attempts: readonly Attempt[]) {
  const heads = new Set(attempts.flatMap(a => a.head && fullSha.test(a.head) ? [a.head] : []));
  if (!heads.size) return attempts;
  const { repoPaths, sourceArchives } = loadDaemonLocalConfig();
  const archives = sourceArchives?.[appId];
  const roots = [repoPaths?.[appId], ...(Array.isArray(archives) ? archives : [])];
  const matches = new Map<string, LocalSource[]>();
  for (const path of new Set(roots)) {
    if (typeof path !== 'string') continue;
    const repo = existingDirectory(path);
    if (!repo) continue;
    try {
      // Explicit git-dir prevents a missing checkout from matching a parent repo.
      const out = execFileSync('git', [
        '--no-replace-objects', '--git-dir', join(repo, '.git'), 'log',
        '--no-show-signature', '--no-notes', '--ignore-missing', '--no-walk', '--format=%H %P', ...heads, '--',
      ], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        env: { PATH: process.env.PATH, GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' },
      });
      for (const row of out.split('\n')) {
        const [head, ...parents] = row.trim().split(' ');
        if (!head || !heads.has(head) || !parents.every(p => fullSha.test(p))) continue;
        const sources = matches.get(head) ?? [];
        sources.push({ repo, parents });
        matches.set(head, sources);
      }
    } catch { /* An unavailable local checkout must not hide the receipt. */ }
  }
  return attempts.map(a => {
    const localSources = a.head && matches.get(a.head);
    return localSources ? { ...a, localSources } : a;
  });
}
