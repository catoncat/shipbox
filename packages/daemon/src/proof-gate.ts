import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  findRepoConfig, matchesWatchPath, verifyScreenshotBytes, type ReleaseNoteTier, type RepoProofConfig,
} from '@shipbox/core';
import type { ExecCmdFn } from './exec';
import type { WorkOrderProofRecord, WorkOrderProofScreenshot, WorkOrderRecord } from './types';
import { legacyFields } from './worker-directives';
import { parseWorkerProtocol, type ProofTarget } from './worker-protocol';

const CLEAR_DIRECTIVE_RE = /^(?:none|null|empty|clear|无|清空|-)$/i;

export function resolveProofsRootDir(homeDir: string): string {
  return path.join(homeDir, '.local', 'state', 'shipbox', 'proofs');
}

export function resolveWorkOrderProofsDir(homeDir: string, workOrderId: string): string {
  const safeId = workOrderId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(resolveProofsRootDir(homeDir), safeId);
}

/**
 * Deterministic, zero-token diff tier classifier based on project `.shipbox.json` `proof` config.
 */
export function classifyProofTier(
  changedFiles: readonly string[],
  proofCfg: RepoProofConfig | null | undefined,
): ReleaseNoteTier {
  if (!proofCfg?.command?.trim() || changedFiles.length === 0) return 'L0';
  const l2Paths = proofCfg.l2Paths ?? [];
  const uiPaths = proofCfg.uiPaths ?? [];
  if (l2Paths.length > 0 && changedFiles.some(f => matchesWatchPath(f, l2Paths))) {
    return 'L2';
  }
  if (uiPaths.length > 0 && changedFiles.some(f => matchesWatchPath(f, uiPaths))) {
    return 'L1';
  }
  return 'L0';
}

function legacyProofTarget(text: string): Partial<ProofTarget> {
  const fields = legacyFields(text);
  const route = fields.get('PROOF_ROUTE')?.at(-1)?.split(/\s/)[0];
  const role = fields.get('PROOF_ROLE')?.at(-1)?.split(/\s/)[0];
  const values = (key: string) => {
    const lines = fields.get(key) ?? [];
    return lines.slice(lines.findLastIndex(v => CLEAR_DIRECTIVE_RE.test(v)) + 1).filter(Boolean);
  };
  return {
    ...(route && /^\/(?!\/)/.test(route) ? { route } : {}),
    ...(role && /^[a-z0-9_-]+$/i.test(role) ? { role } : {}),
    clicks: values('PROOF_CLICK'), expectTexts: values('PROOF_EXPECT_TEXT'),
  };
}

export function parseProofTarget(
  modelText: string,
  fallbackRoute?: string | null,
  fallbackRole?: string | null,
  protocol = parseWorkerProtocol(modelText),
): ProofTarget {
  const target = protocol.kind === 'absent' ? legacyProofTarget(modelText) : protocol.kind === 'valid' ? protocol.result.proofTarget : undefined;
  const fallback = fallbackRoute?.trim();
  return {
    route: target?.route ?? (fallback?.startsWith('/') ? fallback : '/'),
    role: target?.role ?? (fallbackRole?.trim() || 'boss'),
    expectTexts: target?.expectTexts ?? [], clicks: target?.clicks ?? [],
  };
}

