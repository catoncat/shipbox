import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentRunnerKind, DaemonLogger } from './types';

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

function parseClaudeJsonOutput(raw: string): { text: string; sessionId: string | null; costUsd: number | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { text: '', sessionId: null, costUsd: null };
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const text = typeof parsed.result === 'string'
      ? parsed.result
      : (typeof parsed.text === 'string' ? parsed.text : trimmed);
    const sessionId = typeof parsed.session_id === 'string' && parsed.session_id.trim()
      ? parsed.session_id.trim()
      : (typeof parsed.sessionId === 'string' && parsed.sessionId.trim() ? parsed.sessionId.trim() : null);
    const rawCost = typeof parsed.total_cost_usd === 'number'
      ? parsed.total_cost_usd
      : (typeof parsed.costUsd === 'number' ? parsed.costUsd : null);
    const costUsd = rawCost !== null && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;
    return { text, sessionId, costUsd };
  } catch {
    return { text: trimmed, sessionId: null, costUsd: null };
  }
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
    const imageNote = imagePaths.length > 0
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
      cmd = [bin, '-p', '--output-format', 'json'];
      if (model) cmd.push('--model', model);
      if (resumeSid) cmd.push('--resume', resumeSid);
      if (input.allowWrite) cmd.push('--dangerously-skip-permissions');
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
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const resetIdle = () => {
      if (!input.idleTimeoutMs || input.idleTimeoutMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => killProc(`Runner idle timed out after ${input.idleTimeoutMs}ms`), input.idleTimeoutMs);
      idleTimer.unref?.();
    };
    if (input.timeoutMs > 0) {
      totalTimer = setTimeout(() => killProc(`Runner timed out after ${input.timeoutMs}ms`), input.timeoutMs);
      totalTimer.unref?.();
    }
    resetIdle();

    const onChunk = (chunk: string) => {
      resetIdle();
      const line = chunk.split(/\r?\n/).map(l => l.trim()).filter(Boolean).at(-1);
      if (line) input.onActivity?.(line.slice(0, 140));
    };

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        readStreamWithActivity(proc.stdout, onChunk),
        readStreamWithActivity(proc.stderr, onChunk),
        proc.exited,
      ]);
      if (abortedReason) {
        throw new Error(abortedReason);
      }
      if (exitCode !== 0) {
        const detail = (stderr || stdout).trim().slice(-400) || `exit code ${exitCode}`;
        throw new Error(`Runner '${input.runner}' failed (${exitCode}): ${detail}`);
      }
      const parsed = input.runner === 'claude'
        ? parseClaudeJsonOutput(stdout)
        : parseGenericCommandOutput(stdout);
      return {
        text: parsed.text,
        sessionId: parsed.sessionId,
        costUsd: parsed.costUsd,
        exitCode,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      if (totalTimer) clearTimeout(totalTimer);
      if (idleTimer) clearTimeout(idleTimer);
      input.signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}
