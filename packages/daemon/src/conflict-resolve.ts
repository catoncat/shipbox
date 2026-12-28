import { projectScripts } from './package-manager';
import type { ExecCmdFn } from './exec';
import { mergeMain } from './generated-files';
import type { DaemonLogger, WorkOrderRecord } from './types';
import { legacyFields } from './worker-directives';
import { WORKER_DELIVER_BLOCK } from './worker-protocol';
import { Git, resolveLatestMainTarget } from './worktree';

export const repairTimeouts = { timeoutMs: 600_000, idleTimeoutMs: 180_000 };
export type PromptInvocation = typeof repairTimeouts & {
  promptText: string;
  conflictFiles?: readonly string[];
  preserveSession?: boolean;
};
type PromptResult = { text: string; costCny: number | null };
export type ConflictResolvePromptRunner = (
  input: PromptInvocation & { worktreePath: string; conflictFiles: readonly string[] },
) => Promise<PromptResult>;

export interface RepairCommitContext {
  readonly git: Git;
  readonly before: string;
  readonly base: string;
  readonly head: string;
  readonly merge: Merge;
}

export interface RepairContext {
  worktreePath: string;
  branchName: string;
  /** Set only where a conflict in build output should be settled without the agent. */
  generateCommand?: string | null;
  execCmd: ExecCmdFn;
  logger?: DaemonLogger;
  isFatalError?: (err: unknown) => boolean;
  validateCommit?: (ctx: RepairCommitContext) => Promise<string | null>;
}

interface Merge {
  targetRef?: string;
  targetSha?: string;
  conflictFiles: readonly string[];
}

export function detectFastVerifyCommand(dir: string, configured?: string | null): string | null {
  if (configured?.trim()) return configured.trim();
  const { manager, script } = projectScripts(dir);
  const name = ['check:changed', 'typecheck', 'lint', 'check', 'check:strict', 'build'].find(script);
  return name ? `${manager} run ${name}` : null;
}

type Conflict = {
  workOrder: Pick<WorkOrderRecord, 'id' | 'appId' | 'title'>;
  branchName: string;
  mainBranch: string;
  targetRef?: string;
};

export function buildConflictResolvePrompt(opts: Conflict & Merge & { verifyCmd?: string | null; generateCommand?: string | null }): string {
  const { workOrder, branchName, conflictFiles, verifyCmd } = opts;
  const target = opts.targetRef ?? opts.mainBranch;
  return [
    `[Shipbox Same-Session Merge-Conflict Resolution] ${workOrder.appId}/${workOrder.id} ${workOrder.title}`,
    `Merge of ${target} ${opts.targetSha ?? ''} is active on ${branchName}. Preserve both changes in:`,
    ...conflictFiles.map(file => '- ' + file),
    conflictFiles.some(file => /(?:^|\/)release-notes\/.+\.json$/i.test(file))
      && 'Release note collision: git checkout --theirs <file> and write your note under a distinct slug.',
    opts.generateCommand?.trim()
      && `For files that .gitattributes marks linguist-generated, take either side. After resolving the source, run ${opts.generateCommand.trim()} and add its output.`,
    `Resolve conflicts, run ${verifyCmd ?? 'the fast project checks'}, git add and git commit --no-edit. Do not push or deploy.`,
    'If the product decision is ambiguous, git merge --abort and end with CONFLICT_UNRESOLVED: <reason>.',
    'Otherwise keep the latest userSummary.', WORKER_DELIVER_BLOCK,
  ].filter(Boolean).join('\n');
}

interface RepairResult extends Merge {
  ok: boolean;
  method: 'clean_git_merge' | 'acp_resolved' | 'skipped' | 'failed';
  costCny: number | null;
  reason?: string;
  text?: string;
}

