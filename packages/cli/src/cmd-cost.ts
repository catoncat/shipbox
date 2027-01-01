import { buildStatement } from './cost-statement';
import { runCostLedger } from './cmd-cost-ledger';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { aggregateCosts, type GlobalShipboxConfig } from '@shipbox/core';
import { runCostRetro } from './cmd-cost-retro';
import {
  buildJsonReportPayload,
  computeProjectCostReport,
  findMostRecentRootSession,
  printHumanReport,
  printPricingTable,
} from './cost-report';
import {
  CliUsageError,
  fmtCny,
  loadCliGlobalConfig,
  parseAgentList,
  parsePositiveInt,
  parsePositiveNumber,
  resolveConfigPath,
  saveCliGlobalConfig,
  todayShanghai,
  writeJson,
} from './shared';

async function runCostStatement(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv], allowPositionals: false,
    options: { input: { type: 'string', multiple: true }, app: { type: 'string', multiple: true }, json: { type: 'boolean' } },
  });
  if (values.input?.length !== 1 || values.app?.length !== 1 || !values.json) {
    throw new CliUsageError('Usage: shipbox cost statement --input <file> --app <id> --json');
  }
  let input: unknown;
  try {
    input = await Bun.file(values.input[0]).json();
  } catch {
    throw new CliUsageError('Cannot read statement input as JSON');
  }
  writeJson(buildStatement(input, values.app[0]));
  return 0;
}

async function runCostProject(argv: readonly string[], globalRate?: number): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      match: { type: 'string', multiple: true },
      'match-title': { type: 'string', multiple: true },
      since: { type: 'string' },
      until: { type: 'string' },
      'since-last': { type: 'boolean', default: false },
      agent: { type: 'string', multiple: true },
      'by-day': { type: 'boolean', default: false },
      'by-conv': { type: 'boolean', default: false },
      limit: { type: 'string' },
      rate: { type: 'string' },
      cwd: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  if (parsed.positionals.length > 1) {
    throw new CliUsageError('Usage: shipbox cost project [<name>] [options]');
  }

  const rate = parsePositiveNumber(parsed.values.rate, '--rate') ?? globalRate;
  const limit = parsePositiveInt(parsed.values.limit, '--limit') ?? 40;
  const agents = parseAgentList(parsed.values.agent);
  const globalCfg = loadCliGlobalConfig(false);

  const computed = await computeProjectCostReport({
    cwd: parsed.values.cwd || process.cwd(),
    project: parsed.positionals[0],
    matchWorkspaces: parsed.values.match,
    matchTitles: parsed.values['match-title'],
    sinceDay: parsed.values.since,
    untilDay: parsed.values.until,
    sinceLast: parsed.values['since-last'],
    agents,
    rate,
    globalCfg,
  });

  if (parsed.values.json) {
    writeJson(
      buildJsonReportPayload('project', computed.report, {
        project: computed.project,
        matchWorkspaces: computed.matchWorkspaces,
        matchTitles: computed.matchTitles,
        since: parsed.values.since ?? null,
        until: parsed.values.until ?? null,
        sinceLast: parsed.values['since-last'],
        sinceIso: computed.sinceIso ?? null,
        watermark: computed.watermark,
      }),
    );
    return 0;
  }

  const extraLines = [
    `匹配规则: workspaces=${JSON.stringify(computed.matchWorkspaces)}`
      + (computed.matchTitles.length > 0 ? ` titles=${JSON.stringify(computed.matchTitles)}` : ''),
    `会话数  : ${computed.report.sessions.length} 个主会话`,
  ];
  if (computed.watermark) {
    extraLines.push(`增量起点: ${computed.watermark.noteId} (${computed.sinceIso ?? 'git history'})`);
  }
  if (computed.report.historicalBaselineCny > 0) {
    extraLines.push(
      `前期基数: ${fmtCny(computed.report.historicalBaselineCny)}`
      + ` (${computed.report.historicalBaselineNote || '历史预估'}) -> 总累计 ${fmtCny(computed.report.grandTotalCny)}`,
    );
  }

  printHumanReport(`项目成本 · ${computed.project}`, computed.report, {
    extraLines,
    showDays: parsed.values['by-day'],
    showSessions: parsed.values['by-conv'],
    limit,
  });
  return 0;
}

