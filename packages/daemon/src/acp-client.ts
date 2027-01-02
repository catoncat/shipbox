import { setTimeout as delay } from 'node:timers/promises';
import { readAgentStream, spawnAgent, terminateAgent, type CliRunnerProcessLike, type CliRunnerSpawnFn } from './agent-runner';
import path from 'node:path';
import { computeTurnUsd, resolvePrice, type GlobalShipboxConfig } from '@shipbox/core';
import { errMsg, isPlainObject, loadDaemonGlobalConfig, resolveHomeDir } from './env';
import { pricePrompts, type PromptCharge, type PromptLedger } from './prompt-cost';
import { terminalAcpError } from './execution';
import { codexAcpCommand, CodexSteering, openCodexSession, requireCodexAccount, type CodexReply, type CodexResume, type CodexSession } from './codex-acp';
import type { DaemonLogger } from './types';
import { createPromptIdleWatchdog, type ActivityProbe } from './worker-activity';
import { hasTerminalWorkerDirective } from './worker-orphaned-task';

export type AcpContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mimeType: string; readonly data: string };
export interface AcpPromptResult {
  readonly sessionId: string;
  readonly stopReason: string;
  readonly text: string;
  readonly costCny: number | null;
}
export interface AcpTriagePromptResult extends AcpPromptResult {
  readonly effectiveModel: string;
  readonly accountSlot: number | null;
}
export interface AcpMcpServerConfig {
  readonly type: 'http';
  readonly name: string;
  readonly url: string;
  readonly headers?: readonly { readonly name: string; readonly value: string }[];
}
export interface AcpRpcClientOptions {
  readonly codexAdapter?: string;
  readonly customerWorkspace?: string;
  readonly agyBin?: string; readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly writable?: boolean;
  readonly mcpServers?: readonly AcpMcpServerConfig[];
  readonly allowedMcpServers?: readonly string[];
  readonly requestTimeoutMs?: number; readonly killGraceMs?: number;
  readonly authBootRetries?: number; readonly authBootRetryDelayMs?: number;
  readonly onActivity?: (activity: string) => void;
  readonly logger?: DaemonLogger; readonly spawnImpl?: CliRunnerSpawnFn;
}
interface Reply extends CodexReply {
  sessionId?: string;
  usage?: Record<string, unknown>;
  text?: string;
  stopReason?: string;
}

class AcpRpcError extends Error {
  constructor(readonly code: number | undefined, readonly detail: string) { super(`ACP RPC error: ${detail}`); }
}

// Only an unsupported method or a definite miss for this request permits rebuilding.
function canRebuildAgySession(error: unknown, sessionId: string) {
  if (!(error instanceof AcpRpcError)) return false;
  if (error.code === -32601) return true;
  const message = error.detail.trim().toLowerCase();
  const id = sessionId.toLowerCase();
  return ['session', 'conversation'].some(kind => [
    `${kind} not found`, `${kind} not found: ${id}`, `${kind} ${id} not found`, `${kind} ${id} does not exist`,
  ].includes(message));
}

interface Turn {
  text: string;
  latest?: number;
  messageId?: string;
  received?: () => void;
  touch?: () => void;
  send: (blocks: readonly AcpContentBlock[]) => Promise<Reply>;
}

export const isAcpAuthRequiredError = (err: unknown) =>
  /\b(?:authentication required|auth_required)\b/i.test(errMsg(err));
const nonNegInt = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0);

export function resolveAgyBinary(homeDir = resolveHomeDir()): string | null {
  const override = process.env.SHIPBOX_AGY_BIN?.trim();
  return (override && Bun.which(override)) || Bun.which(path.join(homeDir, '.local/bin/agy')) || Bun.which('agy');
}

