import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { computeTurnUsd, DEFAULT_FALLBACK_MODEL, DEFAULT_MODEL_RULES, DEFAULT_USD_TO_CNY, resolvePrice, type PricingContext } from '@shipbox/core';
import { loadDaemonGlobalConfig, resolveHomeDir } from './env';
import { pricePrompts, type PromptCharge, type PromptLedger } from './prompt-cost';
import {
  AgentResponseFailureError, classifyModelFamily, detectAcpSoftFailure, QuotaExhaustedError, resolveExecution,
  type ExecutionResolverFn, type ResolvedExecution,
} from './execution';
import { DEFAULT_TRIAGE_MODEL } from './policy';
import type { DaemonLogger } from './types';
import { createPromptIdleWatchdog, hasTerminalWorkerDirective, type AcpExternalActivityProbeResult } from './worker-activity';

export type AcpContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mimeType: string; readonly data: string };
export interface AcpUsage {
  readonly inputTokens: number; readonly outputTokens: number;
  readonly cachedReadTokens: number; readonly cachedWriteTokens: number; readonly thoughtTokens: number;
}
export interface AcpPromptResult {
  readonly sessionId: string; readonly stopReason: string; readonly text: string;
  readonly usage: AcpUsage; readonly costCny: number | null; readonly durationMs: number;
}
export interface AcpTriagePromptResult extends AcpPromptResult {
  readonly effectiveModel: string;
  readonly accountSlot: number | null;
  readonly executionSource: ResolvedExecution['source'] | null;
}
export type AcpResponseValidator = (res: AcpPromptResult) => string | null;
export interface AcpNewSessionResult {
  readonly sessionId: string; readonly currentModelId: string | null; readonly availableModels: readonly unknown[];
}
export interface AcpProcessLike {
  readonly stdin: { write(chunk: string | Uint8Array): unknown; flush?(): unknown; end?(): unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | null;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}
export type AcpSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd?: string; readonly env?: Readonly<Record<string, string | undefined>> },
) => AcpProcessLike;
export interface AcpRpcClientOptions {
  readonly agyBin?: string; readonly homeDir?: string; readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly includeDefaultCustomizations?: boolean; readonly dangerouslySkipPermissions?: boolean;
  readonly requestTimeoutMs?: number; readonly killGraceMs?: number;
  readonly authBootRetries?: number; readonly authBootRetryDelayMs?: number;
  readonly onActivity?: (activity: string) => void;
  readonly logger?: DaemonLogger; readonly spawnImpl?: AcpSpawnFn;
}
export interface AcpTriagePoolOptions {
  readonly agyBin?: string; readonly homeDir?: string; readonly requestTimeoutMs?: number;
  readonly authBootRetries?: number; readonly authBootRetryDelayMs?: number;
  readonly logger?: DaemonLogger; readonly spawnImpl?: AcpSpawnFn;
  readonly executionResolver?: ExecutionResolverFn | null;
  readonly accountResolver?: (
    modelId: string,
    opts?: { readonly bypassCache?: boolean; readonly excludeSlots?: ReadonlySet<number> },
  ) => Promise<ResolvedExecution>;
}
export interface AcpTriagePoolPromptInput {
  readonly appId: string; readonly cwd: string; readonly model: string;
  readonly systemPromptAppend?: string; readonly maxSessionTurns?: number;
  readonly blocks: readonly AcpContentBlock[]; readonly timeoutMs?: number;
  readonly validateResponse?: AcpResponseValidator;
  readonly excludeSlots?: ReadonlySet<number>;
}

interface PendingRpc { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout>; }
interface PoolSlot {
  client: AcpRpcClient; sessionId: string; model: string; effectiveModel: string;
  systemPromptAppend: string; cwd: string; turnCount: number;
  accountSlot: number | null; executionSource: ResolvedExecution['source'] | null; resolvedAtMs: number;
}

const ZERO_USAGE: AcpUsage = { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 };
const DEFAULT_AUTH_BOOT_RETRIES = 2;
const DEFAULT_AUTH_BOOT_RETRY_DELAY_MS = 150;
export const ACP_AUTH_REQUIRED_RE = /\b(?:authentication required|auth_required)\b/i;
export const isAcpAuthRequiredError = (err: unknown): boolean =>
  ACP_AUTH_REQUIRED_RE.test(err instanceof Error ? err.message : String(err));
