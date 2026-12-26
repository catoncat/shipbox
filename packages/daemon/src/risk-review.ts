import { createHash } from 'node:crypto';
import type { ExecCmdFn } from './exec';
import { sumCostCny } from './execution';
import { DEFAULT_DISPATCH_POLICY } from './policy';
import type { DaemonLogger, WorkOrderRecord } from './types';
import { parseReviewDecision, PLACEHOLDER, REVIEW_PROTOCOL_PROMPT } from './worker-protocol';
import { Git } from './worktree';

const MAX_DIFF = 24_000;
const MAX_CONTEXT = 12_000;

type Order = Pick<WorkOrderRecord, 'id' | 'appId' | 'title'>;
type Patch = { file: string; text: string; blob?: string };
export interface HighRiskClassification {
  highRisk: boolean;
  reasons: readonly string[];
  matchedFiles: readonly string[];
  filePriorities?: Readonly<Record<string, number>>;
}

export interface RiskReviewPromptInvocation {
  worktreePath: string;
  promptText: string;
  model: string;
  timeoutMs: number;
  idleTimeoutMs: number;
}

export type RiskReviewPromptRunner = (
  input: RiskReviewPromptInvocation,
) => Promise<{ text: string; costCny: number | null; model?: string | null }>;

export interface HighRiskReviewResult {
  outcome: 'skipped_low_risk' | 'passed' | 'blocked' | 'incomplete';
  classification: HighRiskClassification;
  reason: string | null;
  costCny: number | null;
  model: string | null;
  readonly fingerprint?: string;
}

const compareCodeUnits = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const MANIFEST = /(?:^|\/)(?:package\.json|pyproject\.toml|requirements[^/]*\.txt|go\.mod|Cargo\.toml|Dockerfile|[^/]+\.csproj)$/i;
const LOCKFILE = /(?:^|\/)(?:bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|Cargo\.lock|go\.sum)$/i;
const SKIP_REVIEW_FILE = /(?:^|\/)(?:__tests__|fixtures)\/|\.(?:test|spec)\.[^/]+$|\.md$/i;
const REUSE_EXEMPT_FILE = /(?:^|\/)(?:__tests__|fixtures)\/|\.(?:test|spec)\.[^/]+$|\.md$|(?:^|\/)release-notes\/.+\.json$/i;
const AUTH = /(?:^|\/)(?:auth\/|accounts\.ts|session\/route\.ts|middleware\.[jt]sx?|proxy\.[jt]sx?)|rbac|impersonat|security-invariants/i;
const BILLING = /billing|payment|ledger|wallet|settlement|payout|refund|invoice|quota|pricing/i;
const HEAVY = /(?:^|\/)(?:capture|image-normalizer|error-beacon)\.[jt]sx?$/i;
const SQL = /(?:^|\/)migrations\/(?!.*\.md$)|\.sql$/i;
const DDL = /^\+(?!\+\+).*\b(?:CREATE\s+TABLE|ALTER\s+TABLE|TRUNCATE\s+TABLE|DROP\s+(?:TABLE|INDEX|COLUMN|SCHEMA|VIEW|CONSTRAINT|DATABASE))\b/m;
const DESTRUCTIVE_WRITE = /^\+(?!\+\+).*(?:(?:deleteMany|updateMany)\(\s*(?:\{\s*(?:where\s*:\s*\{\s*\}\s*)?\})?\s*\)|\$executeRawUnsafe\b|\bsql\.raw\b)/m;
const SECURITY_GUARD_RE = /\b(?:requireAuth|requireAdmin|requireRole|assertPermission|verifySignature|isAdmin|tenant_id|tenantId|org_id|orgId|shop_id|shopId)\b/g;

const CATEGORY_PRIORITY: Record<string, number> = {
  'auth-security': 0,
  'security-guard-removal': 0,
  'sql-migration': 0,
  'destructive-write': 0,
  'billing-money': 0,
  'heavy-runtime-path': 1,
  'dependency-manifest': 2,
};

