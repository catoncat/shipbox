import type { ClaimedSessionInterval, ReleaseNoteEntry } from '../types';

const WINDOW_OVERLAP_TOLERANCE_MS = 5_000;
export const LEGACY_WILDCARD_SESSION_ID = '*';

export interface ClaimedCostLedger {
  readonly claimedIntervals: readonly ClaimedSessionInterval[];
  readonly legacyWatermarkIso: string | null;
  readonly claimedNoteIds: readonly string[];
  readonly legacyNoteIds: readonly string[];
}

export interface CostOverlapWindow {
  readonly sinceIso: string;
  readonly untilIso: string;
  readonly overlapMs: number;
}

export interface CostOverlapIssue {
  readonly noteA: string;
  readonly noteB: string;
  readonly kind: 'session' | 'window';
  readonly sessionId?: string;
  readonly reason: string;
  readonly overlapWindow: CostOverlapWindow;
}

interface ParsedInterval {
  readonly sessionId: string;
  readonly sinceIso: string;
  readonly untilIso: string;
  readonly sinceMs: number;
  readonly untilMs: number;
}

function parseIsoMs(iso: string | undefined): number {
  if (!iso) return Number.NaN;
  return Date.parse(iso.trim());
}

export function mergeClaimedSessionIntervals(
  intervals: readonly ClaimedSessionInterval[],
): ClaimedSessionInterval[] {
  const bySession = new Map<string, ParsedInterval[]>();
  for (const iv of intervals) {
    const sessionId = iv.sessionId.trim();
    const sinceMs = parseIsoMs(iv.sinceIso);
    const untilMs = parseIsoMs(iv.untilIso);
    if (!sessionId || Number.isNaN(sinceMs) || Number.isNaN(untilMs) || sinceMs > untilMs) continue;
    let list = bySession.get(sessionId);
    if (!list) {
      list = [];
      bySession.set(sessionId, list);
    }
    list.push({
      sessionId,
      sinceIso: new Date(sinceMs).toISOString(),
      untilIso: new Date(untilMs).toISOString(),
      sinceMs,
      untilMs,
    });
  }

  const merged: ClaimedSessionInterval[] = [];
  for (const sessionId of [...bySession.keys()].sort()) {
    const sorted = bySession
      .get(sessionId)!
      .sort((a, b) => a.sinceMs - b.sinceMs || a.untilMs - b.untilMs);
    let cur = sorted[0]!;
    let curUntilIso = cur.untilIso;
    let curUntilMs = cur.untilMs;
    const flush = (): void => {
      merged.push({ sessionId: cur.sessionId, sinceIso: cur.sinceIso, untilIso: curUntilIso });
    };
    for (let i = 1; i < sorted.length; i += 1) {
      const next = sorted[i]!;
      if (next.sinceMs <= curUntilMs) {
        if (next.untilMs > curUntilMs) {
          curUntilIso = next.untilIso;
          curUntilMs = next.untilMs;
        }
      } else {
        flush();
        cur = next;
        curUntilIso = next.untilIso;
        curUntilMs = next.untilMs;
      }
    }
    flush();
  }
  return merged;
}

function hasPositiveRecordedCost(note: ReleaseNoteEntry): boolean {
  return (
    (typeof note.costCny === 'number' && note.costCny > 0)
    || Boolean(note.costDetail && typeof note.costDetail.turns === 'number' && note.costDetail.turns > 0)
  );
}

