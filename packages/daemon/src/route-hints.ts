import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

export interface RouteHintsInput {
  readonly worktreePath: string;
  readonly route?: string | null;
  readonly diagnostics?: readonly string[];
  readonly maxFiles?: number;
}

const DIAG_FILE_RE = /(?:^|[\s(@"'`])((?:src|web|app|server|packages|services|client|api|pages|components|lib)\/[a-zA-Z0-9._/-]+\.(?:tsx?|jsx?|vue|svelte|cs|py|go|sql))(?::\d+)?/g;
const SOURCE_EXT_RE = /\.(?:tsx?|jsx?|vue|svelte|cs|py|go|sql)$/i;
const SKIP_FILE_RE = /(?:^|\/)(?:migrations|node_modules|dist|build)\/|\.(?:test|spec|d)\.[^/]+$/i;
const UUID_OR_NUM_RE = /^(?:\d+|[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f-]{27,})$/i;
const ROUTE_ROLE_RE = /(?:^|\/)(?:page|index|route|routes|router|view|screen|handler|controller)\.[^/]+$/i;
const CACHE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 16;
const GIT_TIMEOUT_MS = 3_000;

const trackedFilesCache = new Map<string, { files: string[]; cachedAtMs: number }>();

function isSafeRelativeFile(root: string, rel: string): boolean {
  const normalized = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) return false;
  const resolvedRoot = path.resolve(root);
  const full = path.resolve(resolvedRoot, normalized);
  if (!full.startsWith(resolvedRoot + path.sep) || !existsSync(full)) return false;
  try {
    const realRoot = realpathSync(resolvedRoot);
    const realFull = realpathSync(full);
    return realFull.startsWith(realRoot + path.sep);
  } catch {
    return false;
  }
}

function extractDiagnosticFiles(worktreePath: string, diagnostics: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of diagnostics) {
    DIAG_FILE_RE.lastIndex = 0;
    for (const match of line.matchAll(DIAG_FILE_RE)) {
      const candidate = match[1]!.replace(/^\.\//, '');
      if (seen.has(candidate) || !isSafeRelativeFile(worktreePath, candidate)) continue;
      seen.add(candidate);
      out.push(candidate);
    }
  }
  return out;
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function extractRouteTokens(route: string): string[] {
  const cleanPath = route.split(/[?#]/)[0] ?? '';
  const tokens: string[] = [];
  for (const rawSeg of cleanPath.split('/')) {
    const seg = decodeSegment(rawSeg).trim().toLowerCase();
    if (!seg || seg.length < 2 || seg.startsWith(':') || UUID_OR_NUM_RE.test(seg)) continue;
    tokens.push(seg);
    for (const part of seg.split(/[-_]+/)) {
      if (part.length >= 3 && !tokens.includes(part)) tokens.push(part);
    }
  }
  return tokens;
}

async function runGitText(cwd: string, args: string[]): Promise<string | null> {
  const proc = Bun.spawn(['git', ...args], { cwd, stdout: 'pipe', stderr: 'ignore' });
  const timer = setTimeout(() => {
    try { proc.kill(); } catch { /* ignore */ }
  }, GIT_TIMEOUT_MS);
  try {
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return exitCode === 0 ? stdout : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function listTrackedFiles(worktreePath: string): Promise<string[]> {
  try {
    const headSha = (await runGitText(worktreePath, ['rev-parse', 'HEAD']))?.trim() ?? '';
    const cacheKey = `${worktreePath}\0${headSha}`;
    const now = Date.now();
    const hit = trackedFilesCache.get(cacheKey);
    if (hit && now - hit.cachedAtMs < CACHE_TTL_MS) return hit.files;

    const stdout = await runGitText(worktreePath, ['ls-files']);
    if (stdout === null) return [];
    const files = stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    trackedFilesCache.delete(cacheKey);
    trackedFilesCache.set(cacheKey, { files, cachedAtMs: now });
    if (trackedFilesCache.size > CACHE_MAX_ENTRIES) {
      const oldest = trackedFilesCache.keys().next().value;
      if (oldest !== undefined) trackedFilesCache.delete(oldest);
    }
    return files;
  } catch {
    return [];
  }
}

function scoreRouteFile(relPath: string, tokens: readonly string[]): number {
  if (!SOURCE_EXT_RE.test(relPath) || SKIP_FILE_RE.test(relPath)) return 0;
  const lower = relPath.toLowerCase();
  const base = path.basename(lower, path.extname(lower));
  const segs = lower.split('/').map(s => s.replace(/\.[^.]+$/, ''));
  let score = 0;
  for (const token of tokens) {
    const compact = token.replace(/[-_]+/g, '');
    if (base === token || base === compact) score += 6;
    else if (segs.includes(token) || segs.includes(compact)) score += 4;
    else if (base.includes(token) || (compact.length >= 4 && base.includes(compact))) score += 3;
    else if (lower.includes(token)) score += 1;
  }
  if (score > 0 && ROUTE_ROLE_RE.test(lower)) score += 2;
  return score;
}

export async function resolveWorkerFileHints(input: RouteHintsInput): Promise<string[]> {
  const maxFiles = Math.max(1, input.maxFiles ?? 6);
  try {
    const fromDiag = input.diagnostics?.length
      ? extractDiagnosticFiles(input.worktreePath, input.diagnostics)
      : [];
    const seen = new Set<string>(fromDiag);
    const out = fromDiag.slice(0, maxFiles);
    if (out.length >= maxFiles || !input.route?.trim()) return out;

    const tokens = extractRouteTokens(input.route);
    if (tokens.length === 0) return out;
    const files = await listTrackedFiles(input.worktreePath);
    const ranked = files
      .filter(f => !seen.has(f))
      .map(file => ({ file, score: scoreRouteFile(file, tokens) }))
      .filter(entry => entry.score >= 4)
      .sort((a, b) => b.score - a.score || a.file.length - b.file.length || a.file.localeCompare(b.file));
    for (const { file } of ranked) {
      if (out.length >= maxFiles) break;
      if (!isSafeRelativeFile(input.worktreePath, file)) continue;
      seen.add(file);
      out.push(file);
    }
    return out;
  } catch {
    return [];
  }
}
