import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { detectPackageManager, formatRunScriptCommand } from './package-manager';
import type { ExecCmdFn } from './exec';
import type { DaemonLogger, WorkOrderRecord } from './types';
import { resolveLatestMainTarget } from './worktree';

export const CONFLICT_RESOLVE_TIMEOUT_MS = 300_000;
export const CONFLICT_RESOLVE_IDLE_TIMEOUT_MS = 180_000;

export interface ConflictResolvePromptInvocation {
  readonly worktreePath: string;
  readonly promptText: string;
  readonly timeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly conflictFiles: readonly string[];
}

export interface ConflictResolvePromptResult {
  readonly text: string;
  readonly costCny: number | null;
}

export type ConflictResolvePromptRunner = (
  input: ConflictResolvePromptInvocation,
) => Promise<ConflictResolvePromptResult>;

export interface WorktreeConflictResolutionResult {
  readonly ok: boolean;
  readonly method: 'clean_git_merge' | 'acp_resolved' | 'skipped' | 'failed';
  readonly costCny: number | null;
  readonly conflictFiles: readonly string[];
  readonly targetRef?: string;
  readonly targetSha?: string;
  readonly reason?: string;
}

export function extractConflictUnresolvedReason(modelText: string): string | null {
  if (!modelText) return null;
  let inFence = false;
  for (const rawLine of modelText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    const match = /^(?:[-*]\s*)?CONFLICT_UNRESOLVED[:：]\s*(.+)$/i.exec(line);
    if (match?.[1]?.trim()) return match[1].trim().slice(0, 400);
  }
  return null;
}

export function detectFastVerifyCommand(worktreePath: string, configuredVerifyCmd?: string | null): string | null {
  if (configuredVerifyCmd?.trim()) return configuredVerifyCmd.trim();
  const pkgPath = path.join(worktreePath, 'package.json');
  if (!existsSync(pkgPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> };
    const scripts = parsed?.scripts;
    if (!scripts) return null;
    const pm = detectPackageManager(worktreePath);
    for (const name of ['check:strict', 'typecheck', 'check', 'lint', 'build']) {
      if (typeof scripts[name] === 'string' && scripts[name].trim()) return formatRunScriptCommand(pm, name);
    }
  } catch {}
  return null;
}

export function buildConflictResolvePrompt(opts: {
  readonly workOrder: Pick<WorkOrderRecord, 'id' | 'appId' | 'title'>;
  readonly branchName: string;
  readonly mainBranch: string;
  readonly targetRef?: string;
  readonly targetSha?: string;
  readonly conflictFiles: readonly string[];
  readonly verifyCmd?: string | null;
}): string {
  const mergeLabel = opts.targetRef ?? opts.mainBranch;
  const shaHint = opts.targetSha ? ` (${opts.targetSha.slice(0, 7)})` : '';
  const fileLines = opts.conflictFiles.map(f => `- ${f}`).join('\n');
  const hasReleaseNoteConflict = opts.conflictFiles.some(f => /(?:^|\/)release-notes\/.+\.json$/i.test(f));
  const releaseRule = hasReleaseNoteConflict
    ? `3. Release-note collision rule: for any conflicting \`release-notes/*.json\`, keep \`${mergeLabel}\`'s existing file untouched (\`git checkout --theirs <file>\`) and write your own change under a separate filename (run \`shipbox release write\` with a distinct slug if needed) instead of merging two unrelated tasks into one note.\n`
    : '';
  const verifyStep = opts.verifyCmd
    ? `4. Stage resolved files with \`git add\`, run \`${opts.verifyCmd}\` to catch any type/lint fallout from combining both sides, fix only direct fallout, then finish with \`git add\` and \`git commit --no-edit\`.`
    : '4. Stage resolved files with `git add`, run the repo\'s fast typecheck/build if present to catch type/lint fallout, then finish with `git add` and `git commit --no-edit`.';
  return [
    `[Shipbox Same-Session Merge-Conflict Resolution] workOrder=${opts.workOrder.id} | appId=${opts.workOrder.appId}`,
    `title: ${opts.workOrder.title}`,
    `branch: ${opts.branchName} | merging: ${mergeLabel}${shaHint}`,
    '',
    `\`git merge --no-edit\` of ${mergeLabel}${shaHint} is ALREADY active in your worktree with conflict markers in:`,
    fileLines,
    '',
    'RULES (reuse your existing session context directly):',
    '1. Read the conflicting files and resolve all conflict markers cleanly without scanning unrelated subsystems or running browser E2E.',
    `2. Preserve BOTH \`${mergeLabel}\`'s newer refactors/primitives/rules AND your task's fix intent.`,
    `${releaseRule}${verifyStep}`,
    `5. Do NOT merge into \`${opts.mainBranch}\`, push, or deploy — leave this worktree clean with the merge commit on \`${opts.branchName}\`, and the daemon will merge and deploy immediately afterward.`,
    '6. ONLY if resolving requires genuine ambiguous product judgment, run `git merge --abort` and end with `CONFLICT_UNRESOLVED: <1-sentence reason>`.',
    '7. Keep your final reply concise.',
  ].join('\n');
}

