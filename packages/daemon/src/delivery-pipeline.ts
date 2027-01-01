import { repairTimeouts, runWorktreeConflictResolution, type ConflictResolvePromptRunner, type PromptInvocation } from './conflict-resolve';
import { publishBranchPreview } from './branch-preview';
import { deliveryScope } from './delivery-scope';
import { startDelivery } from './delivery-attempt';
import { checkCandidate, isDeliveryInterrupted, planChecks, type CheckResults, type DeliveryFailure } from './delivery-checks';
import { deliveryResult, validateRepairText, type DeliveryUpdate } from './delivery-update';
import { classifyDeployFailure } from './deploy-classifier';
import {
  runDeployGateSelfRepair, type DeployGateRepairRunner,
} from './deploy-repair';
import type { ExecCmdFn } from './exec';
import type { InboxAdminClient } from './inbox-client';
import { syncBeforeChecks } from './generated-files';
import type { ReviewedPair } from './order-customer';
import { formatLiveNotes, type OperatorNote } from './operator-notes';
import { parseProofTarget, resolveProofConfig } from './proof-gate';
import { parkForOwner } from './requirement-handoff';
import { isUnrelatedGateFailure, readBranchChangedFiles } from './repair-scope';
import { formatRiskReviewNote, type RiskReviewPromptRunner } from './risk-review';
import { shipWorkOrder } from './ship';
import { ShipFailure } from './ship-command';
import { acquireCrossProcessRepoShipLock } from './ship-isolated';
import { finishShipment } from './ship-recovery';
import type {
  DaemonLogger, DaemonStoreApi, WorkerLivePhase, WorkOrderDelivery, WorkOrderRecord,
} from './types';
import { assertExecutionOwner, transitionWorkOrder } from './work-order-transitions';
import { formatWorkerSummary, legacyWorkerResult, readWorkerDirectives } from './worker-directives';
import { parseWorkerProtocol } from './worker-protocol';
import { workerResult, WorkOrderCancelledError, type AcpWorkerRunResult } from './worker-runtime';
import { Git, resolveLatestMainTarget } from './worktree';

export interface DeliveryPipelineInput {
  readonly wo: WorkOrderRecord;
  readonly paired?: ReviewedPair;
  readonly repoRoot: string;
  readonly homeDir: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseMainHead: string | null;
  /** Dependencies could not be installed before the worker started. */
  readonly installError?: string | null;
  readonly acpSessionId: string | null;
  readonly activeAccountSlot: number | null;
  readonly activeModel: string | null;
  readonly modelText: string;
  readonly costCny: number | null;
  readonly costsPosted?: boolean;
  readonly allowAutoShip: boolean;
  /** Rerun an unfinished review, return findings to the worker and hand product decisions to the owner. */
  readonly autoRecover?: boolean;
  readonly autoReplyNeedsInfo?: boolean;
  readonly hasOwnerInstructions?: boolean;
  readonly replyOnShip?: boolean;
  readonly shipCommand: string | null | undefined;
  readonly deploymentCheckCommand?: string | null;
  readonly verifyCommand?: string | null;
  readonly generateCommand?: string | null;
  readonly afterMergeCommand?: string | null;
  readonly canAutoShipNow: boolean;
  readonly primaryThreadId: string | null;
  readonly store: DaemonStoreApi;
  readonly inbox: InboxAdminClient | null;
  readonly execCmd: ExecCmdFn;
  readonly logger?: DaemonLogger;
  readonly onPhaseChange?: (phase: WorkerLivePhase, activity: string) => void;
  readonly resolveConflict?: ConflictResolvePromptRunner;
  readonly repairDeployGate?: DeployGateRepairRunner;
  readonly consumePendingNotes?: (input: PromptInvocation) => Promise<{ text: string; costCny: number | null }>;
  readonly maxShipRecoveryRounds?: number;
  readonly isAborted?: () => boolean;
  /** Present only when dispatch policy `highRiskReview` is on. Re-evaluated whenever the reviewed diff fingerprint changes. */
  readonly reviewHighRisk?: RiskReviewPromptRunner;
  readonly highRiskReviewModel?: string;
  readonly feedbackRoute?: string | null;
  readonly expectedEpoch: number;
  readonly rawSummary: string;
}

