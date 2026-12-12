import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseAppId } from '@shipbox/core';
import { DaemonUsageError, resolveHomeDir } from './env';
import { loadDaemonHooks, type ShipboxDaemonHooks } from './hooks';
import { DEFAULT_HIGH_RISK_REVIEW_MODEL } from './risk-review';
import { DEFAULT_SKILLS_BY_ROUTE } from './skills';
import {
  TRIAGE_ROUTES, WORK_ORDER_TRACKS,
  type AgentRunnerKind, type AppPolicyOverride, type DaemonLocalConfig, type DaemonMode, type DaemonPolicyHooks,
  type DispatchPolicyConfig, type DispatchPolicyPatch, type DispatchTarget,
  type ResolvedDaemonPolicy, type SelfHealPolicyConfig, type SelfHealPolicyPatch,
  type TriageEngine, type TriagePolicyConfig,
  type TriageRoute, type WorkOrderTrack, type WorkOrderRecord,
} from './types';

export const DEFAULT_DAEMON_HTTP_PORT = 4195;
export const DEFAULT_TRIAGE_MODEL = '';
export const DEFAULT_WORKER_TIMEOUT_MS = 3_600_000;
export const DEFAULT_WORKER_IDLE_TIMEOUT_MS = 600_000;
export const DEFAULT_WORKER_ORPHANED_TASK_SETTLE_MS = 30_000;
export const MAX_WORKER_TIMEOUT_MS = 7_200_000;
export const DEFAULT_MAX_CONCURRENT_WORKERS = 3;
export const MAX_CONCURRENT_WORKERS_LIMIT = 10;
export const DEFAULT_AGENT_RUNNER: AgentRunnerKind = 'claude';
export const DEFAULT_AMP_ORB_MODEL = 'anthropic/claude-opus-5-5';
export const DEFAULT_WORKER_MODELS: Readonly<Record<WorkOrderTrack, string>> = {
  A: '',
  B: '',
  C: '',
};

export const DEFAULT_TRIAGE_POLICY: TriagePolicyConfig = {
  enabled: true, engine: 'heuristic', model: DEFAULT_TRIAGE_MODEL, maxSessionTurns: 25, maxAttempts: 3,
  includeScreenshot: true, autoCloseNoise: false, autoReplyNeedsInfo: false,
  autoRunBugfix: false, autoAppendRex: false, autonomousDefault: false, promptAppend: '', injectSkills: [],
};

export const DEFAULT_SELF_HEAL_MODEL = '';
export const DEFAULT_SELF_HEAL_COOLDOWN_MS = 900_000;
export const DEFAULT_SELF_HEAL_REUSE_WINDOW_MS = 2_700_000;
export const DEFAULT_SELF_HEAL_MAX_LAUNCHES_PER_HOUR = 3;

export const DEFAULT_SELF_HEAL_POLICY: SelfHealPolicyConfig = {
  enabled: false,
  model: DEFAULT_SELF_HEAL_MODEL,
  shipboxRepoPath: null,
  cooldownMs: DEFAULT_SELF_HEAL_COOLDOWN_MS,
  reuseWindowMs: DEFAULT_SELF_HEAL_REUSE_WINDOW_MS,
  maxLaunchesPerHour: DEFAULT_SELF_HEAL_MAX_LAUNCHES_PER_HOUR,
};

export const DEFAULT_DISPATCH_POLICY: DispatchPolicyConfig = {
  defaultTarget: 'acp-worker',
  runner: DEFAULT_AGENT_RUNNER,
  runnerCommand: null,
  economyWorkerModel: null,
  workerModelByTrack: DEFAULT_WORKER_MODELS,
  injectSkillsByRoute: DEFAULT_SKILLS_BY_ROUTE,
  maxConcurrentWorkers: DEFAULT_MAX_CONCURRENT_WORKERS,
  workerTimeoutMs: DEFAULT_WORKER_TIMEOUT_MS,
  allowAutoShip: false,
  shipCommand: null,
  verifyCommand: null,
  bootstrapCommand: null,
  highRiskReview: true,
  highRiskReviewModel: DEFAULT_HIGH_RISK_REVIEW_MODEL,
};

