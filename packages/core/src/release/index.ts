import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentSource, ClaimedSessionInterval, ReleaseNoteCostDetail, ReleaseNoteEntry, ReleaseNoteModelCost } from '../types';
import { BoundaryValidationError } from '../validation';
import {
  type ClaimedCostLedger,
  type CostOverlapIssue,
  type CostOverlapWindow,
  detectReleaseCostOverlaps,
  extractClaimedLedger,
  mergeClaimedSessionIntervals,
} from './claim-ledger';
import {
  classifyReleaseDiffTier,
  evaluateReleaseDecisionRequirements,
  type ReleaseDecisionCandidate,
  type ReleaseDiffClassification,
} from './diff-tier';
import {
  findLastReleaseNoteCommit,
  matchesWatchPath,
  type PendingReleaseDiffInspection,
  type ReleaseNoteGateOptions,
  type ReleaseNoteGateResult,
  runGit,
  runPendingReleaseDiffInspection,
  runReleaseNoteGate,
  type UncoveredCommit,
} from './gate';
import {
  isNonEmptyText,
  isValidCalendarDate,
  isValidIsoTimestamp,
  normalizeIsoUtc,
  normalizeReleaseNoteEntry,
  RELEASE_NOTE_DATE_RE,
  RELEASE_NOTE_FILE_RE,
  RELEASE_NOTE_SLUG_RE,
  round2,
  validateReleaseNoteObject,
} from './validate';
import {
  buildPublicReleaseNotes,
  buildReleaseCostSummary,
  type PublicReleaseNoteItem,
  type PublicReleaseNotesExport,
  type ReleaseCostDetailExport,
  type ReleaseCostEntryExport,
  type ReleaseCostMonthItem,
  type ReleaseCostsSummaryExport,
} from './export';
import {
  buildShipboxReleaseNotesPlugin,
  SHIPBOX_DEV_NOTES_PATH,
  type ShipboxReleaseNotesPluginOptions,
  type ShipboxViteHtmlTag,
  type ShipboxVitePlugin,
} from './vite-plugin';

export {
  buildPublicReleaseNotes,
  buildReleaseCostSummary,
  type ClaimedCostLedger,
  classifyReleaseDiffTier,
  type CostOverlapIssue,
  type CostOverlapWindow,
  detectReleaseCostOverlaps,
  evaluateReleaseDecisionRequirements,
  extractClaimedLedger,
  isValidCalendarDate,
  isValidIsoTimestamp,
  matchesWatchPath,
  mergeClaimedSessionIntervals,
  type PendingReleaseDiffInspection,
  type PublicReleaseNoteItem,
  type PublicReleaseNotesExport,
  RELEASE_NOTE_DATE_RE,
  type ReleaseCostDetailExport,
  type ReleaseCostEntryExport,
  type ReleaseCostMonthItem,
  type ReleaseCostsSummaryExport,
  type ReleaseDecisionCandidate,
  type ReleaseDiffClassification,
  type ReleaseNoteGateOptions,
  type ReleaseNoteGateResult,
  SHIPBOX_DEV_NOTES_PATH,
  type ShipboxReleaseNotesPluginOptions,
  type ShipboxViteHtmlTag,
  type ShipboxVitePlugin,
  type UncoveredCommit,
};

export interface ReadReleaseNotesOptions {
  readonly allowedNavKeys?: readonly string[];
}

export interface ReleaseNotesManifest {
  readonly notes: readonly ReleaseNoteEntry[];
  readonly totalCostCny: number;
}

export interface ReleaseWatermark {
  readonly noteId: string;
  readonly date: string;
  readonly commit: string | null;
  readonly watermarkIso: string | null;
}

export interface ReleaseNoteDraft {
  readonly date: string;
  readonly slug?: string;
  readonly time?: string;
  readonly title?: string;
  readonly items: readonly string[];
  readonly tier?: 'L0' | 'L1' | 'L2';
  readonly why?: string;
  readonly usage?: readonly string[];
  readonly unchanged?: string;
  readonly screenshot?: string;
  readonly screenshotOmittedReason?: string;
  readonly nav?: string;
  readonly costCny?: number;
  readonly costEstimated?: boolean;
  readonly costDetail?: ReleaseNoteCostDetail;
  readonly commit?: string;
  readonly workOrderId?: string;
  readonly watermarkIso?: string;
  readonly append?: boolean;
  readonly targetId?: string;
}