/** Both repair paths sync into the worker branch and keep the same session on conflicts. */
export async function repairInWorktree(
  ctx: RepairContext, main: string | null, preferred: string | undefined,
  conflictOnly: boolean, run: (merge: Merge) => Promise<PromptResult>,
): Promise<RepairResult> {
  const git = new Git(ctx.worktreePath, ctx.execCmd);
  const merge: Merge = { conflictFiles: [] };
  let costCny: number | null = 0;
  const fail = (reason: string): RepairResult => ({ ...merge, ok: false, method: 'failed', costCny, reason });
  const before = await git.cleanHead(ctx.branchName);
  if (!before) {
    return { ...fail('工单分支不匹配或有未提交改动，已跳过自动修复'), method: 'skipped' };
  }

  const target = main && await resolveLatestMainTarget(git, main);
  if (!target && conflictOnly) return fail(`未找到主干引用 ${preferred ?? main}`);
  if (target && !await git.contains(target.sha)) {
    merge.targetRef = target.ref;
    merge.targetSha = target.sha;
    const synced = await mergeMain(git, ctx.branchName, target, ctx.generateCommand);
    if (synced.error) return fail(synced.error);
    merge.conflictFiles = synced.conflictFiles;
  }
  if (conflictOnly && !merge.conflictFiles.length) return { ...merge, ok: true, method: 'clean_git_merge', costCny };

  const base = await git.rev();
  let text = '';
  let failure: string | undefined;
  try {
    ({ text, costCny } = await run(merge));
    failure = legacyFields(text).get('CONFLICT_UNRESOLVED')?.at(-1)?.slice(0, 400);
  } catch (error) {
    if (ctx.isFatalError?.(error)) throw error;
    costCny = null;
    failure = error instanceof Error ? error.message : String(error);
  }
  const rollback = async () => {
    if (await git.rev('MERGE_HEAD')) await git.run('merge', '--abort');
    if (await git.rev('REBASE_HEAD')) await git.run('rebase', '--abort');
    const checked = await git.run('checkout', '-f', '-B', ctx.branchName, before);
    if (checked.exitCode !== 0) await git.run('reset', '--hard', before);
    return git.run('clean', '-fd');
  };
  if (await git.rev('MERGE_HEAD') || await git.rev('REBASE_HEAD')) {
    await rollback();
    return fail(failure || '自修未完成主干合并或变基提交');
  }
  const head = await git.cleanHead(ctx.branchName);
  if (!head) {
    const curBranch = await git.branch();
    const curHead = await git.rev();
    if (curBranch === ctx.branchName && curHead && curHead !== base) {
      if (!await git.contains(before)) {
        await rollback();
        ctx.logger?.warn('Rolled back history-rewriting dirty worktree repair commit', {
          branchName: ctx.branchName, before, base, head: curHead,
        });
        return fail('自修改写了已有提交历史，已回滚至自修前状态');
      }
      if (ctx.validateCommit) {
        const violation = await ctx.validateCommit({ git, before, base: base ?? before, head: curHead, merge });
        if (violation) {
          await rollback();
          ctx.logger?.warn('Rolled back out-of-scope dirty worktree repair commit', {
            branchName: ctx.branchName, before, base, head: curHead, reason: violation,
          });
          return fail(violation);
        }
      }
      return fail(failure || '自修后分支不匹配或存在未提交改动');
    }
    const dirty = curBranch === ctx.branchName ? await git.status() : null;
    await rollback();
    ctx.logger?.warn('Rolled back incomplete worktree repair state', {
      branchName: ctx.branchName, before, base, curBranch, curHead, dirty: dirty?.slice(0, 300), reason: failure ?? 'uncommitted_edits',
    });
    return fail(failure || (curBranch === ctx.branchName ? '自修未提交修复，已还原未提交改动' : '自修后分支不匹配或存在未提交改动'));
  }
  if (head === base) {
    // Undo our own clean sync when no repair commit was produced. The reply may still answer the finding.
    if (before !== base) await rollback();
    return { ...fail(failure || '未产生新的修复提交'), ...(failure ? {} : { text }) };
  }
  if (!await git.contains(before)) {
    await rollback();
    ctx.logger?.warn('Rolled back history-rewriting worktree repair commit', {
      branchName: ctx.branchName, before, base, head,
    });
    return fail('自修改写了已有提交历史，已回滚至自修前状态');
  }
  if (ctx.validateCommit) {
    const violation = await ctx.validateCommit({ git, before, base: base ?? before, head, merge });
    if (violation) {
      await rollback();
      ctx.logger?.warn('Rolled back out-of-scope worktree repair commit', {
        branchName: ctx.branchName, before, base, head, reason: violation,
      });
      return fail(violation);
    }
  }
  if (failure) {
    await rollback();
    ctx.logger?.warn('Rolled back commit from failed worktree repair', {
      branchName: ctx.branchName, before, base, head, reason: failure,
    });
    return fail(failure);
  }
  if (target && !await git.contains(target.sha)) {
    await rollback();
    ctx.logger?.warn('Rolled back worktree repair missing target commit', {
      branchName: ctx.branchName, before, base, head, targetSha: target.sha,
    });
    return fail(`自修后分支未包含目标主干提交 ${target.sha.slice(0, 7)}`);
  }
  return { ...merge, ok: true, method: 'acp_resolved', costCny, text };
}

export function runWorktreeConflictResolution(opts: RepairContext & Conflict & {
  verifyCommand?: string | null;
  runPrompt: ConflictResolvePromptRunner;
}) {
  return repairInWorktree(opts, opts.mainBranch, opts.targetRef, true, merge => opts.runPrompt({
    ...repairTimeouts, worktreePath: opts.worktreePath, conflictFiles: merge.conflictFiles,
    promptText: buildConflictResolvePrompt({
      ...opts, ...merge, verifyCmd: detectFastVerifyCommand(opts.worktreePath, opts.verifyCommand),
    }),
  }));
}
