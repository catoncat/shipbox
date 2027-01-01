import { parseProjectWindows, type ProjectWindow } from './cost/project';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_FALLBACK_MODEL,
  DEFAULT_MODEL_RULES,
  DEFAULT_PRICING_UPDATED_AT,
  DEFAULT_RATE_SOURCE,
  DEFAULT_USD_TO_CNY,
  type FallbackModelPrice,
} from './cost/pricing';
import type { ModelPriceRule, ModelPriceSchedule, RepoShipboxConfig } from './types';
import { BoundaryValidationError, parseAppId } from './validation';

export interface InboxConfig {
  readonly url: string;
  readonly adminToken: string;
  /** The daemon on this computer runs this inbox itself, at `url`. */
  readonly local?: boolean;
}

/** The bot that tells the owner what waits for them. */
export interface TelegramConfig {
  readonly botToken: string;
  readonly bot: string;
  readonly language: 'zh' | 'en';
  /** Set once the owner has started the bot. */
  readonly chatId?: number;
  readonly chat?: string;
}

export interface ProjectPreset {
  readonly appId?: string;
  readonly repoPath?: string;
  readonly inboxUrl?: string;
  readonly matchWorkspaces: readonly string[];
  readonly matchTitles: readonly string[];
  readonly excludeWorkspaces: readonly string[];
  readonly includeSessions?: readonly string[];
  readonly historicalBaselineCny: number;
  readonly historicalBaselineNote: string;
}

export type CurrencyCode = 'USD' | 'CNY';

export interface GlobalShipboxConfig {
  readonly version: number;
  readonly currency: CurrencyCode;
  readonly usdToCny: number;
  readonly updatedAt: string;
  readonly rateSource: string;
  readonly models: readonly ModelPriceRule[];
  readonly fallbackModel: FallbackModelPrice;
  readonly agyExtraDirs?: readonly string[];
  readonly inbox?: InboxConfig;
  readonly telegram?: TelegramConfig;
  readonly projectWindows?: readonly ProjectWindow[];
  readonly projects: Readonly<Record<string, ProjectPreset>>;
}

export interface RepoConfigMatch {
  readonly repoRoot: string;
  readonly configPath: string;
  readonly config: RepoShipboxConfig;
}

export interface ProjectBinding {
  readonly appId: string;
  readonly repoRoot: string;
  readonly repoConfig: RepoShipboxConfig | null;
  readonly inboxUrl?: string;
  readonly projectPreset: ProjectPreset | null;
}

export interface LoadGlobalConfigOptions {
  readonly configPath?: string;
  readonly agyCostPath?: string;
  readonly writeIfMissing?: boolean;
}

export const DEFAULT_SHIPBOX_CONFIG_PATH = path.join(os.homedir(), '.config', 'shipbox', 'config.json');
export const DEFAULT_AGY_COST_CONFIG_PATH = path.join(os.homedir(), '.config', 'agy-cost', 'pricing.json');

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const readNum = (v: unknown, fallback?: number): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fallback;
const readStr = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v.trim() : fallback);
const readStringArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map(x => x.trim()) : [];

function cloneDefaultRule(rule: ModelPriceRule): ModelPriceRule {
  return rule.schedules ? { ...rule, schedules: rule.schedules.map(s => ({ ...s })) } : { ...rule };
}

function parseLongContextFields(raw: Record<string, unknown>) {
  const longContextThreshold = readNum(raw.longContextThreshold ?? raw.long_context_threshold);
  const longContextInputUsdPer1m = readNum(raw.longContextInputUsdPer1m ?? raw.long_context_input_usd_per_1m);
  const longContextCacheReadUsdPer1m = readNum(raw.longContextCacheReadUsdPer1m ?? raw.long_context_cache_read_usd_per_1m);
  const longContextCacheWriteUsdPer1m = readNum(raw.longContextCacheWriteUsdPer1m ?? raw.long_context_cache_write_usd_per_1m);
  const longContextOutputUsdPer1m = readNum(raw.longContextOutputUsdPer1m ?? raw.long_context_output_usd_per_1m);
  return {
    ...(longContextThreshold && longContextThreshold > 0 ? { longContextThreshold } : {}),
    ...(longContextInputUsdPer1m !== undefined ? { longContextInputUsdPer1m } : {}),
    ...(longContextCacheReadUsdPer1m !== undefined ? { longContextCacheReadUsdPer1m } : {}),
    ...(longContextCacheWriteUsdPer1m !== undefined ? { longContextCacheWriteUsdPer1m } : {}),
    ...(longContextOutputUsdPer1m !== undefined ? { longContextOutputUsdPer1m } : {}),
  };
}