function parseJsonFromStdout(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function resolveProofConfig(repoRoot: string, worktreePath: string): RepoProofConfig {
  // Use the trusted checkout for the capture command.
  return (findRepoConfig(repoRoot) ?? findRepoConfig(worktreePath))?.config.proof ?? {};
}

export interface ProofScope {
  readonly tier: ReleaseNoteTier;
  readonly error?: string;
}

export async function inspectProofDiff(
  cwd: string, execCmd: ExecCmdFn, cfg: RepoProofConfig, base: string | null, candidate = 'HEAD',
): Promise<ProofScope> {
  if (!cfg.command?.trim()) return { tier: 'L0' };
  if (!base) return { tier: 'L1', error: '缺少基线提交，无法确认变更范围（未执行验图）' };
  // Include the old path of moves out of a watched directory, and avoid Git's quoting of Unicode paths.
  const diff = await execCmd('git', ['diff', '--name-only', '--no-renames', '-z', `${base}..${candidate}`, '--'], {
    cwd, timeoutMs: 15_000,
  }).catch(err => ({ exitCode: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }));
  if (diff.exitCode !== 0) {
    return { tier: 'L1', error: `无法获取分支 diff（未执行验图）：${diff.stderr.trim().slice(0, 120)}` };
  }
  const files = diff.stdout.split(diff.stdout.includes('\0') ? '\0' : /\r?\n/).filter(Boolean);
  return { tier: classifyProofTier(files, cfg) };
}

// A release capture uses an empty temporary directory. Daemon captures share
// an order directory, so only files named for the current run are eligible.
async function proofFile(outDir: string, prefix: string, shotPath: unknown) {
  if (typeof shotPath !== 'string') return null;
  const file = path.basename(shotPath);
  if (!file.startsWith(prefix) || !/^[a-zA-Z0-9._-]+\.png$/i.test(file)) return null;
  try {
    const full = path.join(realpathSync(outDir), file);
    if (realpathSync(shotPath) !== full || !lstatSync(full).isFile()) return null;
    const header = await Bun.file(full).slice(0, 16).bytes();
    verifyScreenshotBytes(header, 'png');
    return file;
  } catch {
    return null;
  }
}

const COMMAND_ECHO_LINE_RE = /^(?:\$\s+|>\s+\S+@)/;
const FAILURE_SIGNAL_RE = /\b(?:error|exception|failed|enoent|cannot find|timed out|syntaxerror|typeerror|referenceerror)\b/i;

export function summarizeCaptureFailure(stdout: string, stderr: string, exitCode: number): string {
  const raw = (stderr.trim() || stdout.trim() || `exit ${exitCode}`).trim();
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const meaningful = lines.filter(line => !COMMAND_ECHO_LINE_RE.test(line));
  const pool = meaningful.length ? meaningful : lines;
  const hitIdx = pool.findIndex(line => FAILURE_SIGNAL_RE.test(line));
  if (hitIdx >= 0) return pool.slice(hitIdx, hitIdx + 5).join('\n').slice(0, 300);
  return pool.slice(-5).join('\n').slice(-300) || `exit ${exitCode}`;
}

export async function captureProof(opts: {
  cwd: string; command: string; execCmd: ExecCmdFn; target: ProofTarget;
  outDir: string; viewports: readonly string[]; runTag?: string;
}) {
  const { target, viewports, outDir, runTag } = opts;
  mkdirSync(outDir, { recursive: true });
  const args = [
    '--route', target.route, '--role', target.role, '--out-dir', outDir, '--name', runTag ?? 'release-shot',
    ...viewports.flatMap(vp => ['--viewport', vp]),
    ...target.clicks.flatMap(c => ['--click', c]),
    ...target.expectTexts.flatMap(t => ['--expect-text', t]),
  ];
  const command = `${opts.command} ${args.map(shellQuote).join(' ')}`;
  const { exitCode, stdout, stderr } = await opts.execCmd('/bin/sh', ['-lc', command], { cwd: opts.cwd, timeoutMs: 120_000 });
  const report = parseJsonFromStdout(stdout);
  if (!report) throw new Error(summarizeCaptureFailure(stdout, stderr, exitCode));

  const missing = new Set(viewports);
  const screenshots: WorkOrderProofScreenshot[] = [];
  const failures: string[] = [];
  for (const cap of Array.isArray(report.captures) ? report.captures : []) {
    if (!cap || typeof cap !== 'object') {
      failures.push('验图报告包含无效截图记录');
      continue;
    }
    const vp = typeof cap.viewport === 'string' ? cap.viewport : (viewports.length === 1 ? viewports[0] : '');
    const overflowX = Number(cap.overflowX ?? 0);
    const file = await proofFile(outDir, runTag ?? '', cap.screenshotPath);
    if (!file || screenshots.some(s => s.file === file)) {
      failures.push(`${vp} 缺少有效截图文件`);
    } else if (missing.delete(vp)) {
      screenshots.push({ label: `验收实拍 (${target.role} · ${vp})`, file, viewport: vp, overflowX });
    }

    if (cap.blankScreen) failures.push(`${vp} 白屏/无有效内容`);
    if (overflowX > 2) failures.push(`${vp} 出现横向溢出 (${overflowX}px)`);
    for (const [errors, label] of [
      [cap.pageErrors, '页面异常'], [cap.consoleErrors, '控制台报错'],
      [cap.httpErrors, '接口报错'], [cap.assertionErrors, '断言失败'],
    ]) {
      if (Array.isArray(errors) && errors.length) failures.push(`${vp} ${label}: ${String(errors[0]).slice(0, 100)}`);
    }
    if (cap.ok === false && !failures.length) failures.push(`${vp} 体检未通过`);
  }
  if (missing.size) failures.push(`缺少视口截图：${[...missing].join(', ')}`);
  if (exitCode !== 0) failures.push(`验图命令退出码 ${exitCode}`);
  if (report.ok !== true && !failures.length) failures.push('沙箱检查未通过');
  return { screenshots, error: failures.slice(0, 3).join('；') };
}

export async function runHarnessProofGate(opts: {
  readonly workOrder: WorkOrderRecord;
  readonly worktreePath: string;
  readonly homeDir: string;
  readonly commitSha: string;
  readonly plan: { readonly config: RepoProofConfig; readonly scope: ProofScope; readonly target: ProofTarget };
  readonly execCmd: ExecCmdFn;
  readonly isFatalError?: (err: unknown) => boolean;
}): Promise<WorkOrderProofRecord> {
  const { config, scope: { tier, error }, target } = opts.plan;
  const finish = (
    outcome: WorkOrderProofRecord['outcome'], reason: string, screenshots: readonly WorkOrderProofScreenshot[] = [],
  ): WorkOrderProofRecord => ({
    outcome, tier, route: target.route, role: target.role, screenshots, reason,
    commitSha: opts.commitSha, verifiedAt: new Date().toISOString(),
  });
  if (error) return finish('error_bypassed', error);
  const viewports = tier === 'L2'
    ? (config.l2Viewports?.length ? config.l2Viewports : ['1440x900', '390x844'])
    : (config.l1Viewports?.length ? config.l1Viewports : ['1280x800']);
  try {
    const capture = await captureProof({
      cwd: opts.worktreePath, command: config.command!, execCmd: opts.execCmd, target, viewports,
      outDir: resolveWorkOrderProofsDir(opts.homeDir, opts.workOrder.id), runTag: `proof-${crypto.randomUUID()}`,
    });
    return capture.error
      ? finish('failed_dom', capture.error, capture.screenshots)
      : finish('passed', `页面检查通过（${viewports.join(', ')}）`, capture.screenshots);
  } catch (err) {
    if (opts.isFatalError?.(err)) throw err;
    return finish('error_bypassed', (err instanceof Error ? err.message : String(err)).slice(0, 320));
  }
}