const VALID_MODES = new Set<string>(['acp-triage', 'notify', 'direct-rex']);
const VALID_ENGINES = new Set<string>(['runner', 'agy-acp', 'heuristic']);
const VALID_RUNNERS = new Set<string>(['claude', 'codex', 'agy-acp', 'command', 'amp-orb']);
export const isAgentRunnerKind = (v: string): v is AgentRunnerKind => VALID_RUNNERS.has(v);
const VALID_TARGETS = new Set<string>(['acp-worker', 'rex', 'manual']);
const VALID_TRACKS = new Set<string>(WORK_ORDER_TRACKS);
const VALID_ROUTES = new Set<string>(TRIAGE_ROUTES);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const finiteNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;
const clampInt = (raw: unknown, min: number, max: number, fallback: number): number => {
  const n = finiteNum(raw);
  return n === undefined ? fallback : Math.min(max, Math.max(min, Math.trunc(n)));
};
const nonEmptyString = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
};

function cleanStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = nonEmptyString(item);
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function sanitizeTriagePatch(raw: unknown): Partial<TriagePolicyConfig> | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of ['enabled', 'includeScreenshot', 'autoCloseNoise', 'autoReplyNeedsInfo', 'autoRunBugfix', 'autoAppendRex', 'autonomousDefault'] as const) {
    if (typeof raw[key] === 'boolean') out[key] = raw[key];
  }
  if (typeof raw.engine === 'string' && VALID_ENGINES.has(raw.engine)) out.engine = raw.engine as TriageEngine;
  const model = nonEmptyString(raw.model);
  if (model) out.model = model;
  if (finiteNum(raw.maxSessionTurns) !== undefined) {
    out.maxSessionTurns = clampInt(raw.maxSessionTurns, 1, 200, DEFAULT_TRIAGE_POLICY.maxSessionTurns);
  }
  if (finiteNum(raw.maxAttempts) !== undefined) {
    out.maxAttempts = clampInt(raw.maxAttempts, 1, 5, DEFAULT_TRIAGE_POLICY.maxAttempts);
  }
  if (typeof raw.promptAppend === 'string') out.promptAppend = raw.promptAppend;
  const skills = cleanStringList(raw.injectSkills);
  if (skills !== undefined) out.injectSkills = skills;
  return Object.keys(out).length > 0 ? (out as Partial<TriagePolicyConfig>) : undefined;
}

