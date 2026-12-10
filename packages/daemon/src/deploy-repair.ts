import type { ExecCmdFn } from './exec';
import type { ShipWorkOrderResult } from './ship';
import { detectDeployLockContention } from './ship-recovery';
import type { DaemonLogger } from './types';
import { readGitHead, readGitRev, resolveLatestMainTarget } from './worktree';

export const DEPLOY_REPAIR_TIMEOUT_MS = 300_000;
export const DEPLOY_REPAIR_IDLE_TIMEOUT_MS = 180_000;

export type DeployGateRepairRunner = (input: {
  readonly promptText: string;
  readonly timeoutMs: number;
  readonly idleTimeoutMs: number;
}) => Promise<{ readonly text: string; readonly costCny: number | null }>;

const NON_FIXABLE_ENV_RE =
  /working tree is dirty|主目录存在未提交改动|non-fast-forward|fetch first|does not contain origin\/|refusing to overwrite newer remote commits|could not resolve host|connection refused|connection timed out|operation timed out|permission denied \(publickey\)|ssh:|rsync error|502 bad gateway|503 service unavailable|504 gateway timeout|railway.*(?:unauthorized|token|project not found)|cannot connect to the docker daemon|docker daemon|并发部署锁占用/i;

const NON_FAILURE_NOISE_LINE_RE =
  /^\s*(?:PASS:|[$>]\s|[^|\n]*\|\|\s*shipbox\s+release\s+check\)\s*&&|\[\d+(?:\.\d+)?\/\d+\]\s+(?:Checking|Auditing|Running|Verifying|Fetching|Syncing)\b)/i;

const FIXABLE_GATE_RE =
  /缺少发布说明|发布说明成本窗口重叠|invalid release notes|missing release note|without a release note|without adding or updating a release note|uncovered commits:|shipbox release write|overlapping release note cost|cost overlap|claimed by both|tsc|typecheck|error ts\d+|syntaxerror|eslint|oxlint|biome|check:strict|check-repo|verify-dist|next build|failed to compile|pnpm(?: err|.*exited)|tests?\s+failed|失败!|error:\s+script\s+"check"\s+exited|\bfail(?:ed)?\b/i;

export function isFixableDeployGateFailure(
  shipRes: Pick<ShipWorkOrderResult, 'code' | 'merged' | 'message' | 'outputTail'>,
): boolean {
  if (shipRes.code !== 'deploy_failed') return false;
  const combined = `${shipRes.message}\n${shipRes.outputTail ?? ''}`;
  if (detectDeployLockContention(combined) || NON_FIXABLE_ENV_RE.test(combined)) return false;
  const signalText = combined
    .split(/\r?\n/)
    .filter(line => !NON_FAILURE_NOISE_LINE_RE.test(line))
    .join('\n');
  return FIXABLE_GATE_RE.test(signalText);
}