export function extractClaimedLedger(notes: readonly ReleaseNoteEntry[]): ClaimedCostLedger {
  const rawIntervals: ClaimedSessionInterval[] = [];
  const claimedNoteIds: string[] = [];
  const legacyNoteIds: string[] = [];
  let legacyWatermarkIso: string | null = null;
  let legacyWatermarkMs = Number.NEGATIVE_INFINITY;

  for (const note of notes) {
    const sessions = note.costDetail?.claimedSessions;
    if (sessions !== undefined) {
      if (sessions.length === 0) continue;
      let hasConcrete = false;
      let hasWildcard = false;
      for (const iv of sessions) {
        if (iv.sessionId.trim() === LEGACY_WILDCARD_SESSION_ID) {
          hasWildcard = true;
          const cutoffMs = parseIsoMs(iv.untilIso);
          if (!Number.isNaN(cutoffMs) && cutoffMs > legacyWatermarkMs) {
            legacyWatermarkMs = cutoffMs;
            legacyWatermarkIso = new Date(cutoffMs).toISOString();
          }
        } else {
          hasConcrete = true;
          rawIntervals.push(iv);
        }
      }
      if (hasConcrete) claimedNoteIds.push(note.id);
      if (hasWildcard) legacyNoteIds.push(note.id);
      continue;
    }

    if (!hasPositiveRecordedCost(note)) continue;

    const candidateIso = note.watermarkIso ?? note.costDetail?.untilIso;
    const candidateMs = parseIsoMs(candidateIso);
    if (candidateIso && !Number.isNaN(candidateMs)) {
      legacyNoteIds.push(note.id);
      if (candidateMs > legacyWatermarkMs) {
        legacyWatermarkMs = candidateMs;
        legacyWatermarkIso = new Date(candidateMs).toISOString();
      }
    } else {
      legacyNoteIds.push(note.id);
    }
  }

  return {
    claimedIntervals: mergeClaimedSessionIntervals(rawIntervals),
    legacyWatermarkIso,
    claimedNoteIds: claimedNoteIds.sort(),
    legacyNoteIds: legacyNoteIds.sort(),
  };
}

function isZeroOrEstimatedCost(note: ReleaseNoteEntry): boolean {
  if (note.costEstimated === true) return true;
  if (note.costCny !== undefined && note.costCny <= 0) return true;
  if (note.costCny === undefined && !note.costDetail) return true;
  if (note.costDetail?.claimedSessions && note.costDetail.claimedSessions.length === 0 && !hasPositiveRecordedCost(note)) {
    return true;
  }
  if (note.costDetail?.turns !== undefined && note.costDetail.turns <= 0 && (note.costCny ?? 0) <= 0) {
    return true;
  }
  return false;
}

function resolveGlobalWindow(note: ReleaseNoteEntry): { sinceMs: number; untilMs: number } | null {
  let sinceMs = parseIsoMs(note.costDetail?.sinceIso);
  let untilMs = parseIsoMs(note.costDetail?.untilIso ?? note.watermarkIso);

  const claimed = note.costDetail?.claimedSessions;
  if ((Number.isNaN(sinceMs) || Number.isNaN(untilMs)) && claimed && claimed.length > 0) {
    let minMs = Number.POSITIVE_INFINITY;
    let maxMs = Number.NEGATIVE_INFINITY;
    for (const iv of claimed) {
      const s = parseIsoMs(iv.sinceIso);
      const e = parseIsoMs(iv.untilIso);
      if (!Number.isNaN(s) && s < minMs) minMs = s;
      if (!Number.isNaN(e) && e > maxMs) maxMs = e;
    }
    if (Number.isNaN(sinceMs) && Number.isFinite(minMs)) sinceMs = minMs;
    if (Number.isNaN(untilMs) && Number.isFinite(maxMs)) untilMs = maxMs;
  }

  if (Number.isNaN(sinceMs) || Number.isNaN(untilMs) || sinceMs > untilMs) return null;
  return { sinceMs, untilMs };
}