// The aggregate covers many model calls. Only the transcript can establish a
// long-context tier. Output tokens already include thoughts.
function estimate(model: string, usage: Reply['usage'], config: GlobalShipboxConfig) {
  if (!isPlainObject(usage)) return null;
  const price = resolvePrice(model, new Date().toISOString().slice(0, 10), config);
  const usd = computeTurnUsd({
    inputTokens: nonNegInt(usage.inputTokens),
    cacheReadTokens: nonNegInt(usage.cachedReadTokens),
    cacheWriteTokens: nonNegInt(usage.cachedWriteTokens),
    outputTokens: nonNegInt(usage.outputTokens),
  }, { ...price, longContextThreshold: undefined });
  return Math.round(usd * config.usdToCny * 10000) / 10000;
}

function extractChunkText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(extractChunkText).join('');
  return isPlainObject(content) && typeof content.text === 'string' ? content.text : '';
}

// One process owns one session at a time. A live correction can put multiple
// session/prompt requests in flight, but they all contribute to the same turn.
export class AcpRpcClient {
  private proc: CliRunnerProcessLike | null = null;
  private readonly pending = new Map<number, ReturnType<typeof Promise.withResolvers<Reply>>>();
  private readonly stop = new AbortController();
  private closing?: Promise<void>;
  private nextId = 1;
  private stderr = '';
  private session?: { sessionId: string; model: string; billedThrough: number };
  private turn?: Turn;
  private steering?: CodexSteering;
  private capabilities?: CodexReply['agentCapabilities'];
  codexSession?: CodexSession;

  constructor(private readonly opts: AcpRpcClientOptions) {}

  get closed() { return this.stop.signal.aborted; }

  private start(cwd: string) {
    if (this.closed) throw new Error('ACP client disposed');
    const { agyBin, homeDir, spawnImpl, env } = this.opts;
    let proc: CliRunnerProcessLike;
    const spawn = spawnImpl ?? spawnAgent;
    if (this.opts.codexAdapter) {
      const { args, bin } = codexAcpCommand(this.opts.codexAdapter);
      proc = spawn(args, { cwd, env: { ...env, CODEX_PATH: bin } });
    } else {
      const bin = agyBin ?? resolveAgyBinary(homeDir) ?? (spawnImpl ? 'agy' : null);
      if (!bin) throw new Error('agy binary not found (set SHIPBOX_AGY_BIN or install ~/.local/bin/agy)');
      proc = spawn([bin, 'acp', '--disable-telemetry',
        this.opts.writable ? '--dangerously-skip-permissions' : '--include-default-customizations=false'], { cwd, env });
    }
    this.proc = proc;
    const fail = (reason: string) => {
      if (this.proc === proc) void this.dispose(reason);
    };
    void readAgentStream(proc.stdout, undefined, line => {
      if (this.proc === proc) this.receive(line);
    }).catch(err => fail(`ACP stdout read error: ${err}`));
    if (proc.stderr) void readAgentStream(proc.stderr, chunk => {
      if (this.proc === proc) this.stderr = (this.stderr + chunk).slice(-300);
    }).catch(() => {});
    void proc.exited.then(
      code => fail(`ACP process exited with code ${code}`),
      err => fail(`ACP process failed: ${err}`),
    );
  }

  private permissionReply(params?: Record<string, unknown>) {
    // `cancelled` would end the whole turn without an answer. A rejected call leaves the agent its other tools.
    const allowed = this.opts.allowedMcpServers ?? [];
    const toolCall = isPlainObject(params?.toolCall) ? params.toolCall : undefined;
    const rawInput = isPlainObject(toolCall?.rawInput) ? toolCall.rawInput : undefined;
    const args = isPlainObject(toolCall?.args) ? toolCall.args : undefined;
    const serverName = typeof rawInput?.ServerName === 'string'
      ? rawInput.ServerName
      : typeof args?.ServerName === 'string' ? args.ServerName : '';
    const isAllowed = toolCall?.name === 'call_mcp_tool' && allowed.includes(serverName);
    const options = Array.isArray(params?.options) ? params.options.filter(isPlainObject) : [];
    const pick = isAllowed
      ? options.find(o => o.kind === 'allow_once' || o.optionId === 'allow')?.optionId ?? 'allow'
      : options.find(o => o.kind === 'reject_once' || o.optionId === 'deny')?.optionId ?? 'deny';
    return { outcome: { outcome: 'selected', optionId: String(pick) } };
  }

