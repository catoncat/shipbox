import type { AcpContentBlock } from './acp-client';
import { workerAccountPicker } from './acp-worker-accounts';
import { WorkerSession, type WorkerRun } from './acp-worker-session';
import { classifyModelFamily, QuotaExhaustedError, sumCostCny, type ResolvedExecution } from './execution';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { DEFAULT_WORKER_IDLE_TIMEOUT_MS, DEFAULT_WORKER_TIMEOUT_MS } from './policy';
import { DEFAULT_HIGH_RISK_REVIEW_MODEL, type RiskReviewPromptInvocation } from './risk-review';
import { formatLiveNotes } from './operator-notes';
import { discoverInstalledSkills } from './skills';
import type { DaemonLogger } from './types';
import { assertExecutionOwner, ExecutionOwnershipError, transitionWorkOrder, updateWorkOrderMetadata } from './work-order-transitions';
import { prepareWorkerPromptContext } from './worker-prompt';
import { finalizeWorkerRun, persistWorkerFailure } from './worker-result';
import {
  workerResult, WorkOrderCancelledError, WorkOrderHandedOffError, type AcpWorkerRunResult,
} from './worker-runtime';
import { ensureWorktree, readGitHead, resolveWorktreePath, sanitizeWorktreeBranch } from './worktree';

function deliveryTurns(session: WorkerSession) {
  const { opts, progress } = session.ctx;
  const highRiskReviewModel = opts.highRiskReviewModel ?? DEFAULT_HIGH_RISK_REVIEW_MODEL;
  const repair = (input: { promptText: string; timeoutMs: number; idleTimeoutMs: number; conflictFiles?: readonly string[] }) => {
    const conflicts = input.conflictFiles;
    progress.update({
      phase: conflicts ? 'resolving_conflict' : 'running', accountSlot: session.account.slot, model: session.model,
      lastActivity: conflicts ? '原会话解冲突（' + conflicts.length + ' 个文件）' : '原会话门禁自修',
    });
    return session.prompt({ ...input, phase: 'repair', blocks: [{ type: 'text', text: input.promptText }] });
  };
  const reviewOnce = async (input: RiskReviewPromptInvocation, account: ResolvedExecution) => {
    const reviewer = new WorkerSession({ ...session.ctx, worktreePath: input.worktreePath }, account);
    try {
      progress.update({
        phase: 'running', accountSlot: account.slot, model: reviewer.model,
        lastActivity: '高风险改动发布前语义审查',
      });
      return await reviewer.prompt({
        ...input, phase: 'review', blocks: [{ type: 'text', text: input.promptText }],
      });
    } finally {
      await reviewer.close();
    }
  };
  const review = async (input: RiskReviewPromptInvocation) => {
    const model = input.model || highRiskReviewModel;
    const fallbackModel = model !== session.model && classifyModelFamily(session.model) === 'gemini'
      ? session.model
      : undefined;
    const pickReviewAccount = workerAccountPicker(session.ctx, { purpose: 'review', model, fallbackModel });
    let account = await pickReviewAccount();
    while (true) {
      try {
        return await reviewOnce(input, account);
      } catch (err) {
        // Quota or account errors may strike after selection. Never replay the developer turn or a completed review.
        session.ctx.check();
        account = await pickReviewAccount({ account, error: err });
        opts.logger.warn('Retrying high-risk review on another account or model', {
          workOrderId: session.ctx.wo.id,
          slot: account.slot,
          model: account.model,
          error: String(err),
        });
      }
    }
  };
  const consumeNotes = (input: { promptText: string; timeoutMs: number; idleTimeoutMs: number }) => {
    progress.update({
      phase: 'running', accountSlot: session.account.slot, model: session.model,
      lastActivity: '原会话处理新补充要求',
    });
    return session.prompt({ ...input, phase: 'repair', blocks: [{ type: 'text', text: input.promptText }] });
  };
  const canConsumeNotes = session.canResume && (opts.runner === 'agy-acp' || opts.runner === 'claude' || opts.runner === 'pi');
  return {
    ...(session.canResume ? { repairDeployGate: repair, resolveConflict: repair } : {}),
    ...(canConsumeNotes ? { consumePendingNotes: consumeNotes } : {}),
    ...(opts.highRiskReview !== false ? { reviewHighRisk: review, highRiskReviewModel } : {}),
  };
}