export type DeliveryPipelineResult = AcpWorkerRunResult;

export const DEFAULT_MAX_SHIP_RECOVERY_ROUNDS = 3;
const MAX_NOTE_CONTINUATION_ROUNDS = 2;

interface PriorShipReceipt {
  readonly head: string;
  readonly isolated: boolean;
  readonly branchSha: string;
  readonly merged: boolean;
  readonly deployed: boolean;
  readonly mainBranch: string | null;
}

interface RepairResult {
  readonly ok: boolean;
  readonly costCny: number | null;
  readonly text?: string;
  readonly reason?: string;
  readonly note?: string;
}

async function repair(
  input: DeliveryPipelineInput,
  failure: DeliveryFailure,
  round: number,
  candidate: string,
  originalBranchFiles: readonly string[] | null,
): Promise<RepairResult | null> {
  const { wo, worktreePath, branchName, baseMainHead, execCmd, logger, onPhaseChange, repairDeployGate, resolveConflict } = input;
  const shared = { worktreePath, branchName, execCmd, logger, isFatalError: isDeliveryInterrupted };
  if (failure.source === 'check') return null;
  if (failure.source === 'review') {
    if (!input.autoRecover || !repairDeployGate) return null;
    onPhaseChange?.('running', `独立复审发现问题，原会话处理（第 ${round} 轮）`);
    const result = await runDeployGateSelfRepair({
      ...shared, workOrderId: wo.id, finding: failure.finding, allowedInfraFiles: originalBranchFiles ?? undefined,
      shipRes: { message: failure.finding, mainBranch: null, merged: false, deployCommand: null, outputTail: null },
      runRepair: repairDeployGate,
    });
    return { ...result, note: '[独立复审发现的问题已由原会话处理]' };
  }
  if (failure.source === 'ship') {
    const { ship } = failure;
    // A human-readable deploy message can quote the whole command, including successful gates.
    const { recovery } = classifyDeployFailure({ code: ship.code, message: ship.outputTail ?? '' });
    if (recovery === 'resolve_conflict' && resolveConflict && ship.mainBranch) {
      onPhaseChange?.('resolving_conflict', `原会话解冲突（第 ${round} 轮）`);
      const result = await runWorktreeConflictResolution({
        ...shared, workOrder: wo, mainBranch: ship.mainBranch, targetRef: ship.conflictTargetRef,
        verifyCommand: input.verifyCommand, generateCommand: input.generateCommand, runPrompt: resolveConflict,
      });
      return { ...result, note: result.method === 'clean_git_merge' ? '[已同步最新主干并重新检查]' : '[原会话已解决合并冲突并重试部署]' };
    }
    // Transport and lock retries have already run inside shipWorkOrder.
    if (recovery !== 'repair_deploy_gate') return null;
  }
  if (!repairDeployGate) return null;
  const preflight = failure.source === 'preflight';
  const gateInput = preflight ? failure.gate : failure.ship;
  const branchFiles = originalBranchFiles
    ?? (baseMainHead ? await readBranchChangedFiles(new Git(worktreePath, execCmd), baseMainHead, candidate) : null);
  if (branchFiles !== null) {
    const combinedOutput = [gateInput.message, gateInput.outputTail].filter(Boolean).join('\n');
    const unrelated = isUnrelatedGateFailure(combinedOutput, branchFiles);
    if (unrelated.unrelated) {
      const sample = unrelated.failingPaths.slice(0, 5).join(', ');
      logger?.warn('Skipped deploy-gate self-repair for unrelated gate failure', {
        workOrderId: wo.id, branchName, failingPaths: unrelated.failingPaths,
      });
      return {
        ok: false,
        costCny: null,
        reason: `门禁报错仅涉及本工单未修改的文件（${sample}），已跳过自动自修，待主干修复后重试`,
      };
    }
  }
  onPhaseChange?.('running', preflight ? '合入前检查未通过，原会话修复' : `部署门禁拦截，原会话自修（第 ${round} 轮）`);
  const result = await runDeployGateSelfRepair({
    ...shared,
    workOrderId: wo.id,
    shipRes: gateInput,
    allowedInfraFiles: branchFiles ?? undefined,
    runRepair: repairDeployGate,
  });
  return { ...result, note: preflight ? '[原会话已修复合入前检查问题]' : `[部署门禁未通过，已由原会话自动修复 ${round} 轮并重试部署]` };
}

