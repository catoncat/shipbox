import { readFileSync } from 'node:fs';
import {
  detectFastVerifyCommand, repairInWorktree, repairTimeouts,
  type PromptInvocation, type RepairCommitContext, type RepairContext,
} from './conflict-resolve';
import type { ExecCmdFn } from './exec';
import { findDisallowedRepairInfraPaths } from './repair-scope';
import type { ShipWorkOrderResult } from './ship';
import { OWNER_DECISION_RULE, WORKER_DELIVER_BLOCK } from './worker-protocol';

const SUPPRESS_COMMENT_RE = /(?:\/\/|\/\*)\s*(?:@(?:ts-ignore|ts-expect-error|ts-nocheck)\b|(?:eslint|oxlint)-disable(?:-next-line|-line)?\b|biome-ignore\b)/;
const SKIP_TEST_RE = /\b(?:(?:test|it|describe)\.(?:skip|only|skipIf|todo)|xit|xdescribe)\s*\(/;
const TEST_FILE_RE = /(?:^|\/)__tests__\/|\.(?:test|spec)\.[^/]+$/i;

function findGateBypass(diffText: string): string | null {
  let file = '';
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      file = line.slice(6);
      continue;
    }
    if (line.startsWith('+++ ')) {
      file = '';
      continue;
    }
    if (!line.startsWith('+')) continue;
    const body = line.slice(1);
    const suppress = SUPPRESS_COMMENT_RE.exec(body);
    if (suppress) return `${file || 'unknown'}: ${suppress[0]}`;
    if (TEST_FILE_RE.test(file)) {
      const skip = SKIP_TEST_RE.exec(body);
      if (skip) return `${file}: ${skip[0].trim()}`;
    }
  }
  return null;
}

export type DeployGateRepairRunner = (input: PromptInvocation) => Promise<{ text: string; costCny: number | null }>;

const RELEASE_PREFLIGHT_CMD = ['release', 'check', '--committed-only', '--json'] as const;

/** A repository opts into the release gate by keeping at least one release note. */
export async function preflightReleaseNote(worktreePath: string, execCmd: ExecCmdFn): Promise<DeployGateRepairInput | null> {
  const runJson = async (args: readonly string[]): Promise<Record<string, any> | null> => {
    const res = await execCmd('shipbox', args, { cwd: worktreePath, timeoutMs: 60_000 }).catch(() => null);
    try { return res ? JSON.parse(res.stdout) : null; } catch { return null; }
  };
  const gate = await runJson(RELEASE_PREFLIGHT_CMD);
  if (gate?.ok !== false || !gate.changedWatchedFiles?.length || gate.changedReleaseNotes?.length) return null;
  const notes = await runJson(['release', 'list', '--json']);
  if (!(Number(notes?.count) > 0)) return null;
  return {
    mainBranch: null, merged: false, deployCommand: `shipbox ${RELEASE_PREFLIGHT_CMD.slice(0, 3).join(' ')}`,
    message: `合入前预检：缺少发布说明（${gate.reason ?? ''}）`,
    outputTail: `Changed watched files:\n${gate.changedWatchedFiles.slice(0, 20).map((f: string) => `  - ${f}`).join('\n')}`,
  };
}

export type DeployGateRepairInput = Pick<ShipWorkOrderResult, 'mainBranch' | 'merged' | 'deployCommand' | 'message' | 'outputTail'>
  & Partial<Pick<ShipWorkOrderResult, 'conflictTargetRef' | 'outputFile'>>;

