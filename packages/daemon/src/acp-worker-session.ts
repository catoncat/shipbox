import { AcpRpcClient, type AcpContentBlock } from './acp-client';
import { WorkerProviderError, type WorkerAccounts, type WorkerOptions } from './acp-worker-accounts';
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
  readonly lastNoteId?: number;
  readonly blocks: readonly AcpContentBlock[];
  readonly timeoutMs: number;
  readonly idleTimeoutMs: number;
}

/** One primary writer per account attempt. Reviewers use independent read-only sessions. */
export class WorkerSession {
  private client?: AcpRpcClient;
  private readonly onAbort = () => { void this.client?.dispose(); };
  sid: string | null = null;

  constructor(readonly ctx: WorkerSessionContext, readonly account: ResolvedExecution) {}

  get model() { return this.account.model || this.ctx.opts.runner; }
  get canResume() { return this.ctx.opts.runner !== 'agy-acp' || (!!this.sid && !this.client?.closed); }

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

  private async start(turn: WorkerTurn) {
    if (turn.phase === 'repair') throw new Error('原 ACP 会话已关闭，无法继续收尾');
    const { opts, worktreePath: cwd, signal, progress } = this.ctx;
    const writable = turn.phase === 'worker';
    const client = this.client = new AcpRpcClient({
      agyBin: this.account.bin ?? opts.agyBin, homeDir: opts.homeDir, env: this.workerEnv,
      writable, onActivity: lastActivity => progress.update({ lastActivity }),
      requestTimeoutMs: turn.timeoutMs, killGraceMs: opts.killGraceMs, logger: opts.logger, spawnImpl: opts.spawnImpl,
    });
    signal.addEventListener('abort', this.onAbort, { once: true });
    const sessionId = await client.openSession({ cwd, model: this.account.model });
    this.remember(sessionId, !writable);
    if (writable) progress.update({ phase: 'running', lastActivity: 'Agent 运行中' });
    return client;
  }

  async prompt(turn: WorkerTurn) {
    const first = await this.send(turn);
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
    if (runner === 'agy-acp') {
      if (turn.fresh) {
        const tempClient = new AcpRpcClient({
          agyBin: this.account.bin ?? opts.agyBin, homeDir: opts.homeDir, env: this.workerEnv,
          writable: true, onActivity,
          requestTimeoutMs: turn.timeoutMs, killGraceMs: opts.killGraceMs, logger: opts.logger, spawnImpl: opts.spawnImpl,
        });
        const onTempAbort = () => { void tempClient.dispose(); };
        signal.addEventListener('abort', onTempAbort, { once: true });
        try {
          await tempClient.openSession({ cwd, model: this.account.model });
          response = await tempClient.prompt(blocks, {
            timeoutMs, idleTimeoutMs,
            billing: { ledger: store.promptLedger, orderId: wo.id, runId: wo.activeRunId!, phase },
            orphanedTaskSettleMs: opts.orphanedTaskSettleMs ?? DEFAULT_WORKER_ORPHANED_TASK_SETTLE_MS,
            probeActivity,
          });
        } finally {
          signal.removeEventListener('abort', onTempAbort);
          await tempClient.close();
        }
      } else {
        const client = this.client ?? await this.start(turn);
        const stopPump = phase === 'worker' && startOperatorNotePump({
          notes: store.operatorNotes, workOrderId: wo.id, afterId: turn.lastNoteId,
          steer(extra) { check(); return client.steer(extra); },
          onDelivered: count => onActivity('已收到你的 ' + count + ' 条插话'),
        });
        try {
          response = await client.prompt(blocks, {
            timeoutMs, idleTimeoutMs,
            billing: { ledger: store.promptLedger, orderId: wo.id, runId: wo.activeRunId!, phase },
            orphanedTaskSettleMs: opts.orphanedTaskSettleMs ?? DEFAULT_WORKER_ORPHANED_TASK_SETTLE_MS,
            probeActivity,
          });
        } finally {
          if (stopPump) stopPump();
        }
      }
    } else {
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
        tools: runner === 'pi' ? (phase === 'review' ? 'readonly' : 'default') : undefined,
        resumeSessionId: phase === 'repair' && !turn.fresh ? this.sid : null, allowWrite: phase !== 'review',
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
