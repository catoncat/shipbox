import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ReleaseNoteTier } from '../types';

export interface ReleaseDiffClassification {
  readonly tier: ReleaseNoteTier;
  readonly detailLines: number;
  readonly l2Lines: number;
  readonly screenshotLines: number;
  readonly screenshotHasNew: boolean;
  readonly needsScreenshot: boolean;
  readonly matchedScreenshotFiles: readonly string[];
}

export interface ReleaseDecisionCandidate {
  readonly tier?: ReleaseNoteTier;
  readonly why?: string;
  readonly usage?: readonly string[];
  readonly unchanged?: string;
  readonly screenshot?: string;
  readonly screenshotOmittedReason?: string;
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function splitLines(raw: string | null): string[] {
  if (!raw) return [];
  return raw.split('\n').map(l => l.trim()).filter(Boolean);
}

export function collectNumstatLines(
  gitRoot: string,
  baseCommit: string | null,
  headCommit: string | null,
  runGitFn: (cwd: string, args: readonly string[]) => string | null,
  committedOnly = false,
): { readonly lineCounts: Map<string, number>; readonly addedFiles: Set<string> } {
  const lineCounts = new Map<string, number>();
  const addedFiles = new Set<string>();
  const parseNumstat = (raw: string | null) => {
    if (!raw) return;
    for (const line of raw.split('\n')) {
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const added = Number.parseInt(parts[0] ?? '0', 10);
      const deleted = Number.parseInt(parts[1] ?? '0', 10);
      const file = toPosix(parts.slice(2).join('\t').trim());
      if (!file) continue;
      const delta = (Number.isFinite(added) ? added : 0) + (Number.isFinite(deleted) ? deleted : 0);
      lineCounts.set(file, Math.max(lineCounts.get(file) ?? 0, delta));
    }
  };

  if (committedOnly) {
    if (baseCommit && headCommit && baseCommit !== headCommit) {
      parseNumstat(runGitFn(gitRoot, ['diff', '--numstat', '--no-renames', `${baseCommit}..HEAD`]));
      for (const f of splitLines(runGitFn(gitRoot, ['diff', '--name-only', '--no-renames', '--diff-filter=A', `${baseCommit}..HEAD`]))) {
        addedFiles.add(toPosix(f));
      }
    } else if (!baseCommit && headCommit) {
      parseNumstat(runGitFn(gitRoot, ['diff-tree', '--no-commit-id', '--numstat', '--no-renames', '-r', '--root', 'HEAD']));
      for (const f of splitLines(runGitFn(gitRoot, ['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '--diff-filter=A', '-r', '--root', 'HEAD']))) {
        addedFiles.add(toPosix(f));
      }
    }
    return { lineCounts, addedFiles };
  }

  // Compare final working tree directly against baseCommit in one exact pass (no multi-diff undercounting or rename skew).
  if (baseCommit) {
    parseNumstat(runGitFn(gitRoot, ['diff', '--numstat', '--no-renames', baseCommit]));
    for (const f of splitLines(runGitFn(gitRoot, ['diff', '--name-only', '--no-renames', '--diff-filter=A', baseCommit]))) {
      addedFiles.add(toPosix(f));
    }
  } else if (headCommit) {
    parseNumstat(runGitFn(gitRoot, ['diff-tree', '--no-commit-id', '--numstat', '--no-renames', '-r', '--root', 'HEAD']));
    for (const f of splitLines(runGitFn(gitRoot, ['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '--diff-filter=A', '-r', '--root', 'HEAD']))) {
      addedFiles.add(toPosix(f));
    }
    parseNumstat(runGitFn(gitRoot, ['diff', '--numstat', '--no-renames', 'HEAD']));
    for (const f of splitLines(runGitFn(gitRoot, ['diff', '--name-only', '--no-renames', '--diff-filter=A', 'HEAD']))) {
      addedFiles.add(toPosix(f));
    }
  } else {
    parseNumstat(runGitFn(gitRoot, ['diff', '--cached', '--numstat', '--no-renames']));
    for (const f of splitLines(runGitFn(gitRoot, ['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=A']))) {
      addedFiles.add(toPosix(f));
    }
  }

  for (const f of splitLines(runGitFn(gitRoot, ['ls-files', '--others', '--exclude-standard']))) {
    const norm = toPosix(f);
    addedFiles.add(norm);
    try {
      const lines = readFileSync(path.join(gitRoot, norm), 'utf8').split(/\r?\n/).length;
      lineCounts.set(norm, Math.max(lineCounts.get(norm) ?? 0, lines));
    } catch { /* binary/unreadable */ }
  }
  return { lineCounts, addedFiles };
}

export function classifyReleaseDiffTier(opts: {
  readonly changedFiles: readonly string[];
  readonly lineCounts: ReadonlyMap<string, number>;
  readonly addedFiles: ReadonlySet<string>;
  readonly detailPaths: readonly string[];
  readonly l2Paths: readonly string[];
  readonly screenshotPaths?: readonly string[];
  readonly matchesPath: (filePath: string, patterns: readonly string[]) => boolean;
}): ReleaseDiffClassification {
  let detailLines = 0;
  let detailHasNew = false;
  let l2Lines = 0;
  let l2HasNew = false;
  let screenshotLines = 0;
  let screenshotHasNew = false;
  const matchedScreenshotFiles: string[] = [];
  const screenshotPaths = opts.screenshotPaths ?? [];

  for (const f of opts.changedFiles) {
    const lines = opts.lineCounts.get(f) ?? 0;
    const isNew = opts.addedFiles.has(f);
    if (opts.l2Paths.length > 0 && opts.matchesPath(f, opts.l2Paths)) {
      l2Lines += lines;
      if (isNew) l2HasNew = true;
    }
    if (opts.detailPaths.length > 0 && opts.matchesPath(f, opts.detailPaths)) {
      detailLines += lines;
      if (isNew) detailHasNew = true;
    }
    if (screenshotPaths.length > 0 && opts.matchesPath(f, screenshotPaths)) {
      screenshotLines += lines;
      if (isNew) screenshotHasNew = true;
      matchedScreenshotFiles.push(f);
    }
  }

  let tier: ReleaseNoteTier = 'L0';
  if (opts.l2Paths.length > 0 && (l2HasNew || l2Lines >= 60)) {
    tier = 'L2';
  } else if (opts.detailPaths.length > 0 && (detailHasNew || detailLines >= 30)) {
    tier = 'L1';
  }
  const needsScreenshot = screenshotPaths.length > 0 && (screenshotHasNew || screenshotLines >= 50);
  return { tier, detailLines, l2Lines, screenshotLines, screenshotHasNew, needsScreenshot, matchedScreenshotFiles };
}

function candidateIssues(
  classification: ReleaseDiffClassification,
  candidate: ReleaseDecisionCandidate,
): string[] {
  const issues: string[] = [];
  const waivedL0 = classification.tier === 'L1'
    && classification.detailLines < 60
    && !classification.screenshotHasNew
    && classification.screenshotLines < 50
    && candidate.tier === 'L0';
  if (waivedL0) return issues;

  if (classification.tier !== 'L0') {
    if (!candidate.why?.trim()) {
      issues.push(
        `命中 ${classification.tier} 变更门槛（受影响路径改动 ${Math.max(classification.detailLines, classification.l2Lines)} 行），需通过 --why 写明改前痛点与本次决策原因。`,
      );
    }
    if (classification.tier === 'L2') {
      const hasUsageOrUnchanged = Boolean(candidate.unchanged?.trim()) || Boolean(candidate.usage && candidate.usage.length > 0);
      if (!hasUsageOrUnchanged) {
        issues.push('命中 L2 核心界面/业务规则变更门槛，需补充 --usage "岗位 · 怎么用" 或 --unchanged "未变动的旧口径/边界"。');
      }
    }
  }

  if (classification.needsScreenshot) {
    const hasScreenshotOrReason = Boolean(candidate.screenshot?.trim()) || Boolean(candidate.screenshotOmittedReason?.trim());
    if (!hasScreenshotOrReason) {
      const sample = classification.matchedScreenshotFiles.slice(0, 3).join(', ');
      issues.push(
        `命中界面截图门槛（${sample || 'UI 路径'} 改动 ${classification.screenshotLines} 行${classification.screenshotHasNew ? '，含新增界面' : ''}），需传 --public-screenshot <经核验的脱敏png>；若无公开配图，须传 --no-screenshot-reason "<原因>"。`,
      );
    }
  }
  return issues;
}

export function evaluateReleaseDecisionRequirements(opts: {
  readonly classification: ReleaseDiffClassification;
  readonly candidates: readonly ReleaseDecisionCandidate[];
}): readonly string[] {
  const { classification, candidates } = opts;
  if (classification.tier === 'L0' && !classification.needsScreenshot) return [];
  if (candidates.length === 0) return candidateIssues(classification, {});

  // Require at least ONE single complete note rather than letting separate notes patchwork-satisfy fields.
  let fewestIssues: string[] | null = null;
  for (const candidate of candidates) {
    const issues = candidateIssues(classification, candidate);
    if (issues.length === 0) return [];
    if (fewestIssues === null || issues.length < fewestIssues.length) {
      fewestIssues = issues;
    }
  }
  return fewestIssues ?? [];
}
