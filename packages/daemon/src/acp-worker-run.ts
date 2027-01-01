import type { AcpContentBlock } from './acp-client';
import { workerAccountPicker, type WorkerOptions } from './acp-worker-accounts';
import { WorkerSession, type WorkerRun } from './acp-worker-session';
import { classifyModelFamily, QuotaExhaustedError, sumCostCny, type ResolvedExecution } from './execution';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { blocksNextRun, InstallFailedError } from './install-failure';
import { DEFAULT_DISPATCH_POLICY, DEFAULT_WORKER_IDLE_TIMEOUT_MS, DEFAULT_WORKER_TIMEOUT_MS } from './policy';
import { prepareRecovery } from './recovery-rebuild';
import type { RiskReviewPromptInvocation } from './risk-review';
import { CONTINUING_RUNNERS } from './runner-models';
import { formatLiveNotes } from './operator-notes';
import { discoverInstalledSkills } from './skills';
import type { DaemonLogger, WorkOrderRecord } from './types';
import { assertExecutionOwner, ExecutionOwnershipError, transitionWorkOrder } from './work-order-transitions';
import { createSidecarSpec, getLiveSidecarWorker, isSidecarPublishing, signalSidecarWorker, spawnDetachedWorkerSidecar, type DetachedWorkerConfig } from './worker-sidecar';
import { localBinding } from './customer-binding';
import { prepareOrderCustomer } from './order-customer';
import { prepareWorkerPromptContext } from './worker-prompt';
import { OWNER_QUESTION_CHECK, parseWorkerProtocol, stopsForOwner } from './worker-protocol';
import { finalizeWorkerRun, persistWorkerFailure } from './worker-result';
import {
  workerResult, WorkOrderCancelledError, WorkOrderHandedOffError, type AcpWorkerRunResult,
} from './worker-runtime';
import { deliveryScope } from './delivery-scope';
import { canTransferToOrb, ensureWorktree, ORB_LOCAL_WORK, readGitHead, resolveWorktreePath, sanitizeWorktreeBranch } from './worktree';

const FRESH_REPAIR_TURN_THRESHOLD = 25;

async function buildFreshRepairContext(
  wo: WorkOrderRecord, worktreePath: string, execCmd: ExecCmdFn, hasConflicts: boolean,
): Promise<string> {
  const gitOut = async (args: readonly string[]) => {
    const res = await execCmd('git', args, { cwd: worktreePath, timeoutMs: 10_000 }).catch(() => null);
    return res && res.exitCode === 0 ? res.stdout.trim() : '';
  };
  const [oursLog, theirsLog, stat] = await Promise.all([
    gitOut(hasConflicts ? ['log', '-n', '8', '--oneline', '--no-merges', 'MERGE_HEAD..HEAD'] : ['log', '-n', '8', '--oneline', '--no-merges']),
    hasConflicts ? gitOut(['log', '-n', '6', '--oneline', 'HEAD..MERGE_HEAD']) : Promise.resolve(''),
    gitOut(hasConflicts ? ['diff', '--stat', 'MERGE_HEAD...HEAD'] : ['show', '--stat', '--oneline', 'HEAD']),
  ]);
  const brief = (wo.triageSummary || wo.triageReason || '').trim().slice(0, 400);
  const summary = (wo.workerSummary || '').trim().slice(0, 400);
  return [
    `[独立修复会话上下文] ${wo.appId}/${wo.id} ${wo.title}`,
    wo.acceptance && `验收条件：${wo.acceptance}`,
    brief && `需求背景：${brief}`,
    summary && `原开发摘要：${summary}`,
    oursLog && `本分支提交（ours）：\n${oursLog}`,
    theirsLog && `目标主干合入提交（theirs）：\n${theirsLog}`,
    stat && `本分支改动范围：\n${stat.slice(0, 1200)}`,
  ].filter(Boolean).join('\n');
}

