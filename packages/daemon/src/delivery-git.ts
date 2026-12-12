import type { ExecCmdFn } from './exec';

const GIT_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function coreFiles(names: string): string[] {
  const files: string[] = [];
  const secondary: string[] = [];
  for (const name of names.split('\0')) {
    if (!name || name.length > 140 || /[\x00-\x1f\x7f\u2028\u2029]/.test(name)) continue;
    if (/(?:^|\/)(?:release-notes\/|bun\.lockb?$|package-lock\.json$|pnpm-lock\.yaml$|yarn\.lock$)/i.test(name)) continue;
    const group = /(?:^|\/)(?:docs|tests?|__tests__)\/|\.(?:test|spec)\.|\.md$/i.test(name) ? secondary : files;
    if (group.length < 5) group.push(name);
    if (files.length === 5) break;
  }
  const selected = files.concat(secondary).slice(0, 5);
  while (JSON.stringify(selected).length > 320) selected.pop();
  return selected;
}

/** Match the daemon's merge and its exact second parent, even when a later ship carried this order. */
export async function readDeliveryGit(
  repoRoot: string, ref: string, workOrderId: string, branchSha: string | null, execCmd: ExecCmdFn,
): Promise<string | null> {
  if (!branchSha || !GIT_SHA.test(branchSha)) return null;
  const log = await execCmd('git', ['log', '--first-parent', '-n', '100', '--format=%H %P %s', ref, '--'], { cwd: repoRoot })
    .catch(() => null);
  if (log?.exitCode !== 0) return null;
  for (const line of log.stdout.split('\n')) {
    const [merge, base, tip] = line.split(' ', 3);
    if (tip !== branchSha || !GIT_SHA.test(merge) || !GIT_SHA.test(base)
      || !line.startsWith(`${merge} ${base} ${tip} merge(shipbox): `) || !line.endsWith(` (${workOrderId})`)) continue;
    // Compare with the actual first parent, excluding unrelated changes from origin sync.
    const diff = await execCmd('git', ['diff', '--name-only', '-z', '--no-renames', base, merge, '--'], { cwd: repoRoot })
      .catch(() => null);
    const files = diff?.exitCode === 0 ? coreFiles(diff.stdout) : [];
    return `merge=${merge} | workerCommit=${tip}${files.length ? ` | files=${JSON.stringify(files)}` : ''}`;
  }
  return null;
}
