import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { UsageTurn } from '../../types';
import { isoToLocalDay } from '../pricing';
import {
  type AdapterScanResult,
  isLaterIso,
  nonNegativeInt,
  normalizeIsoUtc,
  normalizeWorkspacePath,
  type SessionMeta,
} from './types';

// Amp threads live on ampcode.com, not on disk, so they cannot be discovered by scanning: callers name the
// threads to bill (`T-...` IDs), and each one is read with `amp threads export`, which works on any machine
// signed in to Amp, including orbs. Amp's per-message usage splits input, cache reads, and cache writes like
// the Anthropic API, so it prices with the same rules as the other agents.

export interface AmpAdapterOptions {
  readonly threadIds?: readonly string[];
  /** Returns the parsed `amp threads export <id>` JSON. Defaults to running the `amp` CLI. */
  readonly exportThread?: (threadId: string) => unknown;
}

const AMP_THREAD_ID_RE = /^T-[0-9a-f-]{8,}$/i;

export function isAmpThreadId(id: string): boolean {
  return AMP_THREAD_ID_RE.test(id.trim());
}

// Asynchronous, because the daemon keeps serving requests while a long thread downloads.
async function ampThreads(...args: string[]): Promise<string> {
  const bin = process.env.SHIPBOX_AMP_BIN?.trim() || 'amp';
  const { stdout } = await promisify(execFile)(bin, ['threads', ...args], {
    encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: 120_000,
  });
  return stdout;
}

const exportWithCli = async (threadId: string): Promise<unknown> => JSON.parse(await ampThreads('export', threadId));

/** Amp credits charged in [start, end), in USD. Null when the report shows no amount. Model use paid by the user's own subscription is not in it. */
export async function readAmpCredits(threadId: string, start: number, end: number): Promise<number | null> {
  const report = await ampThreads('usage', threadId, '--details',
    '--start', new Date(start).toISOString(), '--end', new Date(end).toISOString());
  const amount = /^Cost: \$([\d,]+(?:\.\d+)?)\s*$/m.exec(report)?.[1];
  return amount === undefined ? null : Number(amount.replaceAll(',', ''));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function workspacePathsOf(thread: Record<string, unknown>): string[] {
  const env = isRecord(thread.env) && isRecord(thread.env.initial) ? thread.env.initial : null;
  const trees = env && Array.isArray(env.trees) ? env.trees : [];
  const out = new Set<string>();
  for (const tree of trees) {
    if (!isRecord(tree)) continue;
    if (typeof tree.uri === 'string' && tree.uri.trim()) out.add(normalizeWorkspacePath(tree.uri));
    // Orb checkouts all sit at /home/user/workspace/repo, so the repository URL is what names the project.
    const repo = isRecord(tree.repository) ? tree.repository : null;
    if (repo && typeof repo.url === 'string' && repo.url.trim()) out.add(repo.url.trim().replace(/\.git$/, ''));
  }
  return [...out];
}

export async function scanAmp(options: AmpAdapterOptions = {}): Promise<AdapterScanResult> {
  const exportThread = options.exportThread ?? exportWithCli;
  const ids = [...new Set((options.threadIds ?? []).map(s => s.trim()).filter(isAmpThreadId))];
  const sessions: SessionMeta[] = [];
  const turns: UsageTurn[] = [];
  const warnings: string[] = [];

  for (const threadId of ids) {
    let thread: unknown;
    try {
      thread = await exportThread(threadId);
    } catch (err) {
      const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
      warnings.push(`amp: cannot export thread ${threadId}: ${msg}`);
      continue;
    }
    if (!isRecord(thread) || !Array.isArray(thread.messages)) {
      warnings.push(`amp: thread ${threadId} export has no messages`);
      continue;
    }
    const sessionId = typeof thread.id === 'string' && thread.id.trim() ? thread.id.trim() : threadId;
    const title = typeof thread.title === 'string' ? thread.title.trim().slice(0, 120) : '';
    const workspacePaths = workspacePathsOf(thread);
    let lastModifiedIso = '';

    for (const message of thread.messages) {
      if (!isRecord(message) || !isRecord(message.usage)) continue;
      const usage = message.usage;
      const model = typeof usage.model === 'string' ? usage.model.trim() : '';
      const rawTs = typeof usage.timestamp === 'string'
        ? usage.timestamp
        : typeof message.createdAt === 'string' ? message.createdAt : '';
      const timestampIso = normalizeIsoUtc(rawTs);
      if (!model || !timestampIso) continue;
      if (isLaterIso(timestampIso, lastModifiedIso)) lastModifiedIso = timestampIso;
      turns.push({
        agent: 'amp',
        sessionId,
        workspacePaths,
        title,
        timestampIso,
        localDay: isoToLocalDay(timestampIso),
        model,
        inputTokens: nonNegativeInt(usage.inputTokens),
        cacheReadTokens: nonNegativeInt(usage.cacheReadInputTokens),
        cacheWriteTokens: nonNegativeInt(usage.cacheCreationInputTokens),
        outputTokens: nonNegativeInt(usage.outputTokens),
      });
    }
    sessions.push({ agent: 'amp', sessionId, title, workspacePaths, lastModifiedIso });
  }

  return { agent: 'amp', sessions, turns, childrenMap: {}, warnings };
}
