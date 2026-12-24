import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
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
  type SessionSelector,
  streamJsonlLines,
} from './types';

export interface AgyAdapterOptions {
  readonly rootDirs?: readonly string[];
  readonly extraDirs?: readonly string[];
  readonly homeDir?: string;
}

export interface AgyScanOptions extends AgyAdapterOptions {
  readonly selectSessions?: SessionSelector;
  /** Called for each user message in the selected sessions, in the same read that collects their usage. */
  readonly onUserInput?: (sessionId: string, timestampIso: string, content: string) => void;
}

interface InternalAgyRecord {
  sessionId: string;
  slot: string;
  title: string;
  workspacePaths: string[];
  parentSessionId: string;
  lastModifiedIso: string;
  transcriptPaths: string[];
  seenTranscriptRealpaths: Set<string>;
}

interface SummaryRow {
  conversation_id: string | null;
  title: string | null;
  workspace_uris: string | null;
  parent_conversation_id: string | null;
  last_modified_time: string | null;
}

interface ParentRow {
  conversation_id: string | null;
  parent_id: string | null;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function addTranscriptPath(rec: InternalAgyRecord, tp: string | null): void {
  if (!tp) return;
  const resolved = safeRealpath(tp);
  if (rec.seenTranscriptRealpaths.has(resolved)) return;
  rec.seenTranscriptRealpaths.add(resolved);
  rec.transcriptPaths.push(tp);
}

function mergeWorkspacePaths(existing: string[], incoming: readonly string[]): string[] {
  if (incoming.length === 0) return existing;
  if (existing.length === 0) return [...incoming];
  const seen = new Set(existing);
  for (const ws of incoming) {
    if (!seen.has(ws)) {
      seen.add(ws);
      existing.push(ws);
    }
  }
  return existing;
}

export function discoverAgyDirs(
  customRoots?: readonly string[],
  homeDir?: string,
  extraDirs?: readonly string[],
): Array<{ slot: string; dir: string }> {
  const roots: Array<{ slot: string; dir: string }> = [];
  const seen = new Set<string>();

  const push = (slot: string, dirPath: string): void => {
    if (!isDir(dirPath)) return;
    const resolved = safeRealpath(dirPath);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    roots.push({ slot, dir: dirPath });
  };

  const looksLikeAgyRoot = (dirPath: string): boolean =>
    isDir(path.join(dirPath, 'brain')) || isFile(path.join(dirPath, 'conversation_summaries.db'));

  const pushExtraCandidate = (expanded: string): void => {
    if (!isDir(expanded)) return;
    if (looksLikeAgyRoot(expanded)) {
      push(path.basename(expanded) || 'extra', expanded);
      return;
    }
    const directCli = path.join(expanded, '.gemini', 'antigravity-cli');
    if (looksLikeAgyRoot(directCli)) {
      push(path.basename(expanded) || 'extra', directCli);
      return;
    }
    // Support archive parent directories
    try {
      const subEntries = readdirSync(expanded, { withFileTypes: true })
        .filter(e => e.isDirectory() || (e.isSymbolicLink() && isDir(path.join(expanded, e.name))))
        .map(e => e.name)
        .sort();
      for (const name of subEntries) {
        const subRoot = path.join(expanded, name);
        const subCli = path.join(subRoot, '.gemini', 'antigravity-cli');
        if (looksLikeAgyRoot(subCli)) {
          push(`archive:${name}`, subCli);
        } else if (looksLikeAgyRoot(subRoot)) {
          push(`archive:${name}`, subRoot);
        }
      }
    } catch {
    }
  };

  if (customRoots !== undefined) {
    for (let i = 0; i < customRoots.length; i++) {
      const dir = customRoots[i]!;
      push(path.basename(dir) || `custom-${i}`, dir);
    }
    return roots;
  }

  const envHome = process.env.HOME?.trim();
  const home = homeDir ? path.resolve(homeDir) : envHome ? path.resolve(envHome) : os.homedir();
  push('default', path.join(home, '.gemini', 'antigravity-cli'));

  try {
    const entries = readdirSync(home, { withFileTypes: true })
      .filter(e => {
        if (!e.name.startsWith('.agy-')) return false;
        if (e.isDirectory()) return true;
        return e.isSymbolicLink() && isDir(path.join(home, e.name));
      })
      .map(e => e.name)
      .sort();
    for (const name of entries) {
      push(name.slice(1), path.join(home, name, '.gemini', 'antigravity-cli'));
    }
  } catch {
  }

  const extraCandidates: string[] = [...(extraDirs ?? [])];
  const extraEnv = process.env.AGY_COST_EXTRA_DIRS?.trim();
  if (extraEnv) {
    for (const raw of extraEnv.split(':')) {
      if (raw.trim()) extraCandidates.push(raw.trim());
    }
  }
  for (const item of extraCandidates) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const expanded = trimmed.startsWith('~/') ? path.join(home, trimmed.slice(2)) : trimmed;
    pushExtraCandidate(expanded);
  }