function sanitizeDispatchPatch(raw: unknown): DispatchPolicyPatch | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, unknown> = {};
  if (typeof raw.defaultTarget === 'string' && VALID_TARGETS.has(raw.defaultTarget)) {
    out.defaultTarget = raw.defaultTarget as DispatchTarget;
  }
  if (typeof raw.runner === 'string' && VALID_RUNNERS.has(raw.runner)) {
    out.runner = raw.runner as AgentRunnerKind;
  }
  if (raw.runnerCommand === null) out.runnerCommand = null;
  else {
    const runnerCmd = nonEmptyString(raw.runnerCommand);
    if (runnerCmd) out.runnerCommand = runnerCmd;
  }
  const economyModel = nonEmptyString(raw.economyWorkerModel);
  if (raw.economyWorkerModel === null || economyModel) out.economyWorkerModel = economyModel ?? null;
  if (isPlainObject(raw.workerModelByTrack)) {
    const models: Partial<Record<WorkOrderTrack, string>> = {};
    for (const [k, v] of Object.entries(raw.workerModelByTrack)) {
      const m = VALID_TRACKS.has(k) ? nonEmptyString(v) : undefined;
      if (m) models[k as WorkOrderTrack] = m;
    }
    if (Object.keys(models).length > 0) out.workerModelByTrack = models;
  }
  if (isPlainObject(raw.injectSkillsByRoute)) {
    const byRoute: Partial<Record<TriageRoute, readonly string[]>> = {};
    for (const [k, v] of Object.entries(raw.injectSkillsByRoute)) {
      const list = VALID_ROUTES.has(k) ? cleanStringList(v) : undefined;
      if (list !== undefined) byRoute[k as TriageRoute] = list;
    }
    if (Object.keys(byRoute).length > 0) out.injectSkillsByRoute = byRoute;
  }
  if (finiteNum(raw.maxConcurrentWorkers) !== undefined) {
    out.maxConcurrentWorkers = clampInt(raw.maxConcurrentWorkers, 1, MAX_CONCURRENT_WORKERS_LIMIT, DEFAULT_DISPATCH_POLICY.maxConcurrentWorkers);
  }
  if (finiteNum(raw.workerTimeoutMs) !== undefined) {
    out.workerTimeoutMs = clampInt(raw.workerTimeoutMs, 60_000, MAX_WORKER_TIMEOUT_MS, DEFAULT_DISPATCH_POLICY.workerTimeoutMs);
  }
  if (typeof raw.allowAutoShip === 'boolean') out.allowAutoShip = raw.allowAutoShip;
  if (typeof raw.highRiskReview === 'boolean') out.highRiskReview = raw.highRiskReview;
  const reviewModel = nonEmptyString(raw.highRiskReviewModel);
  if (reviewModel) out.highRiskReviewModel = reviewModel.slice(0, 120);
  if (raw.shipCommand === null) out.shipCommand = null;
  else {
    const shipCmd = nonEmptyString(raw.shipCommand);
    if (shipCmd) out.shipCommand = shipCmd;
  }
  if (raw.verifyCommand === null) out.verifyCommand = null;
  else {
    const verifyCmd = nonEmptyString(raw.verifyCommand);
    if (verifyCmd) out.verifyCommand = verifyCmd;
  }
  if (raw.bootstrapCommand === null) out.bootstrapCommand = null;
  else {
    const bootstrapCmd = nonEmptyString(raw.bootstrapCommand);
    if (bootstrapCmd) out.bootstrapCommand = bootstrapCmd;
  }
  return Object.keys(out).length > 0 ? (out as DispatchPolicyPatch) : undefined;
}

function sanitizeAppOverride(raw: unknown): AppPolicyOverride | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, unknown> = {};
  if (typeof raw.mode === 'string' && VALID_MODES.has(raw.mode)) out.mode = raw.mode as DaemonMode;
  if (typeof raw.autoWakeRex === 'boolean') out.autoWakeRex = raw.autoWakeRex;
  if (typeof raw.hooksModule === 'string') out.hooksModule = raw.hooksModule.trim();
  if (typeof raw.policyModule === 'string') out.policyModule = raw.policyModule.trim();
  const triage = sanitizeTriagePatch(raw.triage);
  if (triage) out.triage = triage;
  const dispatch = sanitizeDispatchPatch(raw.dispatch);
  if (dispatch) out.dispatch = dispatch;
  return Object.keys(out).length > 0 ? (out as AppPolicyOverride) : undefined;
}

function sanitizeSelfHealPatch(raw: unknown): SelfHealPolicyPatch | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: Record<string, unknown> = {};
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled;
  const model = nonEmptyString(raw.model);
  if (model) out.model = model;
  if (raw.shipboxRepoPath === null) out.shipboxRepoPath = null;
  else {
    const repo = nonEmptyString(raw.shipboxRepoPath);
    if (repo) out.shipboxRepoPath = repo;
  }
  if (finiteNum(raw.cooldownMs) !== undefined) out.cooldownMs = clampInt(raw.cooldownMs, 0, 86_400_000, DEFAULT_SELF_HEAL_COOLDOWN_MS);
  if (finiteNum(raw.reuseWindowMs) !== undefined) out.reuseWindowMs = clampInt(raw.reuseWindowMs, 0, 86_400_000, DEFAULT_SELF_HEAL_REUSE_WINDOW_MS);
  if (finiteNum(raw.maxLaunchesPerHour) !== undefined) {
    out.maxLaunchesPerHour = clampInt(raw.maxLaunchesPerHour, 1, 20, DEFAULT_SELF_HEAL_MAX_LAUNCHES_PER_HOUR);
  }
  return Object.keys(out).length > 0 ? (out as SelfHealPolicyPatch) : undefined;
}