export async function runDeliveryPipeline(
  input: DeliveryPipelineInput, protocol = parseWorkerProtocol(input.modelText),
): Promise<DeliveryPipelineResult> {
  const { wo, store, expectedEpoch, repoRoot, worktreePath, homeDir, acpSessionId } = input;
  let { baseMainHead } = input;
  const owner = () => {
    const current = assertExecutionOwner(store, wo.id, expectedEpoch);
    if (input.isAborted?.()) throw new WorkOrderCancelledError();
    return current;
  };
  // Guard every external operation, including merge/abort commands inside the repair helpers.
  function guarded<A extends unknown[], R>(fn: (...args: A) => R) {
    return (...args: A) => { owner(); return fn(...args); };
  }
  let checkedInput: DeliveryPipelineInput = {
    ...input, execCmd: guarded(input.execCmd),
    reviewHighRisk: input.reviewHighRisk && guarded(input.reviewHighRisk),
    resolveConflict: input.resolveConflict && guarded(input.resolveConflict),
    repairDeployGate: input.repairDeployGate && guarded(input.repairDeployGate),
    consumePendingNotes: input.consumePendingNotes && guarded(input.consumePendingNotes),
  };
  const { execCmd } = checkedInput;
  // A sandbox renders the worktree. It cannot prove a commit while local edits are present.
  const worker = new Git(worktreePath, execCmd);
  const cleanHead = () => worker.cleanHead(input.branchName);
  let costCny = input.costCny;
  const charge = (amount: number | null) => {
    if (amount != null && Number.isFinite(amount) && amount >= 0) costCny = Number(((costCny ?? 0) + amount).toFixed(4));
  };
  const complete = (workOrder: WorkOrderRecord) => workerResult(workOrder, 'completed', costCny);

  let rawSummary = input.rawSummary;
  let candidate: string | null = null;
  let checks: CheckResults = {};
  const repairs: string[] = [];
  const persist = (error: string | null = null, shipFailed = false, review = false) => {
    const { id, title, appId, track } = owner();
    const workerSummary = [
      rawSummary, ...repairs,
      checks.review && formatRiskReviewNote(checks.review),
      shipFailed && error && `[自动交付暂停：${error.split('\n', 1)[0]}]`,
    ].filter(Boolean).join('\n\n');
    return transitionWorkOrder(store, {
      id, appId, title, track, status: error || review ? 'ready_review' : 'verifying',
      worktreePath, acpSessionId, sessionRef: acpSessionId,
      accountSlot: input.activeAccountSlot, workerModel: input.activeModel,
      ...(input.costsPosted ? {} : { runCostCny: costCny }),
      workerSummary, summaryCommitSha: candidate, workerError: error?.slice(0, 1000) ?? null, proof: checks.proof ?? null,
    }, { expectedEpoch, eventKind: shipFailed ? 'ship_failed' : undefined });
  };
  const park = (message: string, shipFailed = false) => complete(persist(message, shipFailed));
  // The branch keeps its commits. The owner decides, then development continues from there.
  const parkUpdate = async (update: DeliveryUpdate) => {
    if (!update.need || priorShip?.merged) return park(update.error!);
    const { inbox, logger } = input;
    return complete(await parkForOwner({
      store, workOrder: persist(), worktreePath, inbox, flushNow: Boolean(inbox), logger,
      workerSummary: [rawSummary, ...repairs, '[需要负责人决定 · 分支上的提交已保留]'].join('\n\n'),
    }, update.need, homeDir));
  };
  owner();
  if (!input.allowAutoShip || !input.canAutoShipNow) return park('自动交付已暂停');
  if (!baseMainHead) return park('缺少基线提交，无法确认变更范围');
  const initial = deliveryResult(protocol);
  if (initial.error) return park(initial.error);
  let { userSummary, reviewRisk } = initial;
  const config = resolveProofConfig(repoRoot, worktreePath);
  const target = parseProofTarget(input.modelText, input.feedbackRoute ?? config.defaultRoute, config.defaultRole, protocol);
  const limit = input.maxShipRecoveryRounds ?? DEFAULT_MAX_SHIP_RECOVERY_ROUNDS;
  const maxRounds = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DEFAULT_MAX_SHIP_RECOVERY_ROUNDS;
  const generate = !input.paired && input.generateCommand?.trim();
  let unsynced: DeliveryFailure | undefined;
  if (generate) {
    input.onPhaseChange?.('shipping', '正在同步主分支并重新生成文件');
    const repo = new Git(repoRoot, execCmd);
    const main = await repo.main(await repo.branch() ?? '');
    const synced = await syncBeforeChecks(worker, input.branchName, main, generate);
    if (synced.base) checkedInput = { ...checkedInput, baseMainHead: baseMainHead = synced.base };
    if (synced.error) {
      const gate = { mainBranch: main, merged: false, deployCommand: generate, message: synced.error, outputTail: null };
      unsynced = { source: 'preflight', message: synced.error, gate };
    }
  }
  candidate = await cleanHead();
  if (!candidate || (input.paired && input.paired.product !== candidate)) return park('工作区有未提交改动或无法读取候选提交');
  let originalBranchFiles = await readBranchChangedFiles(worker, baseMainHead, candidate);
  let previousProof: CheckResults['proof'];
  let previousReview: CheckResults['review'];
  let checking: WorkOrderDelivery | null = null;
  let priorShip: PriorShipReceipt | null = null;
  let noteRounds = 0;
  let disputed: string | null = null;
  let rerun: string | null = null;

  async function consumeNotes(pending: readonly OperatorNote[]): Promise<'continue' | { readonly park: string } | { readonly shipped: WorkOrderRecord }> {
    noteRounds += 1;
    let baseBefore = candidate!;
    if (priorShip?.merged && priorShip.mainBranch) {
      const target = await resolveLatestMainTarget(worker, priorShip.mainBranch);
      if (target && !await worker.contains(target.sha)) {
        const synced = await worker.run('merge', '--no-edit', '-m', `merge(shipbox): sync ${target.ref} into ${input.branchName}`, target.sha);
        if (synced.exitCode) {
          if (await worker.rev('MERGE_HEAD')) await worker.run('merge', '--abort');
          return { park: '上一轮修改已合入主分支，同步最新主干处理新补充时出现冲突，请人工接管。' };
        }
        baseBefore = await cleanHead() ?? baseBefore;
      }
    }
    const prefix = priorShip?.deployed
      ? '上一轮修改已部署上线，请在当前分支追加新提交处理以下补充（禁止重写已推送历史）；若无需改代码请说明并按 deliver 返回。'
      : priorShip?.merged
        ? '上一轮修改已合入主分支，请在当前分支追加新提交处理以下补充（禁止重写已推送历史）；若无需改代码请说明并按 deliver 返回。'
        : '尚未合入发布，请核对以下新补充；如需改代码请在当前分支提交并验证，若当前提交已满足要求请直接按原格式返回 deliver。';
    const res = await checkedInput.consumePendingNotes!({ ...repairTimeouts, promptText: `${prefix}\n\n${formatLiveNotes(pending)}` });
    owner();
    charge(res.costCny);
    for (const note of pending) store.operatorNotes.markDelivered(note.id, 'live');
    const nextHead = await cleanHead();
    if (!nextHead) return { park: '处理新补充后工作区有未提交改动或无法核对提交' };
    const { protocol: parsed, question, defer, noCode } = readWorkerDirectives(res.text);
    const sameCommit = nextHead === baseBefore;
    if (sameCommit && priorShip?.merged) {
      if (baseBefore !== candidate) await worker.run('reset', '--keep', candidate!);
      const allowed = !question && !defer && (parsed.kind === 'absent'
        || (parsed.kind === 'valid' && (parsed.result.action === 'deliver' || parsed.result.action === 'no_code')));
      if (!allowed) {
        const reason = question ? `提出业务追问：${question.body}`
          : defer ? `建议转入需求池：${defer.brief.slice(0, 120)}`
          : parsed.kind === 'invalid' ? parsed.reason
          : parsed.kind === 'valid' ? `已合入交付后收到 ${parsed.result.action}，请人工核对` : '未确认后续动作';
        return { park: `上一轮修改已${priorShip.deployed ? '部署上线' : '合入主分支'}，新补充待人工确认：${reason}` };
      }
      if (res.text) {
        userSummary = parsed.kind === 'valid' ? parsed.result.userSummary : noCode ?? legacyWorkerResult(res.text).summary;
        rawSummary = formatWorkerSummary(res.text, parsed);
      }
      repairs.push('[原会话已核对交付期间的新补充，无需额外代码提交]');
      if (store.operatorNotes.pending(wo.id).length) {
        return noteRounds < MAX_NOTE_CONTINUATION_ROUNDS
          ? 'continue'
          : { park: `上一轮修改已${priorShip.deployed ? '部署上线' : '合入主分支'}，仍有未处理的新补充，请核对后继续。` };
      }
      const verified = persist();
      const unlock = await acquireCrossProcessRepoShipLock(repoRoot, homeDir, true, owner);
      if (!unlock) return { park: '上一轮修改已合入，但获取仓库发布锁超时，请稍后核对结单。' };
      try {
        const closed = await finishShipment({
          workOrder: verified, repoRoot, store, homeDir, shipCommand: input.shipCommand,
          inbox: input.inbox, execCmd: input.execCmd, logger: input.logger,
          replyPrimaryThread: input.replyOnShip, resolutionNote: userSummary,
        }, new Git(repoRoot, input.execCmd), homeDir, priorShip.head, priorShip.isolated, priorShip.deployed, priorShip.branchSha, owner, true);
        return { shipped: closed.workOrder };
      } catch (err) {
        if (err instanceof ShipFailure && err.code === 'work_order_active') {
          return noteRounds < MAX_NOTE_CONTINUATION_ROUNDS
            ? 'continue'
            : { park: err.message };
        }
        throw err;
      } finally {
        unlock();
      }
    }
    const update = validateRepairText(res.text);
    if (update.error) return { park: update.error };
    if (res.text && update.userSummary) {
      userSummary = update.userSummary;
      reviewRisk = update.reviewRisk ?? reviewRisk;
      rawSummary = formatWorkerSummary(res.text, update.parsed);
    }
    if (!sameCommit) {
      const hadPriorMerged = Boolean(priorShip?.merged);
      candidate = nextHead;
      if (!hadPriorMerged && baseMainHead) originalBranchFiles = await readBranchChangedFiles(worker, baseMainHead, candidate);
      checks = {};
      previousReview = undefined;
      priorShip = null;
      repairs.push('[原会话已处理交付期间的新补充]');
    }
    return 'continue';
  }

  try {
    for (let round = 0; ; round++) {
      const earlyNotes = store.operatorNotes.pending(wo.id);
      if (earlyNotes.length && checkedInput.consumePendingNotes) {
        if (noteRounds >= MAX_NOTE_CONTINUATION_ROUNDS) {
          return park(priorShip?.deployed
            ? '本次修改已部署上线，交付期间持续收到新补充，请核对后继续。'
            : '交付期间持续收到新补充，请核对后继续。');
        }
        const outcome = await consumeNotes(earlyNotes);
        if (outcome !== 'continue') return 'shipped' in outcome ? complete(outcome.shipped) : park(outcome.park);
        round--;
        continue;
      }
      checks = {};
      const plan = await planChecks(checkedInput, config, target, candidate, reviewRisk);
      checking = startDelivery(store, persist(), candidate, baseMainHead, plan.requiredChecks);
      checks = unsynced ? { failure: unsynced } : await checkCandidate(checkedInput, checking, plan, previousProof, previousReview, charge);
      unsynced = undefined;
      if (await cleanHead() !== candidate) {
        checks = { failure: { source: 'check', message: '检查期间工作区或候选提交已变更，暂停自动交付' } };
      }
      if (checks.proof) previousProof = checks.proof;
      if (checks.review?.outcome === 'passed') previousReview = checks.review;
      let failure = checks.failure;
      const midNotes = !failure ? store.operatorNotes.pending(wo.id) : [];
      if (midNotes.length && checkedInput.consumePendingNotes && noteRounds < MAX_NOTE_CONTINUATION_ROUNDS) {
        store.deliveries.save({
          ...checking, status: 'cancelled', error: '交付前收到新补充，原会话继续处理。',
          proofCommitSha: checks.proof?.commitSha ?? null, proofOutcome: checks.proof?.outcome ?? null,
          endedAt: new Date().toISOString(),
        });
        checking = null;
        const outcome = await consumeNotes(midNotes);
        if (outcome !== 'continue') return 'shipped' in outcome ? complete(outcome.shipped) : park(outcome.park);
        round--;
        continue;
      }
      const delivery: WorkOrderDelivery = {
        ...checking, proofCommitSha: checks.proof?.commitSha ?? null, proofOutcome: checks.proof?.outcome ?? null,
        ...(failure ? { status: 'blocked', error: failure.message, endedAt: new Date().toISOString() } : {}),
      };
      const verified = store.atomic(() => {
        const saved = persist();
        store.deliveries.save(delivery);
        return saved;
      });
      checking = failure ? null : delivery;
      if (!failure) {
        const scope = deliveryScope(store, wo.id);
        if (scope !== 'ship') {
          const check = () => {
            owner();
            if (deliveryScope(store, wo.id) !== scope || store.operatorNotes.pending(wo.id).length) {
              throw new Error('交付要求已变更，暂停预览。');
            }
          };
          let receipt: string | null = null;
          let error: string | null = null;
          try {
            check();
            if (scope === 'preview' && !input.paired) {
              input.onPhaseChange?.('shipping', '正在发布预览分支');
              const preview = await publishBranchPreview({ repoRoot, branchName: input.branchName, candidateSha: candidate, execCmd, assertOwner: check });
              receipt = JSON.stringify({ format: 'shipbox-preview-v1', ...preview });
              repairs.push(`预览分支 ${preview.branch} · ${preview.url ?? preview.sha}`);
            } else repairs.push('改动已保留在本机，等待负责人确认。');
          } catch (e) {
            owner();
            error = e instanceof Error ? e.message : String(e);
          }
          return store.atomic(() => {
            owner();
            store.deliveries.save({ ...delivery, status: error ? 'blocked' : 'succeeded', receipt, error, endedAt: new Date().toISOString() });
            return complete(persist(error, false, true));
          });
        }
        input.onPhaseChange?.('shipping', '正在合入主分支并部署');
        owner();
        checking = null; // shipWorkOrder now owns the attempt and its final receipt.
        const ship = await shipWorkOrder({
          workOrder: verified, delivery, waitForLock: true,
          store, homeDir, repoRoot, execCmd: input.execCmd, logger: input.logger, inbox: input.inbox,
          shipCommand: input.shipCommand, afterMergeCommand: input.afterMergeCommand, deploymentCheckCommand: input.deploymentCheckCommand, isAborted: input.isAborted, replyPrimaryThread: input.replyOnShip,
          resolutionNote: userSummary,
          ...(input.paired ? { paired: input.paired, verifyCommand: input.verifyCommand } : {}),
        });
        if (ship.ok) return complete(ship.workOrder);
        owner();
        if (ship.code === 'work_order_active') {
          if (input.paired) return park(ship.message);
          if (ship.merged || ship.deployed) {
            priorShip = {
              head: ship.shippedHead!, isolated: Boolean(ship.shippedIsolated),
              branchSha: ship.shippedBranchSha ?? candidate,
              merged: ship.merged, deployed: ship.deployed, mainBranch: ship.mainBranch,
            };
          }
          const pending = store.operatorNotes.pending(wo.id);
          if (pending.length && checkedInput.consumePendingNotes && noteRounds < MAX_NOTE_CONTINUATION_ROUNDS) {
            const outcome = await consumeNotes(pending);
            if (outcome !== 'continue') return 'shipped' in outcome ? complete(outcome.shipped) : park(outcome.park);
            round--;
            continue;
          }
          return park(ship.message);
        }
        failure = { source: 'ship', ship, message: ship.message };
      }
      const shipFailure = failure.source === 'ship' ? failure.ship : null;
      const detail = shipFailure?.code === 'deploy_failed' ? shipFailure.outputTail?.slice(-300) : null;
      const stop = (suffix = '') => park([failure.message + suffix, detail].filter(Boolean).join('\n'), !!shipFailure);
      if (round >= maxRounds) return stop(round ? `（已自动重试 ${round} 轮仍未收敛${input.autoRecover ? '' : '，需人工接管'}）` : '');
      const result = await repair(checkedInput, failure, round + 1, candidate, originalBranchFiles);
      owner();
      if (!result) return stop();
      charge(result.costCny);
      const next = await cleanHead();
      if (next !== candidate) checks = {};
      if (failure.source === 'review' && next === candidate && result.text) {
        // No new commit: the worker either needs a decision or disputes the finding. Each commit gets one second opinion.
        const answer = validateRepairText(result.text);
        if (answer.need) return await parkUpdate(answer);
        if (!answer.error && answer.reviewRisk && disputed !== candidate) {
          disputed = candidate;
          reviewRisk = answer.reviewRisk;
          repairs.push('[开发对复审意见提出依据，已重新复审]');
          continue;
        }
      }
      // The worker read the failure and found nothing to change. An unstable check gets one more run on the same commit.
      if (failure.source !== 'review' && shipFailure?.code !== 'merge_conflict' && next === candidate && rerun !== candidate
        && result.text !== undefined && !validateRepairText(result.text).error) {
        rerun = candidate;
        repairs.push('[开发核对后确认无需改代码，已重新运行检查]');
        continue;
      }
      if (!result.ok) {
        const suffix = !next ? '；工作区仍有未提交改动' : '';
        return stop(`（${result.reason ?? '自修未通过'}${suffix}）`);
      }
      if (!next) return stop('（自修后工作区有未提交改动或无法核对提交）');

      const text = result.text ?? '';
      if (next === candidate) return stop('（未产生新的修复提交）');
      if (text) {
        const update = validateRepairText(text);
        if (update.error) return await parkUpdate(update);
        if (update.userSummary) {
          userSummary = update.userSummary;
          reviewRisk = update.reviewRisk ?? reviewRisk;
          rawSummary = formatWorkerSummary(text, update.parsed);
        }
      }
      candidate = next;
      if (result.note) repairs.push(result.note);
    }
  } catch (error) {
    if (checking) {
      const attempt = checking;
      store.atomic(() => {
        const current = store.getWorkOrder(wo.id);
        if (current?.executionEpoch !== expectedEpoch || current.activeRunId !== attempt.runId) return;
        store.deliveries.save({
          ...attempt, status: isDeliveryInterrupted(error) ? 'cancelled' : 'failed',
          endedAt: new Date().toISOString(), error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    throw error;
  }
}
