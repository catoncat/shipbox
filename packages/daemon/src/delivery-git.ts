import type { ExecCmdFn } from './exec';
import { Git } from './worktree';

const GIT_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function coreFiles(names: string): { files: string[]; totalCount: number } {
  const files: string[] = [];
  const secondary: string[] = [];
  let totalCount = 0;
  for (const name of names.split('\0')) {
    if (!name || name.length > 140 || /[\x00-\x1f\x7f\u2028\u2029]/.test(name)) continue;
    if (/(?:^|\/)(?:release-notes\/|bun\.lockb?$|package-lock\.json$|pnpm-lock\.yaml$|yarn\.lock$)/i.test(name)) continue;
    totalCount += 1;
    const group = /(?:^|\/)(?:docs|tests?|__tests__)\/|\.(?:test|spec)\.|\.md$/i.test(name) ? secondary : files;
    if (group.length < 5) group.push(name);
  }
  const selected = files.concat(secondary).slice(0, 5);
  while (JSON.stringify(selected).length > 320) selected.pop();
  return { files: selected, totalCount };
}

/** Match the daemon's merge and its exact second parent, even when a later ship carried this order. */
export async function readDeliveryGit(
  repoRoot: string, ref: string, workOrderId: string, branchSha: string | null, execCmd: ExecCmdFn,
): Promise<string | null> {
  if (!branchSha || !GIT_SHA.test(branchSha)) return null;
  const git = new Git(repoRoot, execCmd);
  const log = await git.output('log', '--first-parent', '-n', '100', '--format=%H %P %s', ref, '--');
  for (const line of log?.split('\n') ?? []) {
    const [merge, base, tip] = line.split(' ', 3);
    if ((tip !== branchSha && merge !== branchSha) || !GIT_SHA.test(merge) || !GIT_SHA.test(base)
      || !line.startsWith(`${merge} ${base} ${tip} merge(shipbox): `) || !line.endsWith(` (${workOrderId})`)) continue;
    const diff = await git.output('diff', '--name-only', '-z', '--no-renames', base, merge, '--');
    const { files, totalCount } = coreFiles(diff ?? '');
    const filePart = files.length ? ` | files=${JSON.stringify(files)}` : '';
    const countPart = totalCount > files.length ? ` | fileCount=${totalCount}` : '';
    return `merge=${merge} | workerCommit=${tip}${filePart}${countPart}`;
  }
  return null;
}