function parseSchedule(raw: unknown): ModelPriceSchedule | null {
  if (!isRecord(raw)) return null;
  const effectiveFrom = readStr(raw.effectiveFrom ?? raw.effective_from);
  const inputUsdPer1m = readNum(raw.inputUsdPer1m ?? raw.input_usd_per_1m);
  const cacheReadUsdPer1m = readNum(raw.cacheReadUsdPer1m ?? raw.cache_read_usd_per_1m);
  const cacheWriteUsdPer1m = readNum(raw.cacheWriteUsdPer1m ?? raw.cache_write_usd_per_1m);
  const outputUsdPer1m = readNum(raw.outputUsdPer1m ?? raw.output_usd_per_1m);
  if (!effectiveFrom || inputUsdPer1m === undefined || cacheReadUsdPer1m === undefined || outputUsdPer1m === undefined) {
    return null;
  }
  return {
    effectiveFrom,
    inputUsdPer1m,
    cacheReadUsdPer1m,
    ...(cacheWriteUsdPer1m !== undefined ? { cacheWriteUsdPer1m } : {}),
    outputUsdPer1m,
    ...parseLongContextFields(raw),
  };
}

function parseModelRule(raw: unknown, enrichDefaults: boolean): ModelPriceRule | null {
  if (!isRecord(raw)) return null;
  const match = readStr(raw.match);
  if (!match) return null;
  const defaultMatch = enrichDefaults
    ? DEFAULT_MODEL_RULES.find(r => r.match.toLowerCase() === match.toLowerCase())
    : undefined;
  const label = readStr(raw.label) || defaultMatch?.label || match;
  if (Array.isArray(raw.schedules) && raw.schedules.length > 0) {
    const schedules = raw.schedules.map(parseSchedule).filter((s): s is ModelPriceSchedule => s !== null);
    if (schedules.length > 0) return { match, label, schedules };
  }
  const inputUsdPer1m = readNum(raw.inputUsdPer1m ?? raw.input_usd_per_1m);
  const cacheReadUsdPer1m = readNum(raw.cacheReadUsdPer1m ?? raw.cache_read_usd_per_1m);
  const cacheWriteUsdPer1m =
    readNum(raw.cacheWriteUsdPer1m ?? raw.cache_write_usd_per_1m) ?? defaultMatch?.cacheWriteUsdPer1m;
  const outputUsdPer1m = readNum(raw.outputUsdPer1m ?? raw.output_usd_per_1m);
  if (inputUsdPer1m === undefined || cacheReadUsdPer1m === undefined || outputUsdPer1m === undefined) return null;
  return {
    match,
    label,
    inputUsdPer1m,
    cacheReadUsdPer1m,
    ...(cacheWriteUsdPer1m !== undefined ? { cacheWriteUsdPer1m } : {}),
    outputUsdPer1m,
    ...parseLongContextFields(raw),
  };
}

function parseFallbackModel(raw: unknown): FallbackModelPrice {
  if (!isRecord(raw)) return { ...DEFAULT_FALLBACK_MODEL };
  const cacheWriteUsdPer1m = readNum(raw.cacheWriteUsdPer1m ?? raw.cache_write_usd_per_1m);
  return {
    label: readStr(raw.label) || DEFAULT_FALLBACK_MODEL.label,
    inputUsdPer1m: readNum(raw.inputUsdPer1m ?? raw.input_usd_per_1m, DEFAULT_FALLBACK_MODEL.inputUsdPer1m)!,
    cacheReadUsdPer1m: readNum(raw.cacheReadUsdPer1m ?? raw.cache_read_usd_per_1m, DEFAULT_FALLBACK_MODEL.cacheReadUsdPer1m)!,
    ...(cacheWriteUsdPer1m !== undefined ? { cacheWriteUsdPer1m } : {}),
    outputUsdPer1m: readNum(raw.outputUsdPer1m ?? raw.output_usd_per_1m, DEFAULT_FALLBACK_MODEL.outputUsdPer1m)!,
    ...parseLongContextFields(raw),
  };
}

