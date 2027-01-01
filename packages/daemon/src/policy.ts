import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CUSTOMER_ADOPT } from './package-manager';
import { parseAppId } from '@shipbox/core';
import { assertNotLiveStateInTest, DaemonUsageError, errMsg, isPlainObject, resolveHomeDir, resolveHomeScopedEnv } from './env';
import type { ExecutionResolveContext } from './execution';
import { loadDaemonHooks } from './hooks';
import { DEFAULT_SKILLS_BY_ROUTE } from './skills';
import {
  AGENT_RUNNERS, isAgentRunnerKind, isModelCompatibleWithRunner, isOpenAiModel, isPiModel,
} from './runner-models';
import {
  TRIAGE_ROUTES, WORK_ORDER_TRACKS,
  type AgentRunnerKind, type AppPolicyOverride, type DaemonLocalConfig, type DaemonLogger,
  type DispatchPolicyConfig, type DispatchPolicyPatch, type ModelPreset,
  type ResolvedDaemonPolicy, type RunnerModelProfile, type RunnerModelProfilePatch,
  type SelfHealPolicyConfig, type SelfHealPolicyPatch,
  type TriagePolicyConfig,
  type WorkerTier, type WorkOrderTrack, type WorkOrderRecord,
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
export const DEFAULT_WORKER_MODELS: Readonly<Record<WorkOrderTrack, string>> = {
  A: '',
  B: '',
  C: '',
};

const emptyRunnerProfile = (): RunnerModelProfile => ({
  triageModel: '', economyWorkerModel: null, heavyWorkerModel: null,
  workerModelByTrack: DEFAULT_WORKER_MODELS, highRiskReviewModel: '', selfHealModel: '',
});
export const DEFAULT_RUNNER_PROFILES: Readonly<Partial<Record<AgentRunnerKind, RunnerModelProfile>>> = {
  pi: emptyRunnerProfile(),
};

export const DEFAULT_TRIAGE_POLICY: TriagePolicyConfig = {
  enabled: true, engine: 'heuristic', model: DEFAULT_TRIAGE_MODEL, maxSessionTurns: 25, maxAttempts: 3,
  includeScreenshot: true, autoCloseNoise: false, autoReplyNeedsInfo: false,
  autoRunBugfix: false, autoAppendRex: false, autonomousDefault: false, autoCheck: false, promptAppend: '', injectSkills: [],
};

export const DEFAULT_SELF_HEAL_REUSE_WINDOW_MS = 2_700_000;

export const DEFAULT_SELF_HEAL_POLICY: SelfHealPolicyConfig = {
  enabled: false,
  autoRepair: false,
  model: '',
  shipboxRepoPath: null,
  cooldownMs: 900_000,
  reuseWindowMs: DEFAULT_SELF_HEAL_REUSE_WINDOW_MS,
  maxLaunchesPerHour: 3,
};

export const DEFAULT_DISPATCH_POLICY: DispatchPolicyConfig = {
  defaultTarget: 'acp-worker',
  runner: DEFAULT_AGENT_RUNNER,
  runnerCommand: null,
  economyWorkerModel: null,
  heavyWorkerModel: null,
  workerModelByTrack: DEFAULT_WORKER_MODELS,
  injectSkillsByRoute: DEFAULT_SKILLS_BY_ROUTE,
  maxConcurrentWorkers: DEFAULT_MAX_CONCURRENT_WORKERS,
  workerTimeoutMs: DEFAULT_WORKER_TIMEOUT_MS,
  allowAutoShip: false,
  autoRecover: false,
  recoverBudgetCny: 20,
  shipCommand: null,
  deploymentCheckCommand: null,
  verifyCommand: null,
  bootstrapCommand: null,
  language: 'auto',
  generateCommand: null,
  afterMergeCommand: null,
  highRiskReview: true,
  highRiskReviewModel: '',
  runnerProfiles: DEFAULT_RUNNER_PROFILES,
};

export { AGENT_RUNNERS, isAgentRunnerKind, isModelCompatibleWithRunner, isPiModel } from './runner-models';

const runners = AGENT_RUNNERS;
const oneOf = <const T extends string>(v: unknown, choices: readonly T[]) =>
  choices.find(choice => choice === v);

export function normalizeRunnerModel(runner: AgentRunnerKind, model: string | null | undefined): string {
  const chosen = model?.trim() ?? '';
  return isModelCompatibleWithRunner(runner, chosen) ? chosen : '';
}

export function resolveOrderRunner(
  wo: Pick<WorkOrderRecord, 'workerRunner' | 'workerModel'>,
  fallback: AgentRunnerKind,
): AgentRunnerKind {
  if (wo.workerRunner && isAgentRunnerKind(wo.workerRunner)) return wo.workerRunner;
  const model = wo.workerModel?.trim();
  if (model) {
    if (isPiModel(model)) return fallback === 'amp-orb' || fallback === 'amp' ? fallback : 'pi';
    if (!isModelCompatibleWithRunner(fallback, model)) {
      if (isModelCompatibleWithRunner('agy-acp', model)) return 'agy-acp';
      if (isOpenAiModel(model)) return 'codex';
    }
  }
  return fallback;
}

const bool = (v: unknown) => typeof v === 'boolean' ? v : undefined;
const text = (v: unknown) => typeof v === 'string' ? v : undefined;
// An explicit empty model restores runner selection. An absent key leaves the current selection alone.
const modelName = (v: unknown) => text(v)?.trim();
const trimmed = (v: unknown) => text(v)?.trim() || undefined;
const nullable = (v: unknown) => v === null ? null : trimmed(v);
const strings = (v: unknown) => Array.isArray(v) ? [...new Set(v.map(trimmed).filter(x => x !== undefined))] : undefined;
const integer = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : undefined;

// Missing settings inherit. Explicit false, null and empty lists override the parent.
function defined<T extends object>(fields: T): T | undefined {
  const pairs = Object.entries(fields).filter(([, value]) => value !== undefined);
  return pairs.length ? Object.fromEntries(pairs) as T : undefined;
}

function entries<T>(raw: unknown, parse: (value: unknown) => T | undefined, keys?: readonly string[]) {
  if (!isPlainObject(raw)) return;
  const pairs = Object.entries(raw).map(([k, v]) => [k.trim(), parse(v)] as const)
    .filter(([k, v]) => k && v !== undefined && (!keys || keys.includes(k)));
  return pairs.length ? Object.fromEntries(pairs) as Record<string, T> : undefined;
}

const modelRoles = ['triage', 'investigate', 'bug', 'improve', 'light', 'heavy', 'review'];
function modelTarget(raw: unknown) {
  if (raw === null) return null;
  if (!isPlainObject(raw) || typeof raw.runner !== 'string' || !isAgentRunnerKind(raw.runner)) return;
  const model = modelName(raw.model);
  if (model === undefined || (model && !isModelCompatibleWithRunner(raw.runner, model))) return;
  return { runner: raw.runner, model };
}

function profilePatch(raw: unknown, preset = false): RunnerModelProfilePatch | undefined {
  if (!isPlainObject(raw)) return;
  return defined({
    triageModel: modelName(raw.triageModel),
    investigateModel: modelName(raw.investigateModel),
    economyWorkerModel: raw.economyWorkerModel === null ? null : modelName(raw.economyWorkerModel),
    heavyWorkerModel: raw.heavyWorkerModel === null ? null : modelName(raw.heavyWorkerModel),
    workerModelByTrack: entries(raw.workerModelByTrack, modelName, preset ? ['A', 'B'] : WORK_ORDER_TRACKS),
    highRiskReviewModel: modelName(raw.highRiskReviewModel)?.slice(0, 120),
    selfHealModel: preset ? undefined : modelName(raw.selfHealModel),
  });
}

function mergeProfile(base: RunnerModelProfilePatch = {}, patch: RunnerModelProfilePatch = {}): RunnerModelProfilePatch {
  return defined({
    ...base, ...patch,
    workerModelByTrack: defined({ ...base.workerModelByTrack, ...patch.workerModelByTrack }),
  }) ?? {};
}

function mergeProfiles(
  base: DispatchPolicyPatch['runnerProfiles'] = {},
  patch: DispatchPolicyPatch['runnerProfiles'] = {},
): DispatchPolicyPatch['runnerProfiles'] {
  const merged: Record<string, RunnerModelProfilePatch> = {};
  for (const runner of runners) {
    const value = mergeProfile(base?.[runner], patch?.[runner]);
    if (Object.keys(value).length) merged[runner] = value;
  }
  return defined(merged);
}

function appPatch(raw: unknown, parseRoute = modelTarget): AppPolicyOverride | undefined {
  if (!isPlainObject(raw)) return;
  const t = raw.triage, d = raw.dispatch;
  const triage = isPlainObject(t) ? defined({
    enabled: bool(t.enabled), engine: oneOf(t.engine, ['runner', 'agy-acp', 'heuristic']), model: modelName(t.model),
    maxSessionTurns: integer(t.maxSessionTurns, 1, 200), maxAttempts: integer(t.maxAttempts, 1, 5),
    includeScreenshot: bool(t.includeScreenshot), autoCloseNoise: bool(t.autoCloseNoise),
    autoReplyNeedsInfo: bool(t.autoReplyNeedsInfo), autoRunBugfix: bool(t.autoRunBugfix),
    autoAppendRex: bool(t.autoAppendRex), autonomousDefault: bool(t.autonomousDefault), autoCheck: bool(t.autoCheck),
    intakeMode: oneOf(t.intakeMode, ['legacy', 'shadow', 'live']),
    promptAppend: text(t.promptAppend), injectSkills: strings(t.injectSkills),
  }) : undefined;
  const dispatch = isPlainObject(d) ? defined({
    defaultTarget: oneOf(d.defaultTarget, ['acp-worker', 'rex', 'manual']),
    runner: oneOf(d.runner, runners), runnerCommand: nullable(d.runnerCommand),
    investigateModel: modelName(d.investigateModel),
    economyWorkerModel: nullable(d.economyWorkerModel), heavyWorkerModel: nullable(d.heavyWorkerModel),
    workerModelByTrack: entries(d.workerModelByTrack, modelName, WORK_ORDER_TRACKS),
    modelRoutes: entries(d.modelRoutes, parseRoute, modelRoles),
    runnerProfiles: entries(d.runnerProfiles, profilePatch, runners),
    injectSkillsByRoute: entries(d.injectSkillsByRoute, strings, TRIAGE_ROUTES),
    maxConcurrentWorkers: integer(d.maxConcurrentWorkers, 1, MAX_CONCURRENT_WORKERS_LIMIT),
    workerTimeoutMs: integer(d.workerTimeoutMs, 60_000, MAX_WORKER_TIMEOUT_MS),
    allowAutoShip: bool(d.allowAutoShip), autoRecover: bool(d.autoRecover),
    recoverBudgetCny: integer(d.recoverBudgetCny, 1, 1000), shipCommand: nullable(d.shipCommand),
    deploymentCheckCommand: nullable(d.deploymentCheckCommand),
    verifyCommand: nullable(d.verifyCommand), bootstrapCommand: nullable(d.bootstrapCommand),
    generateCommand: nullable(d.generateCommand), afterMergeCommand: nullable(d.afterMergeCommand), language: oneOf(d.language, ['auto', 'zh', 'en']),
    highRiskReview: bool(d.highRiskReview), highRiskReviewModel: trimmed(d.highRiskReviewModel)?.slice(0, 120),
  }) : undefined;
  return defined({
    mode: oneOf(raw.mode, ['acp-triage', 'notify', 'direct-rex']), autoWakeRex: bool(raw.autoWakeRex),
    hooksModule: text(raw.hooksModule ?? raw.policyModule)?.trim(), triage, dispatch,
  });
}

// Parse saved choices only for storage. They never participate in resolving a running policy.
function storedAppPatch(raw: unknown): AppPolicyOverride | undefined {
  const app = isPlainObject(raw) ? defined({ ...appPatch(raw), selectedModelPreset: text(raw.selectedModelPreset)?.trim() }) : undefined;
  if (!isPlainObject(raw) || !isPlainObject(raw.modelPresets)) return app;
  const presets: Record<string, ModelPreset | null> = {};
  for (const [key, value] of Object.entries(raw.modelPresets)) {
    const name = key.trim();
    if (!name || [...name].length > 60 || name === 'prototype' || Object.hasOwn(Object.prototype, name)) continue;
    if (value === null) { presets[name] = null; continue; }
    if (!isPlainObject(value) || !isPlainObject(value.runnerProfiles) || !isPlainObject(value.modelRoutes)) continue;
    const runner = oneOf(value.runner, runners);
    if (runner) presets[name] = {
      runner,
      runnerProfiles: entries(value.runnerProfiles, p => profilePatch(p, true), runners) ?? {},
      modelRoutes: entries(value.modelRoutes, modelTarget, modelRoles) ?? {},
    };
  }
  return defined({ ...app, modelPresets: defined(presets) });
}

function selfHealPatch(raw: unknown): SelfHealPolicyPatch | undefined {
  if (!isPlainObject(raw)) return;
  return defined({
    enabled: bool(raw.enabled), autoRepair: bool(raw.autoRepair), model: trimmed(raw.model), shipboxRepoPath: nullable(raw.shipboxRepoPath),
    cooldownMs: integer(raw.cooldownMs, 0, 86_400_000), reuseWindowMs: integer(raw.reuseWindowMs, 0, 86_400_000),
    maxLaunchesPerHour: integer(raw.maxLaunchesPerHour, 1, 20),
  });
}

export function sanitizeDaemonConfigPatch(raw: unknown): DaemonLocalConfig {
  if (!isPlainObject(raw)) return {};
  const splitRaw = isPlainObject(raw.splitLimits) ? raw.splitLimits : null;
  const splitLimits = splitRaw ? defined({
    maxTotalItems: integer(splitRaw.maxTotalItems, 1, 20),
    maxSpawnTickets: integer(splitRaw.maxSpawnTickets, 0, 5),
    maxNewBacklogItems: integer(splitRaw.maxNewBacklogItems, 0, 3),
    maxScopePathsPerTicket: integer(splitRaw.maxScopePathsPerTicket, 1, 50),
    maxSummaryLength: integer(splitRaw.maxSummaryLength, 200, 10000),
  }) : undefined;
  return defined({
    ...storedAppPatch(raw), httpPort: integer(raw.httpPort, 1024, 65535), remoteUsers: strings(raw.remoteUsers), remoteDevices: strings(raw.remoteDevices), consoleFeedback: bool(raw.consoleFeedback), selfHeal: selfHealPatch(raw.selfHeal),
    sourceArchives: entries(raw.sourceArchives, strings),
    repoPaths: entries(raw.repoPaths, trimmed), perApp: entries(raw.perApp, storedAppPatch),
    agentFind: entries(raw.agentFind, value => isPlainObject(value) ? {
      workspace: trimmed(value.workspace) ?? '', product: trimmed(value.product) ?? '', customer: trimmed(value.customer) ?? '',
    } : bool(value) ?? trimmed(value)),
    ...(splitLimits ? { splitLimits } : {}),
  }) ?? {};
}

function mergeApp(base: AppPolicyOverride = {}, patch: AppPolicyOverride = {}): AppPolicyOverride {
  const a = base.dispatch, b = patch.dispatch;
  const presets = { ...base.modelPresets, ...patch.modelPresets };
  for (const [name, value] of Object.entries(presets)) if (value === null) delete presets[name];
  const dispatch: DispatchPolicyPatch | undefined = !a || !b ? b ?? a : defined({
    ...a, ...b,
    workerModelByTrack: defined({ ...a.workerModelByTrack, ...b.workerModelByTrack }),
    modelRoutes: defined({ ...a.modelRoutes, ...b.modelRoutes }),
    runnerProfiles: mergeProfiles(a.runnerProfiles, b.runnerProfiles),
    injectSkillsByRoute: defined({ ...a.injectSkillsByRoute, ...b.injectSkillsByRoute }),
  });
  return defined({
    ...base, ...patch, triage: defined({ ...base.triage, ...patch.triage }), dispatch,
    modelPresets: defined(presets),
  }) ?? {};
}

export function mergeDaemonConfig(base: DaemonLocalConfig, patch: DaemonLocalConfig): DaemonLocalConfig {
  const perApp = { ...base.perApp };
  for (const [id, app] of Object.entries(patch.perApp ?? {})) perApp[id] = mergeApp(perApp[id], app);
  return defined({
    ...mergeApp(base, patch), httpPort: patch.httpPort ?? base.httpPort, remoteUsers: patch.remoteUsers ?? base.remoteUsers, remoteDevices: patch.remoteDevices ?? base.remoteDevices, consoleFeedback: patch.consoleFeedback ?? base.consoleFeedback, perApp: defined(perApp),
    agentFind: defined({ ...base.agentFind, ...patch.agentFind }),
    sourceArchives: defined({ ...base.sourceArchives, ...patch.sourceArchives }),
    repoPaths: defined({ ...base.repoPaths, ...patch.repoPaths }), selfHeal: defined({ ...base.selfHeal, ...patch.selfHeal }),
  }) ?? {};
}

function completeProfile(runner: AgentRunnerKind, patch?: RunnerModelProfilePatch): RunnerModelProfile {
  const base = emptyRunnerProfile();
  const normalize = (model: string | null | undefined): string =>
    normalizeRunnerModel(runner, model ?? '');
  const normalizeNullable = (model: string | null | undefined): string | null =>
    model === null ? null : normalize(model) || null;
  const investigateModel = patch?.investigateModel !== undefined ? normalize(patch.investigateModel) : undefined;
  return {
    triageModel: normalize(patch?.triageModel ?? base.triageModel),
    ...(investigateModel ? { investigateModel } : {}),
    economyWorkerModel: normalizeNullable(patch?.economyWorkerModel === undefined ? base.economyWorkerModel : patch.economyWorkerModel),
    heavyWorkerModel: normalizeNullable(patch?.heavyWorkerModel === undefined ? base.heavyWorkerModel : patch.heavyWorkerModel),
    workerModelByTrack: {
      A: normalize(patch?.workerModelByTrack?.A ?? base.workerModelByTrack.A),
      B: normalize(patch?.workerModelByTrack?.B ?? base.workerModelByTrack.B),
      C: normalize(patch?.workerModelByTrack?.C ?? base.workerModelByTrack.C),
    },
    highRiskReviewModel: normalize(patch?.highRiskReviewModel ?? base.highRiskReviewModel),
    selfHealModel: normalize(patch?.selfHealModel ?? base.selfHealModel),
  };
}

/** A global choice may enable a configured customer. Commands always belong to the app. */
export function customerAutoShip(cfg: DaemonLocalConfig, id: string): boolean {
  const app = cfg.perApp?.[id]?.dispatch;
  return app?.shipCommand === CUSTOMER_ADOPT && path.isAbsolute(app.deploymentCheckCommand ?? '')
    && (app.allowAutoShip ?? cfg.dispatch?.allowAutoShip ?? false);
}

export function resolvePolicyForApp(cfg: DaemonLocalConfig, appId?: string): ResolvedDaemonPolicy {
  const id = appId?.trim() || null;
  // PATCH keeps null to clear a stored choice. When resolving, only a target overrides the parent.
  const activeRoute = (value: unknown) => modelTarget(value) ?? undefined;
  const app = mergeApp(appPatch(cfg, activeRoute), id ? appPatch(cfg.perApp?.[id], activeRoute) : undefined);
  const customer = id && typeof cfg.agentFind?.[id] === 'object';
  const adoption = customer && cfg.perApp?.[id]?.dispatch?.shipCommand === CUSTOMER_ADOPT
    ? cfg.perApp[id].dispatch : undefined;
  const triage = { ...DEFAULT_TRIAGE_POLICY, ...app.triage };
  const dispatch = app.dispatch;
  const runner = dispatch?.runner ?? (triage.engine === 'agy-acp' ? 'agy-acp' : DEFAULT_AGENT_RUNNER);
  const legacySelfHeal = { ...DEFAULT_SELF_HEAL_POLICY, ...selfHealPatch(cfg.selfHeal) };
  // Local Amp has no legacy profile. Old provider/name fields belong to other tools such as Pi.
  const legacyProfile: RunnerModelProfilePatch | undefined = runner === 'amp' || dispatch?.runnerProfiles?.[runner]
    ? undefined
    : {
      triageModel: triage.model,
      ...(dispatch?.investigateModel !== undefined ? { investigateModel: dispatch.investigateModel } : {}),
      economyWorkerModel: dispatch?.economyWorkerModel,
      heavyWorkerModel: dispatch?.heavyWorkerModel,
      workerModelByTrack: dispatch?.workerModelByTrack,
      highRiskReviewModel: dispatch?.highRiskReviewModel,
      selfHealModel: legacySelfHeal.model,
    };
  const profiles: Record<string, RunnerModelProfile> = {};
  for (const candidate of runners) {
    const explicit = dispatch?.runnerProfiles?.[candidate];
    if (explicit || candidate === runner || candidate === 'pi') {
      profiles[candidate] = completeProfile(candidate, explicit ?? (candidate === runner ? legacyProfile : undefined));
    }
  }
  const activeProfile = profiles[runner] ?? completeProfile(runner, legacyProfile);
  profiles[runner] = activeProfile;
  const judge = dispatch?.modelRoutes?.triage;
  // A previous AGY engine selects the default only when no runner was configured.
  const engine = triage.engine === 'heuristic' ? 'heuristic' : (judge?.runner ?? runner) === 'agy-acp' ? 'agy-acp' : 'runner';
  const selfHealModel = activeProfile.selfHealModel || (runner === 'amp' ? '' : normalizeRunnerModel(runner, legacySelfHeal.model));
  return {
    appId: id, mode: app.mode ?? 'notify', autoWakeRex: !customer && (app.autoWakeRex ?? false),
    httpPort: integer(cfg.httpPort, 1024, 65535) ?? DEFAULT_DAEMON_HTTP_PORT,
    // A shared working directory alone can never identify the right customer or Rex conversation.
    hooksModule: customer ? null : app.hooksModule || null,
    triage: { ...triage, engine, model: judge?.model ?? activeProfile.triageModel, autoAppendRex: !customer && triage.autoAppendRex },
    dispatch: {
      ...DEFAULT_DISPATCH_POLICY, ...dispatch, runner,
      ...(customer ? {
        allowAutoShip: customerAutoShip(cfg, id), afterMergeCommand: null,
        bootstrapCommand: cfg.perApp?.[id]?.dispatch?.bootstrapCommand ?? null,
        generateCommand: cfg.perApp?.[id]?.dispatch?.generateCommand ?? null,
        verifyCommand: cfg.perApp?.[id]?.dispatch?.verifyCommand ?? null,
        shipCommand: adoption?.shipCommand ?? null,
        deploymentCheckCommand: adoption?.deploymentCheckCommand ?? null,
      } : {}),
      investigateModel: activeProfile.investigateModel,
      economyWorkerModel: activeProfile.economyWorkerModel,
      heavyWorkerModel: activeProfile.heavyWorkerModel,
      workerModelByTrack: activeProfile.workerModelByTrack,
      highRiskReviewModel: activeProfile.highRiskReviewModel,
      runnerProfiles: profiles,
      injectSkillsByRoute: { ...DEFAULT_SKILLS_BY_ROUTE, ...dispatch?.injectSkillsByRoute },
    },
    selfHeal: { ...legacySelfHeal, model: selfHealModel },
  };
}

export async function resolveHooksExecution(cfgPath: string, appId: string | null | undefined, ctx: ExecutionResolveContext, logger?: DaemonLogger) {
  const policy = resolvePolicyForApp(loadDaemonLocalConfig(cfgPath), appId ?? undefined);
  const hooksPath = policy.hooksModule;
  if (!hooksPath) return null;
  try {
    const hooks = await loadDaemonHooks(hooksPath);
    return hooks?.resolveExecution ? await hooks.resolveExecution(ctx) : null;
  } catch (err) {
    logger?.warn('Daemon hooks.resolveExecution failed; falling back to default execution', {
      appId: appId ?? null, error: errMsg(err),
    });
    return null;
  }
}

/** Agents that a person can continue in a terminal, in the order to look for one when the project uses none of them. */
const interactiveBins = { 'agy-acp': 'agy', claude: 'claude', codex: 'codex', pi: 'pi', amp: 'amp' } as const satisfies Partial<Record<AgentRunnerKind, string>>;
export type RexInteractiveRunner = keyof typeof interactiveBins;

const isInteractiveRunner = (runner: AgentRunnerKind): runner is RexInteractiveRunner => runner in interactiveBins;

/** The agent for a conversation with a person. A custom command and a remote agent have no terminal interface. */
export const interactiveRunner = (runner: AgentRunnerKind): RexInteractiveRunner => isInteractiveRunner(runner) ? runner
  : (Object.keys(interactiveBins) as RexInteractiveRunner[]).find(kind => Bun.which(interactiveBins[kind])) ?? 'agy-acp';

export interface RexTakeoverTarget {
  readonly rexRunner: RexInteractiveRunner;
  readonly resumeSessionId: string | null;
  readonly model: string;
  readonly launcherModel: string;
}

type WorkerModelDispatch = Pick<
  DispatchPolicyConfig,
  'runner' | 'economyWorkerModel' | 'heavyWorkerModel' | 'workerModelByTrack' | 'runnerProfiles'
>;

export function selectInvestigateModel(
  dispatch: Pick<DispatchPolicyConfig, 'runner' | 'investigateModel' | 'economyWorkerModel' | 'workerModelByTrack'>,
  triageModel?: string,
): string {
  const picked = dispatch.investigateModel?.trim()
    || dispatch.economyWorkerModel?.trim()
    || dispatch.workerModelByTrack.B?.trim()
    || triageModel?.trim()
    || '';
  return normalizeRunnerModel(dispatch.runner, picked) || picked;
}

export function selectWorkerModel(
  dispatch: WorkerModelDispatch,
  order: Pick<WorkOrderRecord, 'track' | 'workerTier'>,
  runnerOverride?: AgentRunnerKind,
): string {
  const targetRunner = runnerOverride ?? dispatch.runner;
  const overridden = targetRunner !== dispatch.runner;
  const source = overridden ? (dispatch.runnerProfiles?.[targetRunner] ?? completeProfile(targetRunner)) : dispatch;
  const picked = order.workerTier === 'economy' && source.economyWorkerModel
    ? source.economyWorkerModel
    : order.workerTier === 'heavy' && source.heavyWorkerModel
      ? source.heavyWorkerModel
      : source.workerModelByTrack[order.track];
  return overridden ? normalizeRunnerModel(targetRunner, picked) : picked;
}

export function resolveEffectiveWorkerTier(
  dispatch: WorkerModelDispatch,
  order: Pick<WorkOrderRecord, 'track' | 'workerTier'>,
  workerModel?: string | null,
  runnerOverride?: AgentRunnerKind,
): WorkerTier {
  if (order.workerTier) return order.workerTier;
  const m = workerModel?.trim();
  if (!m) return 'standard';
  const targetRunner = runnerOverride ?? dispatch.runner;
  const overridden = targetRunner !== dispatch.runner;
  const source = overridden ? (dispatch.runnerProfiles?.[targetRunner] ?? completeProfile(targetRunner)) : dispatch;
  const norm = (val: string | null | undefined) => (val ? (overridden ? normalizeRunnerModel(targetRunner, val) : val.trim()) : null);
  const ecoModel = norm(source.economyWorkerModel);
  const heavyModel = norm(source.heavyWorkerModel);
  const trackModel = norm(source.workerModelByTrack[order.track]);
  if (ecoModel && m === ecoModel && ecoModel !== trackModel && ecoModel !== heavyModel) return 'economy';
  if (heavyModel && m === heavyModel && heavyModel !== trackModel && heavyModel !== ecoModel) return 'heavy';
  return 'standard';
}

/** A takeover continues the same work, so it keeps the model that the order already used. */
export function resolveRexTakeoverTarget(
  wo: Pick<WorkOrderRecord, 'workerRunner' | 'workerModel' | 'acpSessionId' | 'track' | 'workerTier'>,
  policyDispatch: WorkerModelDispatch,
  forceNew = false,
): RexTakeoverTarget {
  const legacyUntypedSession = !wo.workerRunner && !wo.workerModel?.trim() && Boolean(wo.acpSessionId);
  const orderRunner = legacyUntypedSession ? 'agy-acp' : resolveOrderRunner(wo, policyDispatch.runner);
  const interactive = isInteractiveRunner(orderRunner);
  const rexRunner = interactive ? orderRunner : interactiveRunner(policyDispatch.runner);
  const resumeSessionId = !forceNew && interactive && wo.acpSessionId ? wo.acpSessionId : null;
  const model = interactive && isModelCompatibleWithRunner(rexRunner, wo.workerModel)
    ? wo.workerModel!.trim()
    : rexRunner === 'agy-acp' ? '' : normalizeRunnerModel(rexRunner, selectWorkerModel(policyDispatch, wo, rexRunner));
  const launcherModel = model || (rexRunner === 'agy-acp'
    ? normalizeRunnerModel('agy-acp', selectWorkerModel(policyDispatch, wo, 'agy-acp'))
    : '');
  return { rexRunner, resumeSessionId, model, launcherModel };
}

export function resolveDaemonConfigPath(homeDir?: string): string {
  const override = resolveHomeScopedEnv('SHIPBOX_DAEMON_CONFIG_PATH', homeDir);
  return override ? path.resolve(override) : path.join(resolveHomeDir(homeDir), '.config', 'shipbox', 'daemon.json');
}

export function loadDaemonLocalConfig(configPath = resolveDaemonConfigPath()): DaemonLocalConfig {
  if (!existsSync(configPath)) return {};
  try { return sanitizeDaemonConfigPatch(JSON.parse(readFileSync(configPath, 'utf8')) as unknown); } catch { return {}; }
}

export function saveDaemonLocalConfig(cfg: DaemonLocalConfig, configPath = resolveDaemonConfigPath()): void {
  assertNotLiveStateInTest(configPath);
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

export function resolveDaemonHttpPort(homeDir?: string, explicitPort?: number, appId?: string): number {
  const validPort = (n: number): number | null => (Number.isInteger(n) && n >= 0 && n <= 65535 ? n : null);
  if (explicitPort !== undefined && validPort(explicitPort) !== null) return explicitPort;
  const rawEnvPort = resolveHomeScopedEnv('SHIPBOX_DAEMON_HTTP_PORT', homeDir);
  const envPort = rawEnvPort ? validPort(Number(rawEnvPort)) : null;
  return envPort ?? resolvePolicyForApp(loadDaemonLocalConfig(resolveDaemonConfigPath(homeDir)), appId).httpPort;
}