interface RepairSyncResult {
  readonly ok: boolean;
  readonly synced: boolean;
  readonly syncRef: string | null;
  readonly syncSha: string | null;
  readonly preSyncHead: string | null;
  readonly conflictFiles: readonly string[];
  readonly reason?: string;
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

async function syncWorktreeWithMainForRepair(opts: {
  readonly workOrderId: string;
  readonly worktreePath: string;
  readonly mainBranch: string | null;
  readonly preferredRef?: string | null;
  readonly execCmd: ExecCmdFn;
  readonly logger?: DaemonLogger;
}): Promise<RepairSyncResult> {
  const { workOrderId, worktreePath, mainBranch, preferredRef, execCmd, logger } = opts;
  if (!mainBranch) {
    return { ok: true, synced: false, syncRef: null, syncSha: null, preSyncHead: null, conflictFiles: [] };
  }
  const originRef = `origin/${mainBranch}`;
  let target = null;
  if (preferredRef === originRef) {
    const remoteRes = await execCmd('git', ['remote', 'get-url', 'origin'], { cwd: worktreePath })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (remoteRes.exitCode === 0 && remoteRes.stdout.trim()) {
      await execCmd('git', ['fetch', '--no-tags', 'origin', mainBranch], { cwd: worktreePath })
        .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    }
    const originSha = await readGitRev(worktreePath, `refs/remotes/${originRef}`, execCmd);
    if (originSha) target = { ref: originRef, sha: originSha };
  }
  if (!target) {
    target = await resolveLatestMainTarget({ cwd: worktreePath, mainBranch, preferredRef, execCmd });
  }
  if (!target) {
    return { ok: true, synced: false, syncRef: null, syncSha: null, preSyncHead: null, conflictFiles: [] };
  }

  const ancestorRes = await execCmd('git', ['merge-base', '--is-ancestor', target.sha, 'HEAD'], { cwd: worktreePath })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (ancestorRes.exitCode === 0) {
    return { ok: true, synced: false, syncRef: null, syncSha: null, preSyncHead: null, conflictFiles: [] };
  }

  const preSyncHead = await readGitHead(worktreePath, execCmd);
  const mergeRes = await execCmd(
    'git',
    ['merge', '--no-edit', '-m', `merge(shipbox): sync ${target.ref} before deploy repair`, target.sha],
    { cwd: worktreePath },
  ).catch(err => ({ exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }));
  if (mergeRes.exitCode !== 0) {
    const unmergedRes = await execCmd('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: worktreePath })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    const conflictFiles = unmergedRes.exitCode === 0
      ? unmergedRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
      : [];
    if (conflictFiles.length > 0) {
      logger?.info('Syncing latest main before deploy-gate repair has conflicts; handing active merge to same worker session', {
        workOrderId, syncRef: target.ref, syncSha: target.sha, conflictFiles,
      });
      return {
        ok: true, synced: true, syncRef: target.ref, syncSha: target.sha, preSyncHead, conflictFiles,
      };
    }
    await abortMergeIfActive(worktreePath, execCmd);
    logger?.warn('Failed to sync main branch into worktree before deploy-gate self-repair', {
      workOrderId, syncRef: target.ref, detail: (mergeRes.stderr.trim() || mergeRes.stdout.trim()).slice(0, 300),
    });
    return {
      ok: false, synced: false, syncRef: target.ref, syncSha: target.sha, preSyncHead, conflictFiles: [],
      reason: `同步主干 ${target.ref} 至 worktree 失败`,
    };
  }
  logger?.info('Synced latest main into worktree before deploy-gate self-repair', {
    workOrderId, syncRef: target.ref, syncSha: target.sha, preSyncHead,
  });
  return { ok: true, synced: true, syncRef: target.ref, syncSha: target.sha, preSyncHead, conflictFiles: [] };
}

export function buildDeployGateRepairPrompt(opts: {
  readonly workOrderId: string;
  readonly branchName: string;
  readonly deployCommand: string | null;
  readonly errorMessage: string;
  readonly outputTail: string | null;
  readonly alreadyMerged?: boolean;
  readonly syncedMainRef?: string | null;
  readonly syncConflictFiles?: readonly string[];
}): string {
  const tail = (opts.outputTail ?? '').trim().slice(-1200);
  const conflictLines = opts.syncConflictFiles?.length
    ? [
      `注：同步最新主干 \`${opts.syncedMainRef ?? 'main'}\` 时已在当前 worktree 留下合并冲突标记，请先解决以下文件的冲突（保留主干最新变更和本任务改动）：`,
      ...opts.syncConflictFiles.map(f => `- ${f}`),
    ].join('\n')
    : '';
  const syncHint = conflictLines || (opts.alreadyMerged
    ? `注：此前的合并提交已推送至远端主干${opts.syncedMainRef ? `，系统已先将 \`${opts.syncedMainRef}\` 同步到当前 worktree` : ''}；请直接在当前分支补交最小增量修复提交（禁止 reset 或强推历史）。`
    : (opts.syncedMainRef
      ? `注：系统已先将最新主干 \`${opts.syncedMainRef}\` 合并到当前 worktree，便于直接复现合并后的失败。`
      : ''));
  const commitRule = opts.syncConflictFiles?.length
    ? '3) 解决全部冲突标记并完成门禁修复后，运行 `git add` 与 `git commit --no-edit` 完成合并提交，确保 `git status --porcelain` 干净（不要切分支、不要自行 git push 或部署，系统会在你完成后自动重试合入与部署）；'
    : '3) 将修复**提交**到当前分支并确保 `git status --porcelain` 干净（不要切分支、不要自行 git push 或部署，系统会在你完成后自动重试合入与部署）；';
  return [
    `[自动部署门禁未通过 · 原会话自修] workOrder=${opts.workOrderId} | branch=${opts.branchName}`,
    opts.deployCommand ? `失败命令: \`${opts.deployCommand}\`` : '',
    `失败摘要: ${opts.errorMessage}`,
    syncHint,
    tail ? `错误输出尾部:\n\`\`\`text\n${tail}\n\`\`\`` : '',
    '请直接利用当前已建立的上下文，在当前 worktree 分支做**最小定向修复**：',
    '1) 若缺少发布说明：运行 `shipbox release write --title "..." --item "..."`（默认按当前会话归因，禁止加 `--all-sessions`）；',
    '2) 若为类型/构建/规范/单测失败：只修该报错本身并复跑对应检查；',
    commitRule,
    '4) 若确认属于与本工单无关的外部环境/远端故障无法在本分支安全修复，请先 `git merge --abort`（如有活跃合并）并保持工作区干净，在 1 句话内说明原因。',
  ].filter(Boolean).join('\n');
}

