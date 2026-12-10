import type { ExecCmdFn } from './exec';
import type { DaemonLogger, WorkOrderRecord } from './types';

export const DEFAULT_HIGH_RISK_REVIEW_MODEL = '';
export const HIGH_RISK_REVIEW_TIMEOUT_MS = 180_000;
export const HIGH_RISK_REVIEW_IDLE_TIMEOUT_MS = 120_000;
export const MAX_RISK_REVIEW_DIFF_CHARS = 24_000;

export interface HighRiskClassification {
  readonly highRisk: boolean;
  readonly reasons: readonly string[];
  readonly matchedFiles: readonly string[];
}

export interface RiskReviewPromptInvocation {
  readonly worktreePath: string;
  readonly promptText: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly idleTimeoutMs: number;
}

export type RiskReviewPromptRunner = (
  input: RiskReviewPromptInvocation,
) => Promise<{ readonly text: string; readonly costCny: number | null; readonly model?: string | null }>;

export type HighRiskReviewOutcome = 'skipped_low_risk' | 'passed' | 'blocked' | 'error_bypassed';

export interface HighRiskReviewResult {
  readonly outcome: HighRiskReviewOutcome;
  readonly classification: HighRiskClassification;
  readonly reason: string | null;
  readonly costCny: number | null;
  readonly model: string | null;
}

const DEP_MANIFEST_RE =
  /(?:^|\/)(?:package\.json|bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|uv\.lock|requirements[^/]*\.txt|go\.mod|go\.sum|Cargo\.toml|Cargo\.lock|Dockerfile|[^/]+\.csproj)$/i;
const LOCKFILE_EXCLUDES = [':(exclude)bun.lock', ':(exclude)bun.lockb', ':(exclude)**/package-lock.json', ':(exclude)**/pnpm-lock.yaml', ':(exclude)**/yarn.lock', ':(exclude)**/uv.lock', ':(exclude)**/Cargo.lock', ':(exclude)**/go.sum'];
const SQL_PATH_RE = /(?:^|\/)migrations\/(?!.*\.md$)|\.sql$/i;
// Upper-case only: SQL convention in TS template strings; .sql files are already caught by path.
const SQL_STMT_RE = /\b(?:CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+(?:TABLE|INDEX|COLUMN|SCHEMA|VIEW|CONSTRAINT|DATABASE))\b/;
const AUTH_PATH_RE = /(?:^|\/)(?:server\/auth\/|auth\/|accounts\.ts|session\/route\.ts|middleware\.[jt]sx?|proxy\.[jt]sx?)|rbac|impersonat|security-invariants/i;
const HEAVY_PATH_RE = /(?:^|\/)(?:capture|image-normalizer|error-beacon)\.[jt]sx?$/i;
const JSX_FILE_RE = /\.(?:tsx|jsx)$/i;
const FOR_RE = /<For[\s>]|\.map\s*\(/;
const LINEAR_SCAN_RE = /\.(?:filter|find|findIndex)\(/;

/**
 * Deterministic, zero-cost classifier. Only real risk signals trigger the LLM review so routine
 * copy/style/logic diffs (~80%) ship with 0ms / 0 tokens of extra latency.
 */
export function classifyHighRiskDiff(changedFiles: readonly string[], diffText: string): HighRiskClassification {
  const buckets = new Map<string, Set<string>>();
  const hit = (category: string, file: string) => {
    const set = buckets.get(category) ?? new Set<string>();
    set.add(file);
    buckets.set(category, set);
  };
  for (const raw of changedFiles) {
    const file = raw.trim();
    if (!file) continue;
    if (DEP_MANIFEST_RE.test(file)) hit('dependency-manifest', file);
    if (SQL_PATH_RE.test(file)) hit('sql-migration', file);
    if (AUTH_PATH_RE.test(file)) hit('auth-security', file);
    if (HEAVY_PATH_RE.test(file)) hit('heavy-runtime-path', file);
  }

  let file = '';
  let hunkHasFor = false;
  let hunkHasScan = false;
  const flushHunk = () => {
    if (file && hunkHasFor && hunkHasScan) hit('jsx-for-linear-scan', file);
    hunkHasFor = false;
    hunkHasScan = false;
  };
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      flushHunk();
      file = /\sb\/(.+)$/.exec(line)?.[1] ?? '';
      continue;
    }
    if (line.startsWith('@@')) { flushHunk(); continue; }
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    const added = line.startsWith('+');
    if (added && SQL_STMT_RE.test(line) && file) hit('sql-migration', file);
    if (!JSX_FILE_RE.test(file) || line.startsWith('-')) continue;
    if (FOR_RE.test(line)) hunkHasFor = true;
    if (added && LINEAR_SCAN_RE.test(line)) hunkHasScan = true;
  }
  flushHunk();

  const reasons: string[] = [];
  const matched = new Set<string>();
  for (const [category, files] of buckets) {
    const list = [...files];
    list.forEach(f => matched.add(f));
    reasons.push(`${category}: ${list.slice(0, 3).join(', ')}${list.length > 3 ? ` (+${list.length - 3})` : ''}`);
  }
  return { highRisk: reasons.length > 0, reasons, matchedFiles: [...matched] };
}