const isExec = (p: string): boolean => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };
const nonNegInt = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0);
const defaultSpawnAcp: AcpSpawnFn = (cmd, opts) =>
  Bun.spawn([...cmd], {
    cwd: opts.cwd,
    env: opts.env ? { ...process.env, ...opts.env } : undefined,
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  }) as unknown as AcpProcessLike;

export function resolveAgyBinary(homeDir = resolveHomeDir()): string | null {
  return [process.env.SHIPBOX_AGY_BIN?.trim(), path.join(homeDir, '.local', 'bin', 'agy'), Bun.which('agy') ?? undefined]
    .find((c): c is string => Boolean(c && isExec(c))) ?? null;
}

export function computeAcpUsageCostCny(
  model: string,
  usage: AcpUsage | null | undefined,
  opts?: { readonly usdToCny?: number; readonly pricing?: PricingContext; readonly dateIso?: string },
): number | null {
  if (!usage) return null;
  if (usage.inputTokens + usage.outputTokens + usage.cachedReadTokens + usage.cachedWriteTokens + usage.thoughtTokens <= 0) return 0;
  const price = resolvePrice(model, opts?.dateIso ?? new Date().toISOString().slice(0, 10), opts?.pricing ?? { models: DEFAULT_MODEL_RULES, fallbackModel: DEFAULT_FALLBACK_MODEL });
  // ACP reports the entire prompt, not a single model call. Only the transcript
  // can establish a long-context tier. Thoughts are a subset of total output.
  const usd = computeTurnUsd({ inputTokens: usage.inputTokens, cacheReadTokens: usage.cachedReadTokens, cacheWriteTokens: usage.cachedWriteTokens, outputTokens: usage.outputTokens }, { ...price, longContextThreshold: undefined });
  return Math.round(usd * (opts?.usdToCny ?? DEFAULT_USD_TO_CNY) * 10000) / 10000;
}
function parseUsage(raw: unknown): AcpUsage | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  return { inputTokens: nonNegInt(u.inputTokens), outputTokens: nonNegInt(u.outputTokens), cachedReadTokens: nonNegInt(u.cachedReadTokens), cachedWriteTokens: nonNegInt(u.cachedWriteTokens), thoughtTokens: nonNegInt(u.thoughtTokens) };
}
function extractChunkText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(extractChunkText).join('');
  return typeof content === 'object' && content !== null && typeof (content as { text?: unknown }).text === 'string' ? (content as { text: string }).text : '';
}

function extractActivityText(update: Record<string, unknown>): string {
  const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
  if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
    return extractChunkText(update.content).replace(/\s+/g, ' ').trim();
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const title = [update.title, update.toolName, update.name, update.kind]
      .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
    const status = typeof update.status === 'string' && update.status.trim() ? ` (${update.status.trim()})` : '';
    if (title) return `工具调用: ${title.trim()}${status}`;
  }
  return extractChunkText(update.content).replace(/\s+/g, ' ').trim();
}