async function runCostConv(argv: readonly string[], globalRate?: number): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      'no-children': { type: 'boolean', default: false },
      since: { type: 'string' },
      until: { type: 'string' },
      agent: { type: 'string', multiple: true },
      'by-day': { type: 'boolean', default: false },
      rate: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  if (parsed.positionals.length === 0) {
    throw new CliUsageError('Usage: shipbox cost conv <id1> [id2...] [options]');
  }

  const rate = parsePositiveNumber(parsed.values.rate, '--rate') ?? globalRate;
  const agents = parseAgentList(parsed.values.agent);
  const globalCfg = loadCliGlobalConfig(false);

  const report = await aggregateCosts({
    config: globalCfg,
    usdToCny: rate,
    agents,
    sessionIds: parsed.positionals,
    includeChildren: !parsed.values['no-children'],
    sinceDay: parsed.values.since,
    untilDay: parsed.values.until,
  });

  if (parsed.values.json) {
    writeJson(
      buildJsonReportPayload('conversation', report, {
        seedIds: parsed.positionals,
        seed_ids: parsed.positionals,
        includeChildren: !parsed.values['no-children'],
        since: parsed.values.since ?? null,
        until: parsed.values.until ?? null,
      }),
    );
    return 0;
  }

  const titles = report.sessions.map(s => s.title).filter(Boolean).slice(0, 3).join(' / ') || parsed.positionals[0]!;
  const totalChildren = report.sessions.reduce((sum, s) => sum + s.childCount, 0);
  printHumanReport(`对话成本 · ${titles}`, report, {
    extraLines: [`范围    : ${report.sessions.length} 个主对话 + ${totalChildren} 个子代理/蜂群`],
    showDays: parsed.values['by-day'],
  });
  return 0;
}

async function runCostCurrent(argv: readonly string[], globalRate?: number): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      cwd: { type: 'string' },
      'no-children': { type: 'boolean', default: false },
      agent: { type: 'string', multiple: true },
      'by-day': { type: 'boolean', default: false },
      rate: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const rate = parsePositiveNumber(parsed.values.rate, '--rate') ?? globalRate;
  const agents = parseAgentList(parsed.values.agent) ?? (['agy', 'claude', 'codex', 'amp', 'pi'] as const);
  const targetCwd = path.resolve(parsed.values.cwd || process.cwd());
  const picked = await findMostRecentRootSession(targetCwd, agents);
  if (!picked) {
    throw new CliUsageError(`No root agent sessions found for directory: ${targetCwd}`);
  }

  const globalCfg = loadCliGlobalConfig(false);
  const report = await aggregateCosts({
    config: globalCfg,
    usdToCny: rate,
    agents: [picked.agent],
    sessionIds: [picked.sessionId],
    includeChildren: !parsed.values['no-children'],
  });

  if (parsed.values.json) {
    writeJson(
      buildJsonReportPayload('conversation', report, {
        seedIds: [picked.sessionId],
        seed_ids: [picked.sessionId],
        selectedAgent: picked.agent,
        cwd: targetCwd,
        includeChildren: !parsed.values['no-children'],
      }),
    );
    return 0;
  }

  const title = picked.title || picked.sessionId.slice(0, 8);
  const childCount = report.sessions.reduce((sum, s) => sum + s.childCount, 0);
  printHumanReport(`当前对话成本 · ${title} (${picked.agent})`, report, {
    extraLines: [`会话 ID : ${picked.sessionId}（含 ${childCount} 个子代理）`],
    showDays: parsed.values['by-day'],
  });
  return 0;
}