function stripComments(line: string): string {
  return line.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/, '');
}

function hasRemovedSecurityGuard(patchText: string): boolean {
  if (!patchText) return false;
  const removed = new Map<string, number>();
  const added = new Map<string, number>();
  for (const line of patchText.split(/\r?\n/)) {
    if (line.startsWith('-') && !line.startsWith('---')) {
      for (const m of stripComments(line.slice(1)).matchAll(SECURITY_GUARD_RE)) {
        removed.set(m[0], (removed.get(m[0]) ?? 0) + 1);
      }
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      for (const m of stripComments(line.slice(1)).matchAll(SECURITY_GUARD_RE)) {
        added.set(m[0], (added.get(m[0]) ?? 0) + 1);
      }
    }
  }
  for (const [token, count] of removed) {
    if ((added.get(token) ?? 0) < count) return true;
  }
  return false;
}

/** With --no-renames, Git emits one raw record per path, then the patches in the same order.
 * A file type change has two patches (delete + add) sharing a single record. */
function patches(diff: string | readonly Patch[]): readonly Patch[] {
  if (typeof diff !== 'string') return diff;
  const boundary = diff.indexOf('\0\0');
  const fields = boundary < 0 ? [] : diff.slice(0, boundary).split('\0');
  const body = boundary < 0 ? diff : diff.slice(boundary + 2);
  let index = 0;
  return body.split(/(?=^diff --git )/m).map(text => {
    const [, mode, , blob, status] = fields[index]?.split(' ') ?? [];
    const file = fields[index + 1] ?? /^diff --git .+ b\/(.+)$/m.exec(text)?.[1] ?? '';
    const removed = status === 'T' && /^deleted file mode /m.test(text);
    if (!removed) index += 2;
    if (LOCKFILE.test(file)) return { file, text: '' };
    return { file, text, blob: !removed && mode?.startsWith('100') ? blob : undefined };
  });
}

export function classifyHighRiskDiff(
  files: readonly string[], diff: string | readonly Patch[], reviewRisk?: string,
): HighRiskClassification {
  const hits = new Map<string, Set<string>>();
  const hit = (category: string, file: string) => {
    if (!hits.has(category)) hits.set(category, new Set());
    hits.get(category)!.add(file);
  };
  const changes = patches(diff);
  for (const file of new Set([...files, ...changes.map(p => p.file)])) {
    if (!file || SKIP_REVIEW_FILE.test(file)) continue;
    if (MANIFEST.test(file)) hit('dependency-manifest', file);
    if (SQL.test(file)) hit('sql-migration', file);
    if (AUTH.test(file)) hit('auth-security', file);
    if (BILLING.test(file)) hit('billing-money', file);
    if (HEAVY.test(file)) hit('heavy-runtime-path', file);
  }
  for (const { file, text } of changes) {
    if (!file || SKIP_REVIEW_FILE.test(file)) continue;
    if (DDL.test(text)) hit('sql-migration', file);
    if (DESTRUCTIVE_WRITE.test(text)) hit('destructive-write', file);
    if (hasRemovedSecurityGuard(text)) hit('security-guard-removal', file);
  }
  const filePriorities: Record<string, number> = {};
  for (const [kind, fileSet] of hits) {
    const rank = CATEGORY_PRIORITY[kind] ?? 3;
    for (const file of fileSet) {
      if (filePriorities[file] === undefined || rank < filePriorities[file]) filePriorities[file] = rank;
    }
  }
  const reasons = [...hits].map(([kind, files]) => {
    const more = files.size > 3 ? ` (+${files.size - 3})` : '';
    return `${kind}: ${[...files].slice(0, 3).join(', ')}${more}`;
  });
  if (reviewRisk) reasons.push(`开发提示：${reviewRisk}`);
  const matchedFiles = [...new Set([...hits.values()].flatMap(set => [...set]))];
  return { highRisk: reasons.length > 0, reasons, matchedFiles, filePriorities };
}