export class AcpRpcClient {
  private readonly opts: AcpRpcClientOptions;
  private proc: AcpProcessLike | null = null;
  private nextId = 1;
  private closed = false;
  private initialized = false;
  private hasOpenedSession = false;
  private stderrTail = '';
  private retrySleepCancel: (() => void) | null = null;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly billedThrough = new Map<string, number>();
  private readonly chunkBuffers = new Map<string, string[]>();
  private readonly activityListeners = new Map<string, (activity: string) => void>();
  private readonly idleResetters = new Map<string, { readonly reset: () => void; readonly anySession: boolean }>();
  constructor(options: AcpRpcClientOptions = {}) { this.opts = options; }
  isAlive(): boolean { return this.proc !== null && !this.closed; }
  private ensureStarted(): AcpProcessLike {
    if (this.closed) throw new Error('ACP client is closed');
    if (this.proc) return this.proc;
    const bin = this.opts.agyBin ?? resolveAgyBinary(this.opts.homeDir ?? resolveHomeDir()) ?? (this.opts.spawnImpl ? 'agy' : null);
    if (!bin) throw new Error('agy binary not found (set SHIPBOX_AGY_BIN or install ~/.local/bin/agy)');
    const args = [
      bin, 'acp', '--disable-telemetry',
      ...((this.opts.includeDefaultCustomizations ?? true) ? [] : ['--include-default-customizations=false']),
      ...(this.opts.dangerouslySkipPermissions ? ['--dangerously-skip-permissions'] : []),
    ];
    const proc = (this.opts.spawnImpl ?? defaultSpawnAcp)(args, {
      cwd: this.opts.cwd,
      ...(this.opts.env ? { env: this.opts.env } : {}),
    });
    this.proc = proc;
    void this.readStream(proc, proc.stdout, true);
    if (proc.stderr) void this.readStream(proc, proc.stderr, false);
    void proc.exited.then(
      code => { if (this.proc === proc) this.handleProcessExit(`ACP process exited with code ${code}`); },
      err => { if (this.proc === proc) this.handleProcessExit(`ACP process failed: ${err instanceof Error ? err.message : String(err)}`); },
    );
    return proc;
  }
  private async readStream(proc: AcpProcessLike, stream: ReadableStream<Uint8Array>, isStdout: boolean): Promise<void> {
    const reader = stream.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        if (this.proc !== proc) break;
        if (!chunk.value) continue;
        const decoded = dec.decode(chunk.value, { stream: true });
        if (!isStdout) { this.stderrTail = (this.stderrTail + decoded).slice(-1500); continue; }
        buf += decoded;
        for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
          const line = buf.slice(0, nl).replace(/\r$/, '').trim();
          buf = buf.slice(nl + 1);
          if (line && this.proc === proc) this.handleLine(line);
        }
      }
      if (isStdout && this.proc === proc) { const tail = (buf + dec.decode()).trim(); if (tail) this.handleLine(tail); }
    } catch (err) {
      if (isStdout && !this.closed && this.proc === proc) this.handleProcessExit(`ACP stdout read error: ${err instanceof Error ? err.message : String(err)}`);
    } finally { try { reader.releaseLock(); } catch {} }
  }
  private handleLine(line: string): void {
    if (this.closed) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch { this.opts.logger?.warn('Ignoring non-JSON line from ACP stdout', { preview: line.slice(0, 120) }); return; }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && typeof msg.method === 'string') {
      this.writeFrame(msg.method === 'session/request_permission'
        ? { jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } }
        : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unsupported server method: ${msg.method}` } });
      return;
    }
    if (hasId && ('result' in msg || 'error' in msg)) {
      const entry = this.pending.get(String(msg.id));
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(String(msg.id));
      if (msg.error !== undefined && msg.error !== null) {
        const m = (msg.error as { message?: unknown }).message;
        entry.reject(new Error(`ACP RPC error: ${typeof m === 'string' ? m : JSON.stringify(msg.error)}`));
      } else entry.resolve(msg.result);
      return;
    }
    if (msg.method === 'session/update' && typeof msg.params === 'object' && msg.params !== null) {
      const p = msg.params as { sessionId?: unknown; update?: Record<string, unknown> };
      const sid = typeof p.sessionId === 'string' ? p.sessionId : null;
      if (sid !== null && p.update && typeof p.update === 'object' && p.update.sessionUpdate === 'agent_message_chunk') {
        const text = extractChunkText(p.update.content);
        if (text) this.chunkBuffers.get(sid)?.push(text);
      }
      for (const [key, entry] of this.idleResetters.entries()) {
        if (entry.anySession || (sid !== null && key === sid)) entry.reset();
      }
      if (sid !== null && p.update && typeof p.update === 'object') {
        const activity = extractActivityText(p.update);
        if (activity) {
          const snippet = activity.slice(0, 180);
          try { this.activityListeners.get(sid)?.(snippet); } catch {}
          try { this.opts.onActivity?.(snippet); } catch {}
        }
      }
    }
  }
  private writeFrame(payload: Record<string, unknown>): void {
    if (!this.proc || this.closed) return;
    try { this.proc.stdin.write(`${JSON.stringify(payload)}\n`); this.proc.stdin.flush?.(); }
    catch (err) { this.handleProcessExit(`ACP stdin write error: ${err instanceof Error ? err.message : String(err)}`); }
  }
  private handleProcessExit(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    const suffix = this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(-300)}` : '';
    const err = new Error(`${reason}${suffix}`);
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(err); }
    this.pending.clear();
    this.chunkBuffers.clear();
    this.activityListeners.clear();
    this.idleResetters.clear();
  }
  private request<T>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    this.ensureStarted();
    const id = this.nextId++;
    const key = String(id);
    const ms = timeoutMs ?? this.opts.requestTimeoutMs ?? 120_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        void this.dispose();
        reject(new Error(`ACP request '${method}' timed out after ${ms}ms`));
      }, ms);
      this.pending.set(key, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.writeFrame({ jsonrpc: '2.0', id, method, params });
    });
  }
  async initialize(): Promise<Record<string, unknown>> {
    const res = (await this.request<Record<string, unknown>>('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'shipboxd', version: '0.4.0' },
    })) ?? {};
    this.initialized = true;
    return res;
  }
  private async terminateProcess(proc: AcpProcessLike): Promise<void> {
    try { proc.stdin.end?.(); } catch {}
    try { proc.kill('SIGTERM'); } catch {}
    const graceMs = Math.max(0, this.opts.killGraceMs ?? 1500);
    let exited = false;
    const onExit = proc.exited.then(() => { exited = true; }, () => { exited = true; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([onExit, new Promise<void>(resolve => { timer = setTimeout(resolve, graceMs); timer.unref?.(); })]);
    } finally { if (timer) clearTimeout(timer); }
    if (!exited) { try { proc.kill('SIGKILL'); } catch {} }
  }
  private async respawnForColdBootRetry(delayMs: number): Promise<void> {
    const oldProc = this.proc;
    this.proc = null;
    this.stderrTail = '';
    this.initialized = false;
    if (oldProc) await this.terminateProcess(oldProc);
    if (this.closed) throw new Error('ACP client disposed');
    if (delayMs > 0) {
      await new Promise<void>(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (this.retrySleepCancel === finish) this.retrySleepCancel = null;
          resolve();
        };
        const timer = setTimeout(finish, delayMs);
        timer.unref?.();
        this.retrySleepCancel = finish;
      });
    }
    if (this.closed) throw new Error('ACP client disposed');
  }
  async newSession(opts: { readonly cwd: string; readonly systemPromptAppend?: string; readonly mcpServers?: readonly unknown[] }): Promise<AcpNewSessionResult> {
    const canRetryColdBoot = !this.hasOpenedSession && this.initialized && this.pending.size === 0;
    const maxRetries = canRetryColdBoot ? Math.max(0, Math.trunc(this.opts.authBootRetries ?? DEFAULT_AUTH_BOOT_RETRIES)) : 0;
    const retryDelayMs = Math.max(0, Math.trunc(this.opts.authBootRetryDelayMs ?? DEFAULT_AUTH_BOOT_RETRY_DELAY_MS));
    for (let attempt = 0; ; attempt += 1) {
      try {
        const res = await this.request<Record<string, unknown>>('session/new', {
          cwd: opts.cwd, mcpServers: opts.mcpServers ? [...opts.mcpServers] : [],
          ...(opts.systemPromptAppend ? { _meta: { antigravity: { systemPrompt: { append: opts.systemPromptAppend } } } } : {}),
        });
        const sessionId = typeof res?.sessionId === 'string' && res.sessionId.trim() ? res.sessionId.trim() : '';
        if (!sessionId) throw new Error('ACP session/new did not return a valid sessionId');
        this.hasOpenedSession = true;
        const models = typeof res.models === 'object' && res.models !== null ? (res.models as Record<string, unknown>) : null;
        return {
          sessionId,
          currentModelId: typeof models?.currentModelId === 'string' ? models.currentModelId : null,
          availableModels: Array.isArray(models?.availableModels) ? models.availableModels : [],
        };
      } catch (err) {
        if (this.closed || attempt >= maxRetries || !isAcpAuthRequiredError(err)) throw err;
        this.opts.logger?.warn('ACP session/new hit transient auth_required during cold boot; respawning fresh ACP process', {
          attempt: attempt + 1, maxRetries, cwd: opts.cwd, error: err instanceof Error ? err.message : String(err),
        });
        await this.respawnForColdBootRetry(retryDelayMs);
        await this.initialize();
      }
    }
  }
  async setModel(sessionId: string, modelId: string): Promise<void> { await this.request('session/set_model', { sessionId, modelId }); }
  async prompt(
    sessionId: string,
    blocks: readonly AcpContentBlock[],
    opts?: {
      readonly model?: string; readonly timeoutMs?: number; readonly idleTimeoutMs?: number;
      readonly orphanedTaskSettleMs?: number; readonly anySessionResetsIdle?: boolean;
      readonly probeActivity?: (ctx: { readonly startedAtMs: number }) => Promise<AcpExternalActivityProbeResult | null> | AcpExternalActivityProbeResult | null;
      readonly usdToCny?: number; readonly onActivity?: (activity: string) => void;
      readonly billing?: { ledger: PromptLedger; orderId: string; phase: 'worker' | 'review' | 'repair' };
    },
  ): Promise<AcpPromptResult> {
    const startedAt = Date.now();
    const homeDir = this.opts.homeDir ?? resolveHomeDir();
    const config = loadDaemonGlobalConfig(false, homeDir);
    const billing = opts?.billing;
    // AGY records whole seconds. Never reopen the last billed second on a hot turn.
    const start = Math.max(Math.floor(startedAt / 1000) * 1000, (this.billedThrough.get(sessionId) ?? 0) + 1);
    const promptId = billing?.ledger.start(billing.orderId, sessionId, billing.phase, start);
    this.chunkBuffers.set(sessionId, []);
    if (opts?.onActivity) this.activityListeners.set(sessionId, opts.onActivity);
    const idleMs = opts?.idleTimeoutMs && opts.idleTimeoutMs > 0 ? opts.idleTimeoutMs : 0;
    let settledBufferedText = '';
    let settledDisposePromise: Promise<void> | null = null;
    const watchdog = idleMs
      ? createPromptIdleWatchdog({
        sessionId, idleMs, startedAtMs: startedAt, isClosed: () => this.closed,
        orphanedTaskSettleMs: opts?.orphanedTaskSettleMs,
        hasTerminalHint: () => hasTerminalWorkerDirective((this.chunkBuffers.get(sessionId) ?? []).join('')),
        probeActivity: opts?.probeActivity ? () => opts.probeActivity!({ startedAtMs: startedAt }) : undefined,
        onExtended: (activity, remainingMs) => {
          if (activity) {
            const snippet = activity.slice(0, 180);
            try { opts?.onActivity?.(snippet); } catch {}
            try { this.opts.onActivity?.(snippet); } catch {}
          }
          this.opts.logger?.info('ACP prompt idle extended by external activity', { sessionId, activity: activity ?? 'external', remainingMs });
        },
        onOrphanedTaskCompleted: completion => {
          settledBufferedText = (this.chunkBuffers.get(sessionId) ?? []).join('');
          this.opts.logger?.warn('ACP prompt completed turn with unclosed background task(s); settling cleanly', {
            sessionId, unclosedTaskIds: completion.unclosedTaskIds,
          });
          settledDisposePromise = this.dispose();
        },
        onStalled: () => { void this.dispose(); },
      })
      : null;
    if (watchdog) this.idleResetters.set(sessionId, { reset: watchdog.touch, anySession: Boolean(opts?.anySessionResetsIdle) });
    let res: Record<string, unknown> | undefined;
    let costCny: number | null = null;
    let text = '';
    let usage: AcpUsage | null = null;
    try {
      res = await this.request<Record<string, unknown>>('session/prompt', { sessionId, prompt: blocks }, opts?.timeoutMs);
      text = (this.chunkBuffers.get(sessionId) ?? []).join('') || (typeof res?.text === 'string' ? res.text : '');
      usage = parseUsage(res?.usage);
    } catch (err) {
      const settled = watchdog?.getSettledCompletion();
      if (!settled) throw watchdog?.getStalledError() ?? err;
      await settledDisposePromise;
      text = settledBufferedText && hasTerminalWorkerDirective(settledBufferedText) ? settledBufferedText : (settled.text || settledBufferedText);
      res = { stopReason: 'end_turn' };
    } finally {
      watchdog?.stop();
      this.idleResetters.delete(sessionId);
      this.chunkBuffers.delete(sessionId);
      this.activityListeners.delete(sessionId);
      const window = { sessionId, start, end: Math.max(start, Date.now()) };
      this.billedThrough.set(sessionId, window.end);
      const rate = opts?.usdToCny ?? config.usdToCny;
      const estimate = computeAcpUsageCostCny(opts?.model ?? '', usage, { pricing: config, usdToCny: rate });
      let charge: PromptCharge | undefined;
      try {
        const amounts = await pricePrompts([window], homeDir, { ...config, usdToCny: rate });
        charge = amounts.get(window);
      } catch (error) {
        this.opts.logger?.warn('Unable to price ACP transcript', { sessionId, error: String(error) });
      }
      costCny = charge?.cny ?? estimate;
      if (billing && promptId !== undefined) billing.ledger.post(promptId, charge, { end: window.end, estimate });
    }
    return {
      sessionId, stopReason: typeof res?.stopReason === 'string' ? res.stopReason : 'end_turn', text,
      usage: usage ?? ZERO_USAGE, costCny, durationMs: Date.now() - startedAt,
    };
  }
  async closeSession(sessionId: string): Promise<void> { if (this.isAlive()) { try { await this.request('session/close', { sessionId }, 5000); } catch {} } }
  async dispose(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    this.handleProcessExit('ACP client disposed');
    this.retrySleepCancel?.();
    if (!proc) return;
    await this.terminateProcess(proc);
  }
}

