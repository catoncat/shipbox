import { selectProjectTurns, type ProjectWindow } from './project';
import { type CurrencyCode, type GlobalShipboxConfig, loadGlobalConfig } from '../config';
import type {
  AgentSource,
  ClaimedSessionInterval,
  CostOwner,
  ReleaseNoteCostDetail,
  ReleaseNoteModelCost,
  UsageTurn,
} from '../types';
import { type AgyAdapterOptions, scanAgy } from './adapters/agy';
import { type AmpAdapterOptions, isAmpThreadId, scanAmp } from './adapters/amp';
import { type ClaudeAdapterOptions, scanClaude } from './adapters/claude';
import { type CodexAdapterOptions, scanCodex } from './adapters/codex';
import { type PiAdapterOptions, scanPi } from './adapters/pi';
import { type AdapterScanResult, normalizeIsoUtc } from './adapters/types';
import { computeTurnUsd, DEFAULT_FALLBACK_MODEL, resolvePrice } from './pricing';
import {
  buildClaimExclusionMatcher,
  expandDescendants,
  matchesTimeWindow,
  selectAdapterSessions,
  type SessionFilterOptions,
} from './select';

export * from './pricing';
export * from './adapters/types';
export { expandDescendants, type SessionFilterOptions } from './select';
export { type AgyAdapterOptions, type AgyScanOptions, discoverAgyDirs, scanAgy } from './adapters/agy';
export { type AmpAdapterOptions, isAmpThreadId, readAmpCredits, scanAmp } from './adapters/amp';
export { type ClaudeAdapterOptions, scanClaude } from './adapters/claude';
export { type CodexAdapterOptions, scanCodex } from './adapters/codex';
export { type PiAdapterOptions, scanPi } from './adapters/pi';

export interface TokenBucket {
  readonly turns: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly usd: number;
  readonly cny: number;
}

export interface SessionCostRow extends TokenBucket {
  readonly agent: AgentSource;
  readonly sessionId: string;
  readonly title: string;
  readonly workspacePaths: readonly string[];
  readonly firstDay: string;
  readonly lastDay: string;
  readonly childCount: number;
  readonly slot?: string;
}

export interface CostReport {
  readonly currency: CurrencyCode;
  readonly usdToCny: number;
  readonly total: TokenBucket;
  readonly byAgent: Readonly<Partial<Record<AgentSource, TokenBucket>>>;
  readonly byModel: Readonly<Record<string, TokenBucket>>;
  readonly byDay: Readonly<Record<string, TokenBucket>>;
  readonly sessions: readonly SessionCostRow[];
  readonly unmatchedModels: readonly string[];
  readonly historicalBaselineCny: number;
  readonly historicalBaselineNote: string;
  readonly grandTotalCny: number;
  readonly releaseNoteCost: {
    readonly costCny: number;
    readonly costDetail: ReleaseNoteCostDetail;
  };
  readonly warnings: readonly string[];
}

export interface AggregateCostsOptions extends SessionFilterOptions {
  readonly project?: string;
  readonly executions?: readonly ProjectWindow[];
  readonly claimOwner?: (sessionId: string, ms: number, parents: ReadonlyMap<string, string>) => CostOwner;
  readonly agents?: readonly AgentSource[];
  readonly config?: GlobalShipboxConfig;
  readonly usdToCny?: number;
  readonly historicalBaselineCny?: number;
  readonly historicalBaselineNote?: string;
  readonly adapters?: {
    readonly agy?: AgyAdapterOptions;
    readonly claude?: ClaudeAdapterOptions;
    readonly codex?: CodexAdapterOptions;
    readonly amp?: AmpAdapterOptions;
    readonly pi?: PiAdapterOptions;
  };
}

interface MutableBucket {
  turns: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  usd: number;
}

const DEFAULT_AGENTS: readonly AgentSource[] = ['agy', 'claude', 'codex', 'amp', 'pi'];
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
const MODEL_ID_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/i;
const MISSING_MODEL_RE = /^(?:unknown(?:[._-]model)?|none|null|undefined)$/i;
const CREDENTIAL_LIKE_MODEL_RE = /^(?:sk[-_]|rk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|hf_|AIza|AKIA|ASIA|eyJ|ya29\.)|[a-z0-9]{25}/i;

function estimatedModelLabel(raw: string): string {
  const model = raw.trim();
  if (model.length <= 80 && MODEL_ID_RE.test(model) && !MISSING_MODEL_RE.test(model) && !CREDENTIAL_LIKE_MODEL_RE.test(model)) {
    return `${model} (Estimated)`;
  }
  return 'Unspecified model (Estimated)';
}

