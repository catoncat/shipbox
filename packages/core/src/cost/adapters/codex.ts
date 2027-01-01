import { readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UsageTurn } from '../../types';
import { isoToLocalDay } from '../pricing';
import {
  type AdapterScanResult,
  isLaterIso,
  nonNegativeInt,
  normalizeIsoUtc,
  normalizeWorkspacePath,
  type SessionMeta,
  streamJsonlLines,
} from './types';

export interface CodexAdapterOptions {
  readonly sessionsDir?: string;
  /** Read only these sessions. Codex ends each file name with the session ID. */
  readonly sessionIds?: readonly string[];
}

interface CumulativeUsage {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

interface RawCodexTurn {
  cwd: string;
  timestampIso: string;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function collectJsonlFiles(rootDir: string, maxDepth: number): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        out.push(full);
      }
    }
  };
  walk(rootDir, 0);
  return out.sort();
}

function readCachedTokens(usage: Record<string, unknown>): number {
  const details = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : undefined;
  return nonNegativeInt(
    usage.cached_input_tokens
      ?? usage.cache_read_input_tokens
      ?? usage.cache_read_tokens
      ?? details?.cached_tokens,
  );
}

function extractUsageTokens(usage: Record<string, unknown>): {
  rawInput: number;
  cached: number;
  cacheWrite: number;
  output: number;
} {
  const rawInput = nonNegativeInt(usage.input_tokens ?? usage.prompt_tokens);
  const cached = readCachedTokens(usage);
  const cacheWrite = nonNegativeInt(usage.cache_creation_input_tokens ?? usage.cache_write_tokens);
  const output = nonNegativeInt(usage.output_tokens ?? usage.completion_tokens)
    || nonNegativeInt(usage.reasoning_output_tokens);
  return { rawInput, cached, cacheWrite, output };
}