export interface UpsertReleaseNoteResult {
  readonly mode: 'created' | 'appended';
  readonly filePath: string;
  readonly entry: ReleaseNoteEntry;
}

export async function readReleaseNotes(
  dir: string,
  options: ReadReleaseNotesOptions = {},
): Promise<ReleaseNotesManifest> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { notes: [], totalCostCny: 0 };
    }
    throw err;
  }

  const allowedNav = options.allowedNavKeys ? new Set(options.allowedNavKeys) : undefined;
  const notes: ReleaseNoteEntry[] = [];
  const problems: string[] = [];

  for (const name of names.filter(entry => entry.endsWith('.json')).sort()) {
    const fileDate = RELEASE_NOTE_FILE_RE.exec(name)?.[1];
    if (!fileDate) {
      problems.push(`${name}: filename must match YYYY-MM-DD-lowercase-slug.json`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(path.join(dir, name), 'utf8')) as unknown;
    } catch (err) {
      problems.push(`${name}: invalid JSON (${(err as Error).message})`);
      continue;
    }
    const problem = validateReleaseNoteObject(parsed, fileDate, allowedNav);
    if (problem) {
      problems.push(`${name}: ${problem}`);
      continue;
    }
    notes.push(normalizeReleaseNoteEntry(name.slice(0, -'.json'.length), parsed as Record<string, unknown>));
  }

  if (problems.length > 0) {
    throw new BoundaryValidationError('invalid_release_notes', `Invalid release notes in ${dir}:\n${problems.join('\n')}`);
  }

  notes.sort(
    (a, b) =>
      b.date.localeCompare(a.date)
      || (b.time ?? '').localeCompare(a.time ?? '')
      || b.id.localeCompare(a.id),
  );

  return {
    notes,
    totalCostCny: round2(notes.reduce((sum, n) => sum + (n.costCny ?? 0), 0)),
  };
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export async function findLatestWatermark(
  dir: string,
  options: { readonly repoRoot?: string } = {},
): Promise<ReleaseWatermark | null> {
  const { notes } = await readReleaseNotes(dir);
  if (notes.length === 0) return null;

  const newest = notes[0]!;
  let commit: string | null = newest.commit ?? null;
  const rawWatermarkIso = newest.watermarkIso ?? newest.costDetail?.untilIso ?? null;
  let watermarkIso: string | null = rawWatermarkIso ? normalizeIsoUtc(rawWatermarkIso) : null;

  if (!commit || !watermarkIso) {
    const gitCwd = options.repoRoot ?? (existsSync(dir) ? dir : path.dirname(dir));
    const absDir = path.resolve(dir);
    const noteFile = path.join(absDir, `${newest.id}.json`);
    const fromFile = runGit(gitCwd, ['log', '-n', '1', '--format=%H%n%cI', '--', noteFile]);
    if (fromFile) {
      const [gitCommit, gitIso] = fromFile.split('\n');
      if (!commit && gitCommit?.trim()) commit = gitCommit.trim();
      if (!watermarkIso && gitIso?.trim()) {
        watermarkIso = normalizeIsoUtc(gitIso);
      }
    } else {
      const gitRoot = runGit(gitCwd, ['rev-parse', '--show-toplevel']);
      if (gitRoot) {
        const relDir = path
          .relative(safeRealpath(gitRoot), safeRealpath(absDir))
          .split(path.sep)
          .join('/')
          .replace(/^\.\//, '')
          .replace(/\/+$/, '');
        if (!relDir.startsWith('..')) {
          const fallback = findLastReleaseNoteCommit(gitRoot, relDir);
          if (!commit && fallback?.sha) commit = fallback.sha;
          if (!watermarkIso && fallback?.commitIso) watermarkIso = fallback.commitIso;
        }
      }
    }
  }

  return { noteId: newest.id, date: newest.date, commit, watermarkIso };
}

function pickIsoEdge(a: string | undefined, b: string | undefined, mode: 'earlier' | 'later'): string | undefined {
  const msA = a ? Date.parse(a.trim()) : Number.NaN;
  const msB = b ? Date.parse(b.trim()) : Number.NaN;
  const validA = !Number.isNaN(msA);
  const validB = !Number.isNaN(msB);
  if (!validA && !validB) return a?.trim() || b?.trim() || undefined;
  if (!validA) return new Date(msB).toISOString();
  if (!validB) return new Date(msA).toISOString();
  const pickedMs = mode === 'earlier' ? Math.min(msA, msB) : Math.max(msA, msB);
  return new Date(pickedMs).toISOString();
}

function mergeCostDetails(
  a?: ReleaseNoteCostDetail,
  b?: ReleaseNoteCostDetail,
  extraTargetClaims: readonly ClaimedSessionInterval[] = [],
): ReleaseNoteCostDetail | undefined {
  if (!a && !b) return undefined;
  if (!a) return b;
  if (!b) return a;

  const sumOpt = (x?: number, y?: number): number | undefined =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);

  const usd = sumOpt(a.usd, b.usd);
  const turns = sumOpt(a.turns, b.turns);
  const inputTokens = sumOpt(a.inputTokens, b.inputTokens);
  const cacheReadTokens = sumOpt(a.cacheReadTokens, b.cacheReadTokens);
  const cacheWriteTokens = sumOpt(a.cacheWriteTokens, b.cacheWriteTokens);
  const outputTokens = sumOpt(a.outputTokens, b.outputTokens);

  const modelMap = new Map<string, number>();
  for (const m of [...(a.models ?? []), ...(b.models ?? [])]) {
    modelMap.set(m.name, round2((modelMap.get(m.name) ?? 0) + m.cny));
  }
  const models: ReleaseNoteModelCost[] = [...modelMap.entries()]
    .map(([name, cny]) => ({ name, cny }))
    .filter(m => m.cny > 0)
    .sort((x, y) => y.cny - x.cny || x.name.localeCompare(y.name));

  const agents: AgentSource[] = [...new Set([...(a.agents ?? []), ...(b.agents ?? [])])].sort();
  const sinceIso = pickIsoEdge(a.sinceIso, b.sinceIso, 'earlier');
  const untilIso = pickIsoEdge(a.untilIso, b.untilIso, 'later');
  const hasExplicitClaims =
    a.claimedSessions !== undefined || b.claimedSessions !== undefined || extraTargetClaims.length > 0;
  const claims = [
    ...extraTargetClaims,
    ...(a.claimedSessions ?? []),
    ...(b.claimedSessions ?? []),
  ];
  const claimedSessions = claims.some(c => c.attribution) ? claims : mergeClaimedSessionIntervals(claims);
  const rate = b.rate ?? a.rate;
  const kinds = new Set(claims.map(c => c.attribution?.kind));
  const note = kinds.size > 1 && a.note && b.note ? `${a.note}；${b.note}`.slice(0, 140) : b.note ?? a.note;

  return {
    ...(usd !== undefined ? { usd: round2(usd) } : {}),
    ...(rate !== undefined ? { rate } : {}),
    ...(turns !== undefined ? { turns: Math.round(turns) } : {}),
    ...(inputTokens !== undefined ? { inputTokens: Math.round(inputTokens) } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens: Math.round(cacheReadTokens) } : {}),
    ...(cacheWriteTokens !== undefined && cacheWriteTokens > 0 ? { cacheWriteTokens: Math.round(cacheWriteTokens) } : {}),
    ...(outputTokens !== undefined ? { outputTokens: Math.round(outputTokens) } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(agents.length > 0 ? { agents } : {}),
    ...(sinceIso ? { sinceIso } : {}),
    ...(untilIso ? { untilIso } : {}),
    ...(hasExplicitClaims ? { claimedSessions } : {}),
    ...(note ? { note } : {}),
  };
}

