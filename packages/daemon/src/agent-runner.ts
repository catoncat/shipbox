import { localAmpCommand } from './amp-local';
import { ampReadOnly } from './amp-readonly';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { AcpContentBlock } from './acp-client';
import type { AgentRunnerKind, DaemonLogger } from './types';
import { computeTurnUsd, isAmpThreadId, resolvePrice, type GlobalShipboxConfig } from '@shipbox/core';
import { buildSanitizedChildEnv, resolveHomeDir } from './env';
import { killProcessTree } from './exec';
import { pricePrompts } from './prompt-cost';
import { checkResumeFailure, resumeId, type StartupResult } from './runner-resume';
import { createPromptIdleWatchdog, type ActivityProbe } from './worker-activity';
export { MissingRunnerSession } from './runner-resume';

export interface RunnerPromptInput {
  readonly runner: AgentRunnerKind;
  readonly cwd: string;
  readonly customerWorkspace?: string;
  readonly blocks: readonly AcpContentBlock[];
  readonly usdToCny: number;
  readonly pricing?: GlobalShipboxConfig;
  /** Where Codex keeps its sessions, unless env sets another HOME. */
  readonly homeDir?: string;
  readonly tools?: 'default' | 'none' | 'readonly';
  readonly systemPrompt?: string;
  readonly model?: string | null;
  readonly thinkingLevel?: string;
  readonly resumeSessionId?: string | null;
  readonly runnerCommand?: string | null;
  readonly bin?: string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
  readonly idleTimeoutMs?: number;
  readonly allowWrite?: boolean;
  readonly signal?: AbortSignal;
  readonly onActivity?: (snippet: string) => void;
  /** First observable assistant output or tool action, never just a session header. */
  readonly onReceived?: () => void;
  readonly onSessionId?: (sessionId: string) => void;
  /** Called once when a Pi, Codex or Amp process ends, also after a timeout. Null means the cost is unknown. */
  readonly onUsage?: (turns: number, cny: number | null) => void;
  readonly probeActivity?: ActivityProbe;
  readonly logger?: DaemonLogger;
  readonly spawnImpl?: CliRunnerSpawnFn;
}

export interface CliRunnerProcessLike {
  readonly stdin: { write(chunk: string | Uint8Array): unknown; flush?(): unknown; end?(): unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | null;
  readonly exited: Promise<number>;
  kill(signal?: 'SIGTERM' | 'SIGKILL'): void;
  groupAlive?(): boolean;
}

export type CliRunnerSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd?: string; readonly env?: Readonly<Record<string, string | undefined>> },
) => CliRunnerProcessLike;

export function spawnAgent(cmd: readonly string[], opts: Parameters<CliRunnerSpawnFn>[1]) {
  const proc = Bun.spawn([...cmd], {
    cwd: opts.cwd, env: buildSanitizedChildEnv(opts.env),
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', detached: process.platform !== 'win32',
  });
  const { stdin, stdout, stderr, exited } = proc;
  return {
    stdin, stdout, stderr, exited,
    kill: (signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM') => killProcessTree(proc.pid, signal),
    groupAlive() {
      try { return process.platform !== 'win32' && process.kill(-proc.pid, 0); }
      catch { return false; }
    },
  };
}

export async function terminateAgent(proc: CliRunnerProcessLike, graceMs = 1500) {
  try { proc.stdin.end?.(); } catch {}
  try { proc.kill('SIGTERM'); } catch {}
  // A shell can exit even while its descendants still run with redirected output.
  const deadline = Date.now() + graceMs;
  const done = proc.exited.then(() => true, () => true);
  if (await Promise.race([done, delay(graceMs, false, { ref: false })])) {
    while (proc.groupAlive?.() && Date.now() < deadline) await Bun.sleep(20);
    if (!proc.groupAlive?.()) return;
  }
  try { proc.kill('SIGKILL'); } catch {}
}

export async function readAgentStream(
  stream: ReadableStream<Uint8Array>,
  onChunk?: (chunk: string) => void,
  onLine?: (line: string) => void,
) {
  const decoder = new TextDecoder();
  let tail = '';
  function push(chunk: string) {
    if (!chunk) return;
    onChunk?.(chunk);
    if (!onLine) return;
    const lines = (tail + chunk).split('\n');
    tail = lines.pop()!;
    for (const line of lines) if (line.trim()) onLine(line.trim());
  }
  await stream.pipeTo(new WritableStream({ write: data => push(decoder.decode(data, { stream: true })) }));
  push(decoder.decode());
  if (tail.trim()) onLine?.(tail.trim());
}

interface OutputEvent extends StartupResult {
  id?: string;
  agent_mode?: string;
  sessionId?: string;
  costUsd?: number;
  result?: string;
  text?: string;
  thread_id?: string;
  item?: { type?: string; text?: string };
  error?: { message?: string };
  toolName?: string;
  args?: Record<string, unknown>;
  message?: {
    role?: string;
    content?: { type: string; name?: string; input?: Record<string, string>; text?: string; thinking?: string }[];
    stopReason?: string;
    errorMessage?: string;
    model?: string;
    provider?: string;
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      cost?: { total?: number };
    };
  };
}

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function lastLine(text: string) {
  return text.trim().split(/\r?\n/).at(-1)?.trim().slice(0, 140);
}

