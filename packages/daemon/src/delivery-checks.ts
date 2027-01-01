import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RepoProofConfig } from '@shipbox/core';
import type { ExecCmdFn, ExecCmdResult } from './exec';
import type { DeliveryPipelineInput } from './delivery-pipeline';
import { classifyDeployFailure } from './deploy-classifier';
import { QUOTA_ERR_RE } from './execution';
import { explainCheckFailure } from './install-failure';
import { preflightReleaseNote, type DeployGateRepairInput } from './deploy-repair';
import {
  inspectProofDiff, resolveWorkOrderProofsDir, runHarnessProofGate,
  type ProofScope,
} from './proof-gate';
import type { ProofTarget } from './worker-protocol';
import { runHighRiskDiffReview, type HighRiskReviewResult, type RiskReviewPromptRunner } from './risk-review';
import type { ShipWorkOrderResult } from './ship';
import type { DeliveryCheck, WorkOrderDelivery, WorkOrderProofRecord } from './types';
import { WorkOrderCancelledError, WorkOrderHandedOffError } from './worker-runtime';
import { ExecutionOwnershipError } from './work-order-transitions';

const MAX_REVIEW_ATTEMPTS = 3;

export const isDeliveryInterrupted = (error: unknown): boolean =>
  error instanceof WorkOrderCancelledError || error instanceof WorkOrderHandedOffError || error instanceof ExecutionOwnershipError;

export type DeliveryFailure =
  | { readonly source: 'check'; readonly message: string }
  | { readonly source: 'review'; readonly message: string; readonly finding: string }
  | { readonly source: 'preflight'; readonly message: string; readonly gate: DeployGateRepairInput }
  | { readonly source: 'ship'; readonly message: string; readonly ship: ShipWorkOrderResult };

export interface CheckPlan {
  readonly config: RepoProofConfig;
  readonly target: ProofTarget;
  readonly scope: ProofScope;
  readonly requiredChecks: readonly DeliveryCheck[];
  readonly reviewRisk?: string;
}

export async function planChecks(
  input: DeliveryPipelineInput, config: RepoProofConfig, target: ProofTarget, sha: string, reviewRisk?: string,
): Promise<CheckPlan> {
  const scope = await inspectProofDiff(input.worktreePath, input.execCmd, config, input.baseMainHead, sha);
  const requiredChecks: DeliveryCheck[] = [];
  if (input.repairDeployGate) requiredChecks.push('release_note');
  if (input.verifyCommand?.trim()) requiredChecks.push('verify');
  if (input.reviewHighRisk) requiredChecks.push('high_risk');
  return { config, target, scope, requiredChecks, reviewRisk };
}

export interface CheckResults {
  readonly review?: HighRiskReviewResult;
  readonly proof?: WorkOrderProofRecord;
  readonly failure?: DeliveryFailure;
}

/** Compare with the actual capture, even if several no-UI repairs have happened since then. */
async function canReuseProof(
  input: DeliveryPipelineInput, plan: CheckPlan, sha: string, record: WorkOrderProofRecord,
): Promise<boolean> {
  if (!record.commitSha || plan.scope.error || record.tier !== plan.scope.tier) return false;
  const directory = resolveWorkOrderProofsDir(input.homeDir, input.wo.id);
  if (!record.screenshots.every(shot => existsSync(path.join(directory, shot.file)))) return false;
  const diff = await inspectProofDiff(input.worktreePath, input.execCmd, plan.config, record.commitSha, sha);
  return diff.tier === 'L0' && !diff.error;
}

const failedOutputPath = (homeDir: string, workOrderId: string) =>
  path.join(homeDir, '.local/state/shipbox/failed-output', `${workOrderId.replace(/[^a-zA-Z0-9._-]/g, '_')}.log`);

