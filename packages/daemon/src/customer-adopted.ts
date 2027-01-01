import { localBinding } from './customer-binding';
import { observeCustomer } from './deployment-receipt';
import { boundOrderCustomer, orderCustomerBase } from './order-customer';
import type { WorkOrderRecord } from './types';
import { checkCustomerWorktree, Git, liveRevisionMatch, resolveWorktreePath, sanitizeWorktreeBranch } from './worktree';

export async function reviewedOrder(home: string, repo: Git, wo: WorkOrderRecord) {
  const { id, appId, worktreePath } = wo;
  if (wo.status !== 'ready_review' || wo.activeRunId || !wo.summaryCommitSha ||
      worktreePath !== resolveWorktreePath(home, appId, id)) return null;
  const { bound } = localBinding(home, appId, repo.cwd);
  const pair = boundOrderCustomer(home, appId, id, repo.cwd);
  if (!bound || !pair) return null;
  const branch = sanitizeWorktreeBranch(id);
  await checkCustomerWorktree(repo, worktreePath, branch);
  const product = new Git(worktreePath, repo.exec);
  const customer = new Git(pair.workspace, repo.exec);
  const root = new Git(bound.workspace, repo.exec);
  const head = await product.cleanHead(branch);
  const source = await customer.cleanHead(branch);
  if (!head || head !== wo.summaryCommitSha || !source ||
      await repo.rev('refs/heads/' + branch) !== head ||
      await root.rev('refs/heads/' + branch) !== source) return null;
  const base = orderCustomerBase(home, appId, id);
  if (!await customer.contains(base, source)) return null;
  return { id, branch, product, customer, root, head, source, base };
}

export async function carries(git: Git, tip: string, commit: string, changed = true) {
  if (!changed) return git.contains(commit, tip);
  const match = await liveRevisionMatch(git, commit, tip);
  return match === 'exact' || match === 'descendant';
}

// An operator can verify several reviewed branches against one exact, already
// deployed pair. Never infer deployment from a product mainline commit alone.
export async function adoptedOrder(
  home: string, repo: Git, wo: WorkOrderRecord, probe: string, releaseCommit: string, acceptance?: string,
): Promise<boolean> {
  const reviewed = await reviewedOrder(home, repo, wo);
  if (!reviewed) return false;
  const { branch, product, customer, root, head, source, base } = reviewed;
  const live = await observeCustomer(repo.exec, probe, home, repo.cwd, wo.appId);
  if (!live || live.revision !== releaseCommit) return false;
  const includes = async (git: Git, tip: string, commit: string, changed: boolean) => {
    const remote = await git.origin();
    if (remote && acceptance?.trim() && (await git.fetch('main', [])).exitCode) return false;
    const main = remote ? 'refs/remotes/origin/main' : 'refs/heads/main';
    if (!await git.contains(tip, main)) return false;
    if (!changed) return git.contains(commit, tip);
    const match = await liveRevisionMatch(git, commit, tip);
    if (match === 'exact' || match === 'descendant') return true;
    if (match !== 'overwritten' || !acceptance?.trim()) return false;
    // A later edit on the same lines needs explicit human verification. A
    // recorded revert followed by a conflicting edit still counts as a revert.
    return await git.output('log', '-1', '--format=%H', '--fixed-strings', '--grep=This reverts commit ' + commit,
      commit + '..' + tip) === '';
  };
  return await includes(repo, live.revision, head, true)
    && await includes(root, live.customerRevision, source, base !== source)
    && await product.cleanHead(branch) === head && await customer.cleanHead(branch) === source;
}
