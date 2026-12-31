// 流程图上的开关和 daemon.json 之间的换算。
import { isModelCompatibleWithRunner, type AppPolicyOverride, type DaemonLocalConfig, type ResolvedDaemonPolicy } from '@shipbox/daemon/client';
import type { Flip, Num, Patch, Pick, Rules, Text } from './types';

export interface PolicyResponse {
  readonly config: DaemonLocalConfig;
  readonly resolved: ResolvedDaemonPolicy;
  /** 安装版没有源码，不能自动修复自己。 */
  readonly selfRepairable: boolean;
  readonly availableModels: readonly string[];
  readonly modelLabels?: Readonly<Record<string, string>>;
  readonly modelDiscovery?: Rules['discovery'];
  readonly modelsByRunner?: Readonly<Partial<Record<string, readonly string[]>>>;
}

type Fields = NonNullable<AppPolicyOverride['triage']> & NonNullable<AppPolicyOverride['dispatch']>;
const triageFlips = { append: 'autoAppendRex', autoCheck: 'autoCheck', answer: 'autoReplyNeedsInfo', noise: 'autoCloseNoise', shots: 'includeScreenshot', fixBugs: 'autoRunBugfix', improve: 'autonomousDefault' } as const satisfies Partial<Record<Flip, keyof Fields>>;
const dispatchFlips = { review: 'highRiskReview', autoShip: 'allowAutoShip', recover: 'autoRecover' } as const satisfies Partial<Record<Flip, keyof Fields>>;
const healFlips = { heal: 'enabled', repair: 'autoRepair' } as const satisfies Partial<Record<Flip, string>>;
const commands = { setup: 'bootstrapCommand', generate: 'generateCommand', verify: 'verifyCommand', merged: 'afterMergeCommand', ship: 'shipCommand', live: 'deploymentCheckCommand' } as const satisfies Partial<Record<Text, keyof Fields>>;
const keys = <T extends object>(o: T) => Object.keys(o) as (keyof T)[];

export function readRules({ config, resolved, selfRepairable, availableModels, modelLabels, modelsByRunner, modelDiscovery }: PolicyResponse, app: string): Rules {
  const { triage: t, dispatch: d, selfHeal: h } = resolved;
  const local = config.perApp?.[app];
  const mine = local?.dispatch?.runnerProfiles?.[d.runner];
  const flip = (map: object, from: object, set: object | undefined) => keys(map).filter(k => Object.hasOwn(set ?? {}, map[k]));
  const models = modelsByRunner?.[d.runner] ?? availableModels.filter(m => isModelCompatibleWithRunner(d.runner, m));
  const pick: Record<Pick, string> = {
    runner: d.runner, triage: t.model, investigate: d.investigateModel ?? '', bug: d.workerModelByTrack.A, improve: d.workerModelByTrack.B, light: d.economyWorkerModel ?? '', heavy: d.heavyWorkerModel ?? '',
    review: d.highRiskReviewModel, language: d.language,
  };
  const routes = d.modelRoutes ?? {};
  for (const key of keys(routes)) if (routes[key]) pick[key] = routes[key]!.model;
  const own: string[] = [
    ...keys(local?.dispatch?.modelRoutes ?? {}).filter(key => local?.dispatch?.modelRoutes?.[key] || config.dispatch?.modelRoutes?.[key]).map(key => key === 'improve' || key === 'review' ? key + '-model' : key),
    ...flip(triageFlips, t, local?.triage), ...flip(dispatchFlips, d, local?.dispatch), ...flip(commands, d, local?.dispatch), ...(local?.mode ? ['judge'] : []),
    ...(local?.triage?.promptAppend !== undefined ? ['extra'] : []), ...(local?.dispatch?.runner ? ['runner'] : []), ...(local?.dispatch?.language ? ['language'] : []), ...(local?.dispatch?.maxConcurrentWorkers ? ['workers'] : []),
    ...(local?.dispatch?.workerTimeoutMs ? ['timeout'] : []), ...(local?.dispatch?.recoverBudgetCny ? ['budget'] : []), ...(mine?.triageModel !== undefined ? ['triage'] : []),
    ...(mine?.investigateModel !== undefined ? ['investigate'] : []), ...(mine?.workerModelByTrack?.A !== undefined ? ['bug'] : []), ...(mine?.workerModelByTrack?.B !== undefined ? ['improve-model'] : []),
    ...(mine?.economyWorkerModel !== undefined ? ['light'] : []), ...(mine?.heavyWorkerModel !== undefined ? ['heavy'] : []), ...(mine?.highRiskReviewModel !== undefined ? ['review-model'] : []),
  ];
  return {
    selfRepairable, routes, customCommand: !!d.runnerCommand?.trim(), discovery: modelDiscovery, choices: modelsByRunner ?? { [d.runner]: models }, labels: modelLabels ?? {},
    on: {
      judge: resolved.mode === 'acp-triage' && t.enabled && t.engine !== 'heuristic', append: t.autoAppendRex, autoCheck: t.autoCheck, answer: t.autoReplyNeedsInfo, noise: t.autoCloseNoise,
      shots: t.includeScreenshot, fixBugs: t.autoRunBugfix, improve: t.autonomousDefault, review: d.highRiskReview, autoShip: d.allowAutoShip, recover: d.autoRecover,
      heal: h.enabled, repair: h.autoRepair,
    },
    // 核实不挑判断的引擎，但只通知不判断时，守护进程也不核实。
    checking: resolved.mode === 'acp-triage' && t.enabled && t.autoCheck,
    pick, own, runner: d.runner, profile: d.runnerProfiles[d.runner]!, split: !!(mine ?? config.dispatch?.runnerProfiles?.[d.runner]),
    num: { workers: d.maxConcurrentWorkers, timeout: Math.round(d.workerTimeoutMs / 60_000), budget: d.recoverBudgetCny, launches: h.maxLaunchesPerHour },
    text: { extra: t.promptAppend, setup: d.bootstrapCommand ?? '', generate: d.generateCommand ?? '', verify: d.verifyCommand ?? '', merged: d.afterMergeCommand ?? '', ship: d.shipCommand ?? '', live: d.deploymentCheckCommand ?? '' },
  };
}