export async function runDeployGateSelfRepair(opts: {
  readonly workOrderId: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly shipRes: ShipWorkOrderResult;
  readonly runRepair: DeployGateRepairRunner;
  readonly execCmd: ExecCmdFn;
  readonly logger?: DaemonLogger;
}): Promise<{ readonly ok: boolean; readonly costCny: number | null; readonly reason?: string }> {
  const { workOrderId, worktreePath, branchName, shipRes, runRepair, execCmd, logger } = opts;
  const sync = await syncWorktreeWithMainForRepair({
    workOrderId,
    worktreePath,
    mainBranch: shipRes.mainBranch,
    preferredRef: shipRes.conflictTargetRef,
    execCmd,
    logger,
  });
  if (!sync.ok) {
    return { ok: false, costCny: null, reason: sync.reason };
  }

  const repairBaseHead = await readGitHead(worktreePath, execCmd);
  const rollbackSyncIfUntouched = async (): Promise<void> => {
    await abortMergeIfActive(worktreePath, execCmd);
    if (!sync.synced || !sync.preSyncHead || sync.conflictFiles.length > 0) return;
    const st = await execCmd('git', ['status', '--porcelain'], { cwd: worktreePath })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (st.exitCode !== 0 || st.stdout.trim().length > 0) return;
    const curHead = await readGitHead(worktreePath, execCmd);
    if (curHead && curHead === repairBaseHead) {
      await execCmd('git', ['reset', '--hard', sync.preSyncHead], { cwd: worktreePath })
        .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    }
  };

  const promptText = buildDeployGateRepairPrompt({
    workOrderId,
    branchName,
    deployCommand: shipRes.deployCommand,
    errorMessage: shipRes.message,
    outputTail: shipRes.outputTail,
    alreadyMerged: shipRes.merged,
    syncedMainRef: sync.synced ? sync.syncRef : null,
    ...(sync.conflictFiles.length > 0 ? { syncConflictFiles: sync.conflictFiles } : {}),
  });
  let repairRes: { readonly text: string; readonly costCny: number | null };
  try {
    repairRes = await runRepair({
      promptText,
      timeoutMs: DEPLOY_REPAIR_TIMEOUT_MS,
      idleTimeoutMs: DEPLOY_REPAIR_IDLE_TIMEOUT_MS,
    });
  } catch (err) {
    await rollbackSyncIfUntouched();
    const reason = err instanceof Error ? err.message : String(err);
    logger?.warn('Same-worker deploy-gate self-repair failed', { workOrderId, error: reason });
    return { ok: false, costCny: null, reason };
  }

  if (await hasActiveMergeHead(worktreePath, execCmd)) {
    await abortMergeIfActive(worktreePath, execCmd);
    return { ok: false, costCny: repairRes.costCny, reason: '自修未完成主干合并提交，已回退至干净状态' };
  }

  const st = await execCmd('git', ['status', '--porcelain'], { cwd: worktreePath })
    .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
  if (st.exitCode !== 0 || st.stdout.trim().length > 0) {
    return { ok: false, costCny: repairRes.costCny, reason: '自修后 worktree 存在未提交改动' };
  }

  if (sync.syncSha) {
    const anc = await execCmd('git', ['merge-base', '--is-ancestor', sync.syncSha, 'HEAD'], { cwd: worktreePath })
      .catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (anc.exitCode !== 0) {
      return { ok: false, costCny: repairRes.costCny, reason: `自修后分支未包含同步主干 ${sync.syncSha.slice(0, 7)}` };
    }
  }

  const afterHead = await readGitHead(worktreePath, execCmd);
  if (!afterHead || afterHead === repairBaseHead) {
    await rollbackSyncIfUntouched();
    return { ok: false, costCny: repairRes.costCny, reason: '未产生新的修复提交' };
  }
  logger?.info('Same-worker deploy-gate self-repair committed fix', {
    workOrderId, beforeHead: repairBaseHead, afterHead, syncedMainRef: sync.syncRef, costCny: repairRes.costCny,
  });
  return { ok: true, costCny: repairRes.costCny };
}
