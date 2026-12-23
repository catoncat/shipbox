import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  aggregateCosts,
  checkReleaseNoteGate,
  detectReleaseCostOverlaps,
  extractClaimedLedger,
  isValidCalendarDate,
  readReleaseNotes,
  type ReleaseNoteDraft,
  resolveProjectBinding,
  upsertReleaseNote,
} from '@shipbox/core';
import {
  captureReleaseScreenshot,
  enforceReleaseWriteDecisionGate,
  validatePublicPng,
} from './cmd-release-capture';
import { computeProjectCostReport } from './cost-report';
import { findCrossProjectSessionConflicts, runReleaseExportCommand } from './cmd-release-export';
import { createInboxClient } from './inbox-client';
import { buildReleaseCostNote, releaseClaimOwner } from './release-cost-note';
import {
  CliUsageError,
  fmtCny,
  getGitHead,
  getGitRoot,
  loadCliGlobalConfig,
  resolveInboxConnection,
  runGitOutput,
  timeShanghai,
  todayShanghai,
  writeJson,
} from './shared';

const DEFAULT_RELEASE_DIR = 'release-notes';
const DEFAULT_WATCH_PATHS = ['web/src', 'src'] as const;

function resolveReleaseContext(cwdInput: string | undefined, dirOverride?: string) {
  const cwd = path.resolve(cwdInput || process.cwd());
  const globalCfg = loadCliGlobalConfig(false);
  const binding = resolveProjectBinding(cwd, globalCfg);
  const repoRoot = binding?.repoRoot ?? getGitRoot(cwd) ?? cwd;
  const relDir = dirOverride?.trim() || binding?.repoConfig?.releaseNotes?.dir || DEFAULT_RELEASE_DIR;
  const absDir = path.resolve(repoRoot, relDir);
  const watchPaths = binding?.repoConfig?.releaseNotes?.watchPaths ?? DEFAULT_WATCH_PATHS;
  const detailPaths = binding?.repoConfig?.releaseNotes?.detailPaths ?? [];
  const l2Paths = binding?.repoConfig?.releaseNotes?.l2Paths ?? [];
  const screenshotPaths = binding?.repoConfig?.releaseNotes?.screenshotPaths;
  const proofCfg = binding?.repoConfig?.proof;
  return {
    cwd,
    globalCfg,
    binding,
    repoRoot,
    relDir,
    absDir,
    watchPaths,
    detailPaths,
    l2Paths,
    screenshotPaths,
    proofCfg,
  };
}

function deriveSlug(title: string, time: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  if (ascii && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(ascii)) return ascii;
  const compactTime = time.replace(/[^0-9]/g, '') || '0000';
  return `update-${compactTime}`;
}

function resolveConcurrentActorTag(repoRoot: string, convIds: readonly string[]): string | null {
  if (convIds.length > 0) {
    return createHash('sha1').update(convIds.join(',')).digest('hex').slice(0, 6);
  }
  const workOrderId = process.env.SHIPBOX_WORK_ORDER_ID?.trim();
  if (workOrderId) {
    return createHash('sha1').update(workOrderId).digest('hex').slice(0, 6);
  }
  const branch = runGitOutput(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch && branch !== 'HEAD' && branch !== 'main' && branch !== 'master') {
    return createHash('sha1').update(branch).digest('hex').slice(0, 6);
  }
  return null;
}