export class AcpTriageSessionPool {
  private readonly opts: AcpTriagePoolOptions;
  private readonly slots = new Map<string, PoolSlot>();
  private readonly openingClients = new Set<AcpRpcClient>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly bypassNextCache = new Set<string>();
  private closed = false;
  constructor(options: AcpTriagePoolOptions = {}) { this.opts = options; }
  prompt(input: AcpTriagePoolPromptInput): Promise<AcpTriagePromptResult> {
    if (this.closed) return Promise.reject(new Error('AcpTriageSessionPool closed'));
    const prev = this.queues.get(input.appId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => this.runSerializedPrompt(input));
    const tracked = run.then(() => {}, () => {}).finally(() => { if (this.queues.get(input.appId) === tracked) this.queues.delete(input.appId); });
    this.queues.set(input.appId, tracked);
    return run;
  }
  private async openFreshSlot(input: AcpTriagePoolPromptInput, bypassCache = false): Promise<PoolSlot> {
    if (this.closed) throw new Error('AcpTriageSessionPool closed');
    let agyBin = this.opts.agyBin;
    let env: Readonly<Record<string, string | undefined>> | undefined;
    let effectiveModel = input.model;
    let accountSlot: number | null = null;
    let executionSource: ResolvedExecution['source'] | null = null;
    if (this.opts.accountResolver) {
      const resolved = await this.opts.accountResolver(input.model, {
        bypassCache,
        ...(input.excludeSlots?.size ? { excludeSlots: input.excludeSlots } : {}),
      });
      if (resolved.exhausted || resolved.source === 'exhausted') {
        throw new QuotaExhaustedError(input.model, null, resolved.exhaustedReason);
      }
      if (!agyBin && resolved.bin) agyBin = resolved.bin;
      env = resolved.env;
      effectiveModel = resolved.model;
      accountSlot = resolved.slot;
      executionSource = resolved.source;
    } else if (!this.opts.agyBin && !this.opts.spawnImpl && this.opts.executionResolver) {
      const resolved = await resolveExecution({
        purpose: 'triage',
        model: input.model,
        appId: input.appId,
        homeDir: this.opts.homeDir ?? resolveHomeDir(),
        fallbackModel: DEFAULT_TRIAGE_MODEL || null,
        bypassCache,
        ...(input.excludeSlots?.size ? { excludeSlots: input.excludeSlots } : {}),
      }, this.opts.executionResolver);
      if (resolved.exhausted || resolved.source === 'exhausted') {
        throw new QuotaExhaustedError(input.model, DEFAULT_TRIAGE_MODEL || null, resolved.exhaustedReason);
      }
      if (resolved.bin) agyBin = resolved.bin;
      env = resolved.env;
      effectiveModel = resolved.model;
      accountSlot = resolved.slot;
      executionSource = resolved.source;
    }
    if (this.closed) throw new Error('AcpTriageSessionPool closed');
    const client = new AcpRpcClient({
      agyBin, homeDir: this.opts.homeDir, cwd: input.cwd, env,
      includeDefaultCustomizations: false, dangerouslySkipPermissions: false,
      requestTimeoutMs: this.opts.requestTimeoutMs,
      authBootRetries: this.opts.authBootRetries,
      authBootRetryDelayMs: this.opts.authBootRetryDelayMs,
      logger: this.opts.logger, spawnImpl: this.opts.spawnImpl,
    });
    this.openingClients.add(client);
    try {
      await client.initialize();
      const session = await client.newSession({ cwd: input.cwd, systemPromptAppend: input.systemPromptAppend });
      if (effectiveModel.trim()) await client.setModel(session.sessionId, effectiveModel);
      if (this.closed) throw new Error('AcpTriageSessionPool closed');
      return {
        client, sessionId: session.sessionId, model: input.model, effectiveModel,
        systemPromptAppend: input.systemPromptAppend ?? '', cwd: input.cwd, turnCount: 0,
        accountSlot, executionSource, resolvedAtMs: Date.now(),
      };
    } catch (err) {
      await client.dispose();
      if (!this.closed && isAcpAuthRequiredError(err)) {
        this.bypassNextCache.add(input.appId);
        const msg = err instanceof Error ? err.message : String(err);
        throw new AgentResponseFailureError('soft_failure', msg, { model: effectiveModel, accountSlot });
      }
      throw err;
    } finally {
      this.openingClients.delete(client);
    }
  }
  private async evictSlot(appId: string, expected?: PoolSlot): Promise<void> {
    const current = this.slots.get(appId);
    if (current && (!expected || current === expected)) this.slots.delete(appId);
    const target = expected ?? current;
    if (target) await target.client.dispose();
  }
  private async ensureSlot(input: AcpTriagePoolPromptInput): Promise<PoolSlot> {
    if (this.closed) throw new Error('AcpTriageSessionPool closed');
    const maxTurns = Math.max(1, input.maxSessionTurns ?? 25);
    const sysAppend = input.systemPromptAppend ?? '';
    const existing = this.slots.get(input.appId);
    if (existing && existing.client.isAlive()) {
      const familyChanged = classifyModelFamily(existing.effectiveModel) !== classifyModelFamily(input.model);
      const slotExcluded = existing.accountSlot !== null && Boolean(input.excludeSlots?.has(existing.accountSlot));
      const rotate = slotExcluded || existing.turnCount >= maxTurns || existing.model !== input.model || existing.systemPromptAppend !== sysAppend || existing.cwd !== input.cwd;
      if (!rotate) return existing;
      if (familyChanged || slotExcluded) {
        await this.evictSlot(input.appId, existing);
      } else {
        await existing.client.closeSession(existing.sessionId);
        try {
          const next = await existing.client.newSession({ cwd: input.cwd, systemPromptAppend: sysAppend });
          const nextEffectiveModel = existing.model === input.model ? existing.effectiveModel : input.model;
          if (nextEffectiveModel.trim()) await existing.client.setModel(next.sessionId, nextEffectiveModel);
          Object.assign(existing, { sessionId: next.sessionId, model: input.model, effectiveModel: nextEffectiveModel, systemPromptAppend: sysAppend, cwd: input.cwd, turnCount: 0 });
          return existing;
        } catch { await this.evictSlot(input.appId, existing); }
      }
    } else if (existing) { await this.evictSlot(input.appId, existing); }
    const bypassCache = this.bypassNextCache.delete(input.appId);
    const fresh = await this.openFreshSlot(input, bypassCache);
    if (this.closed) { await fresh.client.dispose(); throw new Error('AcpTriageSessionPool closed'); }
    this.slots.set(input.appId, fresh);
    return fresh;
  }
  private async runSerializedPrompt(input: AcpTriagePoolPromptInput): Promise<AcpTriagePromptResult> {
    const slot = await this.ensureSlot(input);
    try {
      const res = await slot.client.prompt(slot.sessionId, input.blocks, { model: slot.effectiveModel, timeoutMs: input.timeoutMs });
      const softFailure = detectAcpSoftFailure(res.text);
      const validationFailure = softFailure ? null : (input.validateResponse?.(res) ?? null);
      const failure = softFailure ?? validationFailure;
      if (failure) {
        this.bypassNextCache.add(input.appId);
        throw new AgentResponseFailureError(softFailure ? 'soft_failure' : 'malformed_response', failure, {
          responseText: res.text,
          model: slot.effectiveModel,
          accountSlot: slot.accountSlot,
          sessionId: slot.sessionId,
          stopReason: res.stopReason,
          costCny: res.costCny,
        });
      }
      slot.turnCount += 1;
      return {
        ...res,
        effectiveModel: slot.effectiveModel,
        accountSlot: slot.accountSlot,
        executionSource: slot.executionSource,
      };
    } catch (err) {
      await this.evictSlot(input.appId, slot);
      throw err;
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    const entries = [...this.slots.values()];
    const opening = [...this.openingClients];
    this.slots.clear();
    this.openingClients.clear();
    await Promise.allSettled([
      ...entries.map(async s => { await s.client.closeSession(s.sessionId); await s.client.dispose(); }),
      ...opening.map(c => c.dispose()),
    ]);
  }
}
