import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentRunnerKind, DaemonLogger } from './types';
import { createPromptIdleWatchdog, type AcpExternalActivityProbeResult } from './worker-activity';

export interface RunnerImageAttachment {
  readonly mimeType: string;
  readonly data: string;
}

export interface RunnerPromptInput {
  readonly runner: AgentRunnerKind;
  readonly cwd: string;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly images?: readonly RunnerImageAttachment[];
  readonly model?: string | null;
  readonly resumeSessionId?: string | null;
  readonly runnerCommand?: string | null;
  readonly bin?: string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
  readonly idleTimeoutMs?: number;
  readonly allowWrite?: boolean;
  readonly signal?: AbortSignal;
  readonly onActivity?: (snippet: string) => void;
  readonly onSessionId?: (sessionId: string) => void;
  readonly probeActivity?: () => Promise<AcpExternalActivityProbeResult | null> | AcpExternalActivityProbeResult | null;
  readonly logger?: DaemonLogger;
  readonly spawnImpl?: CliRunnerSpawnFn;
}

export interface RunnerPromptResult {
  readonly text: string;
  readonly sessionId: string | null;
  readonly costUsd: number | null;
  readonly exitCode: number;
  readonly durationMs: number;
}

export interface CliRunnerProcessLike {
  readonly stdin?: { write(chunk: string | Uint8Array): unknown; flush?(): unknown; end?(): unknown } | null;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | null;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export type CliRunnerSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd?: string; readonly env?: Readonly<Record<string, string | undefined>> },
) => CliRunnerProcessLike;

const defaultSpawn: CliRunnerSpawnFn = (cmd, opts) =>
  Bun.spawn([...cmd], {
    cwd: opts.cwd,
    env: opts.env ? { ...process.env, ...opts.env } : undefined,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  }) as unknown as CliRunnerProcessLike;

function extForMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('png')) return '.png';
  if (lower.includes('webp')) return '.webp';
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  return '.bin';
}