function parseProjectsMap(raw: unknown): Record<string, ProjectPreset> {
  const projects: Record<string, ProjectPreset> = {};
  if (!isRecord(raw)) return projects;
  for (const [key, val] of Object.entries(raw)) {
    if (!isRecord(val)) continue;
    const appIdRaw = readStr(val.appId ?? val.app_id);
    const repoPath = readStr(val.repoPath ?? val.repo_path) || undefined;
    const inboxUrl = readStr(val.inboxUrl ?? val.inbox_url) || undefined;
    const includeSessions = readStringArray(val.includeSessions ?? val.include_sessions);
    projects[key] = {
      ...(appIdRaw ? { appId: parseAppId(appIdRaw) } : {}),
      ...(repoPath ? { repoPath } : {}),
      ...(inboxUrl ? { inboxUrl } : {}),
      matchWorkspaces: readStringArray(val.matchWorkspaces ?? val.match_workspaces),
      matchTitles: readStringArray(val.matchTitles ?? val.match_titles),
      excludeWorkspaces: readStringArray(val.excludeWorkspaces ?? val.exclude_workspaces),
      ...(includeSessions.length > 0 ? { includeSessions } : {}),
      historicalBaselineCny: readNum(val.historicalBaselineCny ?? val.historical_baseline_cny, 0)!,
      historicalBaselineNote: readStr(val.historicalBaselineNote ?? val.historical_baseline_note),
    };
  }
  return projects;
}

function parseInboxConfig(raw: unknown): InboxConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const url = readStr(raw.url);
  const adminToken = readStr(raw.adminToken ?? raw.admin_token);
  return url && adminToken ? { url, adminToken, ...(raw.local === true ? { local: true } : {}) } : undefined;
}

function parseTelegramConfig(raw: unknown): TelegramConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const botToken = readStr(raw.botToken), bot = readStr(raw.bot);
  if (!botToken || !bot) return undefined;
  return {
    botToken, bot, language: raw.language === 'zh' ? 'zh' : 'en',
    ...(Number.isSafeInteger(raw.chatId) ? { chatId: raw.chatId as number, chat: readStr(raw.chat) } : {}),
  };
}

export function createDefaultGlobalConfig(): GlobalShipboxConfig {
  return {
    version: 1,
    currency: 'USD',
    usdToCny: DEFAULT_USD_TO_CNY,
    updatedAt: DEFAULT_PRICING_UPDATED_AT,
    rateSource: DEFAULT_RATE_SOURCE,
    models: DEFAULT_MODEL_RULES.map(cloneDefaultRule),
    fallbackModel: { ...DEFAULT_FALLBACK_MODEL },
    projects: {},
  };
}

export function migrateAgyCostConfig(raw: unknown): GlobalShipboxConfig {
  if (!isRecord(raw)) return createDefaultGlobalConfig();
  const migratedModels: ModelPriceRule[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.models)) {
    for (const item of raw.models) {
      const parsed = parseModelRule(item, true);
      if (parsed) {
        migratedModels.push(parsed);
        seen.add(parsed.match.toLowerCase());
      }
    }
  }
  for (const fallbackRule of DEFAULT_MODEL_RULES) {
    if (!seen.has(fallbackRule.match.toLowerCase())) {
      migratedModels.push(cloneDefaultRule(fallbackRule));
    }
  }
  const rateRaw = readNum(raw.usdToCny ?? raw.usd_to_cny);
  return {
    version: 1,
    currency: 'CNY',
    usdToCny: rateRaw && rateRaw > 0 ? rateRaw : DEFAULT_USD_TO_CNY,
    updatedAt: readStr(raw.updatedAt ?? raw.updated_at) || DEFAULT_PRICING_UPDATED_AT,
    rateSource: readStr(raw.rateSource ?? raw.rate_source) || DEFAULT_RATE_SOURCE,
    models: migratedModels,
    fallbackModel: parseFallbackModel(raw.fallbackModel ?? raw.fallback_model),
    ...(raw.projectWindows !== undefined ? { projectWindows: parseProjectWindows(raw.projectWindows) } : {}),
    projects: parseProjectsMap(raw.projects),
  };
}