export async function runAcpWorker(run: WorkerRun): Promise<AcpWorkerRunResult> {
  const { wo, opts, progress, signal } = run;
  const { id, appId, executionEpoch: expectedEpoch } = wo;
  const { repoRoot, homeDir, runner, store, logger, onIncident, inbox = null } = opts;
  const execCmd = opts.execCmd ?? defaultExecCmd;
  const allowAutoShip = opts.allowAutoShip ?? false;
  const costsPosted = runner === 'agy-acp' || runner === 'pi';
  const check = () => {
    signal.throwIfAborted();
    return assertExecutionOwner(store, id, expectedEpoch);
  };
  const guardedExec: ExecCmdFn = (...args) => { check(); return execCmd(...args); };
  let worktreePath: string | null = null;
  let session: WorkerSession | undefined;
  let releaseSlot: (() => void) | undefined;
  let runCostCny: number | null = null;
  const recordCost = (amount: number | null) => {
    if (amount === null) return;
    runCostCny = sumCostCny(runCostCny, amount);
    if (costsPosted) return;
    const { title, track, status } = check();
    transitionWorkOrder(store, { id, appId, title, track, status, runCostCny }, { expectedEpoch });
  };
  try {
    releaseSlot = await run.acquireSlot?.();
    check();
    progress.update({ phase: 'worktree', lastActivity: '正在准备工作区 worktree' });
    worktreePath = resolveWorktreePath(homeDir, appId, id);
    const branchName = sanitizeWorktreeBranch(id);
    const ensured = await ensureWorktree(repoRoot, worktreePath, branchName, guardedExec, logger, { bootstrapCommand: opts.bootstrapCommand });
    const baseMainHead = ensured.baseHead ?? await readGitHead(repoRoot, guardedExec);
    const { title, track } = check();
    const started = transitionWorkOrder(store, {
      id, appId, title, track, status: 'in_progress', worktreePath, workerError: null,
    }, { expectedEpoch });
    const { primaryThreadId, promptBlocks, feedbackRoute, noteIds } = await prepareWorkerPromptContext({
      wo: started, worktreePath, repoRoot, branchName, allowAutoShip,
      operatorPrompt: opts.operatorPrompt, homeDir, catalog: opts.skillsCatalog ?? discoverInstalledSkills(homeDir), store, inbox, logger,
    });
    const blocks: readonly AcpContentBlock[] = runner === 'amp-orb'
      ? [...promptBlocks, { type: 'text', text: buildAmpOrbDeliveryNote(branchName, baseMainHead) }]
      : promptBlocks;
    const timeouts = {
      timeoutMs: opts.promptTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS,
      idleTimeoutMs: opts.idleTimeoutMs ?? DEFAULT_WORKER_IDLE_TIMEOUT_MS,
    };
    const ctx = { ...run, worktreePath, check, execCmd, recordCost };
    const pickAccount = workerAccountPicker(ctx);
    progress.update({ phase: 'resolving_account', lastActivity: '正在选择执行账号' });
    let account = await pickAccount();
    let modelText: string;
    let attemptBlocks = blocks;
    while (true) {
      session = new WorkerSession(ctx, account);
      const worker = { accountSlot: account.slot, workerModel: session.model };
      updateWorkOrderMetadata(store, id, worker, expectedEpoch);
      progress.update({
        phase: runner === 'agy-acp' ? 'starting_acp' : 'running', accountSlot: account.slot, model: session.model,
        lastActivity: runner === 'agy-acp' ? '正在启动 ACP 会话' : '正在运行 ' + runner,
      });
      try {
        const result = await session.prompt({
          ...timeouts, blocks: attemptBlocks, phase: 'worker', lastNoteId: noteIds.at(-1),
        });
        modelText = result.text;
        break;
      } catch (error) {
        check();
        await session.close();
        session = undefined;
        account = await pickAccount({ account, error });
        attemptBlocks = [{ type: 'text', text: [
          'Continuation after a provider interruption in the SAME worktree. Inspect git status, git diff (including staged edits),',
          'commits since ' + (baseMainHead ?? 'the original base') + ' and running checks first. Preserve prior progress.',
          'Resume only the outstanding work below. Never discard changes or replay completed operations.',
        ].join(' ') }, ...blocks];
        logger.warn('Retrying ACP worker on another account or model', { workOrderId: id, ...worker, error: String(error) });
      }
    }
    check();
    // A failed launch must leave the original notes available for the next worker.
    for (const noteId of noteIds) store.operatorNotes.markDelivered(noteId, 'next_round');
    const pending = store.operatorNotes.pending(id);
    if (pending.length && session.sid && session.canResume && (runner === 'agy-acp' || runner === 'claude' || runner === 'pi')) {
      progress.update({ lastActivity: '正在核对新增的反馈或要求' });
      const followup = await session.prompt({
        ...timeouts, blocks: [{ type: 'text', text: formatLiveNotes(pending) }], phase: 'repair',
      });
      check();
      for (const note of pending) store.operatorNotes.markDelivered(note.id, 'live');
      modelText = followup.text;
    }
    if (runner === 'amp-orb') await pullAmpOrbBranch(worktreePath, branchName, guardedExec, logger);
    releaseSlot?.();
    releaseSlot = undefined;
    return await finalizeWorkerRun({
      wo: check(), repoRoot, homeDir, worktreePath, branchName, baseMainHead, costsPosted,
      acpSessionId: session.sid, activeAccountSlot: session.account.slot, activeModel: session.model, modelText, costCny: runCostCny,
      allowAutoShip, autoReplyNeedsInfo: opts.autoReplyNeedsInfo ?? false, replyOnShip: opts.replyOnShip,
      shipCommand: opts.shipCommand, deploymentCheckCommand: opts.deploymentCheckCommand, verifyCommand: opts.verifyCommand, canAutoShipNow: !signal.aborted,
      primaryThreadId, store, inbox, execCmd, logger, feedbackRoute, isAborted: () => signal.aborted,
      ...deliveryTurns(session),
      onPhaseChange: (phase, lastActivity) => progress.update({ phase, lastActivity }),
    });
  } catch (error) {
    const cause = signal.reason ?? error;
    if (cause instanceof WorkOrderHandedOffError || cause instanceof ExecutionOwnershipError) {
      return workerResult(store.getWorkOrder(id) ?? wo);
    }
    const wasCancelled = cause instanceof WorkOrderCancelledError;
    const errorMsg = cause instanceof Error ? cause.message : String(cause);
    logger[wasCancelled ? 'warn' : 'error']('ACP worker stopped', { appId, workOrderId: id, error: errorMsg });
    return await persistWorkerFailure({
      wo, wasCancelled, errorMsg, worktreePath, store, execCmd, repoRoot, logger, runCostCny: costsPosted ? undefined : runCostCny,
      onIncident: signal.aborted || error instanceof QuotaExhaustedError ? undefined : onIncident,
    });
  } finally {
    releaseSlot?.();
    if (session) await session.close();
  }
}

