import type { ReleaseNoteCostDetail, ReleaseNoteEntry, ReleaseNoteModelCost } from '../types';
import type { ReleaseNotesManifest } from './index';
import { round2 } from './validate';

export interface PublicReleaseNoteItem {
  readonly id: string;
  readonly date: string;
  readonly time?: string;
  readonly title: string;
  readonly items: readonly string[];
  readonly tier?: 'L0' | 'L1' | 'L2';
  readonly why?: string;
  readonly usage?: readonly string[];
  readonly unchanged?: string;
  readonly screenshot?: string;
  readonly nav?: string;
}

export interface PublicReleaseNotesExport {
  readonly schemaVersion: 1;
  readonly latestNoteId: string | null;
  readonly latestCommit: string | null;
  readonly latestWatermarkIso: string | null;
  readonly notes: readonly PublicReleaseNoteItem[];
}

export interface ReleaseCostDetailExport {
  readonly usd?: number;
  readonly rate?: number;
  readonly turns?: number;
  readonly inputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly outputTokens?: number;
  readonly models?: readonly ReleaseNoteModelCost[];
  readonly note?: string;
}

export interface ReleaseCostEntryExport {
  readonly id: string;
  readonly date: string;
  readonly time?: string;
  readonly title: string;
  readonly costCny: number;
  readonly costEstimated?: boolean;
  readonly costDetail?: ReleaseCostDetailExport;
}

export interface ReleaseCostMonthItem {
  readonly month: string;
  readonly costCny: number;
  readonly measuredCny: number;
  readonly estimatedCny: number;
  readonly count: number;
}

export interface ReleaseCostsSummaryExport {
  readonly schemaVersion: 1;
  readonly latestNoteId: string | null;
  readonly latestWatermarkIso: string | null;
  readonly currency: 'CNY';
  readonly totalCostCny: number;
  readonly measuredCostCny: number;
  readonly estimatedCostCny: number;
  readonly totalNotes: number;
  readonly costedNotes: number;
  readonly totalUsd: number;
  readonly totalTurns: number;
  readonly totalInputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly totalCacheWriteTokens: number;
  readonly totalOutputTokens: number;
  readonly byMonth: readonly ReleaseCostMonthItem[];
  readonly byModel: readonly ReleaseNoteModelCost[];
  readonly notes: readonly ReleaseCostEntryExport[];
}

function compareNotesDesc(a: ReleaseNoteEntry, b: ReleaseNoteEntry): number {
  return (
    b.date.localeCompare(a.date)
    || (b.time ?? '').localeCompare(a.time ?? '')
    || b.id.localeCompare(a.id)
  );
}

