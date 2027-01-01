import { projectExecutions } from './release-cost-note';
import path from 'node:path';
import {
  aggregateCosts,
  type AgentSource,
  type AggregateCostsOptions,
  type ClaimedSessionInterval,
  type CostReport,
  extractClaimedLedger,
  findLatestWatermark,
  type GlobalShipboxConfig,
  readReleaseNotes,
  type ReleaseWatermark,
  resolveProjectBinding,
  scanAgy,
  scanClaude,
  scanCodex,
  scanPi,
  type SessionMeta,
} from '@shipbox/core';
import { fmtCny, fmtTokens, getGitRoot } from './shared';

export interface ProjectCostQuery {
  readonly cwd: string;
  readonly claimOwner?: AggregateCostsOptions['claimOwner'];
  readonly project?: string;
  readonly matchWorkspaces?: readonly string[];
  readonly matchTitles?: readonly string[];
  readonly sinceDay?: string;
  readonly untilDay?: string;
  readonly sinceLast?: boolean;
  readonly agents?: readonly AgentSource[];
  readonly rate?: number;
  readonly globalCfg: GlobalShipboxConfig;
  readonly releaseNotesDir?: string;
  readonly excludeClaimedIntervals?: readonly ClaimedSessionInterval[];
  readonly excludeLegacyBeforeIso?: string;
}

export interface ProjectCostComputation {
  readonly project: string;
  readonly matchWorkspaces: readonly string[];
  readonly matchTitles: readonly string[];
  readonly watermark: ReleaseWatermark | null;
  readonly sinceIso?: string;
  readonly report: CostReport;
}