  return roots;
}

function decodeWorkspaceUris(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      return parsed
        .map(u => normalizeWorkspacePath(String(u ?? '')))
        .filter(Boolean);
    }
  } catch {
  }
  const single = normalizeWorkspacePath(trimmed);
  return single ? [single] : [];
}

function querySqliteSlot(
  dbPath: string,
  warnings: string[],
): { summaries: SummaryRow[]; parents: ParentRow[] } | null {
  const runRead = (target: string, useBusyTimeout: boolean): { summaries: SummaryRow[]; parents: ParentRow[] } => {
    const db = new Database(target, { readonly: true });
    try {
      if (useBusyTimeout) {
        db.exec('PRAGMA busy_timeout = 5000;');
      }
      const summaries = db.query<SummaryRow, []>(
        'SELECT conversation_id, title, workspace_uris, parent_conversation_id, last_modified_time FROM conversation_summaries',
      ).all();
      let parents: ParentRow[] = [];
      try {
        parents = db.query<ParentRow, []>('SELECT conversation_id, parent_id FROM conversation_parents').all();
      } catch {
      }
      return { summaries, parents };
    } finally {
      db.close();
    }
  };

  try {
    return runRead(dbPath, true);
  } catch {
    try {
      return runRead(`file:${dbPath}?mode=ro&immutable=1`, false);
    } catch (err) {
      const msg = `[shipbox:agy] failed to read ${dbPath}: ${err instanceof Error ? err.message : String(err)}`;
      warnings.push(msg);
      process.stderr.write(`${msg}\n`);
      return null;
    }
  }
}