export function sanitizeDaemonConfigPatch(raw: unknown): Partial<DaemonLocalConfig> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, unknown> = { ...(sanitizeAppOverride(raw) ?? {}) };
  if (finiteNum(raw.httpPort) !== undefined) {
    out.httpPort = clampInt(raw.httpPort, 1024, 65535, DEFAULT_DAEMON_HTTP_PORT);
  }
  const selfHeal = sanitizeSelfHealPatch(raw.selfHeal);
  if (selfHeal) out.selfHeal = selfHeal;
  if (isPlainObject(raw.repoPaths)) {
    const repoPaths: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.repoPaths)) {
      const appKey = k.trim();
      const repoVal = nonEmptyString(v);
      if (appKey && repoVal) repoPaths[appKey] = repoVal;
    }
    if (Object.keys(repoPaths).length > 0) out.repoPaths = repoPaths;
  }
  if (isPlainObject(raw.perApp)) {
    const perApp: Record<string, AppPolicyOverride> = {};
    for (const [k, v] of Object.entries(raw.perApp)) {
      const appKey = k.trim();
      const override = appKey ? sanitizeAppOverride(v) : undefined;
      if (override) perApp[appKey] = override;
    }
    if (Object.keys(perApp).length > 0) out.perApp = perApp;
  }
  return out as Partial<DaemonLocalConfig>;
}

export function resolveConfiguredRouteSkills(
  cfg: DaemonLocalConfig,
  appId: string | undefined,
  route: TriageRoute,
): readonly string[] | undefined {
  const normalizedApp = appId?.trim() || null;
  const appCfg = normalizedApp ? cfg.perApp?.[normalizedApp] : undefined;
  return cleanStringList(appCfg?.dispatch?.injectSkillsByRoute?.[route])
    ?? cleanStringList(cfg.dispatch?.injectSkillsByRoute?.[route]);
}