export function buildRiskReviewPrompt(opts: {
  readonly workOrder: Pick<WorkOrderRecord, 'id' | 'appId' | 'title'>;
  readonly classification: HighRiskClassification;
  readonly diffText: string;
  readonly maxDiffChars?: number;
}): string {
  const cap = opts.maxDiffChars ?? MAX_RISK_REVIEW_DIFF_CHARS;
  const diff = opts.diffText.length > cap
    ? `${opts.diffText.slice(0, cap)}\n[... diff truncated at ${cap} chars ...]`
    : opts.diffText;
  return [
    `[Shipbox High-Risk Diff Review] workOrder=${opts.workOrder.id} | appId=${opts.workOrder.appId}`,
    `title: ${opts.workOrder.title}`,
    `triggers: ${opts.classification.reasons.join(' | ')}`,
    '',
    'READ-ONLY gate before auto-deploy. Judge ONLY from the diff below; do NOT edit files, run commands, or spawn subagents.',
    'BLOCK only for a concrete defect in the diff that would hurt production. Style, naming, or speculative nits are PASS.',
    'Checklist:',
    '1. Unbounded loops or O(N×M) linear scans (.filter/.find) inside list rendering (<For> / .map).',
    '2. External network / third-party heavy calls missing an overall hard timeout or a viewport/count bound.',
    '3. Unverified third-party library defaults (eager portals, lazy image fetch amplification, per-item vs overall timeout).',
    '4. SQL missing an index on filter/join columns, or a destructive schema migration (DROP / data-losing ALTER).',
    '',
    'Reply in at most 4 lines and end with exactly one verdict line:',
    'RISK_REVIEW_VERDICT: PASS',
    'or RISK_REVIEW_VERDICT: BLOCK: <concise reason naming file + checklist item>',
    'Optional: RISK_REVIEW_NOTES: <one-liner>',
    '',
    '```diff',
    diff,
    '```',
  ].join('\n');
}

export function parseRiskReviewVerdict(text: string): { verdict: 'pass' | 'block' | 'inconclusive'; reason: string | null } {
  let result: { verdict: 'pass' | 'block' | 'inconclusive'; reason: string | null } = { verdict: 'inconclusive', reason: null };
  if (!text) return result;
  let inFence = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('```')) { inFence = !inFence; continue; }
    if (inFence || !line) continue;
    const m = /^(?:[-*]\s*)?\**RISK_REVIEW_VERDICT\**[:：]\s*\**\s*(PASS|BLOCK)\b\**\s*(?:[:：]\s*(.*))?$/i.exec(line);
    if (!m) continue;
    if (m[1]!.toUpperCase() === 'PASS') { result = { verdict: 'pass', reason: null }; continue; }
    const reason = (m[2] ?? '').replace(/\*+$/, '').trim();
    result = { verdict: 'block', reason: reason && !/^<.+>$/.test(reason) ? reason.slice(0, 400) : null };
  }
  return result;
}

export function formatRiskReviewNote(res: HighRiskReviewResult): string {
  const triggers = res.classification.reasons.join('；');
  if (res.outcome === 'passed') return `[高风险改动语义审查通过（${triggers}）]`;
  if (res.outcome === 'blocked') return `[高风险改动语义审查拦截自动发布，待人工审阅后再合入：${res.reason ?? '未给出原因'}｜命中：${triggers}]`;
  if (res.outcome === 'error_bypassed') return `[高风险改动语义审查未完成（${res.reason ?? 'unknown'}），按降级策略继续自动发布｜命中：${triggers}]`;
  return '';
}