// Amp and Claude both emit newline-delimited Claude Code events.
class RunnerOutput {
  lines = 0;
  startup?: StartupResult;
  sessionId: string | null = null;
  costCny: number | null = null;
  private result?: string;
  private assistant: string[] = [];
  private piCostUsd = 0;
  observedModel?: string;
  turns = 0;
  isError = false;
  private raw = '';

  constructor(private readonly input: RunnerPromptInput) {}

  consume(line: string) {
    this.lines++;
    if (this.result == null && !this.assistant.length) this.raw += line + '\n';
    let event: OutputEvent;
    try { event = JSON.parse(line); } catch {
      this.input.onActivity?.(line.slice(0, 140));
      return;
    }
    if (!event || typeof event !== 'object') return;
    if (event.type === 'session' && typeof event.id === 'string' && event.id.trim()) {
      if (event.id.trim() !== this.sessionId) {
        this.sessionId = event.id.trim();
        this.input.onSessionId?.(this.sessionId);
      }
      return;
    }
    if (this.input.runner === 'codex') return this.consumeCodex(event);
    if (event.type === 'tool_execution_start') {
      this.input.onReceived?.();
      const args = event.args ?? {};
      const file = args.file_path ?? args.path;
      const cmd = args.command ?? args.pattern;
      let tool = event.toolName ?? 'tool';
      if (typeof file === 'string') tool += ' ' + path.basename(file);
      else if (typeof cmd === 'string') tool += ': ' + String(cmd).trim().replace(/\s+/g, ' ');
      this.input.onActivity?.(tool.slice(0, 140));
      return;
    }
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      const msg = event.message;
      const content = Array.isArray(msg.content) ? msg.content : [];
      const text = content.filter(item => item.type === 'text' && typeof item.text === 'string')
        .map(item => item.text).join('\n').trim();
      this.result = text;
      this.raw = '';
      if (text) this.input.onActivity?.(lastLine(text) ?? '');
      if (this.input.runner === 'pi' && msg.provider?.trim() && msg.model?.trim()) {
        this.observedModel = msg.provider.trim() + '/' + msg.model.trim();
      }
      const usage = msg.usage;
      const tokens = {
        inputTokens: tokenCount(usage?.input),
        outputTokens: tokenCount(usage?.output),
        cacheReadTokens: tokenCount(usage?.cacheRead),
        cacheWriteTokens: tokenCount(usage?.cacheWrite),
      };
      const hasTokens = tokens.inputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens > 0;
      if (hasTokens || usage?.cost?.total) this.turns++;
      if (hasTokens && this.input.pricing) {
        const ratedModel = typeof msg.model === 'string' && msg.model.trim()
          ? msg.model.trim() : (this.input.model?.trim() || '');
        const price = resolvePrice(ratedModel, new Date().toISOString(), this.input.pricing);
        this.piCostUsd += computeTurnUsd(tokens, price);
      } else {
        const cost = usage?.cost?.total;
        if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) this.piCostUsd += cost;
      }
      const usdToCny = this.input.pricing?.usdToCny ?? this.input.usdToCny;
      this.costCny = Math.round(this.piCostUsd * usdToCny * 10000) / 10000;
      if (msg.stopReason && msg.stopReason !== 'stop' && msg.stopReason !== 'toolUse') {
        this.isError = true;
        this.result = msg.errorMessage || text || `Pi agent stopped: ${msg.stopReason}`;
      } else {
        this.input.onReceived?.();
        // Pi retries transient provider errors inside one run; only the final assistant message decides success.
        this.isError = false;
      }
      return;
    }
    if (event.startup_failure_reason) this.startup = event;
    const sid = event.startup_failure_reason ? null : event.session_id ?? event.sessionId;
    if (typeof sid === 'string' && sid.trim() && sid.trim() !== this.sessionId) {
      if (this.input.runner === 'amp' && !isAmpThreadId(sid)) throw new Error('无法核实本工单的 Amp 会话。');
      this.sessionId = sid.trim();
      this.input.onSessionId?.(this.sessionId);
    }
    const cost = event.total_cost_usd ?? event.costUsd;
    if (typeof cost === 'number' && cost >= 0 && Number.isFinite(cost)) {
      this.costCny = Math.round(cost * this.input.usdToCny * 10000) / 10000;
    }
    const errors = Array.isArray(event.errors) && event.errors.length ? event.errors.join('; ') : undefined;
    const answer = event.result ?? event.text ?? errors;
    if (typeof answer === 'string') this.result = answer;
    if (typeof event.is_error === 'boolean') this.isError = event.is_error;

    let tool: string | undefined;
    let summary: string | undefined;
    if (event.type === 'system' && event.subtype === 'init') {
      const amp = this.input.runner === 'amp' || this.input.runner === 'amp-orb';
      if (amp && event.agent_mode?.includes('/')) this.observedModel = event.agent_mode;
      summary = amp ? 'Amp session initialized' : 'Claude session initialized';
    }
    if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      for (const item of event.message.content) {
        if (item.type === 'tool_use' && item.name) {
          const file = item.input?.file_path ?? item.input?.path;
          const cmd = item.input?.command ?? item.input?.pattern;
          tool = item.name;
          if (typeof file === 'string') tool += ' ' + path.basename(file);
          else if (typeof cmd === 'string') tool += ': ' + cmd.trim().replace(/\s+/g, ' ');
        } else if (item.type === 'text' && item.text?.trim()) {
          this.assistant.push(item.text);
          summary = lastLine(item.text);
        } else if (item.type === 'thinking') summary ??= 'Thinking…';
      }
    }
    if (this.result != null || this.assistant.length) this.raw = '';
    if (tool || this.assistant.length) this.input.onReceived?.();
    const activity = tool ?? summary;
    if (activity) this.input.onActivity?.(activity.slice(0, 140));
  }

  private consumeCodex({ type, thread_id: thread, item, error }: OutputEvent) {
    this.raw = '';
    if (item?.type && (type === 'item.started' || type === 'item.completed')) this.input.onReceived?.();
    if (type === 'thread.started' && thread?.trim()) {
      this.sessionId = thread.trim();
      this.input.onSessionId?.(this.sessionId);
    } else if (type === 'item.completed' && item?.type === 'agent_message' && item.text) {
      this.result = item.text;
      this.input.onActivity?.(lastLine(item.text) ?? '');
    } else if (type === 'turn.failed') {
      this.isError = true;
      this.result = error?.message ?? this.result;
    } else if (item?.type) this.input.onActivity?.(item.type);
  }

  get text() {
    return this.result ?? (this.assistant.join('\n').trim() || this.raw.trim());
  }
}