const chosen = <K extends string, V>(patch: Partial<Record<K, V>> | undefined, map: Partial<Record<K, string>>) =>
  Object.fromEntries(keys(patch ?? {}).filter(k => map[k as K]).map(k => [map[k as K]!, patch![k as K]]));

/** 只写改动的那几项。自己恢复里查 Shipbox 的部分所有项目共用。 */
export function writeRules(patch: Patch, now: Rules, app: string): DaemonLocalConfig {
  const { on, pick, num, text } = patch;
  const runner = (pick?.runner ?? now.runner) as Rules['runner'];
  const engine = runner === 'agy-acp' ? 'agy-acp' as const : 'runner' as const;
  const triage = {
    ...chosen(on, triageFlips), ...(on?.judge ? { enabled: true, engine } : {}), ...(pick?.runner && now.on.judge ? { engine } : {}),
    ...(text?.extra !== undefined ? { promptAppend: text.extra } : {}),
  };
  const track = { ...(pick?.bug !== undefined ? { A: pick.bug } : {}), ...(pick?.improve !== undefined ? { B: pick.improve } : {}) };
  const profile = {
    ...(pick?.investigate !== undefined ? { investigateModel: pick.investigate } : {}),
    ...(pick?.triage !== undefined ? { triageModel: pick.triage } : {}), ...(pick?.light !== undefined ? { economyWorkerModel: pick.light || null } : {}),
    ...(pick?.heavy !== undefined ? { heavyWorkerModel: pick.heavy || null } : {}), ...(pick?.review !== undefined ? { highRiskReviewModel: pick.review } : {}),
    ...(keys(track).length ? { workerModelByTrack: now.split ? track : { ...now.profile.workerModelByTrack, ...track } } : {}),
  };
  const sizes: Partial<Record<Num, number>> = num ?? {};
  const dispatch = {
    ...(patch.routes ? { modelRoutes: patch.routes } : {}),
    ...chosen(on, dispatchFlips), ...Object.fromEntries(Object.entries(chosen(text, commands)).map(([k, v]) => [k, v || null])), ...(pick?.runner ? { runner } : {}), ...(pick?.language ? { language: pick.language as ResolvedDaemonPolicy['dispatch']['language'] } : {}),
    ...(sizes.workers ? { maxConcurrentWorkers: sizes.workers } : {}), ...(sizes.timeout ? { workerTimeoutMs: sizes.timeout * 60_000 } : {}), ...(sizes.budget ? { recoverBudgetCny: sizes.budget } : {}),
    ...(keys(profile).length ? { runnerProfiles: { [runner]: now.split ? profile : { ...now.profile, ...profile } } } : {}),
  };
  const selfHeal = { ...chosen(on, healFlips), ...(sizes.launches ? { maxLaunchesPerHour: sizes.launches } : {}) };
  const local: AppPolicyOverride = {
    ...(on?.judge === undefined ? {} : { mode: on.judge ? 'acp-triage' : 'notify' }), ...(keys(triage).length ? { triage } : {}), ...(keys(dispatch).length ? { dispatch } : {}),
  };
  return { ...(app ? (keys(local).length ? { perApp: { [app]: local } } : {}) : local), ...(keys(selfHeal).length ? { selfHeal } : {}) };
}