function buildAmpOrbDeliveryNote(branchName: string, baseMainHead: string | null): string {
  return [
    'AMP ORB DELIVERY (overrides the worktree paths above): You run in an Amp orb, not on the Mac, so the local worktree path above does not exist here. Work in your own checkout of this repository:',
    `1. \`git fetch origin && git checkout -B ${branchName} ${baseMainHead ?? 'origin/main'}\` (use origin/main if that commit is not on origin).`,
    `2. Implement, verify, and commit on ${branchName} as described above, then push it: \`git push -f origin HEAD:refs/heads/${branchName}\`.`,
    '3. Do not push main, run `bun run sync`, or deploy. The Shipbox daemon fetches this branch, merges it into main, deploys it, and replies to the feedback.',
    '4. The Shipbox MCP tools are not available here; use the `shipbox` CLI for the same data: `shipbox feedback get <threadId>` instead of feedback_get (downloads screenshots and attachments), `shipbox feedback list --q <text>` for related reports, and `shipbox requirements digest` for the requirement pool.',
  ].join('\n');
}

/** Brings the orb's pushed branch into the local worktree so the normal verify/ship path takes over. */
async function pullAmpOrbBranch(worktreePath: string, branchName: string, execCmd: ExecCmdFn, logger?: DaemonLogger): Promise<void> {
  const fetched = await execCmd('git', ['fetch', 'origin', `+refs/heads/${branchName}`], { cwd: worktreePath });
  if (fetched.exitCode !== 0) {
    logger?.info('Amp orb pushed no branch; treating the run as having no commits', { branchName });
    return;
  }
  const reset = await execCmd('git', ['reset', '--hard', 'FETCH_HEAD'], { cwd: worktreePath });
  if (reset.exitCode !== 0) throw new Error(`Failed to check out the Amp orb branch ${branchName}: ${reset.stderr.trim()}`);
  await execCmd('git', ['push', 'origin', '--delete', branchName], { cwd: worktreePath });
}
