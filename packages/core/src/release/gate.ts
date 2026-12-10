import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { type CostOverlapIssue, detectReleaseCostOverlaps } from './claim-ledger';
import type { ReleaseNotesManifest, ReleaseWatermark } from './index';
import { isValidCalendarDate, normalizeIsoUtc, RELEASE_NOTE_FILE_RE } from './validate';

export interface UncoveredCommit {
  readonly sha: string;
  readonly subject: string;
}

export interface ReleaseNoteGateOptions {
  readonly repoRoot: string;
  readonly dir: string;
  readonly watchPaths: readonly string[];
  readonly sinceCommit?: string;
  readonly strictCost?: boolean;
  readonly noNote?: boolean;
  readonly noNoteReason?: string;
}

export interface ReleaseNoteGateResult {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly skipReason?: string;
  readonly baseCommit: string | null;
  readonly changedWatchedFiles: readonly string[];
  readonly changedReleaseNotes: readonly string[];
  readonly uncoveredCommits: readonly UncoveredCommit[];
  readonly costOverlaps: readonly CostOverlapIssue[];
  readonly reason: string;
}

export function runGit(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join('/').replace(/^\.\//, '').replace(/\/+$/, '');
}

const REGEX_META_RE = /[.+^${}()|[\]\\?]/;

function globToRegExp(rawPattern: string): RegExp {
  const pattern = rawPattern
    .replace(/\/+$/, '')
    .replace(/(?:^|\/)\*\*(?:\/\*\*)+(?=\/|$)/g, match => (match.startsWith('/') ? '/**' : '**'));
  let out = '^';
  let i = 0;
  while (i < pattern.length) {
    if (
      pattern.startsWith('**/', i)
      && (i === 0 || pattern[i - 1] === '/')
      && i + 3 < pattern.length
    ) {
      out += '(?:[^/]+/)*';
      i += 3;
      continue;
    }
    if (pattern.startsWith('**', i)) {
      out += '.*';
      i += 2;
      continue;
    }
    if (pattern[i] === '*') {
      out += '[^/]*';
      i += 1;
      continue;
    }
    const ch = pattern[i]!;
    out += REGEX_META_RE.test(ch) ? `\\${ch}` : ch;
    i += 1;
  }
  return new RegExp(`${out}$`);
}

export function matchesWatchPath(filePath: string, watchPaths: readonly string[]): boolean {
  const normFile = toPosixPath(filePath);
  for (const rawPattern of watchPaths) {
    const pattern = toPosixPath(rawPattern.trim());
    if (!pattern) continue;
    if (pattern.includes('*')) {
      if (globToRegExp(pattern).test(normFile)) return true;
    } else if (normFile === pattern || normFile.startsWith(`${pattern}/`)) {
      return true;
    }
  }
  return false;
}

function isReleaseNoteFilename(name: string): boolean {
  const match = RELEASE_NOTE_FILE_RE.exec(name);
  return Boolean(match?.[1] && isValidCalendarDate(match[1]));
}

export function isReleaseNoteRepoPath(filePath: string, relDir: string): boolean {
  const normFile = toPosixPath(filePath);
  if (relDir) {
    if (!normFile.startsWith(`${relDir}/`)) return false;
    const sub = normFile.slice(relDir.length + 1);
    return !sub.includes('/') && isReleaseNoteFilename(sub);
  }
  return !normFile.includes('/') && isReleaseNoteFilename(normFile);
}

export function findLastReleaseNoteCommit(
  repoRoot: string,
  relDir: string,
): { sha: string; commitIso: string | null } | null {
  const pathSpec = relDir || '.';
  const raw = runGit(repoRoot, [
    'log',
    '--diff-filter=AM',
    '--no-renames',
    '--format=__COMMIT__%H%x09%cI',
    '--name-only',
    '--',
    pathSpec,
  ]);
  if (!raw) return null;

  let current: { sha: string; commitIso: string | null } | null = null;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('__COMMIT__')) {
      const rest = trimmed.slice('__COMMIT__'.length);
      const tabIdx = rest.indexOf('\t');
      const sha = (tabIdx >= 0 ? rest.slice(0, tabIdx) : rest).trim();
      const rawIso = tabIdx >= 0 ? rest.slice(tabIdx + 1).trim() : '';
      const commitIso = rawIso ? normalizeIsoUtc(rawIso) : null;
      current = sha ? { sha, commitIso } : null;
      continue;
    }
    if (current && isReleaseNoteRepoPath(trimmed, relDir)) {
      return current;
    }
  }
  return null;
}