  private receive(line: string) {
    let msg: {
      id?: number; method?: string; error?: { code?: number; message?: string; data?: { details?: string } }; result?: Reply;
      params?: { steerId?: string; sessionId?: string; update?: Record<string, unknown>; toolCall?: Record<string, unknown>; options?: unknown[] };
    };
    try { msg = JSON.parse(line); } catch {
      this.opts.logger?.warn('Ignoring non-JSON line from ACP stdout', { preview: line.slice(0, 120) });
      return;
    }
    if (!msg) return;
    const { id, method, params, error } = msg;
    if (id != null) {
      if (method) {
        this.write(method === 'session/request_permission'
          ? { id, result: this.permissionReply(params) }
          : { id, error: { code: -32601, message: `Unsupported server method: ${method}` } });
        return;
      }
      const request = this.pending.get(Number(id));
      if (!request) return;
      // AGY ends the superseded prompt immediately before emitting the next turn.
      // Both may arrive in one read, so reset here, before the next frame.
      if (!this.opts.codexAdapter && this.turn && this.turn.latest !== Number(id)) this.turn.text = '';
      if (error) request.reject(new AcpRpcError(error.code, String(error.data?.details ?? error.message ?? JSON.stringify(error))));
      else request.resolve(msg.result ?? {});
      return;
    }
    if (method === '_lody/session/steer_applied') {
      this.steering?.acknowledge(params?.sessionId, params?.steerId);
      return;
    }
    const turn = this.turn;
    if (!turn || method !== 'session/update') return;
    turn.touch?.(); // Child agents also keep the turn alive.
    const { sessionId, update } = params ?? {};
    if (sessionId !== this.session?.sessionId || !update) return;
    const content = extractChunkText(update.content);
    if (update.sessionUpdate === 'agent_message_chunk') {
      // Codex streams progress and the final worker fence as separate messages.
      // Keep chunks of one message together, never prepend progress to its result.
      if (this.opts.codexAdapter && typeof update.messageId === 'string' && update.messageId !== turn.messageId) {
        turn.text = '';
        turn.messageId = update.messageId;
      }
      turn.text += content;
    }
    const label = [update.title, update.toolName, update.name, update.kind].find(v => typeof v === 'string' && v);
    const status = update.status ? ` (${update.status})` : '';
    const tool = update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update';
    const activity = tool && label ? `工具调用: ${label}${status}` : content.replace(/\s+/g, ' ').trim();
    if (tool || update.sessionUpdate === 'agent_message_chunk') {
      turn.received?.();
      turn.received = undefined;
    }
    if (activity) this.opts.onActivity?.(activity);
  }

  private write(payload: Record<string, unknown>) {
    try {
      this.proc!.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\n');
      this.proc!.stdin.flush?.();
    } catch (err) {
      void this.dispose(`ACP stdin write error: ${err}`);
    }
  }

