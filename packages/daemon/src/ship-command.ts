import { reporterNote } from '@shipbox/core';
import { Git } from './worktree';
import { legacyWorkerResult } from './worker-directives';
import { cleanDeliverySummary } from './work-order-overview';
import { defaultExecCmd } from './exec';
import { projectScripts } from './package-manager';
import { localBinding, requiresCustomer } from './customer-binding';
import type { ShipWorkOrderOptions, ShipWorkOrderCode, ShipWorkOrderResult } from './ship';
import { detectDeployLockContention, dirtyTree, isNonFastForwardOutput, releaseGateIssue } from './deploy-classifier';

export class ShipFailure extends Error {
  constructor(
    readonly code: Exclude<ShipWorkOrderCode, 'shipped' | 'dry_run'>,
    message: string,
    readonly details: Partial<Pick<ShipWorkOrderResult,
      'outputTail' | 'outputFile' | 'rolledBack' | 'conflictFiles' | 'conflictTargetRef'>> = {},
  ) {
    super(message);
  }
}

export function extractUserFacingResolutionNote(
  rawText: string | null | undefined,
  fallbackTitle: string,
  deployed: boolean,
): string {
  if (!deployed) return reporterNote('merged');
  const { summary } = legacyWorkerResult(cleanDeliverySummary(rawText ?? null) ?? '');
  return summary || (fallbackTitle ? reporterNote('shippedTitle', { title: fallbackTitle }) : reporterNote('shipped'));
}

export async function resolveShipCommand(
  repoRoot: string,
  configured: string | null | undefined,
  mainBranch: string,
  hasOrigin?: boolean,
) {
  if (requiresCustomer(repoRoot)) throw new ShipFailure('deploy_failed', '共享产品不得使用单仓发布或撤回命令。');
  const explicit = configured?.trim();
  const { manager, script } = projectScripts(repoRoot);
  // A push, even with checks before it, has no deployment receipt.
  const endsWithPush = /(?:^|&&|;|\n)\s*git[ \t]+push(?:[ \t]+[^;&|\n]*)?;?$/;
  const scriptName = explicit
    ? /^(?:bun|pnpm|npm|yarn)\s+(?:run\s+)?([\w:.-]+)$/.exec(explicit)?.[1]
    : ['sync', 'deploy'].find(script);
  const cmd = explicit || (scriptName && `${manager} run ${scriptName}`);
  if (cmd) return { cmd, deploys: !endsWithPush.test((scriptName && script(scriptName)) || cmd) };
  const push = hasOrigin ?? await new Git(repoRoot, defaultExecCmd).origin();
  return { cmd: push ? `git push origin ${mainBranch}` : '', deploys: false };
}

type OrderTarget = Pick<ShipWorkOrderOptions, 'repoRoot' | 'workOrder' | 'shipCommand' | 'deploymentCheckCommand' | 'delivery' | 'trigger'>;

function checkSingleRepo(opts: OrderTarget, home: string) {
  if (localBinding(home, opts.workOrder.appId, opts.repoRoot).bound) {
    throw new ShipFailure('nothing_to_ship', '分户交付必须使用工单的产品和客户快照。');
  }
}

export async function resolveOrderShipCommand(opts: OrderTarget, home: string, cwd: string, main: string, origin: boolean) {
  checkSingleRepo(opts, home);
  return resolveShipCommand(cwd, opts.shipCommand, main, origin);
}

export function runShipCommand(opts: OrderTarget, home: string, git: Git, cmd: string) {
  checkSingleRepo(opts, home);
  return git.exec('sh', ['-lc', cmd], { cwd: git.cwd }).catch(error => ({ exitCode: 1, stdout: '', stderr: String(error) }));
}

export function summarizeDeployFailure(cmd: string, exitCode: number, outputTail: string): string {
  const lock = detectDeployLockContention(outputTail);
  if (lock) {
    const pid = lock.holderPid ? `（PID ${lock.holderPid}）` : '';
    return `并发部署锁占用${pid}（等待重试仍未释放，请待另一次部署结束后重试）`;
  }
  if (dirtyTree.test(outputTail)) return '部署门禁拦截（工作区存在并发未提交改动，请待并行会话提交后再重试部署）';
  switch (releaseGateIssue(outputTail)) {
    case 'both': return '部署门禁拦截（缺少发布说明且存在成本窗口重叠，请补齐发布说明并运行 shipbox release audit 去重后重试）';
    case 'overlap': return '部署门禁拦截（发布说明成本窗口重叠，请运行 shipbox release audit 去重 claimedSessions 后重试部署）';
    case 'missing': return '部署门禁拦截（缺少发布说明，请先运行 shipbox release write 或点「在 Rex 接管」由 Agent 补齐并上线）';
  }
  if (isNonFastForwardOutput(outputTail) || /rejected/i.test(outputTail)) {
    return '推送被远端拒绝（远端主分支已有新提交，请先拉取合并后再部署）';
  }
  return `部署命令 \`${cmd}\` 执行失败 (exit ${exitCode})`;
}
