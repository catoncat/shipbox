import type { ExecCmdFn } from './exec';
import { Git } from './worktree-git';

export function githubCommit(origin: string, sha: string) {
  const path = /^(?:(?:https|ssh):\/\/(?:[^/\s@]+@)?github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(origin)?.[1];
  return path && !path.split('/').some(part => part === '.' || part === '..') ? `https://github.com/${path}/tree/${sha}` : null;
}

export async function publishBranchPreview(options: {
  repoRoot: string; branchName: string; candidateSha: string; execCmd: ExecCmdFn; assertOwner: () => void;
}) {
  const { repoRoot, branchName: branch, candidateSha: sha, execCmd, assertOwner } = options;
  const git = new Git(repoRoot, execCmd);
  const ref = `refs/heads/${branch}`;
  if (!/^shipbox\/[\w.-]+$/.test(branch) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)
    || (await git.run('check-ref-format', ref)).exitCode !== 0) throw new Error('无效的工单分支或提交。');
  const origin = await git.origin();
  if (!origin || (await git.output('remote', 'get-url', '--push', '--all', 'origin')) !== origin
    || await git.output('config', '--bool', 'remote.origin.mirror') === 'true') throw new Error('无法确认唯一的预览仓库。');
  const remote = async () => {
    const result = await git.output('ls-remote', '--refs', 'origin', ref);
    if (result === null) throw new Error('无法读取远端分支。');
    return result;
  };
  const before = await remote();
  if (await git.rev(ref) !== sha) throw new Error('工单分支已变化，请重新检查。');
  assertOwner();
  if (before !== `${sha}\t${ref}`) {
    const result = await git.run('push', '--no-follow-tags', '--recurse-submodules=no', 'origin', `${sha}:${ref}`);
    if (result.exitCode !== 0) throw new Error('未能推送预览分支，保留本机提交。');
  }
  if (await remote() !== `${sha}\t${ref}`) throw new Error('无法确认预览分支的远端提交。');
  assertOwner();
  return { branch, sha, url: githubCommit(origin, sha) };
}