function formatOverlapDuration(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const secs = Math.round(ms / 1_000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m${rem}s` : `${mins}m`;
}

export function detectReleaseCostOverlaps(notes: readonly ReleaseNoteEntry[]): CostOverlapIssue[] {
  const ordered = [...notes].sort((a, b) => a.id.localeCompare(b.id));
  const issues: CostOverlapIssue[] = [];

  for (let i = 0; i < ordered.length; i += 1) {
    const a = ordered[i]!;
    if (isZeroOrEstimatedCost(a)) continue;
    const claimedA = a.costDetail?.claimedSessions;
    const hasClaimedA = Boolean(claimedA && claimedA.length > 0);

    for (let j = i + 1; j < ordered.length; j += 1) {
      const b = ordered[j]!;
      if (isZeroOrEstimatedCost(b)) continue;
      const claimedB = b.costDetail?.claimedSessions;
      const hasClaimedB = Boolean(claimedB && claimedB.length > 0);

      if (hasClaimedA && hasClaimedB) {
        const concreteB = new Map<string, ParsedInterval[]>();
        const wildcardB: ParsedInterval[] = [];
        const allB: ParsedInterval[] = [];
        for (const iv of claimedB!) {
          const s = parseIsoMs(iv.sinceIso);
          const e = parseIsoMs(iv.untilIso);
          if (Number.isNaN(s) || Number.isNaN(e) || s > e) continue;
          const parsed: ParsedInterval = { sessionId: iv.sessionId.trim(), sinceIso: iv.sinceIso, untilIso: iv.untilIso, sinceMs: s, untilMs: e };
          allB.push(parsed);
          if (parsed.sessionId === LEGACY_WILDCARD_SESSION_ID) {
            wildcardB.push(parsed);
          } else {
            let list = concreteB.get(parsed.sessionId);
            if (!list) { list = []; concreteB.set(parsed.sessionId, list); }
            list.push(parsed);
          }
        }

        const allA: ParsedInterval[] = [];
        for (const ivA of claimedA!) {
          const sA = parseIsoMs(ivA.sinceIso);
          const eA = parseIsoMs(ivA.untilIso);
          if (Number.isNaN(sA) || Number.isNaN(eA) || sA > eA) continue;
          const parsedA: ParsedInterval = { sessionId: ivA.sessionId.trim(), sinceIso: ivA.sinceIso, untilIso: ivA.untilIso, sinceMs: sA, untilMs: eA };
          allA.push(parsedA);
          if (parsedA.sessionId === LEGACY_WILDCARD_SESSION_ID) {
            for (const ivB of allB) {
              const startMs = Math.max(sA, ivB.sinceMs);
              const endMs = Math.min(eA, ivB.untilMs);
              const overlapMs = endMs - startMs;
              if (overlapMs > WINDOW_OVERLAP_TOLERANCE_MS) {
                const sinceIso = new Date(startMs).toISOString();
                const untilIso = new Date(endMs).toISOString();
                issues.push({
                  noteA: a.id,
                  noteB: b.id,
                  kind: 'window',
                  reason: `Legacy window of ${a.id} overlaps ${b.id} by ${formatOverlapDuration(overlapMs)} (${sinceIso}..${untilIso})`,
                  overlapWindow: { sinceIso, untilIso, overlapMs },
                });
              }
            }
            continue;
          }
          const peers = concreteB.get(parsedA.sessionId);
          if (!peers) continue;
          for (const ivB of peers) {
            const startMs = Math.max(sA, ivB.sinceMs);
            const endMs = Math.min(eA, ivB.untilMs);
            if (startMs <= endMs) {
              const sinceIso = new Date(startMs).toISOString();
              const untilIso = new Date(endMs).toISOString();
              const overlapMs = endMs - startMs;
              issues.push({
                noteA: a.id,
                noteB: b.id,
                kind: 'session',
                sessionId: parsedA.sessionId,
                reason: `Session ${parsedA.sessionId} is claimed by both ${a.id} and ${b.id} (${sinceIso}..${untilIso})`,
                overlapWindow: { sinceIso, untilIso, overlapMs },
              });
            }
          }
        }
        for (const wb of wildcardB) {
          for (const ivA of allA) {
            if (ivA.sessionId === LEGACY_WILDCARD_SESSION_ID) continue;
            const startMs = Math.max(wb.sinceMs, ivA.sinceMs);
            const endMs = Math.min(wb.untilMs, ivA.untilMs);
            const overlapMs = endMs - startMs;
            if (overlapMs > WINDOW_OVERLAP_TOLERANCE_MS) {
              const sinceIso = new Date(startMs).toISOString();
              const untilIso = new Date(endMs).toISOString();
              issues.push({
                noteA: a.id,
                noteB: b.id,
                kind: 'window',
                reason: `Legacy window of ${b.id} overlaps ${a.id} by ${formatOverlapDuration(overlapMs)} (${sinceIso}..${untilIso})`,
                overlapWindow: { sinceIso, untilIso, overlapMs },
              });
            }
          }
        }
        continue;
      }

      const winA = resolveGlobalWindow(a);
      const winB = resolveGlobalWindow(b);
      if (!winA || !winB) continue;

      const startMs = Math.max(winA.sinceMs, winB.sinceMs);
      const endMs = Math.min(winA.untilMs, winB.untilMs);
      const overlapMs = endMs - startMs;
      if (overlapMs > WINDOW_OVERLAP_TOLERANCE_MS) {
        const sinceIso = new Date(startMs).toISOString();
        const untilIso = new Date(endMs).toISOString();
        issues.push({
          noteA: a.id,
          noteB: b.id,
          kind: 'window',
          reason: `Cost windows of ${a.id} and ${b.id} overlap by ${formatOverlapDuration(overlapMs)} (${sinceIso}..${untilIso})`,
          overlapWindow: { sinceIso, untilIso, overlapMs },
        });
      }
    }
  }

  return issues;
}
