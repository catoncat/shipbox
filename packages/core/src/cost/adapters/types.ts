import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { AgentSource, UsageTurn } from '../../types';

export interface SessionMeta {
  readonly agent: AgentSource;
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly slot?: string;
  readonly title: string;
  readonly workspacePaths: readonly string[];
  readonly lastModifiedIso: string;
}

export interface AdapterScanResult {
  readonly agent: AgentSource;
  readonly sessions: readonly SessionMeta[];
  readonly turns: readonly UsageTurn[];
  readonly childrenMap: Readonly<Record<string, readonly string[]>>;
  readonly warnings: readonly string[];
}

export type SessionSelector = (
  sessions: readonly SessionMeta[],
  childrenMap: Readonly<Record<string, readonly string[]>>,
) => ReadonlySet<string> | null;

export async function streamJsonlLines(
  filePath: string,
  onLine: (line: string) => void,
): Promise<void> {
  const input = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (line.length > 0) {
        onLine(line);
      }
    }
  } finally {
    rl.close();
    input.destroy();
  }
}

export function normalizeWorkspacePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    decoded = trimmed;
  }
  if (decoded.startsWith('file://')) {
    decoded = decoded.slice('file://'.length);
  }
  return decoded.replace(/\/+$/, '') || '/';
}

export function nonNegativeInt(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

export function normalizeIsoUtc(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return '';
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? trimmed : new Date(ms).toISOString();
}

export function isLaterIso(candidate: string, current: string): boolean {
  const c = candidate.trim();
  if (!c) return false;
  const cur = current.trim();
  if (!cur) return true;
  const cMs = Date.parse(c);
  const curMs = Date.parse(cur);
  if (!Number.isNaN(cMs) && !Number.isNaN(curMs)) return cMs > curMs;
  if (!Number.isNaN(cMs)) return true;
  if (!Number.isNaN(curMs)) return false;
  return c > cur;
}

export function compareIsoDesc(a: string, b: string): number {
  const msA = Date.parse(a);
  const msB = Date.parse(b);
  const validA = !Number.isNaN(msA);
  const validB = !Number.isNaN(msB);
  if (validA && validB && msA !== msB) return msB - msA;
  if (validA !== validB) return validB ? 1 : -1;
  return b.localeCompare(a);
}
