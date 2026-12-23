import { existsSync } from 'node:fs';
import type { ShipWorkOrderOptions } from './ship';
import { ShipFailure } from './ship-command';
import { withIsolatedCheckout } from './ship-isolated';
import { Git, sanitizeWorktreeBranch } from './worktree';

export async function prepareCheckout(opts: ShipWorkOrderOptions, repo: Git, worktreePath: string | null) {
  const current = await repo.branch();
  if (!current) throw new ShipFailure('not_git_repo', `目录不是有效的 Git 仓库：${repo.cwd}`);
  const main = await repo.main(current);
  const origin = await repo.origin();
  const status = await repo.status();
  const isolated = current !== main || status !== ''
    || (!!origin && !await repo.contains('HEAD', `refs/remotes/origin/${main}`));
  if (isolated && !origin) {
    if (current !== main) throw new ShipFailure('wrong_branch', `主目录当前不在 main/master 分支（${current}）。`);
    throw new ShipFailure('repo_dirty', '主目录存在未提交改动，已拦截合并部署。', { outputTail: status?.slice(0, 600) });
  }
  const branch = sanitizeWorktreeBranch(opts.workOrder.id);
  const worker = worktreePath && existsSync(worktreePath) ? new Git(worktreePath, repo.exec) : null;
  const changes = worker ? await worker.status() : '';
  if (worker && await worker.branch() !== branch) throw changedBranch(branch);
  if (changes === null || (changes && (!opts.commitDirty || opts.delivery))) {
    throw new ShipFailure('worktree_dirty', 'worktree 存在未提交改动或无法核验，请确认并提交后再合入。', {
      outputTail: changes?.slice(0, 600),
    });
  }
  const sha = await repo.rev(`refs/heads/${branch}`);
  if (opts.delivery && sha !== opts.delivery.candidateSha) throw changedBranch(branch);
  if (!sha) throw new ShipFailure('no_commits', '未找到工单分支，已阻止空发布。');
  return { repo, main, origin, branch, sha, isolated, worker, changes, base: isolated ? `origin/${main}` : main };
}

export type ShipPlan = Awaited<ReturnType<typeof prepareCheckout>>;
export const changedBranch = (branch: string) =>
  new ShipFailure('worktree_dirty', `工单分支 ${branch} 已变更，请重新检查后再合入。`);

export interface Checkout {
  git: Git;
  start: string;
}

/** Only fast-forward a shared checkout. Publish from origin if local work has diverged. */
export async function onMainline<T>(
  plan: ShipPlan, homeDir: string, isolated: boolean, assertOwner: () => void,
  run: (checkout: Checkout) => Promise<T>, logger?: ShipWorkOrderOptions['logger'],
) {
  const { repo, origin, main } = plan;
  const fetch = origin ? await repo.fetch(main) : null;
  const remote = origin && await repo.rev(`refs/remotes/origin/${main}`);
  const before = !isolated && await repo.cleanHead(main);
  assertOwner();
  if (before && (!origin || before === remote)) return run({ git: repo, start: before });
  if (before && remote && await repo.contains(before, remote)) {
    assertOwner();
    const sync = await repo.run('merge', '--ff-only', remote);
    if (!sync.exitCode && await repo.cleanHead(main) === remote) {
      assertOwner();
      return run({ git: repo, start: remote });
    }
  }
  if (!origin) throw new ShipFailure('repo_dirty', '主目录在发布前已变更，已停止合并。');
  if (!remote || fetch?.exitCode) {
    const output = (fetch?.stderr || fetch?.stdout)?.trim().slice(-600);
    throw new ShipFailure('origin_unreachable', `拉取 origin/${main} 失败，尚未合入。${output?.split('\n').at(-1) ?? ''}`, { outputTail: output });
  }
  return withIsolatedCheckout(repo, homeDir, main, origin, remote, assertOwner,
    git => run({ git, start: remote }), logger);
}