export async function scanCodex(options: CodexAdapterOptions = {}): Promise<AdapterScanResult> {
  const sessionsDir = options.sessionsDir ?? path.join(os.homedir(), '.codex', 'sessions');
  const files = collectJsonlFiles(sessionsDir, 6)
    .filter(file => !options.sessionIds || options.sessionIds.some(id => file.endsWith(`-${id}.jsonl`)));
  const sessions: SessionMeta[] = [];
  const turns: UsageTurn[] = [];
  const warnings: string[] = [];

  for (const filePath of files) {
    const fileStem = path.basename(filePath, '.jsonl');
    let sessionId = '';
    let cwd = '';
    let title = '';
    let currentModel = '';
    let lastModifiedIso = '';
    let prevTotal: CumulativeUsage | null = null;
    const rawTurns: RawCodexTurn[] = [];

    try {
      lastModifiedIso = new Date(statSync(filePath).mtimeMs).toISOString();
    } catch {
      lastModifiedIso = '';
    }

    try {
      await streamJsonlLines(filePath, line => {
        if (!line.includes('{')) return;
        let obj: Record<string, unknown>;
        try {
          const parsed = JSON.parse(line) as unknown;
          if (!isRecord(parsed)) return;
          obj = parsed;
        } catch {
          return;
        }

        const rawTs = typeof obj.timestamp === 'string' ? obj.timestamp.trim() : '';
        const ts = rawTs ? normalizeIsoUtc(rawTs) : '';
        if (ts && isLaterIso(ts, lastModifiedIso)) lastModifiedIso = ts;
        if (!cwd && typeof obj.cwd === 'string' && obj.cwd.trim()) {
          cwd = normalizeWorkspacePath(obj.cwd);
        }
        if (!sessionId && typeof obj.session_id === 'string' && obj.session_id.trim()) {
          sessionId = obj.session_id.trim();
        }
        if (typeof obj.model === 'string' && obj.model.trim()) {
          currentModel = obj.model.trim();
        }

        const payload = isRecord(obj.payload) ? obj.payload : null;

        if (obj.type === 'session_meta' && payload) {
          if (!sessionId && typeof payload.id === 'string' && payload.id.trim()) {
            sessionId = payload.id.trim();
          }
          if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
            cwd = normalizeWorkspacePath(payload.cwd);
          }
          return;
        }

        if (obj.type === 'turn_context' && payload) {
          if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
            cwd = normalizeWorkspacePath(payload.cwd);
          }
          if (typeof payload.model === 'string' && payload.model.trim()) {
            currentModel = payload.model.trim();
          }
          return;
        }

        if (obj.type === 'event_msg' && payload) {
          if (!title && payload.type === 'user_message' && typeof payload.message === 'string') {
            title = payload.message.trim().replace(/\s+/g, ' ').slice(0, 120);
            return;
          }
          if (payload.type === 'token_count') {
            const info = isRecord(payload.info) ? payload.info : payload;
            const totalObj = isRecord(info.total_token_usage) ? info.total_token_usage : null;
            const lastObj = isRecord(info.last_token_usage) ? info.last_token_usage : null;
            const turnModel =
              (typeof info.model === 'string' && info.model.trim())
              || (typeof payload.model === 'string' && payload.model.trim())
              || currentModel
              || 'gpt-5';

            let nextTotal: CumulativeUsage | null = null;
            if (totalObj) {
              const t = extractUsageTokens(totalObj);
              nextTotal = { inputTokens: t.rawInput, cachedTokens: t.cached, outputTokens: t.output };
              if (
                prevTotal
                && prevTotal.inputTokens === nextTotal.inputTokens
                && prevTotal.cachedTokens === nextTotal.cachedTokens
                && prevTotal.outputTokens === nextTotal.outputTokens
              ) {
                return;
              }
            }

            let inputTokens = 0;
            let cacheReadTokens = 0;
            let cacheWriteTokens = 0;
            let outputTokens = 0;

            if (lastObj) {
              const l = extractUsageTokens(lastObj);
              inputTokens = lastObj.uncached_input_tokens !== undefined
                ? nonNegativeInt(lastObj.uncached_input_tokens)
                : Math.max(0, l.rawInput - l.cached);
              cacheReadTokens = l.cached;
              cacheWriteTokens = l.cacheWrite;
              outputTokens = l.output;
            } else if (nextTotal) {
              const dRawIn = Math.max(0, nextTotal.inputTokens - (prevTotal?.inputTokens ?? 0));
              const dCached = Math.max(0, nextTotal.cachedTokens - (prevTotal?.cachedTokens ?? 0));
              const dOut = Math.max(0, nextTotal.outputTokens - (prevTotal?.outputTokens ?? 0));
              inputTokens = Math.max(0, dRawIn - dCached);
              cacheReadTokens = dCached;
              outputTokens = dOut;
            }

            if (nextTotal) prevTotal = nextTotal;

            if (inputTokens > 0 || cacheReadTokens > 0 || cacheWriteTokens > 0 || outputTokens > 0) {
              rawTurns.push({
                cwd,
                timestampIso: ts || lastModifiedIso,
                model: turnModel,
                inputTokens,
                cacheReadTokens,
                cacheWriteTokens,
                outputTokens,
              });
            }
            return;
          }
        }

        const response = isRecord(obj.response) ? obj.response : null;
        const usageObj = isRecord(response?.usage)
          ? response.usage
          : isRecord(obj.usage)
            ? obj.usage
            : null;
        if (usageObj) {
          const u = extractUsageTokens(usageObj);
          const inputTokens = usageObj.uncached_input_tokens !== undefined
            ? nonNegativeInt(usageObj.uncached_input_tokens)
            : Math.max(0, u.rawInput - u.cached);
          const turnModel =
            (typeof response?.model === 'string' && response.model.trim())
            || currentModel
            || 'gpt-5';
          if (inputTokens > 0 || u.cached > 0 || u.cacheWrite > 0 || u.output > 0) {
            rawTurns.push({
              cwd,
              timestampIso: ts || lastModifiedIso,
              model: turnModel,
              inputTokens,
              cacheReadTokens: u.cached,
              cacheWriteTokens: u.cacheWrite,
              outputTokens: u.output,
            });
          }
        }
      });
    } catch (err) {
      warnings.push(`[shipbox:codex] failed reading ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    const finalSessionId = sessionId || fileStem;
    const workspacePaths = [...new Set([cwd, ...rawTurns.map(t => t.cwd)].filter(Boolean))];
    sessions.push({
      agent: 'codex',
      sessionId: finalSessionId,
      title,
      workspacePaths,
      lastModifiedIso,
    });

    for (const item of rawTurns) {
      const timestampIso = item.timestampIso || lastModifiedIso;
      const localDay = isoToLocalDay(timestampIso) || isoToLocalDay(lastModifiedIso);
      turns.push({
        agent: 'codex',
        sessionId: finalSessionId,
        workspacePaths: item.cwd ? [item.cwd] : [],
        title,
        timestampIso,
        localDay,
        model: item.model,
        inputTokens: item.inputTokens,
        cacheReadTokens: item.cacheReadTokens,
        cacheWriteTokens: item.cacheWriteTokens,
        outputTokens: item.outputTokens,
      });
    }
  }

  return { agent: 'codex', sessions, turns, childrenMap: {}, warnings };
}