function deliveryTurns(session: WorkerSession) {
  const { opts, progress, wo, worktreePath, execCmd } = session.ctx;
  const highRiskReviewModel = opts.highRiskReviewModel ?? DEFAULT_DISPATCH_POLICY.highRiskReviewModel;
  const repair = async (input: { promptText: string; timeoutMs: number; idleTimeoutMs: number; conflictFiles?: readonly string[]; preserveSession?: boolean }) => {
    const conflicts = input.conflictFiles;
    const priorTurns = opts.store.promptLedger.runTurns(wo.id, wo.activeRunId);
    const fresh = !input.preserveSession && priorTurns >= FRESH_REPAIR_TURN_THRESHOLD;
    progress.update({
      phase: conflicts ? 'resolving_conflict' : 'running', accountSlot: session.account.slot, model: session.model,
      lastActivity: conflicts
        ? `${fresh ? '独立会话' : '原会话'}解冲突（${conflicts.length} 个文件）`
        : `${fresh ? '独立会话' : '原会话'}门禁自修`,
    });
    const promptText = fresh
      ? `${await buildFreshRepairContext(session.ctx.check(), worktreePath, execCmd, Boolean(conflicts?.length))}\n\n${input.promptText}`
      : input.promptText;
    return session.prompt({ ...input, phase: 'repair', fresh, blocks: [{ type: 'text', text: promptText }] });
  };
  const reviewCtx = opts.reviewRunner && opts.reviewRunner !== opts.runner
    ? { ...session.ctx, opts: { ...opts, runner: opts.reviewRunner, workerModel: highRiskReviewModel } }
    : session.ctx;
  const reviewOnce = async (input: RiskReviewPromptInvocation, account: ResolvedExecution) => {
    const reviewer = new WorkerSession({ ...reviewCtx, worktreePath: input.worktreePath }, account);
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
    const fallbackModel = reviewCtx === session.ctx && model !== session.model && classifyModelFamily(session.model) === 'gemini'
      ? session.model
      : undefined;
    const pickReviewAccount = workerAccountPicker(reviewCtx, { purpose: 'review', model, fallbackModel });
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
  const canConsumeNotes = session.canResume && CONTINUING_RUNNERS.has(opts.runner);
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
  const costsPosted = runner !== 'claude' && runner !== 'command';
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
    const { bound, autoShip } = localBinding(homeDir, appId, repoRoot);
    if (runner === 'amp-orb' && deliveryScope(store, id) !== 'ship') throw new Error('预览工单需要本机执行器，远程执行器会在检查前推送分支。');
    if (bound && runner === 'amp-orb') throw new Error('分户工单需要本机客户工作树，请改用本地执行器，如 codex 或 agy-acp。');
    const allowAutoShip = Boolean(opts.allowAutoShip) && (!bound || autoShip);
    worktreePath = resolveWorktreePath(homeDir, appId, id);
    const branchName = sanitizeWorktreeBranch(id);
    const prepare = () => ensureWorktree(repoRoot, worktreePath!, branchName, guardedExec, logger, { bootstrapCommand: opts.bootstrapCommand });
    let ensured = await prepare();
    // A fresh product branch beside a retained customer branch is not the reviewed pair.
    const recoveryNote = bound ? null : await prepareRecovery(store, wo, { repoRoot, worktreePath, branchName, workOrderId: id, execCmd: guardedExec });
    if (recoveryNote) ensured = await prepare();
    const { installError } = ensured;
    if (installError && blocksNextRun(installError, store.runs.list(id).at(-2)?.error)) throw new InstallFailedError(installError);
    if (bound) await prepareOrderCustomer(homeDir, appId, id, repoRoot, guardedExec);
    const operatorPrompt = [recoveryNote, opts.operatorPrompt].filter(Boolean).join('\n\n') || undefined;
    const baseMainHead = ensured.baseHead ?? await readGitHead(repoRoot, guardedExec);
    if (runner === 'amp-orb' && !await canTransferToOrb(worktreePath, branchName, guardedExec, baseMainHead)) {
      throw new Error(ORB_LOCAL_WORK);
    }
    const { title, track } = check();
    const started = transitionWorkOrder(store, {
      id, appId, title, track, status: 'in_progress', worktreePath, workerError: null,
    }, { expectedEpoch });
    const preparePrompt = (retry = false) => prepareWorkerPromptContext({
      retry,
      resumeWorkerSession: opts.resumeWorkerSession,
      wo: started, worktreePath: worktreePath!, repoRoot, branchName, allowAutoShip, verifyCommand: opts.verifyCommand, language: opts.language,
      operatorPrompt, homeDir, catalog: opts.skillsCatalog ?? discoverInstalledSkills(homeDir), store, inbox, logger,
    });
    const initial = await preparePrompt();
    const { primaryThreadId, promptBlocks, feedbackRoute, customerWorkspace } = initial;
    let { handback, noteIds } = initial;
    const blocks: readonly AcpContentBlock[] = runner === 'amp-orb'
      ? [...promptBlocks, { type: 'text', text: buildAmpOrbDeliveryNote(branchName, baseMainHead) }]
      : promptBlocks;
    const timeouts = {
      timeoutMs: opts.promptTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS,
      idleTimeoutMs: opts.idleTimeoutMs ?? DEFAULT_WORKER_IDLE_TIMEOUT_MS,
    };
    const ctx = { ...run, worktreePath, customerWorkspace, check, execCmd, recordCost };
    const pickAccount = workerAccountPicker(ctx);
    progress.update({ phase: 'resolving_account', lastActivity: '正在选择执行账号' });
    let account = await pickAccount();
    let modelText: string;
    let attemptBlocks = blocks;
    while (true) {
      session ??= new WorkerSession(ctx, account);
      const worker = { accountSlot: account.slot, workerModel: session.model };
      // A takeover may interrupt session/new. Never expose the previous session under the new account.
      const { title, track, status } = check();
      transitionWorkOrder(store, {
        id, appId, title, track, status, ...worker, acpSessionId: null, sessionRef: null,
      }, { expectedEpoch });
      progress.update({
        phase: session.usesAcp ? 'starting_acp' : 'running', accountSlot: account.slot, model: session.model,
        lastActivity: session.usesAcp ? '正在启动 ACP 会话' : '正在运行 ' + runner,
      });
      try {
        const result = await session.prompt({
          ...timeouts, blocks: attemptBlocks, phase: 'worker', noteIds, handback,
        });
        modelText = result.text;
        break;
      } catch (error) {
        check();
        await session.close();
        session = undefined;
        account = await pickAccount({ account, error });
        session = new WorkerSession(ctx, account);
        // A live correction may have been acknowledged after the first prompt was built.
        // Prepare the replacement account's input from the order, including delivered notes.
        const replacement = await preparePrompt(true);
        if (replacement.customerWorkspace !== customerWorkspace) throw new Error('重试时客户工作区已变化。');
        ({ handback, noteIds } = replacement);
        attemptBlocks = [{ type: 'text', text: [
          'Continuation after a provider interruption in the SAME worktree. Inspect git status, git diff (including staged edits),',
          'commits since ' + (baseMainHead ?? 'the original base') + ' and running checks first. Preserve prior progress.',
          'Resume only the outstanding work below. Never discard changes or replay completed operations.',
        ].join(' ') }, ...replacement.promptBlocks];
        logger.warn('Retrying ACP worker on another account or model', { workOrderId: id, ...worker, error: String(error) });
      }
    }
    check();
    // A failed launch must leave the original notes available for the next worker.
    for (const noteId of noteIds) store.operatorNotes.markDelivered(noteId, 'next_round');
    const pending = store.operatorNotes.pending(id);
    const canContinue = Boolean(session.sid && session.canResume && CONTINUING_RUNNERS.has(runner));
    if (pending.length && canContinue) {
      progress.update({ lastActivity: '正在核对新增的反馈或要求' });
      const followup = await session.prompt({
        ...timeouts, blocks: [{ type: 'text', text: formatLiveNotes(pending) }], phase: 'repair',
      });
      check();
      for (const note of pending) store.operatorNotes.markDelivered(note.id, 'next_round');
      session.confirmNotes(pending.at(-1)!.id);
      modelText = followup.text;
    }
    /** The first result stands when the worker replies `KEEP` or gives no valid replacement block. */
    const reconsider = async (activity: string, text: string) => {
      progress.update({ lastActivity: activity });
      try {
        const { text: revised } = await session!.prompt({ ...timeouts, blocks: [{ type: 'text', text }], phase: 'repair' });
        check();
        if (parseWorkerProtocol(revised).kind === 'valid') modelText = revised;
      } catch (err) {
        logger.warn('The worker did not revise its result', { workOrderId: id, activity, error: String(err) });
      }
    };
    const protocolCheck = parseWorkerProtocol(modelText);
    if (protocolCheck.kind === 'invalid' && canContinue) {
      await reconsider('正在修正结果格式', `Your final \`\`\`shipbox-worker JSON block failed validation (${protocolCheck.reason}). Do not redo your work; reply with only a valid \`\`\`shipbox-worker JSON block that fixes this error.`);
    }
    const runTrigger = wo.activeRunId ? store.runs.get(wo.activeRunId)?.trigger : undefined;
    // A fresh session also sees the owner's earlier decisions and private discussions.
    const hasOwnerInstructions = (runTrigger !== 'check' && !wo.parentId && Boolean(opts.operatorPrompt?.trim()))
      || store.operatorNotes.list(id).some(n => n.origin !== 'merge')
      || store.discussions.recent(id, 1).length > 0;
    // A requested report or stop is already an owner decision. A second autonomous
    // prompt here can turn a review-only handback into extra edits and a commit.
    if (!hasOwnerInstructions && stopsForOwner(modelText) && canContinue) await reconsider('正在核对是否需要负责人决定', OWNER_QUESTION_CHECK);
    if (runner === 'amp-orb') await pullAmpOrbBranch(worktreePath, branchName, baseMainHead, guardedExec, logger);
    releaseSlot?.();
    releaseSlot = undefined;
    return await finalizeWorkerRun({
      wo: check(), repoRoot, homeDir, worktreePath, customerWorkspace, branchName, baseMainHead, installError, costsPosted,
      acpSessionId: session.sid, activeAccountSlot: session.account.slot, activeModel: session.model, modelText, costCny: runCostCny,
      allowAutoShip, autoRecover: opts.autoRecover, autoReplyNeedsInfo: opts.autoReplyNeedsInfo ?? false, hasOwnerInstructions, replyOnShip: opts.replyOnShip,
      shipCommand: opts.shipCommand, deploymentCheckCommand: opts.deploymentCheckCommand, verifyCommand: opts.verifyCommand, generateCommand: opts.generateCommand, afterMergeCommand: opts.afterMergeCommand, canAutoShipNow: !signal.aborted,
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
      onIncident: signal.aborted || error instanceof QuotaExhaustedError || error instanceof InstallFailedError ? undefined : onIncident,
    });
  } finally {
    releaseSlot?.();
    if (session) await session.close();
  }
}