async function hasActiveMergeHead(worktreePath: string, execCmd: ExecCmdFn): Promise<boolean> {
  const res = await execCmd('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: worktreePath })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  return res.exitCode === 0 && Boolean(res.stdout.trim());
}

async function abortMergeIfActive(worktreePath: string, execCmd: ExecCmdFn): Promise<void> {
  if (await hasActiveMergeHead(worktreePath, execCmd)) {
    await execCmd('git', ['merge', '--abort'], { cwd: worktreePath }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  }
}

export async function runWorktreeConflictResolution(opts: {
  readonly workOrder: Pick<WorkOrderRecord, 'id' | 'appId' | 'title'>;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly mainBranch: string;
  readonly targetRef?: string;
  readonly initialConflictFiles?: readonly string[];
  readonly verifyCommand?: string | null;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly execCmd: ExecCmdFn;
  readonly runPrompt: ConflictResolvePromptRunner;
  readonly logger?: DaemonLogger;
}): Promise<WorktreeConflictResolutionResult> {
  const { workOrder, worktreePath, branchName, mainBranch, execCmd, runPrompt, logger } = opts;
  const initialFiles = opts.initialConflictFiles ?? [];

  if (!existsSync(worktreePath)) {
    return { ok: false, method: 'skipped', costCny: 0, conflictFiles: initialFiles, reason: 'worktree 不存在' };
  }

  const preStatus = await execCmd('git', ['status', '--porcelain'], { cwd: worktreePath })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (preStatus.exitCode !== 0 || preStatus.stdout.trim().length > 0) {
    return { ok: false, method: 'skipped', costCny: 0, conflictFiles: initialFiles, reason: 'worktree 存在未提交改动，已跳过自动解冲突' };
  }

  const target = await resolveLatestMainTarget({
    cwd: worktreePath,
    mainBranch,
    preferredRef: opts.targetRef,
    execCmd,
  });
  if (!target) {
    return { ok: false, method: 'failed', costCny: 0, conflictFiles: initialFiles, reason: `未找到主干引用 ${opts.targetRef ?? mainBranch}` };
  }

  const alreadyAncestor = await execCmd('git', ['merge-base', '--is-ancestor', target.sha, 'HEAD'], { cwd: worktreePath })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (alreadyAncestor.exitCode === 0) {
    return { ok: true, method: 'clean_git_merge', costCny: 0, conflictFiles: [], targetRef: target.ref, targetSha: target.sha };
  }

  const mergeRes = await execCmd(
    'git',
    ['merge', '--no-edit', '-m', `merge(shipbox): sync ${target.ref} into ${branchName}`, target.sha],
    { cwd: worktreePath },
  ).catch(err => ({ exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }));
  if (mergeRes.exitCode === 0) {
    logger?.info('Worktree merged target cleanly without conflicts', {
      workOrderId: workOrder.id, targetRef: target.ref, targetSha: target.sha,
    });
    return { ok: true, method: 'clean_git_merge', costCny: 0, conflictFiles: [], targetRef: target.ref, targetSha: target.sha };
  }

  const unmergedRes = await execCmd('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: worktreePath })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  const conflictFiles = unmergedRes.exitCode === 0
    ? unmergedRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
    : [];

  if (conflictFiles.length === 0) {
    await abortMergeIfActive(worktreePath, execCmd);
    return {
      ok: false, method: 'failed', costCny: 0, conflictFiles: initialFiles,
      targetRef: target.ref, targetSha: target.sha,
      reason: `合并 ${target.ref} 失败：${(mergeRes.stderr.trim() || mergeRes.stdout.trim()).slice(0, 200)}`,
    };
  }

  const promptText = buildConflictResolvePrompt({
    workOrder,
    branchName,
    mainBranch,
    targetRef: target.ref,
    targetSha: target.sha,
    conflictFiles,
    verifyCmd: detectFastVerifyCommand(worktreePath, opts.verifyCommand),
  });
  let promptRes: ConflictResolvePromptResult;
  try {
    promptRes = await runPrompt({
      worktreePath,
      promptText,
      timeoutMs: opts.timeoutMs ?? CONFLICT_RESOLVE_TIMEOUT_MS,
      idleTimeoutMs: opts.idleTimeoutMs ?? CONFLICT_RESOLVE_IDLE_TIMEOUT_MS,
      conflictFiles,
    });
  } catch (err) {
    await abortMergeIfActive(worktreePath, execCmd);
    const msg = err instanceof Error ? err.message : String(err);
    logger?.warn('Same-session merge-conflict resolver failed', {
      workOrderId: workOrder.id, targetRef: target.ref, conflictFiles, error: msg,
    });
    return {
      ok: false, method: 'failed', costCny: null, conflictFiles,
      targetRef: target.ref, targetSha: target.sha,
      reason: `自动解冲突执行失败：${msg.slice(0, 240)}`,
    };
  }

  const unresolvedReason = extractConflictUnresolvedReason(promptRes.text);
  if (unresolvedReason) {
    await abortMergeIfActive(worktreePath, execCmd);
    return {
      ok: false, method: 'failed', costCny: promptRes.costCny, conflictFiles,
      targetRef: target.ref, targetSha: target.sha,
      reason: `无法自动判定冲突：${unresolvedReason}`,
    };
  }

  if (await hasActiveMergeHead(worktreePath, execCmd)) {
    await abortMergeIfActive(worktreePath, execCmd);
    return {
      ok: false, method: 'failed', costCny: promptRes.costCny, conflictFiles,
      targetRef: target.ref, targetSha: target.sha,
      reason: '自动解冲突未完成提交，已回退至干净状态',
    };
  }

  const postStatus = await execCmd('git', ['status', '--porcelain'], { cwd: worktreePath })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (postStatus.exitCode !== 0 || postStatus.stdout.trim().length > 0) {
    return {
      ok: false, method: 'failed', costCny: promptRes.costCny, conflictFiles,
      targetRef: target.ref, targetSha: target.sha,
      reason: '自动解冲突后 worktree 仍有未提交改动',
    };
  }

  const ancestorRes = await execCmd('git', ['merge-base', '--is-ancestor', target.sha, 'HEAD'], { cwd: worktreePath })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (ancestorRes.exitCode !== 0) {
    return {
      ok: false, method: 'failed', costCny: promptRes.costCny, conflictFiles,
      targetRef: target.ref, targetSha: target.sha,
      reason: `解冲突后分支未包含目标主干提交 ${target.sha.slice(0, 7)}`,
    };
  }

  logger?.info('Same-session merge-conflict resolution succeeded', {
    workOrderId: workOrder.id, targetRef: target.ref, targetSha: target.sha, conflictFiles, costCny: promptRes.costCny,
  });
  return {
    ok: true, method: 'acp_resolved', costCny: promptRes.costCny, conflictFiles,
    targetRef: target.ref, targetSha: target.sha,
  };
}