function resolveUniqueAutoSlug(absDir: string, date: string, baseSlug: string): string {
  const exists = (candidate: string): boolean => existsSync(path.join(absDir, `${date}-${candidate}.json`));
  if (!exists(baseSlug)) return baseSlug;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${baseSlug}-${suffix}`;
    if (!exists(candidate)) return candidate;
  }
  return `${baseSlug}-${Date.now()}`;
}

async function runReleaseCheck(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      cwd: { type: 'string' },
      dir: { type: 'string' },
      since: { type: 'string' },
      'check-head': { type: 'boolean', default: false },
      'committed-only': { type: 'boolean', default: false },
      'no-note': { type: 'boolean', default: false },
      reason: { type: 'string' },
      'strict-cost': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  const ctx = resolveReleaseContext(parsed.values.cwd, parsed.values.dir);
  const result = await checkReleaseNoteGate({
    repoRoot: ctx.repoRoot,
    dir: ctx.relDir,
    watchPaths: ctx.watchPaths,
    detailPaths: ctx.detailPaths,
    l2Paths: ctx.l2Paths,
    screenshotPaths: ctx.screenshotPaths,
    sinceCommit: parsed.values.since,
    checkHead: parsed.values['check-head'],
    committedOnly: parsed.values['committed-only'],
    strictCost: parsed.values['strict-cost'],
    noNote: parsed.values['no-note'],
    noNoteReason: parsed.values.reason,
  });

  if (parsed.values.json) {
    writeJson(result);
    return result.ok ? 0 : 1;
  }

  if (result.ok) {
    process.stdout.write(result.skipped ? `${result.reason}\n` : `PASS: ${result.reason}\n`);
    return 0;
  }

  const missingNote = !result.skipped && result.changedWatchedFiles.length > 0 && result.changedReleaseNotes.length === 0;
  const lines: string[] = [`FAIL: ${result.reason}`];
  if (result.uncoveredCommits.length > 0) {
    lines.push('Uncovered commits:');
    for (const c of result.uncoveredCommits.slice(0, 20)) {
      lines.push(`  - ${c.sha.slice(0, 7)} ${c.subject}`);
    }
    if (result.uncoveredCommits.length > 20) {
      lines.push(`  - ... and ${result.uncoveredCommits.length - 20} more`);
    }
  }
  if (missingNote) {
    lines.push('Changed watched files:');
    for (const f of result.changedWatchedFiles.slice(0, 20)) {
      lines.push(`  - ${f}`);
    }
    if (result.changedWatchedFiles.length > 20) {
      lines.push(`  - ... and ${result.changedWatchedFiles.length - 20} more`);
    }
  }
  if (result.costOverlaps.length > 0) {
    lines.push('Cost overlaps:');
    for (const overlap of result.costOverlaps) {
      lines.push(`  - ${overlap.noteA} <-> ${overlap.noteB}: ${overlap.reason}`);
    }
  }
  if (result.decisionIssues && result.decisionIssues.length > 0) {
    lines.push('Structured decision card requirements:');
    for (const issue of result.decisionIssues) {
      lines.push(`  - ${issue}`);
    }
    lines.push(
      'Next step: re-run `shipbox release write --append --item "<变化摘要>" --why "<改前问题与决策原因>" --usage "<岗位 · 怎么用>" --unchanged "<哪些旧口径没变>"`.',
    );
  }
  if (missingNote) {
    lines.push(
      'Next step: run `shipbox release write --title "<summary>" --item "<change>"` (or pass `--no-note --reason "<why>"` for internal-only changes).',
    );
  } else if (result.costOverlaps.length > 0) {
    lines.push(
      'Next step: inspect overlapping release notes with `shipbox release audit` and deduplicate claimed sessions/windows.',
    );
  }
  lines.push('');
  process.stderr.write(lines.join('\n'));
  return 1;
}

async function runReleaseWrite(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      title: { type: 'string' },
      item: { type: 'string', multiple: true },
      slug: { type: 'string' },
      date: { type: 'string' },
      time: { type: 'string' },
      nav: { type: 'string' },
      tier: { type: 'string' },
      minor: { type: 'boolean', default: false },
      why: { type: 'string' },
      usage: { type: 'string', multiple: true },
      unchanged: { type: 'string' },
      'public-screenshot': { type: 'string' },
      'capture-route': { type: 'string' },
      'capture-role': { type: 'string' },
      'capture-click': { type: 'string', multiple: true },
      'no-screenshot-reason': { type: 'string' },
      append: { type: 'boolean', default: false },
      'since-last': { type: 'boolean', default: false },
      'all-sessions': { type: 'boolean', default: false },
      conv: { type: 'string', multiple: true },
      'cost-note': { type: 'string' },
      'no-cost': { type: 'boolean', default: false },
      cwd: { type: 'string' },
      dir: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  const items = (parsed.values.item ?? []).map(s => s.trim()).filter(Boolean);
  if (items.length === 0) {
    throw new CliUsageError('At least one --item <text> is required.');
  }
  const title = parsed.values.title?.trim();
  if (!parsed.values.append && !title) {
    throw new CliUsageError('--title <text> is required unless --append is set.');
  }

  const ctx = resolveReleaseContext(parsed.values.cwd, parsed.values.dir);
  const now = new Date();
  const date = parsed.values.date?.trim() || todayShanghai(now);
  if (!isValidCalendarDate(date)) {
    throw new CliUsageError(`--date must be a valid zero-padded YYYY-MM-DD calendar date (got '${date}').`);
  }
  const time = parsed.values.time?.trim() || timeShanghai(now);
  const explicitConvIds = (parsed.values.conv ?? [])
    .flatMap(raw => raw.split(','))
    .map(s => s.trim())
    .filter(Boolean);
  const envConvId = (
    process.env.SHIPBOX_CONV_ID
    || process.env.ANTIGRAVITY_CONVERSATION_ID
    || process.env.AGY_CONVERSATION_ID
    || process.env.AMP_CURRENT_THREAD_ID
    || process.env.PI_SESSION_ID
    || ''
  ).trim();
  const forceProjectWide = parsed.values['all-sessions'];
  const convIds = forceProjectWide
    ? []
    : explicitConvIds.length > 0
      ? explicitConvIds
      : envConvId
        ? [envConvId]
        : [];

  const explicitSlug = parsed.values.slug?.trim();
  const rawBaseSlug = explicitSlug || (title ? deriveSlug(title, time) : undefined);
  const actorTag = !explicitSlug && !parsed.values.append && rawBaseSlug
    ? resolveConcurrentActorTag(ctx.repoRoot, convIds)
    : null;
  const scopedBaseSlug = rawBaseSlug && actorTag
    ? `${rawBaseSlug.slice(0, 41).replace(/-+$/, '')}-${actorTag}`
    : rawBaseSlug;
  const slug =
    !explicitSlug && !parsed.values.append && scopedBaseSlug
      ? resolveUniqueAutoSlug(ctx.absDir, date, scopedBaseSlug)
      : scopedBaseSlug;
  const commit = getGitHead(ctx.repoRoot) ?? undefined;
  const watermarkIso = now.toISOString();

  const rawTier = parsed.values.minor ? 'L0' : parsed.values.tier?.trim().toUpperCase();
  if (rawTier && rawTier !== 'L0' && rawTier !== 'L1' && rawTier !== 'L2') {
    throw new CliUsageError(`--tier must be L0, L1, or L2 (got '${rawTier}').`);
  }
  const explicitTier = rawTier as ('L0' | 'L1' | 'L2') | undefined;
  const why = parsed.values.why?.trim();
  const usage = (parsed.values.usage ?? []).map(s => s.trim()).filter(Boolean);
  const unchanged = parsed.values.unchanged?.trim();
  const textOnly = ctx.screenshotPaths?.length === 0;
  const shot = textOnly ? undefined : parsed.values['public-screenshot']?.trim();
  const captureRoute = textOnly ? undefined : parsed.values['capture-route']?.trim();
  const screenshotOmittedReason = textOnly ? undefined : parsed.values['no-screenshot-reason']?.trim();
  if (shot && captureRoute) {
    throw new CliUsageError('Pass either --capture-route or --public-screenshot, not both.');
  }

  const missingConvError = !parsed.values['no-cost'] && convIds.length === 0 && !forceProjectWide
    ? (
      'Cannot auto-detect current conversation ID (checked --conv, SHIPBOX_CONV_ID, ANTIGRAVITY_CONVERSATION_ID, AGY_CONVERSATION_ID, AMP_CURRENT_THREAD_ID, PI_SESSION_ID). '
      + 'Refusing silent project-wide sweep across concurrent sessions.'
      + (parsed.values['since-last'] ? ' Note: --since-last no longer implies --all-sessions.' : '')
      + ' Pass --conv <sessionId>, --no-cost, or --all-sessions (explicit multi-session rollup).'
    )
    : null;

  // Enforce L1/L2 decision fields AND missing conversation ID in ONE pass to prevent multi-turn long-context rejections.
  const classification = await enforceReleaseWriteDecisionGate({
    repoRoot: ctx.repoRoot,
    relDir: ctx.relDir,
    absDir: ctx.absDir,
    watchPaths: ctx.watchPaths,
    detailPaths: ctx.detailPaths,
    l2Paths: ctx.l2Paths,
    screenshotPaths: ctx.screenshotPaths ?? [],
    append: parsed.values.append,
    date,
    slug,
    ...(missingConvError ? { extraPreflightErrors: [missingConvError] } : {}),
    candidate: {
      tier: explicitTier,
      why,
      usage,
      unchanged,
      screenshot: shot || captureRoute ? '__pending__' : undefined,
      screenshotOmittedReason,
    },
  });
  if (missingConvError) {
    throw new CliUsageError(missingConvError);
  }
  const tier = explicitTier ?? (classification.tier !== 'L0' ? classification.tier : undefined);

  let costCny: number | undefined;
  let costDetail: ReleaseNoteDraft['costDetail'];
  let crossProjectWarnings: string[] = [];
  let claimScopeLabel = parsed.values['no-cost'] ? 'no-cost' : (forceProjectWide ? 'all-sessions' : '');
  const rexOrder = process.env.SHIPBOX_REX_WORK_ORDER_ID?.trim();
  const currentOrder = !forceProjectWide && (!explicitConvIds.length || (convIds.length === 1 && convIds[0] === envConvId))
    ? rexOrder || process.env.SHIPBOX_WORK_ORDER_ID?.trim() : undefined;

  if (!parsed.values['no-cost']) {
    const claimOwner = releaseClaimOwner(ctx.binding?.appId, currentOrder
      ? { kind: rexOrder ? 'takeover' : 'automatic', workOrderId: currentOrder } : undefined);
    const existingManifest = await readReleaseNotes(ctx.absDir);
    const ledger = extractClaimedLedger(existingManifest.notes);
    if (convIds.length > 0) {
      claimScopeLabel = `conv:${convIds.map(id => id.slice(0, 8)).join(',')}`;
      const report = await aggregateCosts({
        config: ctx.globalCfg,
        claimOwner,
        sessionIds: convIds,
        includeChildren: true,
        excludeClaimedIntervals: ledger.claimedIntervals,
        excludeLegacyBeforeIso: ledger.legacyWatermarkIso ?? undefined,
      });
      if (report.total.turns > 0) {
        costCny = report.releaseNoteCost.costCny;
        costDetail = report.releaseNoteCost.costDetail;
        crossProjectWarnings = findCrossProjectSessionConflicts({
          sessions: report.sessions,
          currentAppId: ctx.binding?.appId,
          currentRepoRoot: ctx.repoRoot,
          globalCfg: ctx.globalCfg,
        });
      }
    } else {
      const newestHasExplicitClaims = existingManifest.notes[0]?.costDetail?.claimedSessions !== undefined;
      const computed = await computeProjectCostReport({
        cwd: ctx.repoRoot,
        claimOwner,
        globalCfg: ctx.globalCfg,
        sinceLast: !newestHasExplicitClaims,
        releaseNotesDir: ctx.absDir,
        excludeClaimedIntervals: ledger.claimedIntervals,
        excludeLegacyBeforeIso: ledger.legacyWatermarkIso ?? undefined,
      });
      if (computed.report.total.turns > 0) {
        costCny = computed.report.releaseNoteCost.costCny;
        costDetail = computed.report.releaseNoteCost.costDetail;
        crossProjectWarnings = findCrossProjectSessionConflicts({
          sessions: computed.report.sessions,
          currentAppId: ctx.binding?.appId,
          currentRepoRoot: ctx.repoRoot,
          globalCfg: ctx.globalCfg,
        });
      }
    }
  }

  const claims = costDetail?.claimedSessions ?? [];
  if ((costDetail?.turns ?? 0) !== claims.reduce((n, c) => n + (c.attribution?.turns ?? 0), 0)) {
    throw new CliUsageError('Cannot safely claim turns without timestamps. Check the transcript or use --no-cost.');
  }
  costDetail ??= { claimedSessions: [] };

  const orderIds = new Set(claims.map(c => c.attribution?.workOrderId));
  const workOrderId = orderIds.size === 0 ? currentOrder : orderIds.size === 1 ? [...orderIds][0] : undefined;
  if (!parsed.values['no-cost'] && (costCny !== undefined || parsed.values['cost-note']?.trim())) {
    const note = buildReleaseCostNote({
      costDetail,
      costCny,
      itemsCount: items.length,
      workOrderId,
      explicitNote: parsed.values['cost-note'],
    });
    if (note) {
      costDetail = { ...costDetail, note };
    }
  }

  let image: Buffer | undefined;
  if (shot) {
    image = await readFile(path.resolve(ctx.cwd, shot));
    validatePublicPng(image);
  } else if (captureRoute && !parsed.values['dry-run']) {
    const captured = await captureReleaseScreenshot({
      repoRoot: ctx.repoRoot,
      proofCfg: ctx.proofCfg,
      route: captureRoute,
      role: parsed.values['capture-role']?.trim(),
      clicks: (parsed.values['capture-click'] ?? []).map(s => s.trim()).filter(Boolean),
    });
    image = captured.image;
  }
  const screenshot = image
    ? `/updates/${createHash('sha256').update(image).digest('hex').slice(0, 24)}.png`
    : (captureRoute && parsed.values['dry-run'] ? '/updates/dry-run-capture.png' : undefined);
  const draft: ReleaseNoteDraft = {
    ...(workOrderId ? { workOrderId } : {}),
    ...(tier ? { tier } : {}),
    ...(why ? { why } : {}),
    ...(usage.length > 0 ? { usage } : {}),
    ...(unchanged ? { unchanged } : {}),
    ...(screenshot ? { screenshot } : {}),
    ...(!screenshot && screenshotOmittedReason ? { screenshotOmittedReason } : {}),
    date,
    time,
    ...(slug ? { slug } : {}),
    ...(title ? { title } : {}),
    items,
    ...(parsed.values.nav?.trim() ? { nav: parsed.values.nav.trim() } : {}),
    ...(costCny !== undefined ? { costCny } : {}),
    ...(costDetail ? { costDetail } : {}),
    ...(commit ? { commit } : {}),
    watermarkIso,
    append: parsed.values.append,
  };

  if (parsed.values['dry-run']) {
    if (parsed.values.json) {
      writeJson({
        dryRun: true,
        dir: ctx.absDir,
        requiredTier: classification.tier,
        needsScreenshot: classification.needsScreenshot,
        draft,
      });
    } else {
      process.stdout.write(`Dry run (${ctx.absDir}):\n${JSON.stringify(draft, null, 2)}\n`);
    }
    return 0;
  }

  // Write release note JSON first so failed validation/upsert never leaves an orphan PNG in web/public.
  const result = await upsertReleaseNote(ctx.absDir, draft);
  if (image && screenshot) {
    const root = existsSync(path.join(ctx.repoRoot, 'web/public')) ? 'web/public' : 'public';
    const dest = path.join(ctx.repoRoot, root, screenshot);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, image);
    process.stderr.write(`Include public screenshot in commit: ${path.relative(ctx.repoRoot, dest)}\n`);
  }
  if (parsed.values.json) {
    writeJson(result);
    return 0;
  }

  const claimedCount = new Set((result.entry.costDetail?.claimedSessions ?? []).map(s => s.sessionId)).size;
  const turnCount = result.entry.costDetail?.turns ?? 0;
  const metaParts = [
    result.entry.costCny !== undefined ? fmtCny(result.entry.costCny) : '',
    claimScopeLabel,
    claimedCount > 0 ? `${claimedCount} session${claimedCount === 1 ? '' : 's'}` : '',
    turnCount > 0 ? `${turnCount} turns` : '',
  ].filter(Boolean);
  const costText = metaParts.length > 0 ? ` (${metaParts.join(' · ')})` : '';
  process.stdout.write(`${result.mode === 'created' ? 'Created' : 'Appended'} ${result.filePath}${costText}\n`);
  if (forceProjectWide && claimedCount >= 3) {
    process.stderr.write(`[shipbox] WARN: --all-sessions claimed ${claimedCount} sessions (${turnCount} turns); verify this is an intentional multi-session rollup.\n`);
  }
  if (crossProjectWarnings.length > 0) {
    process.stderr.write(
      `[shipbox] WARN: cross-project session detected (${crossProjectWarnings.join('; ')}); verify claimed cost is not double-counted across repos.\n`,
    );
  }
  await emitInProgressFeedbackHint(ctx, result.entry.id, commit);
  return 0;
}

const IN_PROGRESS_HINT_TIMEOUT_MS = 800;

async function emitInProgressFeedbackHint(
  ctx: ReturnType<typeof resolveReleaseContext>,
  releaseNoteId: string,
  commit: string | undefined,
): Promise<void> {
  if (process.env.SHIPBOX_SKIP_INFLIGHT_HINT === '1') return;
  const conn = resolveInboxConnection(ctx.repoRoot, ctx.globalCfg, true);
  const appId = conn?.binding?.appId;
  if (!conn || !appId) return;
  try {
    const client = createInboxClient({ baseUrl: conn.baseUrl, adminToken: conn.adminToken });
    const activeItems = await client.listFeedback({
      appId,
      status: 'in_progress',
      limit: 10,
      timeoutMs: IN_PROGRESS_HINT_TIMEOUT_MS,
    });
    const currentWoId = process.env.SHIPBOX_WORK_ORDER_ID?.trim() ?? '';
    const currentTid = currentWoId.startsWith('wo_') ? currentWoId.slice(3) : '';
    const pending = activeItems.filter(it => !currentTid || it.id !== currentTid);
    if (pending.length === 0) return;
    const shown = pending.slice(0, 5);
    const lines = [
      `[shipbox] 提醒：${appId} 当前有 ${pending.length} 条云端「推进中 (in_progress)」需求/反馈尚未结单：`,
      ...shown.map(it => {
        const tag = it.kind === 'requirement' ? '需求' : '反馈';
        const label = (it.topic?.trim() || it.title || '').replace(/\s+/g, ' ').slice(0, 48);
        const who = it.author ? ` (${it.author})` : '';
        return `  - ${it.id} [${tag}] ${label}${who}`;
      }),
      ...(pending.length > shown.length ? [`  - ... 及另外 ${pending.length - shown.length} 条`] : []),
      `  若本次发版已包含上述内容，请调 feedback_reply(..., status="resolved", releaseNoteId="${releaseNoteId}"${commit ? `, resolvedCommit="${commit.slice(0, 8)}"` : ''}) 回复提报人并结单。`,
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
  } catch {
  }
}

async function runReleaseList(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      cwd: { type: 'string' },
      dir: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const ctx = resolveReleaseContext(parsed.values.cwd, parsed.values.dir);
  const manifest = await readReleaseNotes(ctx.absDir);

  if (parsed.values.json) {
    writeJson({ dir: ctx.absDir, count: manifest.notes.length, ...manifest });
    return 0;
  }

  if (manifest.notes.length === 0) {
    process.stdout.write(`No release notes found in ${ctx.absDir}\n`);
    return 0;
  }

  const lines = manifest.notes.map(note => {
    const timePart = note.time ? ` ${note.time}` : '      ';
    const costPart = note.costCny !== undefined ? fmtCny(note.costCny).padStart(9) : '        -';
    return `${note.date}${timePart}  ${costPart}  ${note.id}  ${note.title} (${note.items.length} items)`;
  });
  lines.push(`Total: ${manifest.notes.length} note(s), ${fmtCny(manifest.totalCostCny)}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function runReleaseAudit(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      cwd: { type: 'string' },
      dir: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const ctx = resolveReleaseContext(parsed.values.cwd, parsed.values.dir);
  const manifest = await readReleaseNotes(ctx.absDir);
  const ledger = extractClaimedLedger(manifest.notes);
  const overlaps = detectReleaseCostOverlaps(manifest.notes);
  const ok = overlaps.length === 0;
  const byOwnerCny = { automatic: 0, takeover: 0, independent: 0, unassigned: 0 };
  let legacyCny = 0;
  for (const note of manifest.notes) {
    const claims = note.costDetail?.claimedSessions;
    if (!claims?.[0]?.attribution) legacyCny += note.costCny ?? 0;
    for (const { attribution } of claims ?? []) {
      if (attribution) byOwnerCny[attribution.kind] = Math.round((byOwnerCny[attribution.kind] + attribution.cny) * 100) / 100;
    }
  }
  legacyCny = Math.round(legacyCny * 100) / 100;

  if (parsed.values.json) {
    writeJson({
      ok,
      dir: ctx.absDir,
      count: manifest.notes.length,
      totalCostCny: manifest.totalCostCny,
      byOwnerCny, legacyCny,
      claimedNotes: ledger.claimedNoteIds.length,
      legacyNotes: ledger.legacyNoteIds.length,
      overlaps,
    });
    return ok ? 0 : 1;
  }

  if (ok) {
    process.stdout.write(
      `PASS: Audited ${manifest.notes.length} release note(s) in ${ctx.absDir} (${fmtCny(manifest.totalCostCny)} total, 0 cost overlaps).\n`
      + `自动开发 ${fmtCny(byOwnerCny.automatic)} · 人工接管 ${fmtCny(byOwnerCny.takeover)} · 主动开发 ${fmtCny(byOwnerCny.independent)}`
      + ` · 未归属 ${fmtCny(byOwnerCny.unassigned)} · 历史未拆分 ${fmtCny(legacyCny)}\n`,
    );
    return 0;
  }

  const lines: string[] = [
    `FAIL: Found ${overlaps.length} cost overlap(s) across ${manifest.notes.length} release note(s) (${fmtCny(manifest.totalCostCny)} total):`,
    ...overlaps.map(o => `  - [${o.kind}] ${o.noteA} <-> ${o.noteB}: ${o.reason}`),
    '',
  ];
  process.stderr.write(lines.join('\n'));
  return 1;
}

export function printReleaseHelp(): void {
  process.stdout.write(
    [
      'Usage: shipbox release <subcommand> [options]',
      '',
      'Subcommands:',
      '  check   Verify watched user-facing changes include a release note (--check-head, --no-note [--reason <text>], --strict-cost)',
      '  write   Create or append a release note with graded L1/L2 decision gate & auto sandbox capture',
      '          shipbox release write --title <title> --item <change> [--conv <session>] [--tier L0|L1|L2]',
      '          L1/L2: --why <reason> --usage <step> --unchanged <scope>',
      '          Screenshots: --capture-route <path> [--capture-role <role>], --public-screenshot <png> or --no-screenshot-reason <text>',
      '  list    List validated release notes and cumulative CNY cost',
      '  export  Export deterministic public changelog and aggregated cost summary JSON',
      '  audit   Scan release notes for overlapping session or time-window cost attribution',
      '',
    ].join('\n'),
  );
}

export async function runReleaseCommand(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  const help = rest.length === 1 ? rest[0] : sub;
  if (!sub || sub === 'help' || help === '--help' || help === '-h') {
    printReleaseHelp();
    return 0;
  }
  if (sub === 'check') return runReleaseCheck(rest);
  if (sub === 'write') return runReleaseWrite(rest);
  if (sub === 'list') return runReleaseList(rest);
  if (sub === 'export') {
    return runReleaseExportCommand(rest, (cwdInput, dirOverride) => {
      const ctx = resolveReleaseContext(cwdInput, dirOverride);
      return {
        repoRoot: ctx.repoRoot,
        absDir: ctx.absDir,
        defaultPublicPath: ctx.binding?.repoConfig?.releaseNotes?.exports?.public,
        defaultCostsPath: ctx.binding?.repoConfig?.releaseNotes?.exports?.costs,
      };
    });
  }
  if (sub === 'audit') return runReleaseAudit(rest);
  throw new CliUsageError(`Unknown release subcommand '${sub}'. Run 'shipbox release --help'.`);
}
