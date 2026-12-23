import type { ExecCmdFn } from './exec';
import { installOutlook } from './install-failure';
import type { DaemonStoreApi, WorkOrderRecord } from './types';
import { errorIssueCode } from './work-order-eligibility';
import { Git, resolveLatestMainTarget } from './worktree';

const refRoot = (workOrderId: string) => `refs/shipbox/superseded/${workOrderId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

interface RebuildOptions {
  readonly repoRoot: string; readonly worktreePath: string; readonly branchName: string;
  readonly workOrderId: string; readonly execCmd: ExecCmdFn;
}

/** Bring the worktree up to date before a stopped order continues. Returns what the worker must know, or null if nothing moved. */
export async function prepareRecovery(store: DaemonStoreApi, wo: WorkOrderRecord, opts: RebuildOptions): Promise<string | null> {
  const [previous, current] = store.runs.list(wo.id).slice(-2);
  if (current?.trigger === 'rebuild') {
    const ref = await rebuildFromMain(opts);
    return ref && rebuildNote(ref);
  }
  if ((current?.trigger !== 'recover' && current?.trigger !== 'retry') || !previous?.error) return null;
  // The branch was checked against a broken main branch or holds its broken lockfile. Without the repair it would fail the same way again.
  const cause = errorIssueCode(previous.error);
  return cause === 'main_broken' || (cause === 'install_failed' && installOutlook(previous.error) === 'project') ? mergeRepairedMain(opts) : null;
}

async function mergeRepairedMain({ repoRoot, worktreePath, branchName, execCmd }: RebuildOptions) {
  const git = new Git(worktreePath, execCmd);
  const root = new Git(repoRoot, execCmd);
  if (!await git.cleanHead(branchName)) return null;
  const target = await resolveLatestMainTarget(git, await root.main(await root.branch() ?? ''));
  if (!target || await git.contains(target.sha)) return null;
  const merged = await git.run('merge', '--no-edit', '-m', `merge(shipbox): sync ${target.ref} into ${branchName}`, target.sha);
  if (!merged.exitCode) return `[已并入最新主干 ${target.sha.slice(0, 12)}] 上次停下的原因可能已在主干修复，请重新运行检查。`;
  if (await git.rev('MERGE_HEAD')) await git.run('merge', '--abort');
  return null;
}

/** Start over from the latest main branch. The old tip is kept first; if that fails, nothing is reset. */
async function rebuildFromMain(opts: RebuildOptions): Promise<string | null> {
  const { branchName } = opts;
  const git = new Git(opts.worktreePath, opts.execCmd);
  const must = async (what: string, ...args: string[]) => {
    const result = await git.run(...args);
    if (result.exitCode) throw new Error(`重做前${what}失败，已保留现场：${(result.stderr || result.stdout).trim().slice(-300)}`);
  };
  if (await git.branch() !== branchName) throw new Error('重做前发现工作区不在工单分支上，已保留现场');
  if (await git.status() !== '') {
    await must('保存未提交改动', 'add', '-A');
    await must('保存未提交改动', 'commit', '--no-verify', '-m', 'chore(shipbox): keep unfinished edits before a rebuild');
  }
  const root = new Git(opts.repoRoot, opts.execCmd);
  const target = await resolveLatestMainTarget(git, await root.main(await root.branch() ?? ''));
  const head = await git.rev();
  if (!target || !head) throw new Error('重做前无法读取主分支或工单分支，已保留现场');
  if (await git.contains(head, target.sha)) return null;
  const ref = `${refRoot(opts.workOrderId)}/${head.slice(0, 12)}`;
  await must('保存原有提交', 'update-ref', ref, head);
  if (await git.rev(ref) !== head) throw new Error('重做前未能确认原有提交已保存，已保留现场');
  await must('切换到最新主干', 'reset', '--hard', target.sha);
  return ref;
}

const rebuildNote = (ref: string) => [
  `[从最新主干重做] 工作区已重置到最新主干。原来的改动保存在 ${ref}，用 git log 和 git diff 查看，只作参考。`,
  '按最新主干的代码重新实现本单要求，不要整体合并或 cherry-pick 原分支。完成后逐条核对原来已经满足的要求没有丢。',
].join('\n');

/** The order is closed, so its delivered commit replaces these. Their hashes stay in the delivery records. */
export async function dropSupersededRefs(repo: Git, workOrderId: string) {
  const refs = await repo.output('for-each-ref', '--format=%(refname)', refRoot(workOrderId));
  for (const ref of refs?.split('\n').filter(Boolean) ?? []) await repo.run('update-ref', '-d', ref);
}