function launch(input: RunnerPromptInput, dir: string, ampSettings?: string) {
  const { runner, cwd, blocks } = input;
  const imagePaths = blocks.filter(b => b.type === 'image').map(({ mimeType, data }, i) => {
    const ext = mimeType.match(/png|webp|jpe?g/i)?.[0].toLowerCase() ?? 'bin';
    const file = path.join(dir, `image-${i + 1}.${ext === 'jpeg' ? 'jpg' : ext}`);
    writeFileSync(file, Buffer.from(data, 'base64'));
    return file;
  });
  const isPi = runner === 'pi';
  const images = imagePaths.length && runner !== 'amp-orb' && !isPi
    ? 'Attached evidence images saved locally:\n' + imagePaths.map(p => '- ' + p).join('\n') : '';
  const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('\n\n');
  const prompt = [isPi ? '' : input.systemPrompt?.trim(), text, images].filter(Boolean).join('\n\n');
  const model = input.model?.trim();
  const resume = resumeId(input);
  const writable = input.allowWrite && input.tools !== 'none' && input.tools !== 'readonly';
  const env: Record<string, string | undefined> = {
    ...input.env, SHIPBOX_CWD: cwd, SHIPBOX_PROMPT_FILE: path.join(dir, 'prompt.md'),
  };
  writeFileSync(env.SHIPBOX_PROMPT_FILE!, prompt);
  if (model) env.SHIPBOX_MODEL = model;
  if (resume) env.SHIPBOX_RESUME_SESSION_ID = resume;
  if (imagePaths.length) env.SHIPBOX_IMAGE_FILES = imagePaths.join('\n');

  const bin = input.bin?.trim();
  let cmd: string[];
  if (runner === 'claude') {
    cmd = [bin || process.env.SHIPBOX_CLAUDE_BIN?.trim() || 'claude', '-p', '--output-format', 'stream-json', '--verbose'];
    if (model) cmd.push('--model', model);
    if (resume) cmd.push('--resume', resume);
    if (input.tools === 'none') cmd.push('--tools', '');
    else if (input.tools === 'readonly') cmd.push('--tools', 'Read,Grep,Glob');
    else if (input.allowWrite) cmd.push('--dangerously-skip-permissions');
  } else if (runner === 'amp') {
    cmd = [...localAmpCommand(bin, model, resume), '-x', '--stream-json'];
    if (!resume) cmd.push('--no-archive-after-execute');
    if (ampSettings) cmd.push('--settings-file', ampSettings);
  } else if (runner === 'amp-orb') {
    cmd = [bin || process.env.SHIPBOX_AMP_BIN?.trim() || 'amp', '-ox', '--stream-json', '--no-archive-after-execute', '--label', 'shipbox'];
    if (model) cmd.push('--model', model);
    for (const file of imagePaths) cmd.push('--attach', file);
  } else if (runner === 'codex') {
    cmd = [bin || process.env.SHIPBOX_CODEX_BIN?.trim() || 'codex', 'exec', '--json', '-C', cwd];
    if (model) cmd.push('-m', model);
    cmd.push('--sandbox', writable ? 'workspace-write' : 'read-only');
    if (writable && input.customerWorkspace) cmd.push('--add-dir', input.customerWorkspace);
    for (const file of imagePaths) cmd.push('-i', file);
    if (resume) cmd.push('resume', resume);
    cmd.push('-');
  } else if (runner === 'pi') {
    cmd = [bin || process.env.SHIPBOX_PI_BIN?.trim() || 'pi', '--mode', 'json'];
    if (model) cmd.push('--model', model);
    cmd.push('--thinking', input.thinkingLevel?.trim() || 'high');
    if (resume) cmd.push('--session', resume);
    if (writable) cmd.push('--approve');
    else {
      // Pi's built-in MCP tools survive a normal --tools allowlist.
      cmd.push('--no-mcp');
      if (input.tools === 'none') cmd.push('--no-tools');
      else cmd.push('--tools', 'read,grep,find,ls');
    }
    const systemPrompt = input.systemPrompt?.trim();
    if (systemPrompt) {
      const systemFile = path.join(dir, 'system-prompt.md');
      writeFileSync(systemFile, systemPrompt);
      cmd.push('--append-system-prompt', systemFile);
    }
    for (const file of imagePaths) cmd.push('@' + file);
  } else {
    const command = input.runnerCommand?.trim();
    if (!command) throw new Error("dispatch.runner is 'command' but dispatch.runnerCommand is not configured");
    cmd = ['sh', '-lc', command];
  }
  const spawn: CliRunnerSpawnFn = input.spawnImpl ?? spawnAgent;
  return { proc: spawn(cmd, { cwd, env }), prompt };
}