function dedupeStrings(items: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const trimmed = item.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export async function computeProjectCostReport(query: ProjectCostQuery): Promise<ProjectCostComputation> {
  const cwd = path.resolve(query.cwd);
  const binding = resolveProjectBinding(cwd, query.globalCfg);
  const explicitName = query.project?.trim() || undefined;
  const matchedBinding = !explicitName || binding?.appId === explicitName ? binding : null;
  const preset = explicitName
    ? (query.globalCfg.projects[explicitName] ?? matchedBinding?.projectPreset ?? null)
    : (matchedBinding?.projectPreset ?? (binding ? query.globalCfg.projects[binding.appId] : null) ?? null);
  const repoCost = matchedBinding?.repoConfig?.cost;
  const repoRoot = matchedBinding?.repoRoot ?? getGitRoot(cwd) ?? cwd;

  let matchWorkspaces = query.matchWorkspaces && query.matchWorkspaces.length > 0
    ? dedupeStrings(query.matchWorkspaces)
    : dedupeStrings([...(repoCost?.matchWorkspaces ?? []), ...(preset?.matchWorkspaces ?? [])]);
  const matchTitles = query.matchTitles && query.matchTitles.length > 0
    ? dedupeStrings(query.matchTitles)
    : dedupeStrings([...(repoCost?.matchTitles ?? []), ...(preset?.matchTitles ?? [])]);
  const excludeWorkspaces = dedupeStrings([
    ...(repoCost?.excludeWorkspaces ?? []),
    ...(preset?.excludeWorkspaces ?? []),
  ]);
  const includeSessions = dedupeStrings([
    ...(repoCost?.includeSessions ?? []),
    ...(preset?.includeSessions ?? []),
  ]);

  if (matchWorkspaces.length === 0 && matchTitles.length === 0 && includeSessions.length === 0) {
    matchWorkspaces = [explicitName || path.basename(repoRoot)];
  }

  let watermark: ReleaseWatermark | null = null;
  let sinceIso: string | undefined;
  let excludeClaimedIntervals = query.excludeClaimedIntervals;
  let excludeLegacyBeforeIso = query.excludeLegacyBeforeIso;
  if (query.sinceLast) {
    const relNotesDir = query.releaseNotesDir
      ?? path.resolve(repoRoot, matchedBinding?.repoConfig?.releaseNotes?.dir || 'release-notes');
    const [manifest, latestWatermark] = await Promise.all([
      readReleaseNotes(relNotesDir),
      findLatestWatermark(relNotesDir, { repoRoot }),
    ]);
    watermark = latestWatermark;
    const ledger = extractClaimedLedger(manifest.notes);
    if (!excludeClaimedIntervals && ledger.claimedIntervals.length > 0) {
      excludeClaimedIntervals = ledger.claimedIntervals;
    }
    const hasAnyExplicitClaims = manifest.notes.some(n => n.costDetail?.claimedSessions !== undefined);
    const watermarkNoteId = watermark?.noteId;
    const watermarkNote = watermarkNoteId
      ? manifest.notes.find(n => n.id === watermarkNoteId)
      : manifest.notes[0];
    const watermarkHasExplicitClaims = watermarkNote?.costDetail?.claimedSessions !== undefined;
    if (!excludeLegacyBeforeIso) {
      excludeLegacyBeforeIso =
        ledger.legacyWatermarkIso
        ?? (!hasAnyExplicitClaims && !watermarkHasExplicitClaims
          ? watermark?.watermarkIso ?? undefined
          : undefined);
    }
    sinceIso = excludeLegacyBeforeIso ?? watermark?.watermarkIso ?? undefined;
  }

  const historicalBaselineCny = repoCost?.historicalBaselineCny ?? preset?.historicalBaselineCny ?? 0;
  const historicalBaselineNote = repoCost?.historicalBaselineNote ?? preset?.historicalBaselineNote ?? '';
  const appId = explicitName || matchedBinding?.appId;
  const scoped = appId && !query.matchWorkspaces?.length && !query.matchTitles?.length;
  const report = await aggregateCosts({
    config: query.globalCfg,
    project: scoped ? appId : undefined,
    executions: scoped ? projectExecutions() : [],
    claimOwner: query.claimOwner,
    usdToCny: query.rate,
    agents: query.agents,
    matchWorkspaces,
    matchTitles,
    excludeWorkspaces,
    includeSessions,
    excludeClaimedIntervals,
    excludeLegacyBeforeIso,
    sinceDay: query.sinceDay,
    untilDay: query.untilDay,
    historicalBaselineCny,
    historicalBaselineNote,
  });

  const project = explicitName || matchedBinding?.appId || matchWorkspaces[0] || path.basename(cwd);
  return { project, matchWorkspaces, matchTitles, watermark, sinceIso, report };
}

export async function findMostRecentRootSession(
  targetCwd: string,
  agents: readonly AgentSource[],
): Promise<SessionMeta | null> {
  const normalizedTarget = path.resolve(targetCwd).replace(/\/+$/, '').toLowerCase();
  const baseNeedle = path.basename(normalizedTarget);

  const tasks = agents.map(agent => {
    if (agent === 'agy') return scanAgy({ selectSessions: () => new Set<string>() });
    if (agent === 'claude') return scanClaude();
    if (agent === 'codex') return scanCodex();
    if (agent === 'pi') return scanPi();
    return Promise.resolve({ agent, sessions: [], turns: [], childrenMap: {}, warnings: [] });
  });
  const results = await Promise.all(tasks);
  const roots = results.flatMap(r => r.sessions).filter(s => !s.parentSessionId);

  let candidates = roots.filter(s =>
    s.workspacePaths.some(p => p.replace(/\/+$/, '').toLowerCase() === normalizedTarget),
  );
  if (candidates.length === 0 && baseNeedle) {
    candidates = roots.filter(s =>
      s.workspacePaths.some(p => p.toLowerCase().includes(baseNeedle)),
    );
  }
  candidates.sort((a, b) => b.lastModifiedIso.localeCompare(a.lastModifiedIso));
  return candidates[0] ?? null;
}

export function buildJsonReportPayload(
  mode: 'project' | 'conversation',
  report: CostReport,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  return {
    mode,
    ...extra,
    currency: report.currency,
    usdToCny: report.usdToCny,
    usd_to_cny: report.usdToCny,
    total: report.total,
    historicalBaselineCny: report.historicalBaselineCny,
    historical_baseline_cny: report.historicalBaselineCny,
    historicalBaselineNote: report.historicalBaselineNote,
    historical_baseline_note: report.historicalBaselineNote,
    grandTotalCny: report.grandTotalCny,
    grand_total_cny: report.grandTotalCny,
    releaseNoteCost: report.releaseNoteCost,
    release_note_cost: report.releaseNoteCost,
    byAgent: report.byAgent,
    byModel: report.byModel,
    byDay: report.byDay,
    sessions: report.sessions,
    unmatchedModels: report.unmatchedModels,
    unmatched_models: report.unmatchedModels,
    warnings: report.warnings,
  };
}

export function printHumanReport(
  heading: string,
  report: CostReport,
  options: {
    readonly extraLines?: readonly string[];
    readonly showDays?: boolean;
    readonly showSessions?: boolean;
    readonly limit?: number;
  } = {},
): void {
  const fmtMoney = (bucket: { readonly usd: number; readonly cny: number }): string =>
    report.currency === 'USD' ? `$${bucket.usd.toFixed(4)}` : fmtCny(bucket.cny);
  const costHeadline = report.currency === 'USD'
    ? `  Cost    : $${report.total.usd.toFixed(4)}  (${fmtCny(report.total.cny)} @ ${report.usdToCny})`
    : `  开发成本: ${fmtCny(report.total.cny)}  ($${report.total.usd.toFixed(4)} × ${report.usdToCny})`;
  const lines: string[] = [
    heading,
    costHeadline,
    `  Tokens  : in=${fmtTokens(report.total.inputTokens)}  cache=${fmtTokens(report.total.cacheReadTokens)}`
      + (report.total.cacheWriteTokens > 0 ? `  write=${fmtTokens(report.total.cacheWriteTokens)}` : '')
      + `  out=${fmtTokens(report.total.outputTokens)}  turns=${report.total.turns}`,
  ];

  for (const line of options.extraLines ?? []) {
    lines.push(`  ${line}`);
  }

  const agentEntries = Object.entries(report.byAgent);
  if (agentEntries.length > 0) {
    lines.push(report.currency === 'USD' ? '  By Agent:' : '  按 Agent:');
    for (const [agent, bucket] of agentEntries) {
      if (!bucket) continue;
      lines.push(
        `    ${agent.padEnd(8)} ${fmtMoney(bucket).padStart(10)}  `
        + `turns=${String(bucket.turns).padEnd(4)} in=${fmtTokens(bucket.inputTokens).padStart(7)} `
        + `cache=${fmtTokens(bucket.cacheReadTokens).padStart(7)} out=${fmtTokens(bucket.outputTokens).padStart(7)}`,
      );
    }
  }

  const modelEntries = Object.entries(report.byModel);
  if (modelEntries.length > 0) {
    lines.push(report.currency === 'USD' ? '  By Model:' : '  模型明细:');
    for (const [model, bucket] of modelEntries) {
      lines.push(
        `    ${model.padEnd(32)} ${fmtMoney(bucket).padStart(10)}  `
        + `in=${fmtTokens(bucket.inputTokens).padStart(7)} cache=${fmtTokens(bucket.cacheReadTokens).padStart(7)} `
        + `out=${fmtTokens(bucket.outputTokens).padStart(7)} (${bucket.turns}t)`,
      );
    }
  }

  if (options.showDays) {
    const dayEntries = Object.entries(report.byDay);
    if (dayEntries.length > 0) {
      lines.push(report.currency === 'USD' ? '  By Day:' : '  按日统计 (Asia/Shanghai):');
      for (const [day, bucket] of dayEntries) {
        lines.push(
          `    ${day}  ${fmtMoney(bucket).padStart(10)}  `
          + `turns=${String(bucket.turns).padEnd(4)} in=${fmtTokens(bucket.inputTokens).padStart(7)} `
          + `cache=${fmtTokens(bucket.cacheReadTokens).padStart(7)} out=${fmtTokens(bucket.outputTokens).padStart(7)}`,
        );
      }
    }
  }

  if (options.showSessions && report.sessions.length > 0) {
    const cap = options.limit ?? 40;
    lines.push(
      report.currency === 'USD'
        ? `  Sessions (${report.sessions.length} total, showing ${Math.min(cap, report.sessions.length)}):`
        : `  会话清单（共 ${report.sessions.length} 个，显示前 ${Math.min(cap, report.sessions.length)} 个）:`,
    );
    for (const row of report.sessions.slice(0, cap)) {
      const wsTag = row.workspacePaths[0] ? path.basename(row.workspacePaths[0]) : '-';
      lines.push(
        `    ${(row.lastDay || '----------')}  ${row.agent.padEnd(6)} ${row.sessionId.slice(0, 8)}  `
        + `${fmtMoney(row).padStart(9)}  sub=${String(row.childCount).padEnd(2)}  [${wsTag}] ${row.title.slice(0, 44)}`,
      );
    }
  }

  if (report.unmatchedModels.length > 0) {
    lines.push(`  [!] 未命中精确价目表（使用兜底价）: ${report.unmatchedModels.join(', ')}`);
  }

  process.stdout.write(`${lines.join('\n')}\n`);
}

export function printPricingTable(configPath: string, cfg: GlobalShipboxConfig, effectiveRate: number): void {
  const lines: string[] = [
    `配置文件: ${configPath}`,
    `当前汇率: 1 USD = ${effectiveRate} CNY  (更新日期: ${cfg.updatedAt})`,
    '官方 API 价目表 (USD / 1M tokens):',
  ];
  for (const rule of cfg.models) {
    if (rule.schedules && rule.schedules.length > 0) {
      for (const schedule of rule.schedules) {
        const writePart = schedule.cacheWriteUsdPer1m !== undefined ? `  write=$${schedule.cacheWriteUsdPer1m}` : '';
        const longPart = schedule.longContextThreshold
          ? `  [>${Math.round(schedule.longContextThreshold / 1000)}K: in=$${schedule.longContextInputUsdPer1m ?? schedule.inputUsdPer1m} cache=$${schedule.longContextCacheReadUsdPer1m ?? schedule.cacheReadUsdPer1m} out=$${schedule.longContextOutputUsdPer1m ?? schedule.outputUsdPer1m}]`
          : '';
        lines.push(
          `  ${rule.match.padEnd(24)} [${schedule.effectiveFrom}+]  `
          + `in=$${String(schedule.inputUsdPer1m).padEnd(5)}  cache=$${String(schedule.cacheReadUsdPer1m).padEnd(6)}`
          + `${writePart}  out=$${schedule.outputUsdPer1m}${longPart}`,
        );
      }
    } else {
      const writePart = rule.cacheWriteUsdPer1m !== undefined ? `  write=$${rule.cacheWriteUsdPer1m}` : '';
      const longPart = rule.longContextThreshold
        ? `  [>${Math.round(rule.longContextThreshold / 1000)}K: in=$${rule.longContextInputUsdPer1m ?? rule.inputUsdPer1m ?? 0} cache=$${rule.longContextCacheReadUsdPer1m ?? rule.cacheReadUsdPer1m ?? 0} out=$${rule.longContextOutputUsdPer1m ?? rule.outputUsdPer1m ?? 0}]`
        : '';
      lines.push(
        `  ${rule.match.padEnd(24)} [standard   ]  `
        + `in=$${String(rule.inputUsdPer1m ?? 0).padEnd(5)}  cache=$${String(rule.cacheReadUsdPer1m ?? 0).padEnd(6)}`
        + `${writePart}  out=$${rule.outputUsdPer1m ?? 0}${longPart}`,
      );
    }
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}
