import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { ReleaseNoteTier } from '../types';
import { type CostOverlapIssue, detectReleaseCostOverlaps } from './claim-ledger';
import {
  classifyReleaseDiffTier,
  collectNumstatLines,
  evaluateReleaseDecisionRequirements,
  type ReleaseDiffClassification,
} from './diff-tier';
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
  readonly detailPaths?: readonly string[];
  readonly l2Paths?: readonly string[];
  readonly screenshotPaths?: readonly string[];
  readonly sinceCommit?: string;
  readonly checkHead?: boolean;
  readonly committedOnly?: boolean;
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
  readonly requiredTier?: ReleaseNoteTier;
  readonly needsScreenshot?: boolean;
  readonly decisionIssues?: readonly string[];
  readonly reason: string;
}

export interface PendingReleaseDiffInspection {
  readonly baseCommit: string | null;
  readonly headCommit: string | null;
  readonly changedWatchedFiles: readonly string[];
  readonly changedReleaseNotes: readonly string[];
  readonly classification: ReleaseDiffClassification;
}

interface ReleaseNoteHistoryCommit {
  readonly sha: string;
  readonly commitIso: string | null;
  readonly noteFiles: readonly string[];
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

function findReleaseNoteHistoryCommits(
  repoRoot: string,
  relDir: string,
  limit = 10,
): ReleaseNoteHistoryCommit[] {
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
  if (!raw) return [];

  const commits: ReleaseNoteHistoryCommit[] = [];
  let current: { sha: string; commitIso: string | null; noteFiles: string[] } | null = null;
  const flush = () => {
    if (current && current.noteFiles.length > 0) {
      commits.push({
        sha: current.sha,
        commitIso: current.commitIso,
        noteFiles: [...new Set(current.noteFiles)],
      });
    }
  };

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('__COMMIT__')) {
      flush();
      if (commits.length >= limit) break;
      const rest = trimmed.slice('__COMMIT__'.length);
      const tabIdx = rest.indexOf('\t');
      const sha = (tabIdx >= 0 ? rest.slice(0, tabIdx) : rest).trim();
      const rawIso = tabIdx >= 0 ? rest.slice(tabIdx + 1).trim() : '';
      const commitIso = rawIso ? normalizeIsoUtc(rawIso) : null;
      current = sha ? { sha, commitIso, noteFiles: [] } : null;
      continue;
    }
    if (current && isReleaseNoteRepoPath(trimmed, relDir)) {
      current.noteFiles.push(toPosixPath(trimmed));
    }
  }
  if (commits.length < limit) flush();
  return commits;
}

export function findLastReleaseNoteCommit(
  repoRoot: string,
  relDir: string,
): { sha: string; commitIso: string | null } | null {
  const first = findReleaseNoteHistoryCommits(repoRoot, relDir, 1)[0];
  return first ? { sha: first.sha, commitIso: first.commitIso } : null;
}

function splitNonEmptyLines(raw: string | null): string[] {
  if (!raw) return [];
  return raw.split('\n').map(l => l.trim()).filter(Boolean);
}

function resolveUpstreamCommit(gitRoot: string): string | null {
  for (const ref of ['@{u}', 'origin/main', 'origin/master']) {
    const sha = runGit(gitRoot, ['rev-parse', '--verify', `${ref}^{commit}`]);
    if (sha) return sha;
  }
  return null;
}

function isCommitAncestorOf(gitRoot: string, commit: string, target: string): boolean {
  return runGit(gitRoot, ['merge-base', '--is-ancestor', commit, target]) !== null;
}

/** `shipbox` ends the message of a commit that takes a change off the live site with this trailer. */
const UNDO_TRAILER = 'Shipbox-Undo';
const COMMIT_FORMAT = `--format=__COMMIT__%H%x09%(trailers:key=${UNDO_TRAILER},valueonly,separator=%x2C)%x09%s`;

