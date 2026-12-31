import type { Git } from './worktree';

const RELEASE_NOTE_RE = /(?:^|\/)release-notes\//i;
const VERIFY_SCRIPT_RE = /(?:^|\/)verify-[^/]+\.(?:js|mjs|cjs|ts)$/i;
const VERIFY_ASSERTION_FAILURE_RE = /AssertionError|ERR_ASSERTION|\bassert\.\w+|\bexpect\s*\(|\bFAILED\b|(?:^|\n)\s*(?:\(fail\)|FAIL\s+|[✗✕]\s)/i;
const PROTECTED_INFRA_RE = new RegExp(
  [
    '^scripts\\/',
    '^\\.github\\/',
    '(?:^|\\/)verify-[^/]+\\.(?:js|mjs|cjs|ts)$',
    '(?:^|\\/)package\\.json$',
    '(?:^|\\/)tsconfig[^/]*\\.json$',
    '(?:^|\\/)\\.oxlintrc[^/]*$',
    '(?:^|\\/)eslint\\.config\\.[^/]+$',
    '(?:^|\\/)biome\\.json[^/]*$',
    '(?:^|\\/)vite\\.config\\.[^/]+$',
    '(?:^|\\/)vitest\\.config\\.[^/]+$',
    '(?:^|\\/)Makefile$',
    '(?:^|\\/)Dockerfile[^/]*$',
    '(?:^|\\/)\\.?shipbox\\.json$',
  ].join('|'),
);

const ROOT_FILE_RE = /^(?:AGENTS\.md|Makefile|Dockerfile(?:\.[A-Za-z0-9._-]+)?|\.?shipbox\.json|package\.json|tsconfig[^/]*\.json|\.oxlintrc[^/]*|eslint\.config\.[^/]+|biome\.json[^/]*|vite\.config\.[^/]+|vitest\.config\.[^/]+)$/;

const WATCHED_HEADER_RE = /^\s*Changed watched files:\s*$/i;
const WATCHED_MORE_RE = /^\s*-\s+\.\.\.\s+and\s+\d+\s+more\b/i;
const WATCHED_BULLET_RE = /^\s*-\s+([^\s]+)\s*$/;
const STRICT_450_RE = /\bviolation\b[^:\n]*:\s*\d+\s+([^\s:()]+)/i;
const AGENTS_GATE_PREFIX_RE = /^\s*(?:\[[^\]]+\]|FAIL:|ERROR:)/i;
const AGENTS_PASS_RE = /\bPASS\b|^\s*[✓✔]|\bOK:/i;
const AGENTS_PATH_RE = /\b((?:[A-Za-z0-9_.-]+\/)*AGENTS\.md)\b/;
const CROSS_FILE_FAILURE_RE = /error\s+TS\d+|SyntaxError|failed to compile|\b[1-9]\d*\s+(?:tests?\s+failed|fail)\b|(?:^|\n)\s*(?:\(fail\)|FAIL\s+|[✗✕]\s)/i;

export function normalizeRepoPath(filePath: string): string {
  return filePath
    .trim()
    .replace(/^['"`]+|['"`,:;)]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

function cleanRepoPath(raw: string): string | null {
  const normalized = normalizeRepoPath(raw);
  if (
    !normalized
    || normalized.startsWith('/')
    || normalized.includes('://')
    || normalized.includes('..')
    || normalized.startsWith('node_modules/')
    || RELEASE_NOTE_RE.test(normalized)
  ) {
    return null;
  }
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (normalized.includes('/') && (/\.[A-Za-z0-9]+$/.test(base) || ROOT_FILE_RE.test(base))) {
    return normalized;
  }
  if (ROOT_FILE_RE.test(normalized)) return normalized;
  return null;
}

export function isProtectedInfraPath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  return Boolean(normalized) && PROTECTED_INFRA_RE.test(normalized);
}

function isFailingVerifyScriptInOutput(normalizedPath: string, gateFailureOutput?: string): boolean {
  if (!gateFailureOutput || !VERIFY_SCRIPT_RE.test(normalizedPath)) return false;
  if (!VERIFY_ASSERTION_FAILURE_RE.test(gateFailureOutput)) return false;
  const escaped = normalizedPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[\\s(\`'"/])${escaped}(?:$|[\\s):\`'",])`).test(gateFailureOutput);
}

export function findDisallowedRepairInfraPaths(
  repairFiles: readonly string[],
  originalBranchFiles: readonly string[],
  gateFailureOutput?: string,
): string[] {
  const allowed = new Set(originalBranchFiles.map(normalizeRepoPath).filter(Boolean));
  const disallowed: string[] = [];
  const seen = new Set<string>();
  for (const file of repairFiles) {
    const normalized = normalizeRepoPath(file);
    if (!normalized || seen.has(normalized)) continue;
    if (
      isProtectedInfraPath(normalized)
      && !allowed.has(normalized)
      && !isFailingVerifyScriptInOutput(normalized, gateFailureOutput)
    ) {
      seen.add(normalized);
      disallowed.push(normalized);
    }
  }
  return disallowed;
}

export function extractGateFailurePaths(output: string): string[] {
  if (CROSS_FILE_FAILURE_RE.test(output)) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    const cleaned = cleanRepoPath(raw);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      found.push(cleaned);
    }
  };

  let inWatchedList = false;

  for (const line of output.split(/\r?\n/)) {
    if (inWatchedList) {
      if (WATCHED_MORE_RE.test(line)) return [];
      const bullet = WATCHED_BULLET_RE.exec(line);
      if (bullet?.[1]) {
        add(bullet[1]);
        continue;
      }
      inWatchedList = false;
    }

    if (WATCHED_HEADER_RE.test(line)) {
      inWatchedList = true;
      continue;
    }

    const strictMatch = STRICT_450_RE.exec(line);
    if (strictMatch?.[1]) add(strictMatch[1]);

    if (AGENTS_GATE_PREFIX_RE.test(line) && !AGENTS_PASS_RE.test(line)) {
      const agentsMatch = AGENTS_PATH_RE.exec(line);
      if (agentsMatch?.[1]) add(agentsMatch[1]);
    }
  }

  return found;
}

export function isUnrelatedGateFailure(
  output: string,
  branchChangedFiles: readonly string[],
): { unrelated: boolean; failingPaths: string[] } {
  const failingPaths = extractGateFailurePaths(output);
  if (failingPaths.length === 0) return { unrelated: false, failingPaths };
  const branchSet = new Set(
    branchChangedFiles
      .map(normalizeRepoPath)
      .filter(p => Boolean(p) && !RELEASE_NOTE_RE.test(p)),
  );
  const intersects = failingPaths.some(p => branchSet.has(p));
  return { unrelated: !intersects, failingPaths };
}

export async function readBranchChangedFiles(
  git: Git,
  baseRef: string,
  headRef: string,
): Promise<string[] | null> {
  const out = await git.output('diff', '--name-only', '--no-renames', '-z', `${baseRef}..${headRef}`, '--');
  if (out === null) return null;
  return out.split('\0').map(normalizeRepoPath).filter(Boolean);
}
