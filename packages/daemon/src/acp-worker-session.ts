import { createHash } from 'node:crypto';
import { AcpRpcClient, type AcpContentBlock } from './acp-client';
import { WorkerProviderError, type WorkerAccounts, type WorkerOptions } from './acp-worker-accounts';
import { missingCodexThread } from './codex-acp';
import { runCliAgentPrompt } from './agent-runner';
import { DAEMON_SCOPED_ENV_KEYS, loadDaemonGlobalConfig } from './env';
import { detectAcpSoftFailure, sumCostCny, terminalAcpError, type ResolvedExecution } from './execution';
import type { ExecCmdFn } from './exec';
import { startOperatorNotePump } from './operator-note-pump';
import { DEFAULT_WORKER_ORPHANED_TASK_SETTLE_MS } from './policy';
import { resolveDaemonDbPath } from './store';
import type { WorkOrderRecord } from './types';
import { transitionWorkOrder } from './work-order-transitions';
import { probeWorkerActivity } from './worker-activity';
import type { WorkerProgressTracker } from './worker-runtime';

export interface WorkerRun {
  readonly accounts: WorkerAccounts;
  readonly wo: WorkOrderRecord;
  readonly opts: WorkerOptions;
  readonly signal: AbortSignal;
  readonly progress: WorkerProgressTracker;
  readonly acquireSlot?: () => Promise<() => void>;
}

interface WorkerSessionContext extends WorkerRun {
  readonly worktreePath: string;
  readonly customerWorkspace?: string;
  readonly execCmd: ExecCmdFn;
  readonly check: () => WorkOrderRecord;
  readonly recordCost: (cost: number | null) => void;
}

interface WorkerTurn {
  readonly phase: 'worker' | 'repair' | 'review';
  readonly fresh?: boolean;
  readonly noteIds?: readonly number[];
  readonly blocks: readonly AcpContentBlock[];
  readonly timeoutMs: number;
  readonly idleTimeoutMs: number;
}

/** One primary writer per account attempt. Reviewers use independent read-only sessions. */
export class WorkerSession {
  private client?: AcpRpcClient;
  private received = false;
  private readonly onAbort = () => { void this.client?.dispose(); };
  sid: string | null = null;

  constructor(readonly ctx: WorkerSessionContext, readonly account: ResolvedExecution) {}

  private readonly adapter = process.env.SHIPBOX_CODEX_ACP_BIN?.trim() || undefined;
  get codexAdapter() { return this.ctx.opts.runner === 'codex' ? this.adapter : undefined; }
  get usesAcp() { return this.ctx.opts.runner === 'agy-acp' || Boolean(this.codexAdapter); }
  get model() { return this.client?.codexSession?.model || this.account.model || this.ctx.opts.runner; }
  get canResume() { return !this.usesAcp || (!!this.sid && !this.client?.closed); }

  private get workerEnv() {
    // An account slot can change HOME, so pass the read-only ledger path without exposing
    // writable SHIPBOX_DAEMON_DB/config overrides to child tests or older worktrees.
    const cleared = Object.fromEntries(DAEMON_SCOPED_ENV_KEYS.map(key => [key, undefined]));
    return {
      ...this.account.env,
      ...cleared,
      ...(this.ctx.customerWorkspace && {
        SHIPBOX_APP_ID: this.ctx.wo.appId, SHIPBOX_CUSTOMER_WORKSPACE: this.ctx.customerWorkspace,
      }),
      SHIPBOX_WORK_ORDER_ID: this.ctx.wo.id,
      SHIPBOX_LEDGER_DB: resolveDaemonDbPath(this.ctx.opts.homeDir),
    };
  }

  private remember(sessionId: string, review: boolean) {
    if (sessionId === this.sid) return;
    const { opts, check, wo } = this.ctx;
    const { id, appId, title, track, status } = check();
    if (!review) transitionWorkOrder(opts.store, {
      id, appId, title, track, status, sessionRef: sessionId, acpSessionId: sessionId,
      workerModel: this.model, accountSlot: this.account.slot,
    }, { expectedEpoch: wo.executionEpoch });
    this.sid = sessionId;
  }

  private createClient(turn: WorkerTurn) {
    const { opts, progress } = this.ctx;
    return new AcpRpcClient({
      agyBin: this.account.bin ?? opts.agyBin, codexAdapter: this.codexAdapter, homeDir: opts.homeDir, env: this.workerEnv,
      writable: turn.phase !== 'review', onActivity: lastActivity => progress.update({ lastActivity }),
      requestTimeoutMs: turn.timeoutMs, killGraceMs: opts.killGraceMs, logger: opts.logger, spawnImpl: opts.spawnImpl,
    });
  }