export function parseGlobalConfig(raw: unknown): GlobalShipboxConfig {
  if (!isRecord(raw)) {
    throw new BoundaryValidationError('invalid_global_config', 'global config must be a JSON object');
  }
  const rawCurrency = readStr(raw.currency).toUpperCase();
  const currency: CurrencyCode = rawCurrency === 'USD' ? 'USD' : 'CNY';
  const rawRate = raw.usdToCny ?? raw.usd_to_cny;
  const parsedRate = readNum(rawRate);
  if (rawRate !== undefined && (parsedRate === undefined || parsedRate <= 0)) {
    throw new BoundaryValidationError('invalid_usd_to_cny', 'usdToCny must be a positive finite number');
  }
  if (rawRate === undefined && currency === 'CNY') {
    throw new BoundaryValidationError('invalid_usd_to_cny', 'usdToCny must be a positive finite number');
  }
  const rate = parsedRate && parsedRate > 0 ? parsedRate : DEFAULT_USD_TO_CNY;
  const models: ModelPriceRule[] = Array.isArray(raw.models)
    ? raw.models.map(item => parseModelRule(item, false)).filter((r): r is ModelPriceRule => r !== null)
    : [];
  const inbox = parseInboxConfig(raw.inbox);
  const telegram = parseTelegramConfig(raw.telegram);
  const agyExtraDirs = readStringArray(raw.agyExtraDirs ?? raw.agy_extra_dirs);
  return {
    version: typeof raw.version === 'number' && Number.isInteger(raw.version) && raw.version > 0 ? raw.version : 1,
    currency,
    usdToCny: rate,
    updatedAt: readStr(raw.updatedAt ?? raw.updated_at) || DEFAULT_PRICING_UPDATED_AT,
    rateSource: readStr(raw.rateSource ?? raw.rate_source) || DEFAULT_RATE_SOURCE,
    models: models.length > 0 ? models : DEFAULT_MODEL_RULES.map(cloneDefaultRule),
    fallbackModel: parseFallbackModel(raw.fallbackModel ?? raw.fallback_model),
    ...(agyExtraDirs.length > 0 ? { agyExtraDirs } : {}),
    ...(inbox ? { inbox } : {}),
    ...(telegram ? { telegram } : {}),
    ...(raw.projectWindows !== undefined ? { projectWindows: parseProjectWindows(raw.projectWindows) } : {}),
    projects: parseProjectsMap(raw.projects),
  };
}

export function saveGlobalConfig(
  config: GlobalShipboxConfig,
  configPath = DEFAULT_SHIPBOX_CONFIG_PATH,
): void {
  mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, configPath);
  chmodSync(configPath, 0o600);
}

export function loadGlobalConfig(options: LoadGlobalConfigOptions = {}): GlobalShipboxConfig {
  const configPath = options.configPath ?? DEFAULT_SHIPBOX_CONFIG_PATH;
  const agyCostPath = options.agyCostPath ?? DEFAULT_AGY_COST_CONFIG_PATH;
  if (existsSync(configPath)) {
    return parseGlobalConfig(JSON.parse(readFileSync(configPath, 'utf8')) as unknown);
  }
  let initial: GlobalShipboxConfig;
  if (existsSync(agyCostPath)) {
    try {
      initial = migrateAgyCostConfig(JSON.parse(readFileSync(agyCostPath, 'utf8')) as unknown);
    } catch {
      initial = createDefaultGlobalConfig();
    }
  } else {
    initial = createDefaultGlobalConfig();
  }
  if (options.writeIfMissing ?? true) {
    saveGlobalConfig(initial, configPath);
  }
  return initial;
}

const MAX_WORKTREE_LINK_PATHS = 32;

export function parseSafeRelativeRepoPath(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new BoundaryValidationError('invalid_repo_config', `${field} must be a relative path string`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('\0') || path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
    throw new BoundaryValidationError('invalid_repo_config', `${field} must be a relative path within the repository`);
  }
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/')).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    throw new BoundaryValidationError('invalid_repo_config', `${field} must stay inside the repository root`);
  }
  return normalized;
}