/**
 * Conditional pre-ship semantic review. Low-risk diffs return immediately with zero runner calls.
 * Fail-open by design: runner errors / timeouts / unparseable replies return `error_bypassed` so an
 * ACP glitch never strands an otherwise healthy auto-ship; only an explicit BLOCK verdict pauses it.
 * Errors matching `isFatalError` (cancel / Rex handoff) are rethrown so the caller can stop shipping.
 */
export async function runHighRiskDiffReview(opts: {
  readonly workOrder: Pick<WorkOrderRecord, 'id' | 'appId' | 'title'>;
  readonly worktreePath: string;
  readonly baseRef: string | null;
  readonly execCmd: ExecCmdFn;
  readonly runPrompt: RiskReviewPromptRunner;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly maxDiffChars?: number;
  readonly logger?: DaemonLogger;
  readonly isFatalError?: (err: unknown) => boolean;
}): Promise<HighRiskReviewResult> {
  const { workOrder, worktreePath, baseRef, execCmd, logger } = opts;
  const empty: HighRiskClassification = { highRisk: false, reasons: [], matchedFiles: [] };
  const model = opts.model?.trim() || DEFAULT_HIGH_RISK_REVIEW_MODEL;
  const bypass = (classification: HighRiskClassification, reason: string, costCny: number | null = null): HighRiskReviewResult => {
    logger?.warn('High-risk diff review bypassed (fail-open, auto-ship continues)', { workOrderId: workOrder.id, model, reason });
    return { outcome: 'error_bypassed', classification, reason, costCny, model };
  };
  if (!baseRef) return bypass(empty, '缺少基线提交，无法计算 diff');

  const range = `${baseRef}...HEAD`;
  const failed = (err: unknown) => ({ exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) });
  const namesRes = await execCmd('git', ['diff', range, '--name-only'], { cwd: worktreePath }).catch(failed);
  if (namesRes.exitCode !== 0) return bypass(empty, `git diff 失败：${namesRes.stderr.trim().slice(0, 160)}`);
  const changedFiles = namesRes.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const diffRes = await execCmd('git', ['diff', '--no-color', range, '--', '.', ...LOCKFILE_EXCLUDES], { cwd: worktreePath }).catch(failed);
  const diffText = diffRes.exitCode === 0 ? diffRes.stdout : '';
  const classification = classifyHighRiskDiff(changedFiles, diffText);
  if (!classification.highRisk) {
    return { outcome: 'skipped_low_risk', classification, reason: null, costCny: 0, model: null };
  }

  const promptText = buildRiskReviewPrompt({ workOrder, classification, diffText, maxDiffChars: opts.maxDiffChars });
  let res: Awaited<ReturnType<RiskReviewPromptRunner>>;
  try {
    res = await opts.runPrompt({
      worktreePath, promptText, model,
      timeoutMs: opts.timeoutMs ?? HIGH_RISK_REVIEW_TIMEOUT_MS,
      idleTimeoutMs: opts.idleTimeoutMs ?? HIGH_RISK_REVIEW_IDLE_TIMEOUT_MS,
    });
  } catch (err) {
    if (opts.isFatalError?.(err)) throw err;
    return bypass(classification, `审查执行失败：${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
  }
  const usedModel = res.model ?? model;
  const verdict = parseRiskReviewVerdict(res.text);
  if (verdict.verdict === 'inconclusive') return bypass(classification, '审查未给出明确结论', res.costCny);
  logger?.info('High-risk diff review finished', {
    workOrderId: workOrder.id, model: usedModel, verdict: verdict.verdict, reasons: classification.reasons, costCny: res.costCny,
  });
  return verdict.verdict === 'pass'
    ? { outcome: 'passed', classification, reason: null, costCny: res.costCny, model: usedModel }
    : { outcome: 'blocked', classification, reason: verdict.reason ?? '审查判定存在高风险缺陷（未给出原因）', costCny: res.costCny, model: usedModel };
}
