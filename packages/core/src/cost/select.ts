import type { ClaimedSessionInterval, UsageTurn } from '../types';
import { compareIsoDesc, type SessionMeta } from './adapters/types';

export interface SessionFilterOptions {
  readonly sessionIds?: readonly string[];
  readonly includeSessions?: readonly string[];
  readonly includeChildren?: boolean;
  readonly matchWorkspaces?: readonly string[];
  readonly matchTitles?: readonly string[];
  readonly excludeWorkspaces?: readonly string[];
  readonly sinceIso?: string;
  readonly untilIso?: string;
  readonly sinceDay?: string;
  readonly untilDay?: string;
  readonly excludeClaimedIntervals?: readonly ClaimedSessionInterval[];
  readonly excludeLegacyBeforeIso?: string;
}

export function expandDescendants(
  seedIds: readonly string[],
  childrenMap: Readonly<Record<string, readonly string[]>>,
  includeChildren = true,
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const queue = [...seedIds];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
    if (includeChildren) {
      const children = childrenMap[id];
      if (children) {
        for (const child of children) {
          if (!seen.has(child)) queue.push(child);
        }
      }
    }
  }
  return ordered;
}

export function selectAdapterSessions(
  sessions: readonly SessionMeta[],
  childrenMap: Readonly<Record<string, readonly string[]>>,
  options: SessionFilterOptions,
): { roots: SessionMeta[]; selectedIds: Set<string>; explicitExpanded?: Set<string> } {
  const includeChildren = options.includeChildren ?? true;
  const byId = new Map<string, SessionMeta>();
  for (const s of sessions) {
    byId.set(s.sessionId, s);
  }

  const sessionQueries = (options.sessionIds ?? []).map(s => s.trim()).filter(Boolean);
  if (sessionQueries.length > 0) {
    const matchedRoots: SessionMeta[] = [];
    const seenRoot = new Set<string>();
    for (const q of sessionQueries) {
      const exact = byId.get(q);
      if (exact) {
        if (!seenRoot.has(exact.sessionId)) {
          seenRoot.add(exact.sessionId);
          matchedRoots.push(exact);
        }
        continue;
      }
      const prefixHits = sessions.filter(s => s.sessionId.startsWith(q));
      if (prefixHits.length === 1) {
        const hit = prefixHits[0]!;
        if (!seenRoot.has(hit.sessionId)) {
          seenRoot.add(hit.sessionId);
          matchedRoots.push(hit);
        }
      }
    }
    const expanded = expandDescendants(
      matchedRoots.map(r => r.sessionId),
      childrenMap,
      includeChildren,
    );
    return { roots: matchedRoots, selectedIds: new Set(expanded) };
  }

  const wsNeedles = (options.matchWorkspaces ?? []).map(s => s.trim().toLowerCase()).filter(Boolean);
  const titleNeedles = (options.matchTitles ?? []).map(s => s.trim().toLowerCase()).filter(Boolean);
  const exclNeedles = (options.excludeWorkspaces ?? []).map(s => s.trim().toLowerCase()).filter(Boolean);
  const explicitIncludeQueries = (options.includeSessions ?? []).map(s => s.trim()).filter(Boolean);

  const explicitIncludedIds = new Set<string>();
  for (const q of explicitIncludeQueries) {
    const exact = byId.get(q);
    if (exact) {
      explicitIncludedIds.add(exact.sessionId);
      continue;
    }
    const prefixHits = sessions.filter(s => s.sessionId.startsWith(q));
    if (prefixHits.length === 1) {
      explicitIncludedIds.add(prefixHits[0]!.sessionId);
    }
  }
  const explicitExpanded = explicitIncludedIds.size > 0
    ? new Set(expandDescendants([...explicitIncludedIds], childrenMap, includeChildren))
    : new Set<string>();

  const isExcluded = (s: SessionMeta): boolean => {
    if (explicitExpanded.has(s.sessionId)) return false;
    if (exclNeedles.length === 0 || s.workspacePaths.length === 0) return false;
    const blob = s.workspacePaths.join(' ').toLowerCase();
    return exclNeedles.some(ex => blob.includes(ex));
  };

  if (wsNeedles.length > 0 || titleNeedles.length > 0 || explicitIncludeQueries.length > 0) {
    const matched = new Set<string>(explicitIncludedIds);
    for (const s of sessions) {
      if (isExcluded(s)) continue;
      const wsBlob = s.workspacePaths.join(' ').toLowerCase();
      const wsHit = wsNeedles.length > 0 && wsNeedles.some(n => wsBlob.includes(n));
      const titleHit = titleNeedles.length > 0
        && !s.parentSessionId
        && titleNeedles.some(n => s.title.toLowerCase().includes(n));
      if (wsHit || titleHit) matched.add(s.sessionId);
    }
    const roots = sessions
      .filter(s => matched.has(s.sessionId) && (!s.parentSessionId || !matched.has(s.parentSessionId)))
      .sort((a, b) => compareIsoDesc(a.lastModifiedIso, b.lastModifiedIso));
    const expanded = expandDescendants(
      roots.map(r => r.sessionId),
      childrenMap,
      includeChildren,
    ).filter(id => {
      const meta = byId.get(id);
      return !meta || !isExcluded(meta);
    });
    return { roots, selectedIds: new Set(expanded), explicitExpanded };
  }

  const kept = sessions.filter(s => !isExcluded(s));
  const selectedIds = new Set(kept.map(s => s.sessionId));
  const roots = kept
    .filter(s => !s.parentSessionId || !selectedIds.has(s.parentSessionId))
    .sort((a, b) => compareIsoDesc(a.lastModifiedIso, b.lastModifiedIso));
  return { roots, selectedIds };
}