/** Reserve the tail for late permission checks and grants. Scan for risks before truncating. */
function excerpt(text: string, cap: number, label: string) {
  if (text.length <= cap) return text;
  const marker = `\n[... ${label} truncated at ${cap} chars ...]\n`;
  const room = cap - marker.length;
  if (room < 3) return text.slice(0, cap);
  const tail = Math.floor(room / 3);
  return text.slice(0, room - tail) + marker + text.slice(-tail);
}

function contextLines(source: string, diff: string) {
  const lines = source.split(/\r?\n/);
  const result: string[] = [];
  let cursor = 0;
  const include = (start: number, end: number) => {
    if (start > cursor + 4) {
      result.push(`... [${start - cursor} lines omitted] ...`);
      cursor = start;
    }
    while (cursor < end && cursor < lines.length) {
      result.push(`${cursor + 1}: ${lines[cursor]}`);
      cursor++;
    }
  };
  include(0, lines.length <= 140 ? lines.length : 45);
  for (const [, start, count] of diff.matchAll(/^@@ -[\d,]+ \+(\d+)(?:,(\d+))? @@/gm)) {
    include(Number(start) - 36, Number(start) + Number(count ?? 1) + 34);
  }
  include(lines.length - 30, lines.length);
  return result.join('\n');
}

async function candidateContext(git: Git, changes: readonly Patch[], budget: number, priorities: Readonly<Record<string, number>>) {
  const heading = 'Matched high-risk file context from the candidate commit:';
  if (budget <= heading.length) return '';
  budget -= heading.length;
  const selected = changes
    .filter(p => Boolean(p.blob && p.text))
    .sort((a, b) => (priorities[a.file] ?? 3) - (priorities[b.file] ?? 3))
    .slice(0, Math.ceil(budget / 800));
  const parts: string[] = [];
  for (const [index, { file, blob, text }] of selected.entries()) {
    const bytes = Number(await git.output('cat-file', '-s', blob!));
    if (!bytes || bytes > 2_000_000) continue;
    const source = await git.output('cat-file', 'blob', blob!);
    if (!source || source.includes('\0')) continue;
    const share = Math.floor(budget / (selected.length - index));
    const block = excerpt(`\n--- ${file} ---\n${contextLines(source, text)}`, share, 'context');
    parts.push(block);
    budget -= block.length;
  }
  return parts.length ? heading + parts.join('') : '';
}

export function buildRiskReviewPrompt(opts: {
  workOrder: Order; classification: HighRiskClassification; diffText: string | readonly Patch[];
  context?: string; maxDiffChars?: number;
}) {
  const { workOrder, classification, maxDiffChars = MAX_DIFF } = opts;
  const matched = new Set(classification.matchedFiles);
  const changes = patches(opts.diffText);
  const relevant = changes.filter(p => matched.has(p.file) && p.text);
  const ordered = [...relevant].sort((a, b) => a.text.length - b.text.length);
  const caps = new Map<Patch, number>();
  let remaining = maxDiffChars;
  for (let i = 0; i < ordered.length; i += 1) {
    const fair = Math.floor(remaining / (ordered.length - i));
    const take = Math.min(ordered[i].text.length + 1, fair);
    caps.set(ordered[i], take);
    remaining -= take;
  }
  const first = relevant.map(p => excerpt(p.text + '\n', caps.get(p) ?? 0, 'diff')).join('');
  const restPatches = changes.filter(p => !matched.has(p.file) && p.text);
  const restText = restPatches.map(p => p.text).join('');
  const restBudget = relevant.length > 0 ? Math.min(6_000, Math.max(0, maxDiffChars - first.length)) : maxDiffChars;
  const rest = restBudget > 0 ? excerpt(restText, restBudget, 'diff') : '';
  const omittedFiles = restText.length > restBudget
    ? restPatches.filter(p => p.file && !rest.includes(`b/${p.file}\n`) && !rest.includes(`diff --git a/${p.file} `)).map(p => p.file)
    : [];
  const omittedNote = omittedFiles.length
    ? `\nOther changed files: ${omittedFiles.slice(0, 20).join(', ')}${omittedFiles.length > 20 ? ` (+${omittedFiles.length - 20})` : ''}`
    : '';
  const diff = first + rest + omittedNote;
  return [
    `[Shipbox High-Risk Diff Review] ${workOrder.appId}/${workOrder.id} ${workOrder.title}`,
    classification.reasons.join(' | '),
    'Verify concerns independently using only the diff and supplied context. No tools, edits or subagents. Block only concrete, serious production defects.',
    'Pass style issues and unverified assumptions about unseen code. For a block name the file and failed check.',
    'Check permissions, O(N×M) rendering, unbounded calls, unsafe dependency defaults, SQL indexes and data loss.',
    'Transactional view recreation with grants restored and staging cleanup are safe.',
    REVIEW_PROTOCOL_PROMPT,
    '```diff', diff, '```', opts.context,
  ].join('\n');
}