function isInsideRelativeDir(targetRel: string, dirRel: string): boolean {
  const normDir = dirRel.replace(/\/+$/, '');
  if (!normDir || normDir === '.') return true;
  return targetRel === normDir || targetRel.startsWith(`${normDir}/`);
}

export function parseRepoShipboxConfig(raw: unknown): RepoShipboxConfig {
  if (!isRecord(raw)) {
    throw new BoundaryValidationError('invalid_repo_config', '.shipbox.json must be a JSON object');
  }
  const appId = parseAppId(raw.appId);
  const inboxUrl = readStr(raw.inboxUrl) || undefined;

  let cost: RepoShipboxConfig['cost'];
  if (isRecord(raw.cost)) {
    const matchWorkspaces = readStringArray(raw.cost.matchWorkspaces);
    const matchTitles = readStringArray(raw.cost.matchTitles);
    const excludeWorkspaces = readStringArray(raw.cost.excludeWorkspaces);
    const includeSessions = readStringArray(raw.cost.includeSessions);
    const historicalBaselineCny = readNum(raw.cost.historicalBaselineCny);
    const historicalBaselineNote = readStr(raw.cost.historicalBaselineNote) || undefined;
    cost = {
      ...(matchWorkspaces.length > 0 ? { matchWorkspaces } : {}),
      ...(matchTitles.length > 0 ? { matchTitles } : {}),
      ...(excludeWorkspaces.length > 0 ? { excludeWorkspaces } : {}),
      ...(includeSessions.length > 0 ? { includeSessions } : {}),
      ...(historicalBaselineCny !== undefined ? { historicalBaselineCny } : {}),
      ...(historicalBaselineNote ? { historicalBaselineNote } : {}),
    };
  }

  let releaseNotes: RepoShipboxConfig['releaseNotes'];
  if (isRecord(raw.releaseNotes)) {
    const dir = parseSafeRelativeRepoPath(raw.releaseNotes.dir, 'releaseNotes.dir');
    const watchPaths = readStringArray(raw.releaseNotes.watchPaths);
    const detailPaths = readStringArray(raw.releaseNotes.detailPaths);
    const l2Paths = readStringArray(raw.releaseNotes.l2Paths);
    const screenshotPaths = readStringArray(raw.releaseNotes.screenshotPaths);
    const notesDirEffective = dir || 'release-notes';
    let exportsCfg: { readonly public?: string; readonly costs?: string } | undefined;
    if (isRecord(raw.releaseNotes.exports)) {
      const pub = parseSafeRelativeRepoPath(raw.releaseNotes.exports.public, 'releaseNotes.exports.public');
      const costs = parseSafeRelativeRepoPath(raw.releaseNotes.exports.costs, 'releaseNotes.exports.costs');
      if (pub && isInsideRelativeDir(pub, notesDirEffective)) {
        throw new BoundaryValidationError(
          'invalid_repo_config',
          `releaseNotes.exports.public must not be inside '${notesDirEffective}'`,
        );
      }
      if (costs && isInsideRelativeDir(costs, notesDirEffective)) {
        throw new BoundaryValidationError(
          'invalid_repo_config',
          `releaseNotes.exports.costs must not be inside '${notesDirEffective}'`,
        );
      }
      if (pub || costs) {
        exportsCfg = {
          ...(pub ? { public: pub } : {}),
          ...(costs ? { costs } : {}),
        };
      }
    }
    releaseNotes = {
      ...(dir ? { dir } : {}),
      ...(watchPaths.length > 0 ? { watchPaths } : {}),
      ...(detailPaths.length > 0 ? { detailPaths } : {}),
      ...(l2Paths.length > 0 ? { l2Paths } : {}),
      ...(Array.isArray(raw.releaseNotes.screenshotPaths) ? { screenshotPaths } : {}),
      ...(exportsCfg ? { exports: exportsCfg } : {}),
    };
  }

  let proof: RepoShipboxConfig['proof'];
  if (isRecord(raw.proof)) {
    const command = readStr(raw.proof.command) || undefined;
    const uiPaths = readStringArray(raw.proof.uiPaths);
    const l2Paths = readStringArray(raw.proof.l2Paths);
    const defaultRole = readStr(raw.proof.defaultRole) || undefined;
    const defaultRoute = readStr(raw.proof.defaultRoute) || undefined;
    const l1Viewports = readStringArray(raw.proof.l1Viewports);
    const l2Viewports = readStringArray(raw.proof.l2Viewports);
    proof = {
      ...(command ? { command } : {}),
      ...(uiPaths.length > 0 ? { uiPaths } : {}),
      ...(l2Paths.length > 0 ? { l2Paths } : {}),
      ...(defaultRole ? { defaultRole } : {}),
      ...(defaultRoute ? { defaultRoute } : {}),
      ...(l1Viewports.length > 0 ? { l1Viewports } : {}),
      ...(l2Viewports.length > 0 ? { l2Viewports } : {}),
    };
  }

  let worktree: RepoShipboxConfig['worktree'];
  if (isRecord(raw.worktree) && Array.isArray(raw.worktree.linkIgnoredPaths)) {
    const seen = new Set<string>();
    const linkIgnoredPaths: string[] = [];
    for (const item of raw.worktree.linkIgnoredPaths) {
      const rel = parseSafeRelativeRepoPath(item, 'worktree.linkIgnoredPaths');
      if (rel && !seen.has(rel)) {
        seen.add(rel);
        linkIgnoredPaths.push(rel);
        if (linkIgnoredPaths.length >= MAX_WORKTREE_LINK_PATHS) break;
      }
    }
    if (linkIgnoredPaths.length > 0) {
      worktree = { linkIgnoredPaths };
    }
  }

  return {
    appId,
    ...(inboxUrl ? { inboxUrl } : {}),
    ...(cost ? { cost } : {}),
    ...(releaseNotes ? { releaseNotes } : {}),
    ...(proof ? { proof } : {}),
    ...(worktree ? { worktree } : {}),
  };
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function findRepoConfig(startDir: string): RepoConfigMatch | null {
  let dir = path.resolve(startDir);
  if (isFile(dir)) dir = path.dirname(dir);
  while (true) {
    const candidate = path.join(dir, '.shipbox.json');
    if (isFile(candidate)) {
      return {
        repoRoot: dir,
        configPath: candidate,
        config: parseRepoShipboxConfig(JSON.parse(readFileSync(candidate, 'utf8')) as unknown),
      };
    }
    if (existsSync(path.join(dir, '.git'))) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function isSameOrChildPath(target: string, ancestor: string): boolean {
  const rel = path.relative(ancestor, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveProjectBinding(cwd: string, globalCfg: GlobalShipboxConfig): ProjectBinding | null {
  const repoMatch = findRepoConfig(cwd);
  if (repoMatch) {
    const appId = repoMatch.config.appId;
    const projectPreset = globalCfg.projects[appId] ?? null;
    const inboxUrl = repoMatch.config.inboxUrl ?? projectPreset?.inboxUrl ?? globalCfg.inbox?.url;
    return {
      appId,
      repoRoot: repoMatch.repoRoot,
      repoConfig: repoMatch.config,
      ...(inboxUrl ? { inboxUrl } : {}),
      projectPreset,
    };
  }

  const resolvedCwd = path.resolve(cwd);
  let best: { key: string; preset: ProjectPreset; repoRoot: string } | null = null;
  let ambiguous = false;
  for (const [key, preset] of Object.entries(globalCfg.projects)) {
    if (!preset.repoPath) continue;
    const resolvedRoot = path.resolve(preset.repoPath);
    if (!isSameOrChildPath(resolvedCwd, resolvedRoot)) continue;
    if (!best || resolvedRoot.length > best.repoRoot.length) {
      best = { key, preset, repoRoot: resolvedRoot };
      ambiguous = false;
    } else if (resolvedRoot === best.repoRoot && (preset.appId ?? key) !== (best.preset.appId ?? best.key)) {
      ambiguous = true;
    }
  }
  if (!best || ambiguous) return null;

  const appId = best.preset.appId ?? parseAppId(best.key);
  const inboxUrl = best.preset.inboxUrl ?? globalCfg.inbox?.url;
  return {
    appId,
    repoRoot: best.repoRoot,
    repoConfig: null,
    ...(inboxUrl ? { inboxUrl } : {}),
    projectPreset: best.preset,
  };
}