/** An undo takes away what an earlier note announced, so it needs no note of its own. */
function collectUncoveredCommits(
  repoRoot: string,
  baseCommit: string | null,
  headCommit: string | null,
  watchPaths: readonly string[],
): { readonly commits: readonly UncoveredCommit[]; readonly undone: boolean } {
  if (!headCommit || baseCommit === headCommit) return { commits: [], undone: false };

  const args = baseCommit
    ? ['log', COMMIT_FORMAT, '--name-only', `${baseCommit}..HEAD`]
    : ['log', '-n', '1', COMMIT_FORMAT, '--name-only', 'HEAD'];
  const raw = runGit(repoRoot, args);
  if (!raw) return { commits: [], undone: false };

  const uncovered: UncoveredCommit[] = [];
  const seen = new Set<string>();
  let undone = false;
  let current: { sha: string; subject: string; undo: boolean; matched: boolean } | null = null;

  const flush = () => {
    if (current && current.matched && !seen.has(current.sha)) {
      seen.add(current.sha);
      if (current.undo) undone = true;
      else uncovered.push({ sha: current.sha, subject: current.subject });
    }
  };

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('__COMMIT__')) {
      flush();
      const [sha = '', undo = '', ...subject] = trimmed.slice('__COMMIT__'.length).split('\t');
      current = sha ? { sha, subject: subject.join('\t').trim(), undo: Boolean(undo.trim()), matched: false } : null;
      continue;
    }
    if (current && !current.matched && matchesWatchPath(trimmed, watchPaths)) {
      current.matched = true;
    }
  }
  flush();
  return { commits: uncovered, undone };
}