  private recordInput(turn: WorkerTurn) {
    if (turn.phase !== 'worker') return;
    const { opts, worktreePath: cwd, check } = this.ctx;
    const { activeRunId } = check();
    const native = this.client?.codexSession;
    opts.store.runs.recordExecution(activeRunId!, {
      runner: opts.runner, transport: this.usesAcp ? 'acp' : 'cli', requested: opts.workerModel,
      model: this.model, accountRef: native?.accountRef ?? null, cwd,
      mode: native?.mode ?? 'worker',
      inputHash: createHash('sha256').update(JSON.stringify(turn.blocks)).digest('hex'),
      continuity: native?.continuity ?? (opts.resumeWorkerSession ? 'resume-requested' : 'new'),
    });
  }

  private async start(turn: WorkerTurn, rebuild = false) {
    if (turn.phase === 'repair') throw new Error('原 ACP 会话已关闭，无法继续收尾');
    const { opts, wo, worktreePath: cwd, signal, progress } = this.ctx;
    const writable = turn.phase === 'worker';
    const client = this.client = this.createClient(turn);
    signal.addEventListener('abort', this.onAbort, { once: true });
    const previous = writable && this.codexAdapter && opts.resumeWorkerSession;
    const binding = previous && opts.store.runs.executionForSession(wo.id, previous);
    const resume = previous && binding && binding.cwd === cwd && binding.runner === 'codex'
      ? { sessionId: previous, accountRef: binding.accountRef, rebuild } : undefined;
    const sessionId = await client.openSession({ cwd, model: this.account.model, resume });
    this.remember(sessionId, !writable);
    this.recordInput(turn);
    if (writable) {
      const state = client.codexSession?.continuity;
      const lastActivity = state === 'resumed' ? '正在恢复原会话' : previous ? '原会话不可用，已按工单重建' : 'Agent 运行中';
      progress.update({ phase: 'running', model: this.model, lastActivity });
      opts.logger.info('Worker session opened', { workOrderId: wo.id, model: this.model, continuity: state, resumed: sessionId === previous });
    }
    return client;
  }

  async prompt(turn: WorkerTurn) {
    const first = await this.send(turn).catch(async error => {
      const { opts, signal, check, wo } = this.ctx;
      // The native thread can still be missing after a successful session/resume.
      // Only a rejection of the first input for this exact thread permits a fresh prompt.
      if (turn.phase !== 'worker' || this.received || !this.sid ||
        this.client?.codexSession?.continuity !== 'resumed' || !missingCodexThread(error, this.sid)) throw error;
      check();
      opts.logger.warn('Codex thread missing before first action, rebuilding from order', { workOrderId: wo.id });
      await this.client.close();
      signal.removeEventListener('abort', this.onAbort);
      check();
      await this.start(turn, true);
      return this.send(turn);
    });
    const interruption = this.ctx.opts.runner === 'agy-acp' && terminalAcpError(first.text);
    if (!interruption) return first;
    if (turn.phase === 'review' || turn.fresh || !this.canResume) throw new Error(interruption[1]);

    // The original turn may already have edited files or started checks. Keep its session and send only a continuation.
    const { progress, opts, wo } = this.ctx;
    progress.update({ lastActivity: `模型服务返回 ${interruption[2]}，正在原会话继续` });
    opts.logger.warn('Continuing interrupted ACP turn', { workOrderId: wo.id, sessionId: this.sid, code: interruption[2] });
    const next = await this.send({
      ...turn, blocks: [{ type: 'text', text: '上次回复中断。先核对已完成的操作和仍在运行的任务，只继续剩余工作，按原要求返回结果。' }],
    });
    const failed = terminalAcpError(next.text);
    if (failed) throw new Error(failed[1]);
    return { ...next, costCny: sumCostCny(first.costCny, next.costCny) };
  }