export function matchesTimeWindow(turn: UsageTurn, options: SessionFilterOptions): boolean {
  if (options.sinceIso) {
    const sinceMs = Date.parse(options.sinceIso);
    const turnMs = Date.parse(turn.timestampIso);
    if (!Number.isNaN(sinceMs) && (Number.isNaN(turnMs) || turnMs <= sinceMs)) return false;
  }
  if (options.untilIso) {
    const untilMs = Date.parse(options.untilIso);
    const turnMs = Date.parse(turn.timestampIso);
    if (!Number.isNaN(untilMs) && (Number.isNaN(turnMs) || turnMs > untilMs)) return false;
  }
  if (options.sinceDay && turn.localDay && turn.localDay < options.sinceDay) return false;
  if (options.untilDay && turn.localDay && turn.localDay > options.untilDay) return false;
  return true;
}

export function buildClaimExclusionMatcher(
  options: SessionFilterOptions,
): (turn: UsageTurn) => boolean {
  const legacyBeforeMs = options.excludeLegacyBeforeIso
    ? Date.parse(options.excludeLegacyBeforeIso)
    : Number.NaN;
  const hasLegacy = !Number.isNaN(legacyBeforeMs);

  const bySession = new Map<string, Array<{ startMs: number; endMs: number }>>();
  for (const iv of options.excludeClaimedIntervals ?? []) {
    const sid = iv.sessionId.trim();
    const startMs = Date.parse(iv.sinceIso);
    const endMs = Date.parse(iv.untilIso);
    if (!sid || Number.isNaN(startMs) || Number.isNaN(endMs) || startMs > endMs) continue;
    let list = bySession.get(sid);
    if (!list) {
      list = [];
      bySession.set(sid, list);
    }
    list.push({ startMs, endMs });
  }

  if (!hasLegacy && bySession.size === 0) {
    return () => false;
  }

  return (turn: UsageTurn): boolean => {
    const turnMs = Date.parse(turn.timestampIso);
    if (hasLegacy) {
      if (Number.isNaN(turnMs) || turnMs <= legacyBeforeMs) return true;
    }
    const intervals = bySession.get(turn.sessionId);
    if (intervals && !Number.isNaN(turnMs)) {
      for (const iv of intervals) {
        if (turnMs >= iv.startMs && turnMs <= iv.endMs) return true;
      }
    }
    return false;
  };
}