function splitNonEmptyLines(raw: string | null): string[] {
  if (!raw) return [];
  return raw.split('\n').map(l => l.trim()).filter(Boolean);
}

function collectUncoveredCommits(
  repoRoot: string,
  baseCommit: string | null,
  headCommit: string | null,
  watchPaths: readonly string[],
): UncoveredCommit[] {
  if (!headCommit) return [];
  if (baseCommit && baseCommit === headCommit) return [];

  const args = baseCommit
    ? ['log', '--format=__COMMIT__%H%x09%s', '--name-only', `${baseCommit}..HEAD`]
    : ['log', '-n', '1', '--format=__COMMIT__%H%x09%s', '--name-only', 'HEAD'];
  const raw = runGit(repoRoot, args);
  if (!raw) return [];

  const uncovered: UncoveredCommit[] = [];
  const seen = new Set<string>();
  let current: { sha: string; subject: string; matched: boolean } | null = null;

  const flush = () => {
    if (current && current.matched && !seen.has(current.sha)) {
      seen.add(current.sha);
      uncovered.push({ sha: current.sha, subject: current.subject });
    }
  };

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('__COMMIT__')) {
      flush();
      const rest = trimmed.slice('__COMMIT__'.length);
      const tabIdx = rest.indexOf('\t');
      const sha = tabIdx >= 0 ? rest.slice(0, tabIdx).trim() : rest.trim();
      const subject = tabIdx >= 0 ? rest.slice(tabIdx + 1).trim() : '';
      current = sha ? { sha, subject, matched: false } : null;
      continue;
    }
    if (current && !current.matched && matchesWatchPath(trimmed, watchPaths)) {
      current.matched = true;
    }
  }
  flush();
  return uncovered;
}

