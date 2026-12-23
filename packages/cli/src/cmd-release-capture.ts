import { captureProof, defaultExecCmd } from '@shipbox/daemon';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  evaluateReleaseDecisionRequirements,
  inspectPendingReleaseDiff,
  readReleaseNotes,
  type ReleaseDecisionCandidate,
  type ReleaseDiffClassification,
  type RepoProofConfig,
} from '@shipbox/core';
import { CliUsageError } from './shared';

export function validatePublicPng(image: Buffer): void {
  if (
    image.length > 2 * 1024 * 1024
    || image.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a'
    || image.subarray(-8).toString('hex') !== '49454e44ae426082'
  ) {
    throw new CliUsageError('Use a public-safe PNG under 2 MiB.');
  }
}

export async function captureReleaseScreenshot(opts: {
  readonly repoRoot: string;
  readonly proofCfg: RepoProofConfig | undefined;
  readonly route: string;
  readonly role?: string;
  readonly clicks?: readonly string[];
}): Promise<{ readonly image: Buffer; readonly route: string; readonly role: string; readonly viewport: string }> {
  const command = opts.proofCfg?.command?.trim();
  if (!command) {
    throw new CliUsageError(
      '--capture-route requires `proof.command` in `.shipbox.json`. Configure `proof.command` or pass `--public-screenshot <png>`.',
    );
  }
  const route = opts.route.trim();
  if (!route.startsWith('/')) {
    throw new CliUsageError(`--capture-route must start with '/' (got '${route}').`);
  }
  const role = opts.role?.trim() || opts.proofCfg?.defaultRole?.trim() || 'boss';
  const viewport = opts.proofCfg?.l1Viewports?.[0]?.trim() || '1280x800';
  const clicks = (opts.clicks ?? []).map(s => s.trim()).filter(Boolean);

  const outDir = mkdtempSync(path.join(tmpdir(), 'shipbox-release-shot-'));
  try {
    const { screenshots, error } = await captureProof({
      cwd: opts.repoRoot, command, execCmd: defaultExecCmd, outDir, viewports: [viewport],
      target: { route, role, clicks, expectTexts: [] },
    });
    if (error || !screenshots.length) throw new CliUsageError(`Sandbox capture failed on ${route} (${role}): ${error}`);
    const image = await readFile(path.join(outDir, screenshots[0].file));
    validatePublicPng(image);
    return { image, route, role, viewport };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

export async function enforceReleaseWriteDecisionGate(opts: {
  readonly repoRoot: string;
  readonly relDir: string;
  readonly absDir: string;
  readonly watchPaths: readonly string[];
  readonly detailPaths: readonly string[];
  readonly l2Paths: readonly string[];
  readonly screenshotPaths: readonly string[];
  readonly append: boolean;
  readonly date: string;
  readonly slug?: string;
  readonly extraPreflightErrors?: readonly string[];
  readonly candidate: ReleaseDecisionCandidate;
}): Promise<ReleaseDiffClassification> {
  const empty: ReleaseDiffClassification = {
    tier: 'L0',
    detailLines: 0,
    l2Lines: 0,
    screenshotLines: 0,
    screenshotHasNew: false,
    needsScreenshot: false,
    matchedScreenshotFiles: [],
  };
  if (
    opts.detailPaths.length === 0
    && opts.l2Paths.length === 0
    && opts.screenshotPaths.length === 0
  ) {
    return empty;
  }

  const inspection = await inspectPendingReleaseDiff({
    repoRoot: opts.repoRoot,
    dir: opts.relDir,
    watchPaths: opts.watchPaths,
    detailPaths: opts.detailPaths,
    l2Paths: opts.l2Paths,
    screenshotPaths: opts.screenshotPaths,
  });
  if (inspection.changedWatchedFiles.length === 0) {
    return empty;
  }

  let effectiveCandidate = opts.candidate;
  if (opts.append) {
    const manifest = await readReleaseNotes(opts.absDir);
    const target = opts.slug ? manifest.notes.find(n => n.id === `${opts.date}-${opts.slug}`)
      : manifest.notes.find(n => n.date === opts.date);
    if (target) {
      const mergedScreenshot = opts.candidate.screenshot ?? target.screenshot;
      effectiveCandidate = {
        tier: opts.candidate.tier ?? target.tier,
        why: opts.candidate.why ?? target.why,
        usage: opts.candidate.usage?.length ? opts.candidate.usage : target.usage,
        unchanged: opts.candidate.unchanged ?? target.unchanged,
        screenshot: mergedScreenshot,
        screenshotOmittedReason: mergedScreenshot
          ? undefined
          : (opts.candidate.screenshotOmittedReason ?? target.screenshotOmittedReason),
      };
    }
  }

  const issues = evaluateReleaseDecisionRequirements({
    classification: inspection.classification,
    candidates: [effectiveCandidate],
  });
  const extraErrors = (opts.extraPreflightErrors ?? []).filter(Boolean);
  if (issues.length === 0 && extraErrors.length === 0) {
    return inspection.classification;
  }

  const { tier, needsScreenshot } = inspection.classification;
  const flagHints = [
    ...(tier !== 'L0' ? ['--why "<改前痛点与本次决策原因>"'] : []),
    ...(tier === 'L2' ? ['--usage "<岗位 · 怎么用>"', '--unchanged "<哪些旧口径/权限没变>"'] : []),
    ...(needsScreenshot ? ['--public-screenshot <经核验的脱敏png>（或 --no-screenshot-reason "<原因>"）'] : []),
  ];

  const lines: string[] = [];
  if (issues.length > 0) {
    lines.push(
      `拒绝写入不完整的 ${tier}${needsScreenshot ? ' + 截图' : ''} 更新记录（检测到 ${inspection.changedWatchedFiles.length} 个用户可见文件变更）：`,
      ...issues.map(issue => `  - ${issue}`),
    );
  }
  for (const extra of extraErrors) {
    lines.push(`  - ${extra}`);
  }
  if (issues.length > 0) {
    lines.push(
      `补齐参数后重试：shipbox release write ${opts.append ? '--append ' : '--title "<简短标题>" '}--item "<变化摘要>" ${flagHints.join(' ')}`,
    );
  }
  throw new CliUsageError(lines.join('\n'));
}