export function resolvePolicyForApp(cfg: DaemonLocalConfig, appId?: string): ResolvedDaemonPolicy {
  const normalizedApp = appId?.trim() || null;
  const appCfg = normalizedApp ? cfg.perApp?.[normalizedApp] : undefined;
  const [gT, aT, gD, aD] = [cfg.triage, appCfg?.triage, cfg.dispatch, appCfg?.dispatch];

  const rawMode = appCfg?.mode ?? cfg.mode;
  const mode: DaemonMode = rawMode && VALID_MODES.has(rawMode) ? rawMode : 'notify';
  const rawEngine = aT?.engine ?? gT?.engine;
  const engine: TriageEngine = rawEngine && VALID_ENGINES.has(rawEngine) ? rawEngine : DEFAULT_TRIAGE_POLICY.engine;
  const rawTarget = aD?.defaultTarget ?? gD?.defaultTarget;
  const defaultTarget: DispatchTarget = rawTarget && VALID_TARGETS.has(rawTarget) ? rawTarget : DEFAULT_DISPATCH_POLICY.defaultTarget;
  const rawRunner = aD?.runner ?? gD?.runner;
  const runner: AgentRunnerKind = rawRunner && VALID_RUNNERS.has(rawRunner)
    ? rawRunner
    : (engine === 'agy-acp' ? 'agy-acp' : DEFAULT_DISPATCH_POLICY.runner);

  const workerModelByTrack = { ...DEFAULT_WORKER_MODELS } as Record<WorkOrderTrack, string>;
  for (const track of WORK_ORDER_TRACKS) {
    const chosen = nonEmptyString(aD?.workerModelByTrack?.[track]) ?? nonEmptyString(gD?.workerModelByTrack?.[track]);
    if (chosen) workerModelByTrack[track] = chosen;
  }
  const injectSkillsByRoute = {} as Record<TriageRoute, readonly string[]>;
  for (const route of TRIAGE_ROUTES) {
    injectSkillsByRoute[route] = cleanStringList(aD?.injectSkillsByRoute?.[route])
      ?? cleanStringList(gD?.injectSkillsByRoute?.[route])
      ?? [...DEFAULT_SKILLS_BY_ROUTE[route]];
  }
  const rawHooksModule = appCfg?.hooksModule !== undefined
    ? appCfg.hooksModule
    : (cfg.hooksModule !== undefined ? cfg.hooksModule : (appCfg?.policyModule !== undefined ? appCfg.policyModule : cfg.policyModule));
  const rawPolicyModule = appCfg?.policyModule !== undefined ? appCfg.policyModule : cfg.policyModule;
  const hooksModule = nonEmptyString(rawHooksModule) ?? null;

  return {
    appId: normalizedApp,
    mode,
    autoWakeRex: appCfg?.autoWakeRex ?? cfg.autoWakeRex ?? false,
    httpPort: clampInt(cfg.httpPort, 1024, 65535, DEFAULT_DAEMON_HTTP_PORT),
    hooksModule,
    policyModule: nonEmptyString(rawPolicyModule) ?? hooksModule,
    triage: {
      enabled: aT?.enabled ?? gT?.enabled ?? DEFAULT_TRIAGE_POLICY.enabled,
      engine,
      model: nonEmptyString(aT?.model) ?? nonEmptyString(gT?.model) ?? DEFAULT_TRIAGE_POLICY.model,
      maxSessionTurns: clampInt(finiteNum(aT?.maxSessionTurns) ?? finiteNum(gT?.maxSessionTurns), 1, 200, DEFAULT_TRIAGE_POLICY.maxSessionTurns),
      maxAttempts: clampInt(finiteNum(aT?.maxAttempts) ?? finiteNum(gT?.maxAttempts), 1, 5, DEFAULT_TRIAGE_POLICY.maxAttempts),
      includeScreenshot: aT?.includeScreenshot ?? gT?.includeScreenshot ?? DEFAULT_TRIAGE_POLICY.includeScreenshot,
      autoCloseNoise: aT?.autoCloseNoise ?? gT?.autoCloseNoise ?? DEFAULT_TRIAGE_POLICY.autoCloseNoise,
      autoReplyNeedsInfo: aT?.autoReplyNeedsInfo ?? gT?.autoReplyNeedsInfo ?? DEFAULT_TRIAGE_POLICY.autoReplyNeedsInfo,
      autoRunBugfix: aT?.autoRunBugfix ?? gT?.autoRunBugfix ?? DEFAULT_TRIAGE_POLICY.autoRunBugfix,
      autoAppendRex: aT?.autoAppendRex ?? gT?.autoAppendRex ?? DEFAULT_TRIAGE_POLICY.autoAppendRex,
      autonomousDefault: aT?.autonomousDefault ?? gT?.autonomousDefault ?? DEFAULT_TRIAGE_POLICY.autonomousDefault,
      promptAppend: typeof aT?.promptAppend === 'string'
        ? aT.promptAppend
        : (typeof gT?.promptAppend === 'string' ? gT.promptAppend : DEFAULT_TRIAGE_POLICY.promptAppend),
      injectSkills: cleanStringList(aT?.injectSkills) ?? cleanStringList(gT?.injectSkills) ?? [...DEFAULT_TRIAGE_POLICY.injectSkills],
    },
    dispatch: {
      defaultTarget,
      runner,
      runnerCommand: aD?.runnerCommand !== undefined
        ? (nonEmptyString(aD.runnerCommand) ?? null)
        : (gD?.runnerCommand !== undefined ? (nonEmptyString(gD.runnerCommand) ?? null) : DEFAULT_DISPATCH_POLICY.runnerCommand),
      economyWorkerModel: aD?.economyWorkerModel === null
        ? null
        : (nonEmptyString(aD?.economyWorkerModel) ?? nonEmptyString(gD?.economyWorkerModel) ?? null),
      workerModelByTrack,
      injectSkillsByRoute,
      maxConcurrentWorkers: clampInt(finiteNum(aD?.maxConcurrentWorkers) ?? finiteNum(gD?.maxConcurrentWorkers), 1, MAX_CONCURRENT_WORKERS_LIMIT, DEFAULT_DISPATCH_POLICY.maxConcurrentWorkers),
      workerTimeoutMs: clampInt(finiteNum(aD?.workerTimeoutMs) ?? finiteNum(gD?.workerTimeoutMs), 60_000, MAX_WORKER_TIMEOUT_MS, DEFAULT_DISPATCH_POLICY.workerTimeoutMs),
      allowAutoShip: aD?.allowAutoShip ?? gD?.allowAutoShip ?? DEFAULT_DISPATCH_POLICY.allowAutoShip,
      shipCommand: aD?.shipCommand !== undefined
        ? (nonEmptyString(aD.shipCommand) ?? null)
        : (gD?.shipCommand !== undefined ? (nonEmptyString(gD.shipCommand) ?? null) : DEFAULT_DISPATCH_POLICY.shipCommand),
      verifyCommand: aD?.verifyCommand !== undefined
        ? (nonEmptyString(aD.verifyCommand) ?? null)
        : (gD?.verifyCommand !== undefined ? (nonEmptyString(gD.verifyCommand) ?? null) : DEFAULT_DISPATCH_POLICY.verifyCommand),
      bootstrapCommand: aD?.bootstrapCommand !== undefined
        ? (nonEmptyString(aD.bootstrapCommand) ?? null)
        : (gD?.bootstrapCommand !== undefined ? (nonEmptyString(gD.bootstrapCommand) ?? null) : DEFAULT_DISPATCH_POLICY.bootstrapCommand),
      highRiskReview: aD?.highRiskReview ?? gD?.highRiskReview ?? DEFAULT_DISPATCH_POLICY.highRiskReview,
      highRiskReviewModel: nonEmptyString(aD?.highRiskReviewModel) ?? nonEmptyString(gD?.highRiskReviewModel) ?? DEFAULT_DISPATCH_POLICY.highRiskReviewModel,
    },
    selfHeal: {
      enabled: cfg.selfHeal?.enabled ?? DEFAULT_SELF_HEAL_POLICY.enabled,
      model: nonEmptyString(cfg.selfHeal?.model) ?? DEFAULT_SELF_HEAL_POLICY.model,
      shipboxRepoPath: cfg.selfHeal?.shipboxRepoPath !== undefined
        ? (nonEmptyString(cfg.selfHeal.shipboxRepoPath) ?? null)
        : DEFAULT_SELF_HEAL_POLICY.shipboxRepoPath,
      cooldownMs: clampInt(finiteNum(cfg.selfHeal?.cooldownMs), 0, 86_400_000, DEFAULT_SELF_HEAL_COOLDOWN_MS),
      reuseWindowMs: clampInt(finiteNum(cfg.selfHeal?.reuseWindowMs), 0, 86_400_000, DEFAULT_SELF_HEAL_REUSE_WINDOW_MS),
      maxLaunchesPerHour: clampInt(finiteNum(cfg.selfHeal?.maxLaunchesPerHour), 1, 20, DEFAULT_SELF_HEAL_MAX_LAUNCHES_PER_HOUR),
    },
  };
}