  private async send(turn: WorkerTurn) {
    const { opts, wo, check, execCmd, progress, signal, worktreePath: cwd } = this.ctx;
    const { runner, logger, store } = opts;
    const { phase, timeoutMs, idleTimeoutMs, blocks } = turn;
    const { model, env, bin } = this.account;
    const probeActivity = (promptStartedAtMs: number) => probeWorkerActivity({
      runner, sessionId: this.sid, slotHome: env?.HOME ?? opts.homeDir, worktreePath: cwd, execCmd, promptStartedAtMs,
    });
    const onActivity = (lastActivity: string) => progress.update({ lastActivity });
    check();
    let response: { text: string; costCny: number | null };
    if (this.usesAcp) {
      const client = turn.fresh ? this.createClient(turn) : this.client ?? await this.start(turn);
      const abort = () => { void client.dispose(); };
      if (turn.fresh) signal.addEventListener('abort', abort, { once: true });
      const stopPump = phase === 'worker' && startOperatorNotePump({
        notes: store.operatorNotes, workOrderId: wo.id, afterId: turn.noteIds?.at(-1),
        check, steer: extra => client.steer(extra),
        onDelivered: count => onActivity('已收到你的 ' + count + ' 条插话'),
        onQueued: () => onActivity('插话已保存，下一轮处理'),
      });
      try {
        if (turn.fresh) await client.openSession({ cwd, model });
        check();
        response = await client.prompt(blocks, {
          timeoutMs, idleTimeoutMs,
          onReceived: this.codexAdapter && phase === 'worker' ? () => {
            this.received = true;
            check();
            if (client.codexSession?.continuity === 'resumed') onActivity('已恢复原会话');
            for (const id of turn.noteIds ?? []) store.operatorNotes.markDelivered(id, 'next_round');
          } : undefined,
          billing: { ledger: store.promptLedger, orderId: wo.id, runId: wo.activeRunId!, phase },
          orphanedTaskSettleMs: opts.orphanedTaskSettleMs ?? DEFAULT_WORKER_ORPHANED_TASK_SETTLE_MS,
          probeActivity,
        });
      } finally {
        if (stopPump) await stopPump();
        if (turn.fresh) {
          signal.removeEventListener('abort', abort);
          await client.close();
        }
      }
    } else {
      this.recordInput(turn);
      const globalConfig = loadDaemonGlobalConfig(false, opts.homeDir);
      const started = Date.now();
      const metered = runner !== 'claude' && runner !== 'command';
      // The Amp thread stays open for replies, so its later usage still belongs to this order.
      const follows = runner === 'amp-orb';
      const ledger = store.promptLedger;
      let promptId: number | undefined;
      response = await runCliAgentPrompt({
        ...turn, runner, runnerCommand: opts.runnerCommand, cwd, model, bin, customerWorkspace: this.ctx.customerWorkspace,
        env: this.workerEnv,
        thinkingLevel: runner === 'pi' ? 'high' : undefined,
        usdToCny: globalConfig.usdToCny, pricing: globalConfig, homeDir: opts.homeDir,
        tools: phase === 'review' ? 'readonly' : 'default',
        resumeSessionId: phase === 'worker' ? opts.resumeWorkerSession : phase === 'repair' && !turn.fresh ? this.sid : null, allowWrite: phase !== 'review',
        signal, onActivity, onSessionId: id => {
          if (!turn.fresh) this.remember(id, phase === 'review');
          if (metered) promptId ??= ledger.start(wo.id, id, phase, started, wo.activeRunId!, follows);
        },
        onUsage: (turns, cny) => {
          if (promptId === undefined) {
            if (!turns && cny === null) return;
            promptId = ledger.start(wo.id, this.sid ?? wo.activeRunId ?? `${runner}:${started}`, phase, started, wo.activeRunId!);
          }
          const charge = turns && cny !== null ? { turns, cny } : undefined;
          if (follows) ledger.post(promptId, charge);
          else ledger.post(promptId, charge, { end: ledger.finishWindow(promptId, Date.now()), estimate: cny });
        },
        probeActivity,
        logger, spawnImpl: opts.spawnImpl,
      });
    }
    check();
    const { text, costCny } = response;
    this.ctx.recordCost(costCny);
    const failure = detectAcpSoftFailure(text);
    if (failure) {
      const provider = runner === 'agy-acp' ? 'ACP provider' : 'Runner';
      throw new WorkerProviderError(`${provider} error (${this.model}): ${failure}`);
    }
    return { text, costCny, model: this.model };
  }

  async close() {
    try {
      await this.client?.close();
      this.ctx.signal.removeEventListener('abort', this.onAbort);
    } finally {
      this.ctx.accounts.release(this.account.slot);
    }
  }
}