interface ParsedClaudeOutput {
  readonly text: string;
  readonly sessionId: string | null;
  readonly costUsd: number | null;
  readonly isError: boolean;
  readonly parsedStructured: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function readSessionId(obj: Record<string, unknown>): string | null {
  if (typeof obj.session_id === 'string' && obj.session_id.trim()) return obj.session_id.trim();
  if (typeof obj.sessionId === 'string' && obj.sessionId.trim()) return obj.sessionId.trim();
  return null;
}

function readCostUsd(obj: Record<string, unknown>): number | null {
  const raw = typeof obj.total_cost_usd === 'number'
    ? obj.total_cost_usd
    : (typeof obj.costUsd === 'number' ? obj.costUsd : null);
  return raw !== null && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

function extractAssistantTextBlocks(obj: Record<string, unknown>): string[] {
  const msg = isRecord(obj.message) ? obj.message : null;
  if (!msg || !Array.isArray(msg.content)) return [];
  const texts: string[] = [];
  for (const item of msg.content) {
    if (isRecord(item) && item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      texts.push(item.text);
    }
  }
  return texts;
}

function summarizeClaudeToolUse(name: string, input: unknown): string {
  if (isRecord(input)) {
    const filePath = typeof input.file_path === 'string' ? input.file_path : (typeof input.path === 'string' ? input.path : '');
    if (filePath.trim()) return `${name} ${path.basename(filePath.trim())}`.slice(0, 140);
    const cmd = typeof input.command === 'string' ? input.command.trim().replace(/\s+/g, ' ') : '';
    if (cmd) return `${name}: ${cmd}`.slice(0, 140);
    const pattern = typeof input.pattern === 'string' ? input.pattern.trim() : '';
    if (pattern) return `${name}: ${pattern}`.slice(0, 140);
  }
  return name.slice(0, 140);
}

function extractClaudeStreamActivity(obj: Record<string, unknown>): string | null {
  const type = typeof obj.type === 'string' ? obj.type : '';
  if (type === 'assistant') {
    const msg = isRecord(obj.message) ? obj.message : null;
    if (msg && Array.isArray(msg.content)) {
      let lastTool: string | null = null;
      let lastText: string | null = null;
      let hasThinking = false;
      for (const item of msg.content) {
        if (!isRecord(item)) continue;
        if (item.type === 'tool_use' && typeof item.name === 'string' && item.name.trim()) {
          lastTool = summarizeClaudeToolUse(item.name.trim(), item.input);
        } else if (item.type === 'text' && typeof item.text === 'string') {
          const line = item.text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).at(-1);
          if (line) lastText = line.slice(0, 140);
        } else if (item.type === 'thinking') {
          hasThinking = true;
        }
      }
      if (lastTool) return lastTool;
      if (lastText) return lastText;
      if (hasThinking) return 'Thinking…';
    }
    return null;
  }
  if (type === 'system' && obj.subtype === 'init') return 'Claude session initialized';
  return null;
}

function extractResultText(obj: Record<string, unknown>): string | null {
  if (typeof obj.result === 'string') return obj.result;
  if (typeof obj.text === 'string') return obj.text;
  if (Array.isArray(obj.errors)) {
    const errs = obj.errors.filter((e): e is string => typeof e === 'string' && e.trim().length > 0);
    if (errs.length > 0) return errs.join('; ');
  }
  return null;
}

export function parseClaudeJsonOutput(raw: string): ParsedClaudeOutput {
  const trimmed = raw.trim();
  if (!trimmed) return { text: '', sessionId: null, costUsd: null, isError: false, parsedStructured: false };

  const inspectSingle = (parsed: Record<string, unknown>): ParsedClaudeOutput => {
    const resultText = extractResultText(parsed);
    const assistantText = parsed.type === 'assistant' ? extractAssistantTextBlocks(parsed).join('\n') : null;
    const text = resultText ?? (assistantText || trimmed);
    return {
      text,
      sessionId: readSessionId(parsed),
      costUsd: readCostUsd(parsed),
      isError: parsed.is_error === true,
      parsedStructured: resultText !== null || assistantText !== null,
    };
  };

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed)) return inspectSingle(parsed);
    } catch {}
  }

  let sessionId: string | null = null;
  let costUsd: number | null = null;
  let resultText: string | null = null;
  let isError = false;
  let parsedAnyJson = false;
  const assistantTexts: string[] = [];

  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(clean) as unknown;
      if (!isRecord(parsed)) continue;
      parsedAnyJson = true;
      const sid = readSessionId(parsed);
      if (sid) sessionId = sid;
      const cost = readCostUsd(parsed);
      if (cost !== null) costUsd = cost;
      if (parsed.type === 'assistant') {
        assistantTexts.push(...extractAssistantTextBlocks(parsed));
      }
      if (parsed.type === 'result' || typeof parsed.result === 'string') {
        const candidate = extractResultText(parsed);
        if (candidate !== null) resultText = candidate;
        if (typeof parsed.is_error === 'boolean') isError = parsed.is_error;
      }
    } catch {}
  }

  if (parsedAnyJson) {
    const text = resultText ?? (assistantTexts.length > 0 ? assistantTexts.join('\n').trim() : '');
    return { text: text || trimmed, sessionId, costUsd, isError, parsedStructured: resultText !== null || assistantTexts.length > 0 };
  }
  return { text: trimmed, sessionId: null, costUsd: null, isError: false, parsedStructured: false };
}

function parseGenericCommandOutput(raw: string): { text: string; sessionId: string | null; costUsd: number | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { text: '', sessionId: null, costUsd: null };
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed.text === 'string' || typeof parsed.result === 'string') {
        const text = typeof parsed.text === 'string' ? parsed.text : String(parsed.result ?? '');
        const sessionId = typeof parsed.sessionId === 'string'
          ? parsed.sessionId.trim() || null
          : (typeof parsed.session_id === 'string' ? parsed.session_id.trim() || null : null);
        const rawCost = typeof parsed.costUsd === 'number'
          ? parsed.costUsd
          : (typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : null);
        const costUsd = rawCost !== null && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
        return { text, sessionId, costUsd };
      }
    } catch {}
  }
  return { text: trimmed, sessionId: null, costUsd: null };
}