export async function scanAgy(options: AgyScanOptions = {}): Promise<AdapterScanResult> {
  const records = new Map<string, InternalAgyRecord>();
  const childrenSets = new Map<string, Set<string>>();
  const warnings: string[] = [];

  const addChild = (parentId: string, childId: string): void => {
    const p = parentId.trim();
    const c = childId.trim();
    if (!p || !c || p === c) return;
    let set = childrenSets.get(p);
    if (!set) {
      set = new Set<string>();
      childrenSets.set(p, set);
    }
    set.add(c);
  };

  for (const { slot, dir } of discoverAgyDirs(options.rootDirs, options.homeDir, options.extraDirs)) {
    const brainDir = path.join(dir, 'brain');
    const dbPath = path.join(dir, 'conversation_summaries.db');

    if (existsSync(dbPath)) {
      const queried = querySqliteSlot(dbPath, warnings);
      if (queried) {
        for (const row of queried.summaries) {
          const cid = (row.conversation_id ?? '').trim();
          if (!cid) continue;
          const tp = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
          const transcriptPath = isFile(tp) ? tp : null;
          const title = (row.title ?? '').trim();
          const ws = decodeWorkspaceUris(row.workspace_uris ?? '');
          const parentId = (row.parent_conversation_id ?? '').trim();
          const mtime = normalizeIsoUtc(row.last_modified_time ?? '');

          const existing = records.get(cid);
          if (!existing) {
            const rec: InternalAgyRecord = {
              sessionId: cid,
              slot,
              title,
              workspacePaths: ws,
              parentSessionId: parentId,
              lastModifiedIso: mtime,
              transcriptPaths: [],
              seenTranscriptRealpaths: new Set<string>(),
            };
            addTranscriptPath(rec, transcriptPath);
            records.set(cid, rec);
          } else {
            const newer = isLaterIso(mtime, existing.lastModifiedIso);
            if (newer) {
              existing.lastModifiedIso = mtime;
              existing.slot = slot;
              if (title) existing.title = title;
            } else if (!existing.title && title) {
              existing.title = title;
            }
            existing.workspacePaths = mergeWorkspacePaths(existing.workspacePaths, ws);
            if (!existing.parentSessionId && parentId) existing.parentSessionId = parentId;
            addTranscriptPath(existing, transcriptPath);
          }
        }

        for (const pRow of queried.parents) {
          const cid = (pRow.conversation_id ?? '').trim();
          const pid = (pRow.parent_id ?? '').trim();
          if (!cid || !pid) continue;
          const rec = records.get(cid);
          if (rec && !rec.parentSessionId) {
            rec.parentSessionId = pid;
          }
          addChild(pid, cid);
        }
      }
    }

    if (isDir(brainDir)) {
      try {
        const entries = readdirSync(brainDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() && !(entry.isSymbolicLink() && isDir(path.join(brainDir, entry.name)))) {
            continue;
          }
          const cid = entry.name;
          const tp = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
          if (!isFile(tp)) continue;
          const existing = records.get(cid);
          if (!existing) {
            const mtime = new Date(statSync(tp).mtimeMs).toISOString();
            const rec: InternalAgyRecord = {
              sessionId: cid,
              slot,
              title: '',
              workspacePaths: [],
              parentSessionId: '',
              lastModifiedIso: mtime,
              transcriptPaths: [],
              seenTranscriptRealpaths: new Set<string>(),
            };
            addTranscriptPath(rec, tp);
            records.set(cid, rec);
          } else {
            addTranscriptPath(existing, tp);
            if (!existing.lastModifiedIso) {
              existing.lastModifiedIso = new Date(statSync(tp).mtimeMs).toISOString();
            }
          }
        }
      } catch {
      }
    }
  }

  for (const rec of records.values()) {
    if (rec.parentSessionId) {
      addChild(rec.parentSessionId, rec.sessionId);
    }
  }

  const childrenMap: Record<string, string[]> = {};
  for (const [pid, set] of childrenSets.entries()) {
    childrenMap[pid] = [...set].sort();
  }

  const sessions: SessionMeta[] = [...records.values()].map(rec => ({
    agent: 'agy',
    sessionId: rec.sessionId,
    ...(rec.parentSessionId ? { parentSessionId: rec.parentSessionId } : {}),
    slot: rec.slot,
    title: rec.title,
    workspacePaths: rec.workspacePaths,
    lastModifiedIso: rec.lastModifiedIso,
  }));

  const selectedIds = options.selectSessions ? options.selectSessions(sessions, childrenMap) : null;
  const turns: UsageTurn[] = [];

  for (const rec of records.values()) {
    if (selectedIds && !selectedIds.has(rec.sessionId)) continue;
    // Deduplicate overlapping turns when the same session transcript exists in multiple AGY account slots.
    const maxSeenPerKey = new Map<string, number>();
    for (const transcriptPath of rec.transcriptPaths) {
      const seenInFile = new Map<string, number>();
      try {
        await streamJsonlLines(transcriptPath, line => {
          const userInput = options.onUserInput && line.includes('"USER_INPUT"');
          if (!userInput && !line.includes('"model"')) return;
          let obj: Record<string, unknown>;
          try {
            const parsed = JSON.parse(line) as unknown;
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
            obj = parsed as Record<string, unknown>;
          } catch {
            return;
          }
          if (userInput && obj.type === 'USER_INPUT' && typeof obj.content === 'string' && typeof obj.created_at === 'string') {
            options.onUserInput!(rec.sessionId, normalizeIsoUtc(obj.created_at), obj.content);
          }
          const model = typeof obj.model === 'string' ? obj.model.trim() : '';
          if (!model) return;
          const inputTokens = nonNegativeInt(obj.input_tokens);
          const cacheReadTokens = nonNegativeInt(obj.cache_read_tokens);
          const cacheWriteTokens = nonNegativeInt(obj.cache_write_tokens ?? obj.cache_creation_input_tokens);
          const outputTokens = nonNegativeInt(obj.output_tokens);
          if (inputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0 && outputTokens === 0) return;

          const rawTs =
            (typeof obj.created_at === 'string' && obj.created_at.trim())
            || (typeof obj.timestamp === 'string' && obj.timestamp.trim())
            || rec.lastModifiedIso;
          const timestampIso = normalizeIsoUtc(rawTs);
          const stepKey = obj.step_index !== undefined && obj.step_index !== null ? String(obj.step_index) : '';
          const turnKey = `${stepKey}|${timestampIso}|${model}|${inputTokens}|${cacheReadTokens}|${cacheWriteTokens}|${outputTokens}`;
          const fileOcc = (seenInFile.get(turnKey) ?? 0) + 1;
          seenInFile.set(turnKey, fileOcc);
          const prevMax = maxSeenPerKey.get(turnKey) ?? 0;
          if (fileOcc <= prevMax) return;
          maxSeenPerKey.set(turnKey, fileOcc);

          const localDay = isoToLocalDay(timestampIso) || isoToLocalDay(rec.lastModifiedIso);

          turns.push({
            agent: 'agy',
            sessionId: rec.sessionId,
            ...(rec.parentSessionId ? { parentSessionId: rec.parentSessionId } : {}),
            workspacePaths: rec.workspacePaths,
            title: rec.title,
            timestampIso,
            localDay,
            model,
            inputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            outputTokens,
          });
        });
      } catch (err) {
        warnings.push(`[shipbox:agy] failed reading ${transcriptPath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { agent: 'agy', sessions, turns, childrenMap, warnings };
}