export function parseRiskReviewVerdict(text: string) {
  const decision = parseReviewDecision(text);
  const legacy = /^RISK_REVIEW_VERDICT[ \t]*[:：][ \t]*(PASS|BLOCK[ \t]*[:：][ \t]*(.+))$/i.exec(text.trim());
  if (decision?.verdict === 'pass' || legacy?.[1]?.toUpperCase() === 'PASS') return { verdict: 'pass', reason: null } as const;
  const reason = decision?.reason || legacy?.[2]?.trim();
  if (reason && !/^<.+>$/.test(reason) && !PLACEHOLDER.test(reason)) return { verdict: 'block', reason: reason.slice(0, 400) } as const;
  return { verdict: 'inconclusive', reason: null } as const;
}

export function formatRiskReviewNote(res: HighRiskReviewResult): string {
  const triggers = res.classification.reasons.join('；');
  if (res.outcome === 'passed') return `[高风险改动语义审查通过（${triggers}）]`;
  if (res.outcome === 'blocked') return `[高风险改动语义审查拦截自动发布，待人工审阅后再合入：${res.reason ?? '未给出原因'}｜命中：${triggers}]`;
  if (res.outcome === 'incomplete') return `[高风险改动语义审查未完成（${res.reason ?? 'unknown'}），已暂停自动交付｜命中：${triggers}]`;
  return '';
}

/** A small change can do great harm: raising one limit may expose more data. The patch and the worker's own
 * warning decide whether a review runs, never the size of the change. */
function highRiskReviewFingerprint(
  model: string,
  reviewRisk: string | undefined,
  classification: HighRiskClassification,
  changes: readonly Patch[],
): string {
  const matched = new Set(classification.matchedFiles);
  // Keep every non-exempt production file in the fingerprint so edits to callers,
  // merge results, or reviewRisk targets always force a fresh review.
  const scoped = changes.filter(p => matched.has(p.file) || (!LOCKFILE.test(p.file) && !REUSE_EXEMPT_FILE.test(p.file)));
  const patchEntries = [...scoped]
    .sort((a, b) => compareCodeUnits(a.file, b.file) || compareCodeUnits(a.blob ?? '', b.blob ?? '') || compareCodeUnits(a.text, b.text))
    .map(p => [p.file, p.blob ?? '', p.text]);
  return createHash('sha256').update(JSON.stringify({
    model,
    reviewRisk: reviewRisk?.trim() ?? '',
    reasons: [...classification.reasons].sort(compareCodeUnits),
    patches: patchEntries,
  })).digest('hex');
}