function collectRangeAndWorktreeFiles(
  gitRoot: string,
  baseCommit: string | null,
  headCommit: string | null,
  worktreeFiles: ReadonlySet<string>,
): string[] {
  const changedFiles = new Set<string>(worktreeFiles);
  if (baseCommit && headCommit && baseCommit !== headCommit) {
    for (const f of splitNonEmptyLines(runGit(gitRoot, ['diff', '--name-only', `${baseCommit}..HEAD`]))) {
      changedFiles.add(toPosixPath(f));
    }
  } else if (!baseCommit && headCommit) {
    for (const f of splitNonEmptyLines(runGit(gitRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', 'HEAD']))) {
      changedFiles.add(toPosixPath(f));
    }
  }
  return [...changedFiles].sort();
}

function collectWorktreeFiles(gitRoot: string, headCommit: string | null): Set<string> {
  const files = new Set<string>();
  if (headCommit) {
    for (const f of splitNonEmptyLines(runGit(gitRoot, ['diff', '--name-only', 'HEAD']))) {
      files.add(toPosixPath(f));
    }
  }
  for (const f of splitNonEmptyLines(runGit(gitRoot, ['diff', '--cached', '--name-only']))) {
    files.add(toPosixPath(f));
  }
  for (const f of splitNonEmptyLines(runGit(gitRoot, ['ls-files', '--others', '--exclude-standard']))) {
    files.add(toPosixPath(f));
  }
  return files;
}

function findRollbackBaseForReleaseCommit(
  gitRoot: string,
  history: readonly ReleaseNoteHistoryCommit[],
  headCommit: string,
  upstreamCommit: string | null,
  isLastNotePushed: boolean,
  checkHead: boolean,
): string | null | undefined {
  const lastNote = history[0];
  if (!lastNote) return undefined;
  const lastNoteFileSet = new Set(lastNote.noteFiles);

  for (const earlier of history.slice(1)) {
    if (!isLastNotePushed && upstreamCommit && isCommitAncestorOf(gitRoot, earlier.sha, upstreamCommit)) {
      return earlier.sha;
    }
    if (earlier.noteFiles.some(f => !lastNoteFileSet.has(f))) {
      return earlier.sha;
    }
  }
  if (!isLastNotePushed && upstreamCommit) {
    const mergeBase = runGit(gitRoot, ['merge-base', upstreamCommit, headCommit]);
    if (mergeBase && mergeBase !== lastNote.sha) return mergeBase;
  }
  if (checkHead) {
    return runGit(gitRoot, ['rev-parse', '--verify', `${lastNote.sha}~1^{commit}`]) || null;
  }
  return undefined;
}

interface ResolvedDiffScope {
  readonly gitRoot: string;
  readonly absDir: string;
  readonly relDir: string;
  readonly baseCommit: string | null;
  readonly headCommit: string | null;
  readonly effectiveWatchPaths: readonly string[];
  readonly effectiveDetailPaths: readonly string[];
  readonly effectiveL2Paths: readonly string[];
  readonly effectiveScreenshotPaths: readonly string[];
  readonly changedWatchedFiles: readonly string[];
  readonly changedReleaseNotes: readonly string[];
}

async function resolveDiffScope(
  options: Pick<
    ReleaseNoteGateOptions,
    'repoRoot' | 'dir' | 'watchPaths' | 'detailPaths' | 'l2Paths' | 'screenshotPaths' | 'sinceCommit' | 'checkHead' | 'committedOnly'
  >,
  findWatermark: (dir: string, opts: { readonly repoRoot?: string }) => Promise<ReleaseWatermark | null>,
): Promise<ResolvedDiffScope & { readonly invalidSinceError?: string }> {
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
  const prefixPatterns = (rawList: readonly string[] | undefined): readonly string[] => {
    const list = rawList ?? [];
    if (!appPrefix) return list;
    return list.map(raw => {
      const clean = toPosixPath(raw.trim());
      if (!clean || clean === '.') return appPrefix;
      if (clean === appPrefix || clean.startsWith(`${appPrefix}/`)) return clean;
      return `${appPrefix}/${clean}`;
    });
  };
  const effectiveWatchPaths = prefixPatterns(options.watchPaths);
  const effectiveDetailPaths = prefixPatterns(options.detailPaths);
  const effectiveL2Paths = prefixPatterns(options.l2Paths);
  const effectiveScreenshotPaths = prefixPatterns(options.screenshotPaths);

  const headCommit = runGit(gitRoot, ['rev-parse', '--verify', 'HEAD^{commit}']) || null;
  const committedOnly = Boolean(options.committedOnly);
  const worktreeFiles = committedOnly ? new Set<string>() : collectWorktreeFiles(gitRoot, headCommit);
  const worktreeNoteIds = new Set(
    [...worktreeFiles]
      .filter(f => isReleaseNoteRepoPath(f, relDir))
      .map(f => path.posix.basename(toPosixPath(f), '.json')),
  );

  const rawSince = options.sinceCommit?.trim() || null;
  let baseCommit: string | null = null;
  if (rawSince) {
    const verifiedSince = runGit(gitRoot, ['rev-parse', '--verify', `${rawSince}^{commit}`]);
    if (!verifiedSince) {
      return {
        gitRoot,
        absDir,
        relDir,
        baseCommit: null,
        headCommit,
        effectiveWatchPaths,
        effectiveDetailPaths,
        effectiveL2Paths,
        effectiveScreenshotPaths,
        changedWatchedFiles: [],
        changedReleaseNotes: [],
        invalidSinceError: `Invalid --since git commit ref: '${rawSince}'`,
      };
    }
    baseCommit = verifiedSince;
  }

  const history = rawSince ? [] : findReleaseNoteHistoryCommits(gitRoot, relDir, 10);
  const lastNote = history[0] ?? null;
  const lastNoteCommit = lastNote?.sha ?? null;

  if (!baseCommit) {
    let watermarkCommit: string | null = null;
    const watermark = await findWatermark(absDir, { repoRoot: gitRoot });
    // Never let an uncommitted release note's `commit: HEAD` stamp advance baseCommit to HEAD.
    if (watermark?.commit && !worktreeNoteIds.has(watermark.noteId)) {
      watermarkCommit = runGit(gitRoot, ['rev-parse', '--verify', `${watermark.commit}^{commit}`]) || null;
    }
    if (lastNoteCommit && watermarkCommit && lastNoteCommit !== watermarkCommit) {
      baseCommit = isCommitAncestorOf(gitRoot, lastNoteCommit, watermarkCommit)
        ? watermarkCommit
        : lastNoteCommit;
    } else {
      baseCommit = lastNoteCommit || watermarkCommit;
    }
  }
  if (!baseCommit) {
    baseCommit = runGit(gitRoot, ['rev-parse', '--verify', 'HEAD~1^{commit}']) || null;
  }

  let sortedChanged = collectRangeAndWorktreeFiles(gitRoot, baseCommit, headCommit, worktreeFiles);
  let changedWatchedFiles = sortedChanged.filter(f => matchesWatchPath(f, effectiveWatchPaths));

  // If the latest release note commit has no watched edits after it, audit that release batch
  // whenever it has not been pushed to upstream yet (or --check-head was requested).
  if (!options.sinceCommit?.trim() && headCommit && lastNote && changedWatchedFiles.length === 0) {
    const upstreamCommit = resolveUpstreamCommit(gitRoot);
    const isAlreadyPushed = upstreamCommit
      ? isCommitAncestorOf(gitRoot, lastNote.sha, upstreamCommit)
      : false;
    const shouldAuditLastNote = Boolean(options.checkHead)
      || (upstreamCommit !== null ? !isAlreadyPushed : history.length >= 2);
    if (shouldAuditLastNote) {
      const rollbackBase = findRollbackBaseForReleaseCommit(
        gitRoot,
        history,
        headCommit,
        upstreamCommit,
        isAlreadyPushed,
        Boolean(options.checkHead),
      );
      if (rollbackBase !== undefined && rollbackBase !== baseCommit) {
        baseCommit = rollbackBase;
        sortedChanged = collectRangeAndWorktreeFiles(gitRoot, baseCommit, headCommit, worktreeFiles);
        changedWatchedFiles = sortedChanged.filter(f => matchesWatchPath(f, effectiveWatchPaths));
      }
    }
  }

  const changedReleaseNotes = sortedChanged.filter(
    f => isReleaseNoteRepoPath(f, relDir) && existsSync(path.join(gitRoot, f)),
  );

  return {
    gitRoot,
    absDir,
    relDir,
    baseCommit,
    headCommit,
    effectiveWatchPaths,
    effectiveDetailPaths,
    effectiveL2Paths,
    effectiveScreenshotPaths,
    changedWatchedFiles,
    changedReleaseNotes,
  };
}

export async function runPendingReleaseDiffInspection(
  options: Pick<
    ReleaseNoteGateOptions,
    'repoRoot' | 'dir' | 'watchPaths' | 'detailPaths' | 'l2Paths' | 'screenshotPaths' | 'sinceCommit' | 'checkHead' | 'committedOnly'
  >,
  findWatermark: (dir: string, opts: { readonly repoRoot?: string }) => Promise<ReleaseWatermark | null>,
): Promise<PendingReleaseDiffInspection> {
  const scope = await resolveDiffScope(options, findWatermark);
  const { lineCounts, addedFiles } = collectNumstatLines(
    scope.gitRoot,
    scope.baseCommit,
    scope.headCommit,
    runGit,
    Boolean(options.committedOnly),
  );
  const classification = classifyReleaseDiffTier({
    changedFiles: scope.changedWatchedFiles,
    lineCounts,
    addedFiles,
    detailPaths: scope.effectiveDetailPaths,
    l2Paths: scope.effectiveL2Paths,
    screenshotPaths: scope.effectiveScreenshotPaths,
    matchesPath: matchesWatchPath,
  });
  return {
    baseCommit: scope.baseCommit,
    headCommit: scope.headCommit,
    changedWatchedFiles: scope.changedWatchedFiles,
    changedReleaseNotes: scope.changedReleaseNotes,
    classification,
  };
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

  const scope = await resolveDiffScope(options, findWatermark);
  if (scope.invalidSinceError) {
    return {
      ok: false,
      baseCommit: null,
      changedWatchedFiles: [],
      changedReleaseNotes: [],
      uncoveredCommits: [],
      costOverlaps: [],
      reason: scope.invalidSinceError,
    };
  }
  const { gitRoot, absDir, relDir, baseCommit, headCommit, changedWatchedFiles, changedReleaseNotes } = scope;

  const { commits: uncoveredCommits, undone } = !options.noNote && changedReleaseNotes.length === 0
    ? collectUncoveredCommits(gitRoot, baseCommit, headCommit, scope.effectiveWatchPaths)
    : { commits: [], undone: false };
  const undoneOnly = undone && uncoveredCommits.length === 0
    && (options.committedOnly || ![...collectWorktreeFiles(gitRoot, headCommit)].some(f => matchesWatchPath(f, scope.effectiveWatchPaths)));

  const manifest = await readNotes(absDir);
  const allOverlaps = detectReleaseCostOverlaps(manifest.notes);
  const changedNoteIds = new Set(
    changedReleaseNotes.map(f => path.posix.basename(toPosixPath(f), '.json')),
  );
  const costOverlaps = options.strictCost
    ? allOverlaps
    : allOverlaps.filter(o => changedNoteIds.has(o.noteA) || changedNoteIds.has(o.noteB));

  const missingNote = !options.noNote && changedWatchedFiles.length > 0 && changedReleaseNotes.length === 0 && !undoneOnly;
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
  if (changedWatchedFiles.length === 0 || undoneOnly) {
    return {
      ok: true,
      baseCommit,
      changedWatchedFiles,
      changedReleaseNotes,
      uncoveredCommits,
      costOverlaps,
      requiredTier: 'L0',
      needsScreenshot: false,
      reason: undoneOnly ? 'Only undone changes since the last release note.' : 'No watched user-facing paths changed.',
    };
  }

  let requiredTier: ReleaseNoteTier = 'L0';
  let needsScreenshot = false;
  let decisionIssues: readonly string[] = [];
  if (
    scope.effectiveDetailPaths.length > 0
    || scope.effectiveL2Paths.length > 0
    || scope.effectiveScreenshotPaths.length > 0
  ) {
    const { lineCounts, addedFiles } = collectNumstatLines(
      gitRoot,
      baseCommit,
      headCommit,
      runGit,
      Boolean(options.committedOnly),
    );
    const classification = classifyReleaseDiffTier({
      changedFiles: changedWatchedFiles,
      lineCounts,
      addedFiles,
      detailPaths: scope.effectiveDetailPaths,
      l2Paths: scope.effectiveL2Paths,
      screenshotPaths: scope.effectiveScreenshotPaths,
      matchesPath: matchesWatchPath,
    });
    requiredTier = classification.tier;
    needsScreenshot = classification.needsScreenshot;
    const touchedNotes = manifest.notes.filter(n => changedNoteIds.has(n.id));
    decisionIssues = evaluateReleaseDecisionRequirements({ classification, candidates: touchedNotes });
  }

  if (decisionIssues.length > 0) {
    return {
      ok: false,
      baseCommit,
      changedWatchedFiles,
      changedReleaseNotes,
      uncoveredCommits,
      costOverlaps,
      requiredTier,
      needsScreenshot,
      decisionIssues,
      reason: `Release note missing required ${requiredTier}${needsScreenshot ? ' + screenshot' : ''} structured decision fields (${changedReleaseNotes.join(', ')}).`,
    };
  }

  return {
    ok: true,
    baseCommit,
    changedWatchedFiles,
    changedReleaseNotes,
    uncoveredCommits,
    costOverlaps,
    requiredTier,
    needsScreenshot,
    reason: `Release note updated (${changedReleaseNotes.join(', ')}, tier=${requiredTier}).`,
  };
}