async function readStreamWithActivity(
  stream: ReadableStream<Uint8Array> | null | undefined,
  onChunk?: (chunk: string) => void,
): Promise<string> {
  if (!stream) return '';
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let acc = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      acc += chunk;
      onChunk?.(chunk);
    }
    const tail = decoder.decode();
    if (tail) {
      acc += tail;
      onChunk?.(tail);
    }
  } finally {
    reader.releaseLock();
  }
  return acc;
}

export async function runCliAgentPrompt(input: RunnerPromptInput): Promise<RunnerPromptResult> {
  if (input.runner === 'agy-acp') {
    throw new Error("Runner 'agy-acp' must be executed via AcpRpcClient / AcpTriageSessionPool");
  }
  const startedAt = Date.now();
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-runner-'));
  const promptFile = path.join(tempDir, 'prompt.md');
  const imagePaths: string[] = [];

  try {
    for (let i = 0; i < (input.images?.length ?? 0); i += 1) {
      const img = input.images![i]!;
      const imgPath = path.join(tempDir, `image-${i + 1}${extForMime(img.mimeType)}`);
      writeFileSync(imgPath, Buffer.from(img.data, 'base64'));
      imagePaths.push(imgPath);
    }
    const imageNote = imagePaths.length > 0 && input.runner !== 'amp-orb'
      ? `\n\nAttached evidence images saved locally:\n${imagePaths.map(p => `- ${p}`).join('\n')}`
      : '';
    const fullPrompt = `${input.systemPrompt?.trim() ? `${input.systemPrompt.trim()}\n\n` : ''}${input.prompt}${imageNote}`;
    writeFileSync(promptFile, fullPrompt, 'utf8');

    const model = input.model?.trim() || '';
    const resumeSid = input.resumeSessionId?.trim() || '';
    let cmd: string[];
    const extraEnv: Record<string, string | undefined> = {
      ...(input.env ?? {}),
      SHIPBOX_CWD: input.cwd,
      SHIPBOX_PROMPT_FILE: promptFile,
      ...(model ? { SHIPBOX_MODEL: model } : {}),
      ...(resumeSid ? { SHIPBOX_RESUME_SESSION_ID: resumeSid } : {}),
      ...(imagePaths.length > 0 ? { SHIPBOX_IMAGE_FILES: imagePaths.join('\n') } : {}),
    };

    if (input.runner === 'claude') {
      const bin = input.bin?.trim() || process.env.SHIPBOX_CLAUDE_BIN?.trim() || 'claude';
      cmd = [bin, '-p', '--output-format', 'stream-json', '--verbose'];
      if (model) cmd.push('--model', model);
      if (resumeSid) cmd.push('--resume', resumeSid);
      if (input.allowWrite) cmd.push('--dangerously-skip-permissions');
    } else if (input.runner === 'amp-orb') {
      // `amp -ox --stream-json` starts an Amp thread in an orb of the Amp project matching the cwd's Git remote
      // and streams Claude Code-compatible JSON until the turn ends; session_id is the thread ID (T-...).
      const bin = input.bin?.trim() || process.env.SHIPBOX_AMP_BIN?.trim() || 'amp';
      cmd = [bin, '-ox', '--stream-json', '--no-archive-after-execute', '--label', 'shipbox'];
      if (model) cmd.push('--model', model);
      for (const imgPath of imagePaths) cmd.push('--attach', imgPath);
    } else if (input.runner === 'codex') {
      const bin = input.bin?.trim() || process.env.SHIPBOX_CODEX_BIN?.trim() || 'codex';
      cmd = [bin, 'exec', '-C', input.cwd];
      if (model) cmd.push('-m', model);
      if (input.allowWrite) cmd.push('--full-auto');
      for (const imgPath of imagePaths) cmd.push('-i', imgPath);
      cmd.push('-');
    } else {
      const shellCmd = input.runnerCommand?.trim();
      if (!shellCmd) {
        throw new Error("dispatch.runner is 'command' but dispatch.runnerCommand is not configured");
      }
      cmd = ['sh', '-lc', shellCmd];
    }

    const spawn = input.spawnImpl ?? defaultSpawn;
    const proc = spawn(cmd, { cwd: input.cwd, env: extraEnv });

    if (proc.stdin) {
      proc.stdin.write(fullPrompt);
      proc.stdin.flush?.();
      proc.stdin.end?.();
    }

    let abortedReason: string | null = null;
    const killProc = (reason: string) => {
      if (abortedReason) return;
      abortedReason = reason;
      try { proc.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 1500).unref?.();
    };

    const onAbort = () => killProc('Aborted by signal');
    if (input.signal?.aborted) killProc('Aborted by signal');
    else input.signal?.addEventListener('abort', onAbort, { once: true });

    let totalTimer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const idleWatchdog = input.idleTimeoutMs && input.idleTimeoutMs > 0
      ? createPromptIdleWatchdog({
        sessionId: `${input.runner}-cli`,
        idleMs: input.idleTimeoutMs,
        startedAtMs: startedAt,
        isClosed: () => finished || Boolean(abortedReason),
        unrefTimer: true,
        stalledMessage: `Runner idle timed out after ${input.idleTimeoutMs}ms`,
        probeActivity: input.probeActivity,
        onExtended: (activity, remainingMs) => {
          if (activity) input.onActivity?.(activity.slice(0, 140));
          input.logger?.info('CLI runner idle extended by external activity', {
            runner: input.runner,
            activity: activity ?? 'external',
            remainingMs,
          });
        },
        onStalled: err => killProc(err.message),
      })
      : null;
    if (input.timeoutMs > 0) {
      totalTimer = setTimeout(() => killProc(`Runner timed out after ${input.timeoutMs}ms`), input.timeoutMs);
      totalTimer.unref?.();
    }

    let emittedSessionId: string | null = null;
    let claudeStdoutBuf = '';
    const processClaudeLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) return;
      if (line.startsWith('{')) {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (isRecord(parsed)) {
            const sid = readSessionId(parsed);
            if (sid && sid !== emittedSessionId) {
              emittedSessionId = sid;
              try { input.onSessionId?.(sid); } catch {}
            }
            const activity = extractClaudeStreamActivity(parsed);
            if (activity) input.onActivity?.(activity);
            return;
          }
        } catch {}
      }
      input.onActivity?.(line.slice(0, 140));
    };

    const onGenericChunk = (chunk: string) => {
      idleWatchdog?.touch();
      const line = chunk.split(/\r?\n/).map(l => l.trim()).filter(Boolean).at(-1);
      if (line) input.onActivity?.(line.slice(0, 140));
    };

    const streamJson = input.runner === 'claude' || input.runner === 'amp-orb';
    const onStdoutChunk = streamJson
      ? (chunk: string) => {
        idleWatchdog?.touch();
        claudeStdoutBuf += chunk;
        const lines = claudeStdoutBuf.split(/\r?\n/);
        claudeStdoutBuf = lines.pop() ?? '';
        for (const line of lines) processClaudeLine(line);
      }
      : onGenericChunk;

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        readStreamWithActivity(proc.stdout, onStdoutChunk),
        readStreamWithActivity(proc.stderr, onGenericChunk),
        proc.exited,
      ]);
      if (streamJson && claudeStdoutBuf.trim()) {
        processClaudeLine(claudeStdoutBuf);
        claudeStdoutBuf = '';
      }
      if (abortedReason) {
        throw new Error(abortedReason);
      }
      const claudeParsed = streamJson ? parseClaudeJsonOutput(stdout) : null;
      if (exitCode !== 0) {
        const structuredErr = claudeParsed?.parsedStructured && claudeParsed.text.trim() ? claudeParsed.text.trim() : '';
        const detail = (stderr.trim() || structuredErr || stdout.trim()).slice(-400) || `exit code ${exitCode}`;
        throw new Error(`Runner '${input.runner}' failed (${exitCode}): ${detail}`);
      }
      if (claudeParsed?.isError) {
        const detail = (claudeParsed.text.trim() || stderr.trim() || 'unknown error').slice(-400);
        throw new Error(`Runner '${input.runner}' failed: ${detail}`);
      }
      const parsed = claudeParsed ?? parseGenericCommandOutput(stdout);
      return {
        text: parsed.text,
        sessionId: parsed.sessionId ?? emittedSessionId,
        costUsd: parsed.costUsd,
        exitCode,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      finished = true;
      if (totalTimer) clearTimeout(totalTimer);
      idleWatchdog?.stop();
      input.signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}