export function runDeployGateSelfRepair(opts: RepairContext & {
  workOrderId: string;
  shipRes: DeployGateRepairInput;
  allowedInfraFiles?: readonly string[];
  /** An independent reviewer raised this. The worker may fix it or answer it with evidence. */
  finding?: string;
  runRepair: DeployGateRepairRunner;
}) {
  const { shipRes: ship, branchName, workOrderId, allowedInfraFiles, finding, runRepair } = opts;
  const validateCommit = opts.validateCommit ?? (async ({ git, base, head, merge }: RepairCommitContext): Promise<string | null> => {
    if (allowedInfraFiles !== undefined) {
      const fromBase = await git.output('diff', '--name-only', '--no-renames', '-z', `${base}..${head}`, '--');
      if (fromBase !== null) {
        let repairFiles = fromBase.split('\0').filter(Boolean);
        if (merge.conflictFiles.length > 0 && merge.targetSha) {
          const fromTarget = await git.output('diff', '--name-only', '--no-renames', '-z', `${merge.targetSha}..${head}`, '--');
          if (fromTarget !== null) {
            const targetSet = new Set(fromTarget.split('\0').filter(Boolean));
            repairFiles = repairFiles.filter(file => targetSet.has(file));
          }
        }
        let fullOutput = '';
        if (ship.outputFile) {
          try {
            fullOutput = readFileSync(ship.outputFile, 'utf8').slice(0, 256 * 1024);
          } catch {
            // Fall back to message + outputTail if the temporary log is gone.
          }
        }
        const gateOutput = [ship.message, ship.outputTail, fullOutput].filter(Boolean).join('\n');
        const disallowed = findDisallowedRepairInfraPaths(repairFiles, allowedInfraFiles, gateOutput);
        if (disallowed.length) {
          return `自修越界修改了本工单未涉及的公共门禁或构建脚本：${disallowed.join(', ')}`;
        }
      }
    }
    const diffBase = merge.conflictFiles.length > 0 && merge.targetSha ? merge.targetSha : base;
    const patch = await git.output('diff', '--no-renames', '-U0', `${diffBase}..${head}`, '--');
    if (patch !== null) {
      const bypass = findGateBypass(patch);
      if (bypass) return `自修试图通过禁用类型/Lint 检查或跳过测试绕过门禁：${bypass}`;
    }
    return null;
  });
  const fastVerify = detectFastVerifyCommand(opts.worktreePath);
  return repairInWorktree({ ...opts, validateCommit }, ship.mainBranch, ship.conflictTargetRef, false, ({ targetRef, conflictFiles }) => {
    const promptText = finding ? [
      `[独立复审发现问题 · 原会话修复] ${workOrderId} (${branchName})`,
      finding,
      '先对照代码核实。确有缺陷就只修这一处并提交；与代码事实不符就不要改代码，在 deliver 的 reviewRisk 里写明文件和依据，复审会据此重查。',
      fastVerify && `提交前用 \`${fastVerify}\` 验证。`,
      OWNER_DECISION_RULE,
      '保持工作区干净，勿切换分支、推送或部署。', WORKER_DELIVER_BLOCK,
    ].filter(Boolean).join('\n') : [
      `[自动部署门禁未通过 · 原会话自修] ${workOrderId} (${branchName})`,
      ship.deployCommand && `失败命令 ${ship.deployCommand}`,
      ship.message, ship.outputTail?.slice(-1200),
      ship.outputFile && `以上只是输出的结尾。先从完整输出 ${ship.outputFile} 找到真正失败的那一步。`,
      ship.merged && '合并提交已推送至远端主干，请在当前分支追加修复提交，禁止重写历史。',
      targetRef && `已先将最新主干 ${targetRef} 同步至当前 worktree。`,
      conflictFiles.length && `请保留两边改动，解决冲突文件 ${conflictFiles.join(', ')} 后 git add 并 git commit --no-edit。`,
      fastVerify && `优先用 \`${fastVerify}\` 快速迭代定位，确认通过后再复跑失败门禁。`,
      '只修复本次报错。查实代码没有问题、失败来自检查本身不稳定时，不改代码，直接返回 deliver，检查会自动再跑一次。缺发布说明时用 shipbox release write，按当前会话归因。复跑对应检查并提交，保持工作区干净，勿切换分支、推送或部署。',
      '若报错属本工单改动范围外的公共门禁/环境故障，不要改公共基础设施脚本；无法安全修复时中止活跃合并或还原改动并输出 CONFLICT_UNRESOLVED: <原因>。成功后保持最新 userSummary。',
      WORKER_DELIVER_BLOCK,
    ].filter(Boolean).join('\n');
    return runRepair({
      ...repairTimeouts, promptText, preserveSession: Boolean(finding),
      ...(conflictFiles.length ? { conflictFiles } : {}),
    });
  });
}