function serializeNoteEntry(entry: ReleaseNoteEntry): Record<string, unknown> {
  const { id: _ignored, ...rest } = entry;
  return rest;
}

export async function upsertReleaseNote(
  dir: string,
  draft: ReleaseNoteDraft,
): Promise<UpsertReleaseNoteResult> {
  if (!isValidCalendarDate(draft.date)) {
    throw new BoundaryValidationError('invalid_date', `date must be a valid YYYY-MM-DD calendar date: ${draft.date}`);
  }
  const cleanItems = draft.items.map(s => s.trim()).filter(Boolean);
  if (cleanItems.length === 0) {
    throw new BoundaryValidationError('empty_items', 'items must contain at least one non-empty string');
  }

  await mkdir(dir, { recursive: true });
  const { notes } = await readReleaseNotes(dir);

  if (draft.append) {
    const targetId = draft.targetId || (draft.slug && `${draft.date}-${draft.slug}`);
    const target = targetId ? notes.find(n => n.id === targetId) : notes.find(n => n.date === draft.date);

    if (target) {
      const nextId = draft.workOrderId?.trim() || undefined;
      const addsCost = !!(draft.costCny || draft.costDetail?.turns);
      if (target.workOrderId !== nextId && (nextId || addsCost)) {
        throw new BoundaryValidationError('release_owner_mismatch', 'Cannot transfer costs between work orders. Create a separate release note.');
      }
      if (addsCost && (target.costCny || target.costDetail?.turns)
        && !!target.costDetail?.claimedSessions?.[0]?.attribution !== !!draft.costDetail?.claimedSessions?.[0]?.attribution) {
        throw new BoundaryValidationError('release_owner_mismatch', 'Keep legacy costs unchanged. Create a separate release note.');
      }
      const mergedItems = [...target.items];
      const existingSet = new Set(mergedItems);
      for (const item of cleanItems) {
        if (!existingSet.has(item)) {
          mergedItems.push(item);
          existingSet.add(item);
        }
      }

      const mergedCostCny =
        target.costCny !== undefined || draft.costCny !== undefined
          ? round2((target.costCny ?? 0) + (draft.costCny ?? 0))
          : undefined;
      const targetIsLegacyPaid =
        !Array.isArray(target.costDetail?.claimedSessions)
        && ((target.costCny ?? 0) > 0 || (target.costDetail?.turns ?? 0) > 0);
      const targetLegacyCutoff = target.watermarkIso ?? target.costDetail?.untilIso;
      const incomingHasClaims = Boolean(draft.costDetail?.claimedSessions && draft.costDetail.claimedSessions.length > 0);
      const extraTargetClaims: ClaimedSessionInterval[] =
        targetIsLegacyPaid && incomingHasClaims && targetLegacyCutoff
          ? [{
              sessionId: '*',
              sinceIso: target.costDetail?.sinceIso ?? targetLegacyCutoff,
              untilIso: targetLegacyCutoff,
            }]
          : [];
      const mergedCostDetail =
        targetIsLegacyPaid && incomingHasClaims && !targetLegacyCutoff
          ? mergeCostDetails(target.costDetail, { ...draft.costDetail, claimedSessions: undefined })
          : mergeCostDetails(target.costDetail, draft.costDetail, extraTargetClaims);
      const mergedWatermarkIso = pickIsoEdge(target.watermarkIso, draft.watermarkIso, 'later');
      const mergedCommit = draft.commit?.trim() || target.commit;
      const mergedWorkOrderId = draft.workOrderId?.trim() || target.workOrderId;
      const mergedTime = draft.time ?? target.time;
      const mergedNav = draft.nav ?? target.nav;

      const mergedUsage = draft.usage?.length
        ? [...new Set([...(target.usage ?? []), ...draft.usage.map(s => s.trim()).filter(Boolean)])].slice(0, 8)
        : target.usage;
      const mergedTier = draft.tier ?? target.tier;
      const mergedWhy = draft.why ?? target.why;
      const mergedUnchanged = draft.unchanged ?? target.unchanged;
      const mergedScreenshot = draft.screenshot ?? target.screenshot;
      const mergedScreenshotOmitted = mergedScreenshot ? undefined : (draft.screenshotOmittedReason ?? target.screenshotOmittedReason);

      const payload: Record<string, unknown> = {
        date: target.date,
        ...(mergedTime ? { time: mergedTime } : {}),
        title: isNonEmptyText(draft.title) ? draft.title.trim() : target.title,
        items: mergedItems,
        ...(mergedTier ? { tier: mergedTier } : {}),
        ...(mergedWhy ? { why: mergedWhy } : {}),
        ...(mergedUsage?.length ? { usage: mergedUsage } : {}),
        ...(mergedUnchanged ? { unchanged: mergedUnchanged } : {}),
        ...(mergedScreenshot ? { screenshot: mergedScreenshot } : {}),
        ...(mergedScreenshotOmitted ? { screenshotOmittedReason: mergedScreenshotOmitted } : {}),
        ...(mergedNav ? { nav: mergedNav.trim() } : {}),
        ...(mergedCostCny !== undefined ? { costCny: mergedCostCny } : {}),
        ...(target.costEstimated || draft.costEstimated ? { costEstimated: true } : {}),
        ...(mergedCostDetail ? { costDetail: mergedCostDetail } : {}),
        ...(mergedCommit ? { commit: mergedCommit } : {}),
        ...(mergedWorkOrderId ? { workOrderId: mergedWorkOrderId } : {}),
        ...(mergedWatermarkIso ? { watermarkIso: mergedWatermarkIso } : {}),
      };

      const err = validateReleaseNoteObject(payload, target.date);
      if (err) throw new BoundaryValidationError('invalid_release_note_draft', err);
      const entry = normalizeReleaseNoteEntry(target.id, payload);
      const filePath = path.join(dir, `${entry.id}.json`);
      await writeFile(filePath, `${JSON.stringify(serializeNoteEntry(entry), null, 2)}\n`, 'utf8');
      return { mode: 'appended', filePath, entry };
    }
  }

  if (!isNonEmptyText(draft.title)) {
    throw new BoundaryValidationError('empty_title', 'title is required when creating a new release note');
  }
  const slug = draft.slug?.trim().toLowerCase() ?? '';
  if (!RELEASE_NOTE_SLUG_RE.test(slug)) {
    throw new BoundaryValidationError('invalid_slug', 'slug must match /^[a-z0-9]+(?:-[a-z0-9]+)*$/');
  }

  const id = `${draft.date}-${slug}`;
  const filePath = path.join(dir, `${id}.json`);
  if (existsSync(filePath)) {
    throw new BoundaryValidationError('release_note_exists', `release note already exists: ${id}.json`);
  }

  const payload: Record<string, unknown> = {
    date: draft.date,
    ...(draft.time ? { time: draft.time } : {}),
    title: draft.title.trim(),
    items: cleanItems,
    ...(draft.tier ? { tier: draft.tier } : {}),
    ...(draft.why ? { why: draft.why } : {}),
    ...(draft.usage?.length ? { usage: draft.usage.map(s => s.trim()).filter(Boolean).slice(0, 8) } : {}),
    ...(draft.unchanged ? { unchanged: draft.unchanged } : {}),
    ...(draft.screenshot ? { screenshot: draft.screenshot } : {}),
    ...(!draft.screenshot && draft.screenshotOmittedReason ? { screenshotOmittedReason: draft.screenshotOmittedReason } : {}),
    ...(draft.nav ? { nav: draft.nav.trim() } : {}),
    ...(draft.costCny !== undefined ? { costCny: draft.costCny } : {}),
    ...(draft.costEstimated ? { costEstimated: true } : {}),
    ...(draft.costDetail ? { costDetail: draft.costDetail } : {}),
    ...(draft.commit ? { commit: draft.commit.trim() } : {}),
    ...(draft.workOrderId ? { workOrderId: draft.workOrderId.trim() } : {}),
    ...(draft.watermarkIso ? { watermarkIso: draft.watermarkIso.trim() } : {}),
  };

  const err = validateReleaseNoteObject(payload, draft.date);
  if (err) throw new BoundaryValidationError('invalid_release_note_draft', err);

  const entry = normalizeReleaseNoteEntry(id, payload);
  await writeFile(filePath, `${JSON.stringify(serializeNoteEntry(entry), null, 2)}\n`, 'utf8');
  return { mode: 'created', filePath, entry };
}

export async function inspectPendingReleaseDiff(
  options: Pick<
    ReleaseNoteGateOptions,
    'repoRoot' | 'dir' | 'watchPaths' | 'detailPaths' | 'l2Paths' | 'screenshotPaths' | 'sinceCommit' | 'checkHead'
  >,
): Promise<PendingReleaseDiffInspection> {
  return runPendingReleaseDiffInspection(options, findLatestWatermark);
}

export async function checkReleaseNoteGate(
  options: ReleaseNoteGateOptions,
): Promise<ReleaseNoteGateResult> {
  return runReleaseNoteGate(options, findLatestWatermark, readReleaseNotes);
}

export function createShipboxReleaseNotesPlugin(
  options: ShipboxReleaseNotesPluginOptions,
): ShipboxVitePlugin {
  return buildShipboxReleaseNotesPlugin(options, readReleaseNotes);
}