function createBucket(): MutableBucket {
  return { turns: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, usd: 0 };
}

function addTurnToBucket(bucket: MutableBucket, turn: UsageTurn, usd: number): void {
  bucket.turns += 1;
  bucket.inputTokens += turn.inputTokens;
  bucket.cacheReadTokens += turn.cacheReadTokens;
  bucket.cacheWriteTokens += turn.cacheWriteTokens;
  bucket.outputTokens += turn.outputTokens;
  bucket.usd += usd;
}

function getOrCreateBucket<K>(map: Map<K, MutableBucket>, key: K): MutableBucket {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = createBucket();
    map.set(key, bucket);
  }
  return bucket;
}

function finalizeBucket(bucket: MutableBucket, rate: number): TokenBucket {
  return {
    turns: bucket.turns,
    inputTokens: bucket.inputTokens,
    cacheReadTokens: bucket.cacheReadTokens,
    cacheWriteTokens: bucket.cacheWriteTokens,
    outputTokens: bucket.outputTokens,
    usd: round4(bucket.usd),
    cny: round2(bucket.usd * rate),
  };
}

type TurnStamp = { segment: number; iso: string; ms: number; cny: number; owner?: CostOwner };

function buildDisjointClaimedIntervals(
  sessionTurnStamps: ReadonlyMap<string, readonly TurnStamp[]>,
  excludedIntervals: readonly ClaimedSessionInterval[] | undefined,
): ClaimedSessionInterval[] {
  const excludedBySession = new Map<string, Array<{ startMs: number; endMs: number }>>();
  for (const iv of excludedIntervals ?? []) {
    const sid = iv.sessionId.trim();
    const startMs = Date.parse(iv.sinceIso);
    const endMs = Date.parse(iv.untilIso);
    if (!sid || Number.isNaN(startMs) || Number.isNaN(endMs) || startMs > endMs) continue;
    let list = excludedBySession.get(sid);
    if (!list) {
      list = [];
      excludedBySession.set(sid, list);
    }
    list.push({ startMs, endMs });
  }

  const claims: ClaimedSessionInterval[] = [];
  for (const sessionId of [...sessionTurnStamps.keys()].sort()) {
    const sortedTurns = [...sessionTurnStamps.get(sessionId)!].sort((a, b) => a.ms - b.ms);
    const excluded = excludedBySession.get(sessionId) ?? [];
    let start = 0;
    let subtotal = 0;
    for (const [i, turn] of sortedTurns.entries()) {
      subtotal += turn.cny;
      const next = sortedTurns[i + 1];
      const owner = turn.owner;
      if (next && next.segment === turn.segment && next.owner?.kind === owner?.kind && next.owner?.workOrderId === owner?.workOrderId
        && !excluded.some(ex => ex.endMs >= turn.ms && ex.startMs <= next.ms)) continue;
      claims.push({ sessionId, sinceIso: sortedTurns[start]!.iso, untilIso: turn.iso,
        ...(owner ? { attribution: { ...owner, cny: round2(subtotal), turns: i - start + 1 } } : {}),
      });
      subtotal = 0;
      start = i + 1;
    }
  }
  return claims;
}

async function scanCostSources(config: GlobalShipboxConfig, options: AggregateCostsOptions) {
  const assigned = [...(config.projectWindows ?? []), ...(options.executions ?? [])]
    .filter(w => w.project === options.project).map(w => w.sessionId);
  const agents = options.agents && options.agents.length > 0 ? options.agents : DEFAULT_AGENTS;

  const scanTasks: Array<Promise<AdapterScanResult>> = [];
  for (const agent of agents) {
    if (agent === 'agy') {
      scanTasks.push(
        scanAgy({
          extraDirs: config.agyExtraDirs,
          ...options.adapters?.agy,
          selectSessions: (sessions, childrenMap) =>
            selectAdapterSessions(sessions, childrenMap, {
              ...options, includeSessions: [...(options.includeSessions ?? []), ...assigned],
            }).selectedIds,
        }),
      );
    } else if (agent === 'claude') {
      scanTasks.push(scanClaude(options.adapters?.claude));
    } else if (agent === 'codex') {
      scanTasks.push(scanCodex(options.adapters?.codex));
    } else if (agent === 'pi') {
      scanTasks.push(scanPi(options.adapters?.pi));
    } else if (agent === 'amp') {
      // Amp threads cannot be listed locally; only explicitly named `T-...` threads are billed.
      const threadIds = [...(options.sessionIds ?? []), ...(options.includeSessions ?? [])].filter(isAmpThreadId);
      if (threadIds.length > 0) scanTasks.push(scanAmp({ threadIds, ...options.adapters?.amp }));
    }
  }

  return Promise.all(scanTasks);
}

