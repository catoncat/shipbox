import { reporterNote } from '@shipbox/core';
import { Git, resolveWorktreePath } from './worktree';
import { legacyWorkerResult } from './worker-directives';
import { defaultExecCmd } from './exec';
import { CUSTOMER_ADOPT, projectScripts } from './package-manager';
import { checkProduct, customerArgs, localBinding, requiresCustomer } from './customer-binding';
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
  const { summary } = legacyWorkerResult(rawText ?? '');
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

function customerDelivery(opts: OrderTarget, homeDir: string, checkout: string) {
  const { repoRoot, workOrder: { id, appId, worktreePath } } = opts;
  const { bound, dispatch } = localBinding(homeDir, appId, repoRoot);
  if (!bound) return null;
  if (worktreePath && worktreePath !== resolveWorktreePath(homeDir, appId, id)) {
    throw new ShipFailure('worktree_dirty', '不能从其他工单的工作树发布。');
  }
  checkProduct(checkout, bound.product);
  if (opts.delivery || opts.trigger === 'recover') throw new ShipFailure('deploy_failed', '分户发布需要手动选择。');
  const check = dispatch?.deploymentCheckCommand;
  if (!check || check !== opts.deploymentCheckCommand || dispatch?.shipCommand !== CUSTOMER_ADOPT || opts.shipCommand !== CUSTOMER_ADOPT
    || !projectScripts(checkout).script('customer:adopt')) {
    throw new ShipFailure('nothing_to_ship', '本应用尚未配置独立的采用和版本核对入口，不能发布共享产品。');
  }
  const args = ['--no-env-file', 'run', 'customer:adopt', ...customerArgs(bound)];
  return { cmd: ['bun', ...args].map(Bun.$.escape).join(' '), args };
}

export async function resolveOrderShipCommand(opts: OrderTarget, home: string, cwd: string, main: string, origin: boolean) {
  const customer = customerDelivery(opts, home, cwd);
  if (customer) return { cmd: customer.cmd, deploys: true };
  return resolveShipCommand(cwd, opts.shipCommand, main, origin);
}

export function runShipCommand(opts: OrderTarget, home: string, git: Git, cmd: string) {
  const customer = customerDelivery(opts, home, git.cwd);
  if (customer && customer.cmd !== cmd) throw new ShipFailure('deploy_failed', '客户仓绑定已变化。');
  // Keep workspace paths out of shell syntax, even when they include spaces or quotes.
  const run = customer ? git.exec('bun', customer.args, { cwd: git.cwd }) : git.exec('sh', ['-lc', cmd], { cwd: git.cwd });
  return run.catch(error => ({ exitCode: 1, stdout: '', stderr: String(error) }));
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