export async function loadPolicyModule(modulePath: string | undefined, baseDir?: string): Promise<ShipboxDaemonHooks | null> {
  return loadDaemonHooks(modulePath, baseDir);
}

export function selectWorkerModel(
  dispatch: DispatchPolicyConfig,
  order: Pick<WorkOrderRecord, 'track' | 'workerTier'>,
): string {
  if (order.workerTier === 'economy' && dispatch.economyWorkerModel) return dispatch.economyWorkerModel;
  return dispatch.workerModelByTrack[order.track];
}

export type { DaemonPolicyHooks };

export function mergeDispatchPatch(base?: DispatchPolicyPatch, patch?: DispatchPolicyPatch): DispatchPolicyPatch | undefined {
  if (!base || !patch) return patch ?? base;
  return {
    ...base, ...patch,
    ...(base.workerModelByTrack || patch.workerModelByTrack ? { workerModelByTrack: { ...base.workerModelByTrack, ...patch.workerModelByTrack } } : {}),
    ...(base.injectSkillsByRoute || patch.injectSkillsByRoute ? { injectSkillsByRoute: { ...base.injectSkillsByRoute, ...patch.injectSkillsByRoute } } : {}),
  };
}

export function mergeAppOverride(base: AppPolicyOverride | undefined, patch: AppPolicyOverride): AppPolicyOverride {
  const triage = base?.triage || patch.triage ? { ...base?.triage, ...patch.triage } : undefined;
  const dispatch = mergeDispatchPatch(base?.dispatch, patch.dispatch);
  const mode = patch.mode ?? base?.mode;
  const autoWakeRex = patch.autoWakeRex ?? base?.autoWakeRex;
  const hooksModule = patch.hooksModule !== undefined ? patch.hooksModule : base?.hooksModule;
  const policyModule = patch.policyModule !== undefined ? patch.policyModule : base?.policyModule;
  return {
    ...(mode !== undefined ? { mode } : {}), ...(autoWakeRex !== undefined ? { autoWakeRex } : {}),
    ...(hooksModule !== undefined ? { hooksModule } : {}),
    ...(policyModule !== undefined ? { policyModule } : {}), ...(triage ? { triage } : {}), ...(dispatch ? { dispatch } : {}),
  };
}