  private async request(
    method: string, params: Record<string, unknown>, ms = this.opts.requestTimeoutMs ?? 120_000,
  ) {
    if (!this.proc) throw new Error('ACP client disposed');
    const id = this.nextId++;
    const timer = setTimeout(() => {
      const reason = `ACP request '${method}' timed out after ${ms}ms`;
      if (method === '_lody/session/steer') this.pending.get(id)?.reject(new Error(reason));
      else void this.dispose(reason);
    }, ms);
    try {
      const pending = Promise.withResolvers<Reply>();
      if (this.turn && method === 'session/prompt') this.turn.latest = id;
      this.pending.set(id, pending);
      this.write({ id, method, params });
      return await pending.promise;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  private async initialize(cwd: string) {
    this.start(cwd);
    const initialized = await this.request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'shipboxd', version: '0.4.0' },
    });
    this.capabilities = initialized.agentCapabilities;
  }

  /** Verify the login before giving a terminal a native thread ID. Never opens that thread. */
  static async verifyCodexLogin(cwd: string, accountRef: string | null) {
    const codexAdapter = process.env.SHIPBOX_CODEX_ACP_BIN?.trim();
    if (!codexAdapter || !accountRef) return false;
    const client = new AcpRpcClient({ codexAdapter, requestTimeoutMs: 10_000 });
    try {
      await client.initialize(cwd);
      await requireCodexAccount(client.request.bind(client), cwd, accountRef);
      return true;
    } catch { return false; }
    finally { await client.dispose(); }
  }

  async openSession({ cwd, model, systemPromptAppend, resume, agyResume }: {
    cwd: string; model: string; systemPromptAppend?: string;
    resume?: CodexResume; agyResume?: string;
  }) {
    const retries = this.proc || agyResume ? 0 : this.opts.authBootRetries ?? 2;
    if (this.proc) await this.closeSession();
    for (let attempt = 0; ; attempt++) {
      if (!this.proc) await this.initialize(cwd);
      if (this.opts.codexAdapter) {
        const opened = await openCodexSession(this.request.bind(this), this.capabilities, { cwd, model, resume, writable: this.opts.writable, customerWorkspace: this.opts.customerWorkspace });
        this.codexSession = opened;
        this.session = { sessionId: opened.sessionId, model: opened.model, billedThrough: 0 };
        this.steering = this.capabilities?._meta?.lody?.steering?.version === 1 ? new CodexSteering() : undefined;
        return opened.sessionId;
      }
      try {
        const params = {
          cwd, mcpServers: this.opts.mcpServers ?? [],
          _meta: systemPromptAppend ? { antigravity: { systemPrompt: { append: systemPromptAppend } } } : undefined,
        };
        let id: string | undefined;
        if (agyResume && this.capabilities?.sessionCapabilities?.resume) {
          try {
            const resumed = await this.request('session/resume', { ...params, sessionId: agyResume });
            // ACP resume can succeed without echoing the requested ID.
            if (resumed.sessionId !== undefined && resumed.sessionId !== agyResume) throw new Error('AGY resumed another session');
            id = agyResume;
          } catch (error) {
            if (!canRebuildAgySession(error, agyResume)) throw error;
          }
        }
        if (!id) {
          id = (await this.request('session/new', params)).sessionId?.trim();
          if (!id || id === agyResume) throw new Error('ACP session/new did not return a valid sessionId');
        }
        if (model.trim()) await this.request('session/set_model', { sessionId: id, modelId: model });
        this.session = { sessionId: id, model, billedThrough: 0 };
        return id;
      } catch (err) {
        if (this.closed || attempt >= retries || !isAcpAuthRequiredError(err)) throw err;
        this.opts.logger?.warn('ACP cold boot requires authentication', { attempt, cwd });
        const proc = this.proc;
        this.proc = null;
        this.stderr = '';
        if (proc) await terminateAgent(proc, this.opts.killGraceMs);
        await delay(this.opts.authBootRetryDelayMs ?? 150, undefined, { signal: this.stop.signal }).catch(() => {});
      }
    }
  }

  steer(blocks: readonly AcpContentBlock[]) {
    const turn = this.turn;
    if (!turn || this.closed) return false;
    turn.touch?.();
    if (this.opts.codexAdapter) {
      return this.steering?.send(this.request.bind(this), this.session!.sessionId, blocks) ?? false;
    }
    return turn.send(blocks).then(reply => reply.stopReason !== 'cancelled' && !this.closed);
  }

  async prompt(
    blocks: readonly AcpContentBlock[],
    opts?: {
      readonly timeoutMs?: number; readonly idleTimeoutMs?: number;
      readonly orphanedTaskSettleMs?: number;
      readonly probeActivity?: ActivityProbe;
      readonly onReceived?: () => void;
      readonly onUsage?: (costCny: number | null) => void;
      readonly billing?: { ledger: PromptLedger; orderId: string; runId?: string; phase: 'worker' | 'review' | 'repair' };
    },
  ): Promise<AcpPromptResult> {
    const session = this.session;
    if (!session || this.closed) throw new Error('ACP session closed');
    if (this.turn) throw new Error('ACP prompt already in progress');
    const { sessionId, model, billedThrough } = session;
    const startedAt = Date.now();
    const homeDir = this.opts.homeDir ?? resolveHomeDir();
    const config = loadDaemonGlobalConfig(false, homeDir);
    const billing = opts?.billing;
    // AGY records whole seconds. Never reopen the last billed second on a hot turn.
    const start = Math.max(this.opts.codexAdapter ? startedAt : Math.floor(startedAt / 1000) * 1000, billedThrough + 1);
    const promptId = billing?.ledger.start(billing.orderId, sessionId, billing.phase, start, billing.runId);
    const pending: Promise<Reply>[] = [];
    const turn: Turn = {
      text: '', received: opts?.onReceived,
      send: prompt => {
        const next = this.request('session/prompt', { sessionId, prompt }, opts?.timeoutMs);
        next.catch(() => {}); // A previous turn may fail before this turn is awaited.
        pending.push(next);
        return next;
      },
    };
    this.turn = turn;
    let settled = false;
    const watchdog = createPromptIdleWatchdog({
      idleMs: opts?.idleTimeoutMs, startedAtMs: startedAt, signal: this.stop.signal,
      orphanedTaskSettleMs: opts?.orphanedTaskSettleMs,
      hasTerminalHint: () => hasTerminalWorkerDirective(turn.text),
      probeActivity: opts?.probeActivity, onActivity: this.opts.onActivity, logger: this.opts.logger,
      onOrphanedTaskCompleted: ({ text, unclosedTaskIds }) => {
        if (!hasTerminalWorkerDirective(turn.text)) turn.text = text || turn.text;
        settled = true;
        this.opts.logger?.warn('ACP turn finished with unclosed tasks', { sessionId, unclosedTaskIds });
        void this.dispose();
      },
      onStalled: err => { void this.dispose(err.message); },
    });
    turn.touch = watchdog?.touch;

    let res: Reply = {};
    let costCny: number | null = null;
    try {
      turn.send(blocks);
      for (const reply of pending) res = await reply;
    } catch (err) {
      if (!settled) throw err;
      await this.closing;
    } finally {
      watchdog?.stop();
      this.turn = undefined;
      const now = Math.max(start, Date.now());
      const end = billing && promptId !== undefined ? billing.ledger.finishWindow(promptId, now) : now;
      const window = { sessionId, start, end };
      session.billedThrough = end;
      let fallback = estimate(model, res.usage, config);
      let charge: PromptCharge | undefined;
      try {
        charge = (await pricePrompts([window], homeDir, config)).amounts.get(window);
        // An outright refusal with no reply and no recorded usage is a real zero. Any other silence stays unknown.
        const refusal = terminalAcpError(turn.text);
        if (!charge && refusal && /^40[13]$/.test(refusal[2]!) && turn.text.trim() === refusal[1]) fallback ??= 0;
      } catch (error) {
        this.opts.logger?.warn('Unable to price ACP transcript', { sessionId, error: String(error) });
      }
      costCny = charge?.cny ?? fallback;
      opts?.onUsage?.(costCny);
      if (billing && promptId !== undefined) billing.ledger.post(promptId, charge, { end, estimate: fallback });
    }
    if (this.opts.codexAdapter && res.stopReason !== 'end_turn') throw new Error(`Codex stopped: ${res.stopReason ?? 'unknown'}`);
    return { sessionId, stopReason: res.stopReason ?? 'end_turn', text: turn.text || res.text || '', costCny };
  }

  private async closeSession() {
    const sessionId = this.session?.sessionId;
    this.session = undefined;
    if (sessionId && !this.closed) await this.request('session/close', { sessionId }, 5000).catch(() => {});
  }

  async close() {
    if (!this.pending.size) await this.closeSession();
    await this.dispose();
  }

  async dispose(reason = 'ACP client disposed') {
    if (this.closed) return this.closing;
    this.stop.abort();
    this.steering?.cancel();
    const proc = this.proc;
    this.proc = null;
    const err = new Error(this.stderr.trim() ? `${reason}: ${this.stderr.trim()}` : reason);
    for (const request of this.pending.values()) request.reject(err);
    if (proc) this.closing = terminateAgent(proc, this.opts.killGraceMs);
    return this.closing;
  }
}
