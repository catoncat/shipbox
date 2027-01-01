import type { GlobalShipboxConfig } from '../config';
import type { ClaimedSessionInterval, UsageTurn } from '../types';
import { BoundaryValidationError, parseAppId } from '../boundary-error';
import type { AdapterScanResult } from './adapters/types';
import { selectAdapterSessions, type SessionFilterOptions } from './select';

export interface ProjectWindow extends ClaimedSessionInterval {
  readonly project: string;
}

export function parseProjectWindows(raw: unknown): ProjectWindow[] {
  const invalid = () => new BoundaryValidationError('invalid_global_config', 'Invalid or overlapping projectWindows');
  if (!Array.isArray(raw)) throw invalid();
  const result: ProjectWindow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') throw invalid();
    const { sessionId, sinceIso, untilIso, project } = item;
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw invalid();
    const times = [sinceIso, untilIso].map(value => {
      if (typeof value !== 'string' || !/(Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) throw invalid();
      return new Date(value).toISOString();
    });
    const start = times[0]!;
    const end = times[1]!;
    if (start > end || result.some(w => w.sessionId === sessionId && w.sinceIso <= end && w.untilIso >= start)) throw invalid();
    result.push({ project: parseAppId(project), sessionId, sinceIso: start, untilIso: end });
  }
  return result;
}

// A Codex session can move between repositories. Match the turn's actual cwd,
// keeping explicit session queries independent of project allocation.
export function selectProjectTurns(scan: AdapterScanResult, filter: SessionFilterOptions,
  config: GlobalShipboxConfig, project?: string, executions: readonly ProjectWindow[] = []) {
  const windows = new Map<string, ProjectWindow[]>();
  if (project) for (const window of [...executions, ...(config.projectWindows ?? [])]) {
    const list = windows.get(window.sessionId) ?? [];
    list.push(window);
    windows.set(window.sessionId, list);
  }
  const base = selectAdapterSessions(scan.sessions, scan.childrenMap, filter);
  const forced = new Set([...windows].filter(([, rows]) => rows.some(w => w.project === project)).map(([id]) => id));
  const roots = [...base.roots];
  const moved = new Map(scan.sessions.filter(s => scan.agent === 'codex' && s.workspacePaths.length > 1).map(s => [s.sessionId, s]));
  const byPath = new Map<string, boolean>();
  for (const s of scan.sessions) {
    if (!base.selectedIds.has(s.sessionId) && (forced.has(s.sessionId) || moved.has(s.sessionId))) roots.push(s);
  }
  function includes(turn: UsageTurn): boolean {
    const assigned = windows.get(turn.sessionId)?.filter(w => w.sinceIso <= turn.timestampIso && turn.timestampIso <= w.untilIso);
    if (assigned?.length) {
      if (assigned.some(w => w.project !== assigned[0]!.project)) {
        throw new BoundaryValidationError('ambiguous_cost_owner', `Conflicting project assignments for ${turn.sessionId} at ${turn.timestampIso}`);
      }
      return assigned[0]!.project === project;
    }
    const meta = moved.get(turn.sessionId);
    if (!meta || filter.sessionIds?.length || base.explicitExpanded?.has(turn.sessionId)) return base.selectedIds.has(turn.sessionId);
    const key = JSON.stringify([turn.sessionId, turn.workspacePaths]);
    if (!filter.matchWorkspaces?.length && !filter.matchTitles?.length && filter.includeSessions?.length) return false;
    if (!byPath.has(key)) {
      const one = { ...meta, workspacePaths: turn.workspacePaths, title: filter.matchWorkspaces?.length ? '' : meta.title };
      byPath.set(key, selectAdapterSessions([one], {}, { ...filter, includeSessions: [] }).selectedIds.has(turn.sessionId));
    }
    return byPath.get(key)!;
  }
  return { roots, includes };
}
