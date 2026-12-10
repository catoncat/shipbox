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

export interface ClaudeAdapterOptions {
  readonly projectsDir?: string;
}

interface PendingClaudeTurn {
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

function extractUserTitle(obj: Record<string, unknown>): string {
  if (obj.type !== 'user' || !isRecord(obj.message)) return '';
  const content = obj.message.content;
  if (typeof content === 'string') {
    return content.trim().replace(/\s+/g, ' ').slice(0, 120);
  }
  if (Array.isArray(content)) {
    for (const block of content) {
      if (isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        return block.text.trim().replace(/\s+/g, ' ').slice(0, 120);
      }
    }
  }
  return '';
}

export async function scanClaude(options: ClaudeAdapterOptions = {}): Promise<AdapterScanResult> {
  const projectsDir = options.projectsDir ?? path.join(os.homedir(), '.claude', 'projects');
  const files = collectJsonlFiles(projectsDir, 4);
  const sessions: SessionMeta[] = [];
  const turns: UsageTurn[] = [];
  const childrenSets = new Map<string, Set<string>>();
  const warnings: string[] = [];

  for (const filePath of files) {
    const fileStem = path.basename(filePath, '.jsonl');
    const parentDir = path.dirname(filePath);
    const isSubagent = path.basename(parentDir) === 'subagents';
    const parentFromPath = isSubagent ? path.basename(path.dirname(parentDir)) : '';

    let detectedSessionId = '';
    let detectedCwd = '';
    let title = '';
    let lastModifiedIso = '';
    const byMessageId = new Map<string, PendingClaudeTurn>();
    let anonymousCounter = 0;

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

        if (!detectedCwd && typeof obj.cwd === 'string' && obj.cwd.trim()) {
          detectedCwd = normalizeWorkspacePath(obj.cwd);
        }
        if (!detectedSessionId) {
          const sid = typeof obj.sessionId === 'string'
            ? obj.sessionId.trim()
            : typeof obj.session_id === 'string'
              ? obj.session_id.trim()
              : '';
          if (sid) detectedSessionId = sid;
        }
        const rawTs = typeof obj.timestamp === 'string' ? obj.timestamp.trim() : '';
        const ts = rawTs ? normalizeIsoUtc(rawTs) : '';
        if (ts && isLaterIso(ts, lastModifiedIso)) {
          lastModifiedIso = ts;
        }
        if (!title) {
          const candidate = extractUserTitle(obj);
          if (candidate) title = candidate;
        }

        if (!isRecord(obj.message)) return;
        const msg = obj.message;
        const model = typeof msg.model === 'string' ? msg.model.trim() : '';
        if (!model || !isRecord(msg.usage)) return;

        const usage = msg.usage;
        const inputTokens = nonNegativeInt(usage.input_tokens);
        const cacheReadTokens = nonNegativeInt(usage.cache_read_input_tokens);
        const cacheWriteTokens = nonNegativeInt(usage.cache_creation_input_tokens);
        const outputTokens = nonNegativeInt(usage.output_tokens);
        if (inputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0 && outputTokens === 0) {
          return;
        }

        const msgId = typeof msg.id === 'string' && msg.id.trim()
          ? msg.id.trim()
          : `__anon_${++anonymousCounter}`;
        const existing = byMessageId.get(msgId);
        if (!existing) {
          byMessageId.set(msgId, {
            timestampIso: ts || lastModifiedIso,
            model,
            inputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            outputTokens,
          });
        } else {
          existing.inputTokens = Math.max(existing.inputTokens, inputTokens);
          existing.cacheReadTokens = Math.max(existing.cacheReadTokens, cacheReadTokens);
          existing.cacheWriteTokens = Math.max(existing.cacheWriteTokens, cacheWriteTokens);
          existing.outputTokens = Math.max(existing.outputTokens, outputTokens);
          if (ts && isLaterIso(ts, existing.timestampIso)) {
            existing.timestampIso = ts;
          }
        }
      });
    } catch (err) {
      warnings.push(`[shipbox:claude] failed reading ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    const parentSessionId = isSubagent ? (parentFromPath || detectedSessionId) : '';
    const sessionId = isSubagent
      ? (parentSessionId ? `${parentSessionId}:${fileStem}` : fileStem)
      : (detectedSessionId || fileStem);
    const workspacePaths = detectedCwd ? [detectedCwd] : [];

    if (parentSessionId && parentSessionId !== sessionId) {
      let set = childrenSets.get(parentSessionId);
      if (!set) {
        set = new Set<string>();
        childrenSets.set(parentSessionId, set);
      }
      set.add(sessionId);
    }

    sessions.push({
      agent: 'claude',
      sessionId,
      ...(parentSessionId && parentSessionId !== sessionId ? { parentSessionId } : {}),
      title,
      workspacePaths,
      lastModifiedIso,
    });

    for (const item of byMessageId.values()) {
      const timestampIso = item.timestampIso || lastModifiedIso;
      const localDay = isoToLocalDay(timestampIso) || isoToLocalDay(lastModifiedIso);
      turns.push({
        agent: 'claude',
        sessionId,
        ...(parentSessionId && parentSessionId !== sessionId ? { parentSessionId } : {}),
        workspacePaths,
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

  const childrenMap: Record<string, string[]> = {};
  for (const [pid, set] of childrenSets.entries()) {
    childrenMap[pid] = [...set].sort();
  }

  return { agent: 'claude', sessions, turns, childrenMap, warnings };
}