export async function runCliAgentPrompt(input: RunnerPromptInput) {
  const { signal, runner, timeoutMs, idleTimeoutMs = 0 } = input;
  if (runner === 'agy-acp') throw new Error("Runner 'agy-acp' must be executed via AcpRpcClient / AcpTriageSessionPool");
  if (signal?.aborted) throw new Error('Aborted by signal');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-runner-'));
  let restricted: Awaited<ReturnType<typeof ampReadOnly>> | undefined;
  try {
    if (runner === 'amp' && !(input.allowWrite && (!input.tools || input.tools === 'default'))) {
      restricted = await ampReadOnly(input.cwd, dir, input.tools === 'readonly');
      if (signal?.aborted) throw new Error('Aborted by signal');
    }
    const { proc, prompt } = launch(input, dir, restricted?.settings);
    if (signal?.aborted) {
      await terminateAgent(proc);
      throw new Error('Aborted by signal');
    }
    const stop = Promise.withResolvers<never>();
    const abort = () => stop.reject(new Error('Aborted by signal'));
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = timeoutMs > 0
      ? setTimeout(() => stop.reject(new Error(`Runner timed out after ${timeoutMs}ms`)), timeoutMs).unref() : undefined;
    const idle = createPromptIdleWatchdog({
      idleMs: idleTimeoutMs, signal, probeActivity: input.probeActivity, onActivity: input.onActivity, logger: input.logger,
      stalledMessage: `Runner idle timed out after ${idleTimeoutMs}ms`, onStalled: stop.reject,
    });

    const stream = runner !== 'command';
    const startedAt = Date.now();
    const output = new RunnerOutput(input);
    let stdout = '';
    let stderr = '';
    const progress = (chunk: string) => {
      idle?.touch();
      const line = lastLine(chunk);
      if (line) input.onActivity?.(line);
    };
    let exitCode: number;
    try {
      proc.stdin.write(prompt);
      proc.stdin.flush?.();
      proc.stdin.end?.();
      const result = Promise.all([
        proc.exited,
        stream
          ? readAgentStream(proc.stdout, idle?.touch, line => output.consume(line))
          : readAgentStream(proc.stdout, chunk => { stdout += chunk; progress(chunk); }),
        proc.stderr && readAgentStream(proc.stderr, chunk => {
          stderr = (stderr + chunk).slice(-400);
          progress(chunk);
        }),
      ]);
      result.catch(() => {});
      [exitCode] = await Promise.race([result, stop.promise]);
    } catch (error) {
      await terminateAgent(proc);
      throw error;
    } finally {
      clearTimeout(timeout);
      idle?.stop();
      signal?.removeEventListener('abort', abort);
      if ((runner === 'codex' || runner === 'amp' || runner === 'amp-orb') && output.sessionId && input.pricing && !signal?.aborted) {
        // Their output has no price. The recorded session names the model and survives a timeout.
        // After an abort the daemon reads it later, so a handoff does not wait for the download.
        const window = { sessionId: output.sessionId, start: startedAt, end: Date.now() };
        const charge = await pricePrompts([window], input.env?.HOME ?? input.homeDir ?? resolveHomeDir(), input.pricing)
          .then(scan => scan.amounts.get(window), error => { input.logger?.warn('Unable to price the session', { runner, error: String(error) }); });
        output.turns = charge?.turns ?? 0;
        output.costCny = charge?.cny ?? null;
      }
      if (runner !== 'claude' && runner !== 'command') input.onUsage?.(output.turns, output.costCny);
    }
    // Non-streaming commands can return plain text or one pretty-printed JSON result.
    if (!stream) output.consume(stdout.trim());
    const { text, sessionId, costCny, isError } = output;
    if (exitCode || (stream && isError)) {
      checkResumeFailure(input, exitCode, stderr, output.lines, output.startup);
      const code = exitCode ? ` (${exitCode})` : '';
      const detail = (exitCode ? stderr.trim() || text : text || stderr.trim()) || `exit code ${exitCode}`;
      throw new Error(`Runner '${runner}' failed${code}: ${detail.slice(-400)}`);
    }
    return { text, sessionId, costCny, ...(output.observedModel && { observedModel: output.observedModel }) };
  } finally {
    restricted?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}