export async function launchAndWatchDetachedSidecar(input: {
  readonly wo: WorkOrderRecord;
  readonly opts: WorkerOptions;
  readonly config: DetachedWorkerConfig;
  readonly signal: AbortSignal;
  readonly isDisposed: () => boolean;
  readonly acquireSlot: () => Promise<void> | null;
  readonly onSpawned: () => void;
}): Promise<AcpWorkerRunResult> {
  const { wo, opts, config, signal } = input;
  const { store, logger, workerModel } = opts;
  const spec = createSidecarSpec(wo, opts, config);
  try {
    const waiting = input.acquireSlot();
    if (waiting) await waiting;
    signal.throwIfAborted();
    assertExecutionOwner(store, wo.id, wo.executionEpoch);
    const lingering = getLiveSidecarWorker(opts.homeDir, wo.id);
    if (lingering && lingering.runId !== wo.activeRunId) {
      if (isSidecarPublishing(store, lingering)) {
        throw new Error('旧后台 Worker 正在合入或部署中，已阻止并发启动');
      }
      logger.warn('Stopping lingering sidecar before spawning replacement', {
        workOrderId: wo.id, pid: lingering.pid, staleRunId: lingering.runId, runId: wo.activeRunId,
      });
      const stopped = await signalSidecarWorker(opts.homeDir, lingering, 'SIGTERM');
      if (!stopped) throw new Error('旧后台 Worker 尚未退出，已阻止并发启动');
      signal.throwIfAborted();
    }
    const { pid, exited, logPath } = store.atomic(() => {
      assertExecutionOwner(store, wo.id, wo.executionEpoch);
      return spawnDetachedWorkerSidecar(spec);
    });
    input.onSpawned();
    logger.info('Spawned detached ACP worker sidecar', { appId: wo.appId, workOrderId: wo.id, pid, model: workerModel, logPath });
    // The spawning daemon can await the OS directly. Only a successor needs
    // the on-disk record to discover this worker.
    const stopWatching = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    await Promise.race([exited, stopWatching]);
    if (input.isDisposed()) return workerResult(wo);
    const current = store.getWorkOrder(wo.id) ?? wo;
    if (!signal.aborted && current.activeRunId === wo.activeRunId) throw new Error('后台任务意外停止');
    if (current.status === 'needs_human' && current.workerError) return workerResult(current, 'failed', null, current.workerError);
    return workerResult(current);
  } catch (error) {
    if (error instanceof ExecutionOwnershipError || signal.reason instanceof WorkOrderHandedOffError) {
      return workerResult(store.getWorkOrder(wo.id) ?? wo);
    }
    return persistWorkerFailure({
      repoRoot: opts.repoRoot, logger, onIncident: signal.aborted ? undefined : opts.onIncident,
      wo, store, worktreePath: null, execCmd: defaultExecCmd, wasCancelled: signal.aborted && !input.isDisposed(),
      errorMsg: error instanceof Error ? error.message : String(error),
    });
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
async function pullAmpOrbBranch(worktreePath: string, branchName: string, base: string | null, execCmd: ExecCmdFn, logger?: DaemonLogger): Promise<void> {
  const fetched = await execCmd('git', ['fetch', 'origin', `+refs/heads/${branchName}`], { cwd: worktreePath });
  if (fetched.exitCode !== 0) {
    logger?.info('Amp orb pushed no branch; treating the run as having no commits', { branchName });
    return;
  }
  if (!await canTransferToOrb(worktreePath, branchName, execCmd, base)) throw new Error(ORB_LOCAL_WORK);
  const merge = await execCmd('git', ['merge', '--ff-only', '--no-overwrite-ignore', 'FETCH_HEAD'], { cwd: worktreePath });
  if (merge.exitCode !== 0) throw new Error(`Failed to check out the Amp orb branch ${branchName}: ${merge.stderr.trim()}`);
  await execCmd('git', ['push', 'origin', '--delete', branchName], { cwd: worktreePath });
}
