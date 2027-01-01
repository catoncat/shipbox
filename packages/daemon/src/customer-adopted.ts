import { localBinding } from './customer-binding';
import { observeCustomer } from './deployment-receipt';
import { boundOrderCustomer, orderCustomerBase } from './order-customer';
import type { WorkOrderRecord } from './types';
import { checkCustomerWorktree, Git, liveRevisionMatch, resolveWorktreePath, sanitizeWorktreeBranch } from './worktree';

// An operator can verify several reviewed branches against one exact, already
// deployed pair. Never infer deployment from a product mainline commit alone.
export async function adoptedOrder(
  home: string, repo: Git, wo: WorkOrderRecord, probe: string, releaseCommit: string,
): Promise<boolean> {
  const { id, appId, worktreePath } = wo;
  if (wo.status !== 'ready_review' || wo.activeRunId || !wo.summaryCommitSha ||
      worktreePath !== resolveWorktreePath(home, appId, id)) return false;
  const { bound } = localBinding(home, appId, repo.cwd);
  const pair = boundOrderCustomer(home, appId, id, repo.cwd);
  if (!bound || !pair) return false;
  const branch = sanitizeWorktreeBranch(id);
  await checkCustomerWorktree(repo, worktreePath, branch);
  const product = new Git(worktreePath, repo.exec);
  const customer = new Git(pair.workspace, repo.exec);
  const root = new Git(bound.workspace, repo.exec);
  const head = await product.cleanHead(branch);
  const source = await customer.cleanHead(branch);
  if (!head || head !== wo.summaryCommitSha || !source ||
      await repo.rev('refs/heads/' + branch) !== head ||
      await root.rev('refs/heads/' + branch) !== source) return false;
  const base = orderCustomerBase(home, appId, id);
  if (!await customer.contains(base, source)) return false;
  const live = await observeCustomer(repo.exec, probe, home, repo.cwd, appId);
  if (!live || live.revision !== releaseCommit) return false;
  const includes = async (git: Git, tip: string, commit: string, changed: boolean) => {
    const main = await git.origin() ? 'refs/remotes/origin/main' : 'refs/heads/main';
    if (!await git.contains(tip, main)) return false;
    if (!changed) return git.contains(commit, tip);
    const match = await liveRevisionMatch(git, commit, tip);
    return match === 'exact' || match === 'descendant';
  };
  return await includes(repo, live.revision, head, true)
    && await includes(root, live.customerRevision, source, base !== source)
    && await product.cleanHead(branch) === head && await customer.cleanHead(branch) === source;
}