export function mergeDaemonConfig(base: DaemonLocalConfig, patch: Partial<DaemonLocalConfig>): DaemonLocalConfig {
  const httpPort = patch.httpPort ?? base.httpPort;
  const repoPaths = base.repoPaths || patch.repoPaths ? { ...base.repoPaths, ...patch.repoPaths } : undefined;
  const selfHeal = base.selfHeal || patch.selfHeal ? { ...base.selfHeal, ...patch.selfHeal } : undefined;
  const perApp = base.perApp || patch.perApp ? ({ ...base.perApp } as Record<string, AppPolicyOverride>) : undefined;
  if (perApp) for (const [k, v] of Object.entries(patch.perApp ?? {})) perApp[k] = mergeAppOverride(perApp[k], v);
  return {
    ...mergeAppOverride(base, patch),
    ...(httpPort !== undefined ? { httpPort } : {}),
    ...(repoPaths ? { repoPaths } : {}),
    ...(selfHeal ? { selfHeal } : {}),
    ...(perApp ? { perApp } : {}),
  };
}

export function resolveDaemonConfigPath(homeDir = resolveHomeDir()): string {
  const override = process.env.SHIPBOX_DAEMON_CONFIG_PATH?.trim();
  return override ? path.resolve(override) : path.join(homeDir, '.config', 'shipbox', 'daemon.json');
}

export function loadDaemonLocalConfig(configPath = resolveDaemonConfigPath()): DaemonLocalConfig {
  if (!existsSync(configPath)) return {};
  try { return sanitizeDaemonConfigPatch(JSON.parse(readFileSync(configPath, 'utf8')) as unknown); } catch { return {}; }
}

export function saveDaemonLocalConfig(cfg: DaemonLocalConfig, configPath = resolveDaemonConfigPath()): void {
  const dir = path.dirname(configPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch {}
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(cfg, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, configPath);
  chmodSync(configPath, 0o600);
}

export function bindDaemonRepo(rawAppId: string, rawRepoPath: string, configPath = resolveDaemonConfigPath()) {
  const [appId, repoPath] = [parseAppId(rawAppId), path.resolve(rawRepoPath.trim())];
  let isDir = false;
  try { isDir = statSync(repoPath).isDirectory(); } catch {}
  if (!isDir) throw new DaemonUsageError(`Repository path does not exist or is not a directory: ${repoPath}`);
  const current = loadDaemonLocalConfig(configPath);
  saveDaemonLocalConfig({ ...current, repoPaths: { ...(current.repoPaths ?? {}), [appId]: repoPath } }, configPath);
  return { appId, repoPath, configPath };
}

export function resolveDaemonHttpPort(homeDir = resolveHomeDir(), explicitPort?: number, appId?: string): number {
  const validPort = (n: number): number | null => (Number.isInteger(n) && n >= 0 && n <= 65535 ? n : null);
  if (explicitPort !== undefined && validPort(explicitPort) !== null) return explicitPort;
  const envPort = process.env.SHIPBOX_DAEMON_HTTP_PORT?.trim() ? validPort(Number(process.env.SHIPBOX_DAEMON_HTTP_PORT.trim())) : null;
  return envPort ?? resolvePolicyForApp(loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir)), appId).httpPort;
}