export async function aggregateCosts(options: AggregateCostsOptions = {}): Promise<CostReport> {
  const config = options.config ?? loadGlobalConfig({ writeIfMissing: false });
  const fallbackLabel = config.fallbackModel?.label || DEFAULT_FALLBACK_MODEL.label;
  const rate = options.usdToCny && options.usdToCny > 0 ? options.usdToCny : config.usdToCny;
  const includeChildren = options.includeChildren ?? true;
  const results = await scanCostSources(config, options);
  const totalAcc = createBucket();
  const byAgentAcc = new Map<AgentSource, MutableBucket>();
  const byModelAcc = new Map<string, MutableBucket>();
  const byDayAcc = new Map<string, MutableBucket>();
  const familyUsd = new Map<string, number>();
  const unmatchedModels = new Set<string>();
  const warnings: string[] = [];
  const sessionRows: SessionCostRow[] = [];

  let minTurnMs = Number.POSITIVE_INFINITY;
  let maxTurnMs = Number.NEGATIVE_INFINITY;
  const sessionTurnStamps = new Map<string, TurnStamp[]>();
  const isExcludedByClaim = buildClaimExclusionMatcher(options);
  let claimedCny = 0;

  for (const res of results) {
    warnings.push(...res.warnings);
    const { roots, includes } = selectProjectTurns(res, options, config, options.project, options.executions);
    const parents = new Map<string, string>();
    if (options.claimOwner) {
      for (const [parent, children] of Object.entries(res.childrenMap)) {
        for (const child of children) parents.set(child, parent);
      }
    }
    const turnsBySession = new Map<string, Array<{ turn: UsageTurn; usd: number }>>();

    const segments = new Map<string, number>();
    for (const turn of res.turns) {
      if (!matchesTimeWindow(turn, options) || isExcludedByClaim(turn)) continue;
      const segment = segments.get(turn.sessionId) ?? 0;
      if (!includes(turn)) {
        if (sessionTurnStamps.has(turn.sessionId)) segments.set(turn.sessionId, segment + 1);
        continue;
      }
      const price = resolvePrice(turn.model, turn.localDay || turn.timestampIso, config);
      if (!price.matched) unmatchedModels.add(turn.model);
      const usd = computeTurnUsd(turn, price);

      addTurnToBucket(totalAcc, turn, usd);
      addTurnToBucket(getOrCreateBucket(byAgentAcc, turn.agent), turn, usd);
      addTurnToBucket(getOrCreateBucket(byModelAcc, turn.model), turn, usd);
      if (turn.localDay) addTurnToBucket(getOrCreateBucket(byDayAcc, turn.localDay), turn, usd);
      const familyLabel = !price.matched && fallbackLabel === DEFAULT_FALLBACK_MODEL.label
        ? estimatedModelLabel(turn.model)
        : price.label;
      familyUsd.set(familyLabel, (familyUsd.get(familyLabel) ?? 0) + usd);

      if (turn.timestampIso) {
        const turnMs = Date.parse(turn.timestampIso);
        if (!Number.isNaN(turnMs)) {
          if (turnMs < minTurnMs) minTurnMs = turnMs;
          if (turnMs > maxTurnMs) maxTurnMs = turnMs;
          const canonicalIso = new Date(turnMs).toISOString();
          let stamps = sessionTurnStamps.get(turn.sessionId);
          if (!stamps) {
            stamps = [];
            sessionTurnStamps.set(turn.sessionId, stamps);
          }
          // Allocate the change in the rounded bill before sorting by session, even at half-cent boundaries.
          const billedCny = round2(totalAcc.usd * rate);
          stamps.push({ segment, iso: canonicalIso, ms: turnMs, cny: billedCny - claimedCny, owner: options.claimOwner?.(turn.sessionId, turnMs, parents) });
          claimedCny = billedCny;
        }
      }

      let list = turnsBySession.get(turn.sessionId);
      if (!list) {
        list = [];
        turnsBySession.set(turn.sessionId, list);
      }
      list.push({ turn, usd });
    }

    for (const root of roots) {
      const groupIds = expandDescendants([root.sessionId], res.childrenMap, includeChildren);
      const groupAcc = createBucket();
      let firstDay = '';
      let lastDay = '';
      for (const gid of groupIds) {
        for (const { turn, usd } of turnsBySession.get(gid) ?? []) {
          addTurnToBucket(groupAcc, turn, usd);
          if (turn.localDay) {
            if (!firstDay || turn.localDay < firstDay) firstDay = turn.localDay;
            if (!lastDay || turn.localDay > lastDay) lastDay = turn.localDay;
          }
        }
      }
      if (groupAcc.turns === 0) continue;
      sessionRows.push({
        agent: root.agent,
        sessionId: root.sessionId,
        title: root.title || '(untitled)',
        workspacePaths: root.workspacePaths,
        firstDay,
        lastDay,
        childCount: Math.max(0, groupIds.length - 1),
        ...(root.slot ? { slot: root.slot } : {}),
        ...finalizeBucket(groupAcc, rate),
      });
    }
  }

  sessionRows.sort((a, b) => b.lastDay.localeCompare(a.lastDay) || b.cny - a.cny);

  const byAgent: Partial<Record<AgentSource, TokenBucket>> = {};
  for (const [agent, acc] of byAgentAcc.entries()) byAgent[agent] = finalizeBucket(acc, rate);

  const byModel: Record<string, TokenBucket> = {};
  for (const [model, acc] of [...byModelAcc.entries()].sort((a, b) => b[1].usd - a[1].usd || a[0].localeCompare(b[0]))) {
    byModel[model] = finalizeBucket(acc, rate);
  }

  const byDay: Record<string, TokenBucket> = {};
  for (const [day, acc] of [...byDayAcc.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    byDay[day] = finalizeBucket(acc, rate);
  }

  const familyModels: ReleaseNoteModelCost[] = [...familyUsd.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, usd]) => ({ name, cny: round2(usd * rate) }))
    .filter(item => item.cny > 0);

  const activeAgents = [...byAgentAcc.keys()].sort();
  const total = finalizeBucket(totalAcc, rate);
  const isTimeBounded = Boolean(
    options.sinceIso
    || options.untilIso
    || options.sinceDay
    || options.untilDay
    || options.excludeLegacyBeforeIso
    || (options.excludeClaimedIntervals && options.excludeClaimedIntervals.length > 0),
  );
  const historicalBaselineCny = isTimeBounded ? 0 : round2(Math.max(0, options.historicalBaselineCny ?? 0));
  const historicalBaselineNote = isTimeBounded ? '' : (options.historicalBaselineNote ?? '');
  const grandTotalCny = round2(total.cny + historicalBaselineCny);

  const minTurnIso = Number.isFinite(minTurnMs) ? new Date(minTurnMs).toISOString() : '';
  const maxTurnIso = Number.isFinite(maxTurnMs) ? new Date(maxTurnMs).toISOString() : '';
  const effectiveSinceIso = normalizeIsoUtc(options.sinceIso) || minTurnIso || undefined;
  const effectiveUntilIso = normalizeIsoUtc(options.untilIso) || maxTurnIso || undefined;
  const claimedSessions = buildDisjointClaimedIntervals(sessionTurnStamps, options.excludeClaimedIntervals);

  const costDetail: ReleaseNoteCostDetail = {
    usd: round2(totalAcc.usd),
    rate: round4(rate),
    turns: totalAcc.turns,
    inputTokens: totalAcc.inputTokens,
    cacheReadTokens: totalAcc.cacheReadTokens,
    ...(totalAcc.cacheWriteTokens > 0 ? { cacheWriteTokens: totalAcc.cacheWriteTokens } : {}),
    outputTokens: totalAcc.outputTokens,
    models: familyModels,
    ...(activeAgents.length > 0 ? { agents: activeAgents } : {}),
    ...(effectiveSinceIso ? { sinceIso: effectiveSinceIso } : {}),
    ...(effectiveUntilIso ? { untilIso: effectiveUntilIso } : {}),
    ...(claimedSessions.length > 0 ? { claimedSessions } : {}),
  };

  return {
    currency: config.currency,
    usdToCny: rate,
    total,
    byAgent,
    byModel,
    byDay,
    sessions: sessionRows,
    unmatchedModels: [...unmatchedModels].sort(),
    historicalBaselineCny,
    historicalBaselineNote,
    grandTotalCny,
    releaseNoteCost: { costCny: total.cny, costDetail },
    warnings,
  };
}