function runCostPricing(argv: readonly string[], globalRate?: number): number {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      path: { type: 'boolean', default: false },
      'set-rate': { type: 'string' },
      rate: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const configPath = resolveConfigPath();
  if (parsed.values.path) {
    process.stdout.write(`${configPath}\n`);
    return 0;
  }

  const cfg = loadCliGlobalConfig(true);
  if (parsed.values['set-rate'] !== undefined) {
    const newRate = parsePositiveNumber(parsed.values['set-rate'], '--set-rate')!;
    const rounded = Math.round(newRate * 10_000) / 10_000;
    const updated: GlobalShipboxConfig = { ...cfg, usdToCny: rounded, updatedAt: todayShanghai() };
    saveCliGlobalConfig(updated);
    if (parsed.values.json) {
      writeJson({ configPath, usdToCny: rounded, usd_to_cny: rounded, updatedAt: updated.updatedAt });
    } else {
      process.stdout.write(`Updated usdToCny = ${rounded} in ${configPath}\n`);
    }
    return 0;
  }

  const effectiveRate = parsePositiveNumber(parsed.values.rate, '--rate') ?? globalRate ?? cfg.usdToCny;
  if (parsed.values.json) {
    writeJson({
      configPath,
      version: cfg.version,
      currency: cfg.currency,
      usdToCny: effectiveRate,
      usd_to_cny: effectiveRate,
      updatedAt: cfg.updatedAt,
      updated_at: cfg.updatedAt,
      rateSource: cfg.rateSource,
      rate_source: cfg.rateSource,
      models: cfg.models,
      fallbackModel: cfg.fallbackModel,
      projects: cfg.projects,
    });
    return 0;
  }

  printPricingTable(configPath, cfg, effectiveRate);
  return 0;
}

export function printCostHelp(): void {
  process.stdout.write(
    [
      'Usage: shipbox cost <subcommand> [options]   (or: dev-cost <subcommand> [options])',
      '',
      'Subcommands:',
      '  project [<name>]   Aggregate multi-agent project cost (supports --since-last, --match, --by-day, --by-conv)',
      '  conv <id1> [...]   Aggregate cost for one or more session IDs (includes children unless --no-children)',
      '  current            Aggregate cost for the most recent root session in --cwd',
      '  statement          Export one app statement (--input <file> --app <id> --json)',
      '  ledger             Cumulative daemon charges by app, independent of releases (--json)',
      '  retro              Fast structured daemon cost snapshot & dogfood clues (--since 24h, --app, --json, --prompt)',
      '  pricing            Show or update USD->CNY rate and model price table (--path, --set-rate <cny>)',
      '',
    ].join('\n'),
  );
}

export async function runCostCommand(argv: readonly string[]): Promise<number> {
  const rest = [...argv];
  let leadingRate: number | undefined;

  while (rest.length > 0 && rest[0]!.startsWith('-')) {
    const token = rest[0]!;
    if (token === '-h' || token === '--help') {
      printCostHelp();
      return 0;
    }
    if (token === '--rate') {
      rest.shift();
      leadingRate = parsePositiveNumber(rest.shift(), '--rate');
      continue;
    }
    if (token.startsWith('--rate=')) {
      rest.shift();
      leadingRate = parsePositiveNumber(token.slice('--rate='.length), '--rate');
      continue;
    }
    break;
  }

  const sub = rest.shift();
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    printCostHelp();
    return 0;
  }

  if (sub === 'project') return runCostProject(rest, leadingRate);
  if (sub === 'conv') return runCostConv(rest, leadingRate);
  if (sub === 'current') return runCostCurrent(rest, leadingRate);
  if (sub === 'statement') {
    if (leadingRate !== undefined) throw new CliUsageError('Statement uses saved amounts. Remove --rate.');
    return runCostStatement(rest);
  }
  if (sub === 'ledger') return runCostLedger(rest);
  if (sub === 'retro') return runCostRetro(rest);
  if (sub === 'pricing') return runCostPricing(rest, leadingRate);
  throw new CliUsageError(`Unknown cost subcommand '${sub}'. Run 'shipbox cost --help'.`);
}