export async function runReleaseNoteGate(
  options: ReleaseNoteGateOptions,
  findWatermark: (dir: string, opts: { readonly repoRoot?: string }) => Promise<ReleaseWatermark | null>,
  readNotes: (dir: string) => Promise<ReleaseNotesManifest>,
): Promise<ReleaseNoteGateResult> {
  const skipReason = options.noNoteReason?.trim() || undefined;
  const skipMessage = skipReason
    ? `Release note check skipped (--no-note): ${skipReason}`
    : 'Release note check skipped (--no-note).';

  if (options.noNote && !options.strictCost) {
    return {
      ok: true,
      skipped: true,
      ...(skipReason ? { skipReason } : {}),
      baseCommit: null,
      changedWatchedFiles: [],
      changedReleaseNotes: [],
      uncoveredCommits: [],
      costOverlaps: [],
      reason: skipMessage,
    };
  }

  const appRoot = path.resolve(options.repoRoot);
  const absDir = path.resolve(appRoot, options.dir);
  const realOrResolve = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const gitTopRaw = runGit(appRoot, ['rev-parse', '--show-toplevel']);
  const gitRoot = gitTopRaw ? realOrResolve(gitTopRaw) : realOrResolve(appRoot);
  const realAppRoot = realOrResolve(appRoot);
  const realAbsDir = realOrResolve(absDir);
  const rawAppPrefix = toPosixPath(path.relative(gitRoot, realAppRoot));
  const appPrefix = rawAppPrefix && rawAppPrefix !== '.' && !rawAppPrefix.startsWith('..') ? rawAppPrefix : '';
  const relDir = toPosixPath(path.relative(gitRoot, realAbsDir));
  const effectiveWatchPaths = appPrefix
    ? options.watchPaths.map(raw => {
        const clean = toPosixPath(raw.trim());
        if (!clean || clean === '.') return appPrefix;
        if (clean === appPrefix || clean.startsWith(`${appPrefix}/`)) return clean;
        return `${appPrefix}/${clean}`;
      })
    : options.watchPaths;

  let baseCommit: string | null = options.sinceCommit?.trim() || null;
  if (!baseCommit) {
    const lastNoteCommit = findLastReleaseNoteCommit(gitRoot, relDir)?.sha ?? null;
    let watermarkCommit: string | null = null;
    const watermark = await findWatermark(absDir, { repoRoot: gitRoot });
    if (watermark?.commit) {
      watermarkCommit = runGit(gitRoot, ['rev-parse', '--verify', `${watermark.commit}^{commit}`]) || null;
    }
    if (lastNoteCommit && watermarkCommit && lastNoteCommit !== watermarkCommit) {
      const isLastAncestorOfWatermark =
        runGit(gitRoot, ['merge-base', '--is-ancestor', lastNoteCommit, watermarkCommit]) !== null;
      baseCommit = isLastAncestorOfWatermark ? watermarkCommit : lastNoteCommit;
    } else {
      baseCommit = lastNoteCommit || watermarkCommit;
    }
  }
  if (!baseCommit) {
    baseCommit = runGit(gitRoot, ['rev-parse', '--verify', 'HEAD~1^{commit}']) || null;
  }

  const headCommit = runGit(gitRoot, ['rev-parse', '--verify', 'HEAD^{commit}']) || null;
  const changedFiles = new Set<string>();

  if (baseCommit && headCommit && baseCommit !== headCommit) {
    for (const f of splitNonEmptyLines(runGit(gitRoot, ['diff', '--name-only', `${baseCommit}..HEAD`]))) {
      changedFiles.add(f);
    }
  } else if (!baseCommit && headCommit) {
    for (const f of splitNonEmptyLines(runGit(gitRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', 'HEAD']))) {
      changedFiles.add(f);
    }
  }

  if (headCommit) {
    for (const f of splitNonEmptyLines(runGit(gitRoot, ['diff', '--name-only', 'HEAD']))) {
      changedFiles.add(f);
    }
  }
  for (const f of splitNonEmptyLines(runGit(gitRoot, ['diff', '--cached', '--name-only']))) {
    changedFiles.add(f);
  }
  for (const f of splitNonEmptyLines(runGit(gitRoot, ['ls-files', '--others', '--exclude-standard']))) {
    changedFiles.add(f);
  }

  const sortedChanged = [...changedFiles].sort();
  const changedWatchedFiles = sortedChanged.filter(f => matchesWatchPath(f, effectiveWatchPaths));
  const changedReleaseNotes = sortedChanged.filter(
    f => isReleaseNoteRepoPath(f, relDir) && existsSync(path.join(gitRoot, f)),
  );
  const uncoveredCommits = !options.noNote && changedReleaseNotes.length === 0
    ? collectUncoveredCommits(gitRoot, baseCommit, headCommit, effectiveWatchPaths)
    : [];

  const manifest = await readNotes(absDir);
  const allOverlaps = detectReleaseCostOverlaps(manifest.notes);
  const changedNoteIds = new Set(
    changedReleaseNotes.map(f => path.posix.basename(toPosixPath(f), '.json')),
  );
  const costOverlaps = options.strictCost
    ? allOverlaps
    : allOverlaps.filter(o => changedNoteIds.has(o.noteA) || changedNoteIds.has(o.noteB));

  const missingNote = !options.noNote && changedWatchedFiles.length > 0 && changedReleaseNotes.length === 0;
  const hasOverlaps = costOverlaps.length > 0;
  const skipMeta = options.noNote ? { skipped: true, ...(skipReason ? { skipReason } : {}) } : {};

  if (missingNote && hasOverlaps) {
    return {
      ok: false,
      baseCommit,
      changedWatchedFiles,
      changedReleaseNotes,
      uncoveredCommits,
      costOverlaps,
      reason: `Changed ${changedWatchedFiles.length} watched file(s) without a release note in ${relDir || '.'}, and detected ${costOverlaps.length} cost overlap(s).`,
    };
  }
  if (missingNote) {
    return {
      ok: false,
      baseCommit,
      changedWatchedFiles,
      changedReleaseNotes,
      uncoveredCommits,
      costOverlaps,
      reason: `Changed ${changedWatchedFiles.length} watched file(s) without adding or updating a release note in ${relDir || '.'}.`,
    };
  }
  if (hasOverlaps) {
    return {
      ok: false,
      ...skipMeta,
      baseCommit,
      changedWatchedFiles,
      changedReleaseNotes,
      uncoveredCommits,
      costOverlaps,
      reason: `Detected ${costOverlaps.length} overlapping release note cost window(s).`,
    };
  }
  if (options.noNote) {
    return {
      ok: true,
      ...skipMeta,
      baseCommit,
      changedWatchedFiles,
      changedReleaseNotes,
      uncoveredCommits,
      costOverlaps,
      reason: skipMessage,
    };
  }
  if (changedWatchedFiles.length === 0) {
    return {
      ok: true,
      baseCommit,
      changedWatchedFiles,
      changedReleaseNotes,
      uncoveredCommits,
      costOverlaps,
      reason: 'No watched user-facing paths changed.',
    };
  }
  return {
    ok: true,
    baseCommit,
    changedWatchedFiles,
    changedReleaseNotes,
    uncoveredCommits,
    costOverlaps,
    reason: `Release note updated (${changedReleaseNotes.join(', ')}).`,
  };
}
