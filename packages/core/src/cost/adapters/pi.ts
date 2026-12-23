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

export interface PiAdapterOptions {
  readonly sessionsDir?: string;
  readonly sessionIds?: readonly string[];
}

interface PendingPiTurn {
  timestampIso: string;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

function collectJsonlFiles(rootDir: string, maxDepth = 6): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries.sort()) {
      const full = path.join(dir, name);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) walk(full, depth + 1);
      else if (name.endsWith('.jsonl')) out.push(full);
    }
  };
  walk(rootDir, 0);
  return out;
}

function extractUserTitle(content: unknown): string {
  if (typeof content === 'string') return content.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!Array.isArray(content)) return '';
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const item = block as { type?: unknown; text?: unknown };
    if (item.type === 'text' && typeof item.text === 'string') {
      return item.text.replace(/\s+/g, ' ').trim().slice(0, 120);
    }
  }
  return '';
}

function timestampFromMessage(obj: Record<string, unknown>, msg: Record<string, unknown>): string {
  if (typeof obj.timestamp === 'string') return normalizeIsoUtc(obj.timestamp);
  if (typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)) {
    return new Date(msg.timestamp).toISOString();
  }
  if (typeof msg.timestamp === 'string') return normalizeIsoUtc(msg.timestamp);
  return '';
}

export async function scanPi(options: PiAdapterOptions = {}): Promise<AdapterScanResult> {
  const sessionsDir = options.sessionsDir ?? path.join(os.homedir(), '.pi', 'agent', 'sessions');
  const selectedIds = (options.sessionIds ?? []).map(id => id.trim().toLowerCase()).filter(Boolean);
  const allFiles = collectJsonlFiles(sessionsDir);
  const files = selectedIds.length
    ? allFiles.filter(filePath => {
        const name = path.basename(filePath).toLowerCase();
        return selectedIds.some(id => name.includes(id));
      })
    : allFiles;
  const sessions: SessionMeta[] = [];
  const turns: UsageTurn[] = [];
  const childrenSets = new Map<string, Set<string>>();
  const warnings: string[] = [];

  for (const filePath of files) {
    let sessionId = path.basename(filePath, '.jsonl').split('_').pop() || path.basename(filePath, '.jsonl');
    let parentSessionId = '';
    let detectedCwd = '';
    let title = '';
    let lastModifiedIso = '';
    let currentModel = '';
    const byMessageId = new Map<string, PendingPiTurn>();
    let anonymousCounter = 0;

    try {
      await streamJsonlLines(filePath, line => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (!obj || typeof obj !== 'object') return;
        const objTimestamp = typeof obj.timestamp === 'string' ? normalizeIsoUtc(obj.timestamp) : '';
        if (objTimestamp && isLaterIso(objTimestamp, lastModifiedIso)) lastModifiedIso = objTimestamp;
        if (obj.type === 'session') {
          if (typeof obj.id === 'string' && obj.id.trim()) sessionId = obj.id.trim();
          if (typeof obj.parentSession === 'string' && obj.parentSession.trim()) parentSessionId = obj.parentSession.trim();
          if (typeof obj.cwd === 'string' && obj.cwd.trim()) detectedCwd = obj.cwd.trim();
          return;
        }
        if (obj.type === 'model_change') {
          if (typeof obj.modelId === 'string' && obj.modelId.trim()) currentModel = obj.modelId.trim();
          return;
        }
        if (obj.type !== 'message' || !obj.message || typeof obj.message !== 'object') return;
        const msg = obj.message as Record<string, unknown>;
        if (msg.role === 'user') {
          if (!title) title = extractUserTitle(msg.content);
          return;
        }
        if (msg.role !== 'assistant') return;
        const usage = msg.usage && typeof msg.usage === 'object' ? msg.usage as Record<string, unknown> : null;
        if (!usage) return;
        const inputTokens = nonNegativeInt(usage.input);
        const cacheReadTokens = nonNegativeInt(usage.cacheRead);
        const cacheWriteTokens = nonNegativeInt(usage.cacheWrite);
        const outputTokens = nonNegativeInt(usage.output);
        if (inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens === 0) return;
        const model = (typeof msg.model === 'string' && msg.model.trim()) || currentModel;
        if (!model) return;
        const messageId = (typeof obj.id === 'string' && obj.id.trim())
          || (typeof msg.responseId === 'string' && msg.responseId.trim())
          || `__anon_${++anonymousCounter}`;
        const timestampIso = timestampFromMessage(obj, msg) || lastModifiedIso;
        const existing = byMessageId.get(messageId);
        if (existing) {
          existing.inputTokens = Math.max(existing.inputTokens, inputTokens);
          existing.cacheReadTokens = Math.max(existing.cacheReadTokens, cacheReadTokens);
          existing.cacheWriteTokens = Math.max(existing.cacheWriteTokens, cacheWriteTokens);
          existing.outputTokens = Math.max(existing.outputTokens, outputTokens);
          if (isLaterIso(timestampIso, existing.timestampIso)) existing.timestampIso = timestampIso;
        } else {
          byMessageId.set(messageId, {
            timestampIso,
            model,
            inputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            outputTokens,
          });
        }
      });
    } catch (err) {
      warnings.push(`[shipbox:pi] failed reading ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    const workspacePaths = detectedCwd ? [normalizeWorkspacePath(detectedCwd)] : [];
    sessions.push({
      agent: 'pi',
      sessionId,
      ...(parentSessionId && parentSessionId !== sessionId ? { parentSessionId } : {}),
      title,
      workspacePaths,
      lastModifiedIso: lastModifiedIso || new Date(0).toISOString(),
    });
    if (parentSessionId && parentSessionId !== sessionId) {
      let set = childrenSets.get(parentSessionId);
      if (!set) {
        set = new Set();
        childrenSets.set(parentSessionId, set);
      }
      set.add(sessionId);
    }

    for (const item of byMessageId.values()) {
      const timestampIso = item.timestampIso || lastModifiedIso;
      const localDay = isoToLocalDay(timestampIso) || isoToLocalDay(lastModifiedIso);
      turns.push({
        agent: 'pi',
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
  for (const [parentId, set] of childrenSets.entries()) childrenMap[parentId] = [...set].sort();
  return { agent: 'pi', sessions, turns, childrenMap, warnings };
}