function sanitizeCostDetailForSummary(raw: ReleaseNoteCostDetail | undefined): ReleaseCostDetailExport | undefined {
  if (!raw) return undefined;
  const models = raw.models?.length
    ? raw.models.map(m => ({ name: m.name, cny: round2(m.cny) }))
    : undefined;
  const out: ReleaseCostDetailExport = {
    ...(raw.usd !== undefined ? { usd: round2(raw.usd) } : {}),
    ...(raw.rate !== undefined ? { rate: raw.rate } : {}),
    ...(raw.turns !== undefined ? { turns: Math.trunc(raw.turns) } : {}),
    ...(raw.inputTokens !== undefined ? { inputTokens: Math.trunc(raw.inputTokens) } : {}),
    ...(raw.cacheReadTokens !== undefined ? { cacheReadTokens: Math.trunc(raw.cacheReadTokens) } : {}),
    ...(raw.cacheWriteTokens !== undefined ? { cacheWriteTokens: Math.trunc(raw.cacheWriteTokens) } : {}),
    ...(raw.outputTokens !== undefined ? { outputTokens: Math.trunc(raw.outputTokens) } : {}),
    ...(models ? { models } : {}),
    ...(raw.note ? { note: raw.note } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildPublicReleaseNotes(manifest: ReleaseNotesManifest): PublicReleaseNotesExport {
  const sorted = [...manifest.notes].sort(compareNotesDesc);
  const latest = sorted[0];
  const latestCommit = sorted.find(n => Boolean(n.commit?.trim()))?.commit?.trim() ?? null;
  const latestWatermarkIso = sorted.find(n => Boolean(n.watermarkIso?.trim()))?.watermarkIso?.trim() ?? null;

  const notes: PublicReleaseNoteItem[] = sorted.map(note => ({
    id: note.id,
    date: note.date,
    ...(note.time ? { time: note.time } : {}),
    title: note.title,
    items: [...note.items],
    ...(note.tier ? { tier: note.tier } : {}),
    ...(note.why ? { why: note.why } : {}),
    ...(note.usage?.length ? { usage: [...note.usage] } : {}),
    ...(note.unchanged ? { unchanged: note.unchanged } : {}),
    ...(note.screenshot ? { screenshot: note.screenshot } : {}),
    ...(note.nav ? { nav: note.nav } : {}),
  }));

  return {
    schemaVersion: 1,
    latestNoteId: latest?.id ?? null,
    latestCommit,
    latestWatermarkIso,
    notes,
  };
}

export function buildReleaseCostSummary(manifest: ReleaseNotesManifest): ReleaseCostsSummaryExport {
  const sorted = [...manifest.notes].sort(compareNotesDesc);
  const latest = sorted[0];
  const latestWatermarkIso = sorted.find(n => Boolean(n.watermarkIso?.trim()))?.watermarkIso?.trim() ?? null;

  let totalCostCny = 0;
  let measuredCostCny = 0;
  let estimatedCostCny = 0;
  let totalUsd = 0;
  let totalTurns = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalOutputTokens = 0;

  const monthMap = new Map<string, { costCny: number; measuredCny: number; estimatedCny: number; count: number }>();
  const modelMap = new Map<string, number>();
  const costEntries: ReleaseCostEntryExport[] = [];

  for (const note of sorted) {
    const costCny = typeof note.costCny === 'number' && Number.isFinite(note.costCny) && note.costCny > 0
      ? round2(note.costCny)
      : 0;
    if (costCny <= 0) continue;

    const estimated = note.costEstimated === true;
    const costDetail = sanitizeCostDetailForSummary(note.costDetail);

    totalCostCny += costCny;
    if (estimated) estimatedCostCny += costCny;
    else measuredCostCny += costCny;

    if (costDetail) {
      totalUsd += costDetail.usd ?? 0;
      totalTurns += costDetail.turns ?? 0;
      totalInputTokens += costDetail.inputTokens ?? 0;
      totalCacheReadTokens += costDetail.cacheReadTokens ?? 0;
      totalCacheWriteTokens += costDetail.cacheWriteTokens ?? 0;
      totalOutputTokens += costDetail.outputTokens ?? 0;
      for (const m of costDetail.models ?? []) {
        modelMap.set(m.name, (modelMap.get(m.name) ?? 0) + m.cny);
      }
    }

    const month = note.date.slice(0, 7);
    const prev = monthMap.get(month) ?? { costCny: 0, measuredCny: 0, estimatedCny: 0, count: 0 };
    prev.costCny += costCny;
    if (estimated) prev.estimatedCny += costCny;
    else prev.measuredCny += costCny;
    prev.count += 1;
    monthMap.set(month, prev);

    costEntries.push({
      id: note.id,
      date: note.date,
      ...(note.time ? { time: note.time } : {}),
      title: note.title,
      costCny,
      ...(estimated ? { costEstimated: true } : {}),
      ...(costDetail ? { costDetail } : {}),
    });
  }

  const byMonth: ReleaseCostMonthItem[] = [...monthMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, v]) => ({
      month,
      costCny: round2(v.costCny),
      measuredCny: round2(v.measuredCny),
      estimatedCny: round2(v.estimatedCny),
      count: v.count,
    }));

  const byModel: ReleaseNoteModelCost[] = [...modelMap.entries()]
    .map(([name, cny]) => ({ name, cny: round2(cny) }))
    .sort((a, b) => b.cny - a.cny || a.name.localeCompare(b.name));

  return {
    schemaVersion: 1,
    latestNoteId: latest?.id ?? null,
    latestWatermarkIso,
    currency: 'CNY',
    totalCostCny: round2(totalCostCny),
    measuredCostCny: round2(measuredCostCny),
    estimatedCostCny: round2(estimatedCostCny),
    totalNotes: sorted.length,
    costedNotes: costEntries.length,
    totalUsd: round2(totalUsd),
    totalTurns,
    totalInputTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    totalOutputTokens,
    byMonth,
    byModel,
    notes: costEntries,
  };
}