export async function runHighRiskDiffReview(opts: {
  workOrder: Order;
  worktreePath: string;
  baseRef: string | null;
  candidateSha?: string;
  execCmd: ExecCmdFn;
  runPrompt: RiskReviewPromptRunner;
  reviewRisk?: string;
  model?: string;
  maxDiffChars?: number;
  maxContextChars?: number;
  logger?: DaemonLogger;
  isFatalError?: (err: unknown) => boolean;
  previousPassedReview?: HighRiskReviewResult;
}): Promise<HighRiskReviewResult> {
  const { workOrder, worktreePath, baseRef, execCmd, logger, candidateSha = 'HEAD' } = opts;
  const git = new Git(worktreePath, execCmd);
  const requestedModel = opts.model?.trim() || DEFAULT_DISPATCH_POLICY.highRiskReviewModel;
  let usedModel = requestedModel;
  let classification: HighRiskClassification = { highRisk: false, reasons: [], matchedFiles: [] };
  const unavailable = (reason: string, costCny: number | null = null): HighRiskReviewResult => {
    logger?.warn('High-risk review unavailable', { workOrderId: workOrder.id, model: usedModel, reason });
    return { outcome: 'incomplete', classification, reason, costCny, model: usedModel };
  };
  if (!baseRef) return unavailable('缺少基线提交，无法计算 diff');

  const result = await git.run('diff', '--raw', '-z', '--patch', '--no-abbrev', '--no-renames', '--no-color',
    '--no-ext-diff', '--no-textconv', '--submodule=short', `${baseRef}...${candidateSha}`, '--');
  if (result.exitCode) return unavailable(`git diff 失败：${result.stderr.trim().slice(0, 160)}`);
  const changes = patches(result.stdout);
  classification = classifyHighRiskDiff([], changes, opts.reviewRisk);
  if (!classification.highRisk) return { outcome: 'skipped_low_risk', classification, reason: null, costCny: 0, model: null };

  const fingerprint = highRiskReviewFingerprint(requestedModel, opts.reviewRisk, classification, changes);
  const prev = opts.previousPassedReview;
  if (prev?.outcome === 'passed' && prev.fingerprint && prev.fingerprint === fingerprint) {
    const model = prev.model ?? requestedModel;
    logger?.info('Reusing passed high-risk review for unchanged high-risk diff', { workOrderId: workOrder.id, model });
    return { outcome: 'passed', classification, reason: null, costCny: 0, model, fingerprint };
  }

  const matched = new Set(classification.matchedFiles);
  const context = await candidateContext(
    git,
    changes.filter(p => matched.has(p.file)),
    opts.maxContextChars ?? MAX_CONTEXT,
    classification.filePriorities ?? {},
  );
  const promptText = buildRiskReviewPrompt({ ...opts, classification, diffText: changes, context });
  let totalCostCny: number | null = null;
  let lastReason = '审查未给出明确结论';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const review = await opts.runPrompt({
        worktreePath,
        promptText: attempt === 0
          ? promptText
          : `${promptText}\n\nPrevious reply was invalid. Output strictly one JSON object: {"verdict":"pass","reason":"..."} or {"verdict":"block","reason":"<non-empty file and concrete defect>"}`,
        model: requestedModel,
        timeoutMs: 180_000,
        idleTimeoutMs: 120_000,
      });
      usedModel = review.model ?? requestedModel;
      totalCostCny = sumCostCny(totalCostCny, review.costCny);
      const { verdict, reason } = parseRiskReviewVerdict(review.text);
      if (verdict !== 'inconclusive') {
        logger?.info('High-risk review finished', { workOrderId: workOrder.id, model: usedModel, verdict, costCny: totalCostCny, attempt: attempt + 1 });
        return verdict === 'pass'
          ? { outcome: 'passed', classification, reason: null, costCny: totalCostCny, model: usedModel, fingerprint }
          : { outcome: 'blocked', classification, reason, costCny: totalCostCny, model: usedModel };
      }
      lastReason = '审查未给出明确结论';
    } catch (err) {
      if (opts.isFatalError?.(err)) throw err;
      lastReason = `审查执行失败：${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`;
      return unavailable(lastReason, totalCostCny);
    }
  }
  return unavailable(lastReason, totalCostCny);
}