/** The saved output, unless it belongs to a run before `since`. */
export function failedOutputSince(homeDir: string, workOrderId: string, since: string): string | null {
  const file = failedOutputPath(homeDir, workOrderId);
  return (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= Date.parse(since) ? file : null;
}

/** Everything the last failed command of an order printed. A summary keeps only the end, and the cause is often printed earlier. */
export function saveFailedOutput(homeDir: string, workOrderId: string, result: ExecCmdResult) {
  const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
  if (!result.exitCode || !output) return { output };
  const outputFile = failedOutputPath(homeDir, workOrderId);
  try {
    mkdirSync(path.dirname(outputFile), { recursive: true, mode: 0o700 });
    writeFileSync(outputFile, output + '\n', { mode: 0o600 });
  } catch {
    // The command may already have published. A full disk must not lose that outcome.
    return { output };
  }
  return { output, outputFile };
}

export async function verifyCandidate(
  cwd: string, command: string, execCmd: ExecCmdFn, homeDir: string, workOrderId: string,
): Promise<{ message: string; outputFile?: string } | null> {
  const result = await execCmd('sh', ['-lc', command], { cwd });
  if (result.exitCode === 0) return null;
  const { output, outputFile } = saveFailedOutput(homeDir, workOrderId, result);
  return { message: `项目验证失败（退出码 ${result.exitCode}）${output ? '\n' + output.slice(-600) : ''}`, outputFile };
}

export async function checkCandidate(
  input: DeliveryPipelineInput, delivery: WorkOrderDelivery, plan: CheckPlan,
  previousProof: WorkOrderProofRecord | undefined, previousReview: HighRiskReviewResult | undefined,
  charge: (amount: number | null) => void,
): Promise<CheckResults> {
  const { worktreePath, execCmd, wo: workOrder, reviewHighRisk } = input;
  const { candidateSha: sha, baseRef } = delivery;
  if (input.repairDeployGate) {
    const gate = await preflightReleaseNote(worktreePath, execCmd);
    if (gate) return { failure: { source: 'preflight', gate, message: gate.message } };
  }

  // Paired verification needs the customer checkout and runs under the adoption lock.
  const verify = !input.paired && input.verifyCommand?.trim();
  if (verify) {
    input.onPhaseChange?.('shipping', '正在运行项目验证命令');
    const failed = await verifyCandidate(worktreePath, verify, execCmd, input.homeDir, workOrder.id);
    if (failed) {
      const message = explainCheckFailure(input.installError, failed.message);
      if (input.repairDeployGate && classifyDeployFailure({ message: failed.message }).recovery === 'repair_deploy_gate') {
        const gate = { ...failed, mainBranch: null, merged: false, deployCommand: verify, outputTail: null };
        return { failure: { source: 'preflight', message, gate } };
      }
      return { failure: { source: 'check', message } };
    }
  }

  // Screenshots only help developers. A missing or failed one neither holds the delivery nor starts a repair.
  let proof: WorkOrderProofRecord | undefined;
  if (plan.scope.tier !== 'L0') {
    input.onPhaseChange?.('shipping', '正在保存内部参考图');
    proof = previousProof && await canReuseProof(input, plan, sha, previousProof)
      ? previousProof
      : await runHarnessProofGate({
        workOrder, worktreePath, execCmd, plan, commitSha: sha, homeDir: input.homeDir, isFatalError: isDeliveryInterrupted,
      });
  }
  if (!reviewHighRisk) return { proof };
  const pair = input.paired;
  const review = async (cwd: string, base: string, candidate: string, risk?: string) => reviewCandidate(
    input, reviewHighRisk, cwd, base, candidate, risk, charge, previousReview, proof,
  );
  const customerOnly = !!pair && baseRef === sha;
  const product = await review(worktreePath, baseRef, sha, customerOnly ? undefined : plan.reviewRisk);
  if (product.failure || !pair || pair.base === pair.revision) return product;
  const customer = await review(pair.workspace, pair.base, pair.revision, customerOnly ? plan.reviewRisk : undefined);
  return customer.review?.outcome === 'skipped_low_risk' ? product : customer;
}

async function reviewCandidate(
  input: DeliveryPipelineInput, reviewHighRisk: RiskReviewPromptRunner, worktreePath: string, baseRef: string, sha: string, reviewRisk: string | undefined,
  charge: (amount: number | null) => void, previousReview?: HighRiskReviewResult, proof?: WorkOrderProofRecord,
): Promise<CheckResults> {
  const { execCmd, wo: workOrder, logger } = input;
  let review: HighRiskReviewResult;
  for (let attempt = 1; ; attempt++) {
    review = await runHighRiskDiffReview({
      workOrder, worktreePath, baseRef, candidateSha: sha, execCmd, logger, runPrompt: reviewHighRisk,
      model: input.highRiskReviewModel, reviewRisk, isFatalError: isDeliveryInterrupted,
      previousPassedReview: previousReview,
    });
    charge(review.costCny);
    if (review.outcome !== 'incomplete' || !input.autoRecover || attempt >= MAX_REVIEW_ATTEMPTS
      || QUOTA_ERR_RE.test(review.reason ?? '')) break;
  }
  if (review.outcome === 'blocked') {
    const finding = review.reason ?? '未给出原因';
    return { proof, review, failure: { source: 'review', finding, message: `高风险语义审查拦截，待人工复核：${finding}` } };
  }
  if (review.outcome === 'incomplete') {
    return { proof, review, failure: { source: 'check', message: `高风险语义审查未完成，已暂停自动交付：${review.reason ?? 'unknown'}` } };
  }
  return { proof, review };
}
