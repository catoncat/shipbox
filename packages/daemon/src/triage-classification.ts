import { type GlobalShipboxConfig } from '@shipbox/core';
import { projectResearch, suggestResearch } from './project-research';
import { intakeInstruction } from './intake-step';
import { runTriageModel, type TriageModelInput, type TriageModelResult } from './triage-model';
import { fetchThreadImageBlocks } from './feedback-media';
import { loadDaemonHooks, type ShipboxDaemonHooks } from './hooks';
import { discoverLiveRexTargets } from './handoff-host';
import type { HandoffTarget } from './handoff-window';
import { isMergeableWorkOrder } from './work-order-state';
import { buildWorkOrderContext } from './work-order-context';
import { buildSkillInjectionPrompt, discoverInstalledSkills, findMissingSkillIds, resolveSkillsForRoute,
  selectTriageAvailableSkillIds } from './skills';
import { buildTriageSystemPrompt, buildTriageUserPrompt, cleanOneLine, formatFeedbackDiagnosticsLines,
  normalizeVerdictObj } from './triage-prompt';
import type { AcpTriageVerdict, WorkOrderRecord } from './types';
import { languageRule } from './worker-protocol';
import type { Intake } from './plugin-acp-triage';

const WARNED_MISSING_SKILLS = new Set<string>();

export async function classify(ctx: Intake, fallbackTitle: string, globalConfig: GlobalShipboxConfig, repoRoot: string | null) {
  const { policy, event, appId, threadId, homeDir, feedback = null, logger, store, existing, inbox } = ctx;
  const { triage } = policy;
  const dispatch = { ...policy.dispatch, runner: policy.dispatch.modelRoutes?.triage?.runner ?? policy.dispatch.runner };
  async function attempt<T>(name: string, fn: () => T | Promise<T>) {
    try { return await fn(); }
    catch (error) { logger.warn(name + ' failed', { appId, error: String(error) }); }
  }

  const hooksPath = policy.hooksModule;
  let hooks: ShipboxDaemonHooks | null = null;
  let hookFailure: string | null = null;
  if (hooksPath) {
    try {
      hooks = await (ctx.hooksLoader ?? loadDaemonHooks)(hooksPath, repoRoot ?? undefined);
    } catch (error) {
      logger.warn('loadDaemonHooks failed', { appId, error: String(error) });
      hookFailure = '策略 Hook 加载失败，已暂停自动处理，请人工核对。';
    }
  }
  const openWorkOrders = existing ? [] : store.listOpenWorkOrders(appId).filter(o => o.id !== ctx.id && isMergeableWorkOrder(o));
  const hookCtx = { event, policy, openWorkOrders, repoRoot, feedback };
  let before: Awaited<ReturnType<NonNullable<ShipboxDaemonHooks['beforeTriage']>>> | undefined;
  if (!hookFailure && hooks?.beforeTriage) {
    try {
      before = await hooks.beforeTriage(hookCtx);
    } catch (error) {
      logger.warn('beforeTriage failed', { appId, error: String(error) });
      hookFailure = '策略 Hook beforeTriage 执行失败，已暂停自动处理，请人工核对。';
    }
  }
  const catalog = ctx.skillsCatalog ?? discoverInstalledSkills(homeDir);
  const configuredSkillIds = [...triage.injectSkills, ...Object.values(dispatch.injectSkillsByRoute).flat()];
  const missingSkills = findMissingSkillIds(configuredSkillIds, catalog);
  const missingKey = `${appId}:${missingSkills.join(',')}`;
  if (missingSkills.length && !WARNED_MISSING_SKILLS.has(missingKey)) {
    WARNED_MISSING_SKILLS.add(missingKey);
    logger.warn('Configured skills not found on disk', { appId, missingSkills });
  }
  const availableSkillIds = selectTriageAvailableSkillIds({
    catalog, configuredIds: configuredSkillIds, explicitCatalog: Boolean(ctx.skillsCatalog),
  });
  const pairCandidates = !existing && !ctx.forceWorkOrderId && event.eventType === 'feedback.created'
    && ctx.allowAutoDispatch !== false && repoRoot && policy.mode === 'acp-triage' && triage.enabled && triage.autonomousDefault
    ? new Map<string, WorkOrderRecord>() : undefined;
  const discover = ctx.discoverLiveTargets ?? discoverLiveRexTargets;
  let targets: readonly HandoffTarget[] | undefined;
  const liveTargets = async () => targets ??= await attempt('discoverLiveTargets', () => discover({ homeDir, appId, repoRoot })) ?? [];
  const useCli = triage.engine === 'runner' && dispatch.runner !== 'agy-acp';
  const skip = hookFailure ?? (before?.skipTriage ? 'Skipped ACP triage by policy hook'
    : triage.engine === 'heuristic' ? 'Heuristic engine active; routed to human review'
    : !useCli && !ctx.triagePool ? 'ACP triage pool unavailable; routed to human review' : null);
  let modelResult: TriageModelResult | undefined;
  let verdict: AcpTriageVerdict;
  if (before?.verdict) {
    verdict = normalizeVerdictObj({ ...before.verdict }, fallbackTitle);
  } else if (skip) {
    verdict = { route: 'needs_human', track: 'B', title: fallbackTitle, reason: skip };
  } else {
    const [liveRexTargets, media] = await Promise.all([
      triage.autoAppendRex ? liveTargets() : [],
      triage.includeScreenshot && inbox && feedback
        ? fetchThreadImageBlocks(inbox, threadId, feedback, logger, { maxImages: 4, maxSingleBytes: 3_145_728, maxTotalBytes: 6_291_456 })
        : null,
    ]);
    const diagnostics = formatFeedbackDiagnosticsLines(feedback);
    const query = [feedback?.title ?? fallbackTitle, feedback?.route ?? event.payload.route, diagnostics.join(' '),
      feedback?.message ?? event.payload.bodyPreview].map(value => cleanOneLine(value, 900)).join(' ');
    const source = { homeDir, hooks, feedback, logger, preview: ctx.dryRun, stage: 'triage' as const,
      order: { appId, id: existing?.id ?? ctx.id, title: fallbackTitle } };
    const evidence = await projectResearch(source);
    const text = buildTriageUserPrompt({
      event, feedback, existingWorkOrder: existing, repoRoot, liveRexTargets, availableSkillIds, diagnostics,
      imageManifestLines: media?.manifestLines,
      workOrderContext: buildWorkOrderContext({ store, appId, threadId, query, workOrderId: existing?.id, openWorkOrders, pairCandidates }),
    });
    const skills = resolveSkillsForRoute({ route: 'needs_human', policySkills: triage.injectSkills, catalog });
    const append = [triage.intakeMode === 'live' && intakeInstruction,
      existing?.kind === 'requirement' && 'Check this collected requirement only. Only reply_user C or needs_human B allowed. Never develop, merge or close.', triage.promptAppend, before?.promptAppend, buildSkillInjectionPrompt(skills), languageRule(dispatch.language)].filter(Boolean).join('\n\n');
    const systemPromptAppend = buildTriageSystemPrompt(append, triage.autonomousDefault, {
      economy: !!(dispatch.economyWorkerModel || dispatch.modelRoutes?.light), heavy: !!(dispatch.heavyWorkerModel || dispatch.modelRoutes?.heavy),
    });
    const input: TriageModelInput = {
      prompt: {
        appId, cwd: repoRoot ?? homeDir, model: before?.model?.trim() || triage.model, systemPromptAppend,
        blocks: [{ type: 'text', text: [text, evidence].filter(Boolean).join('\n\n') }, ...(media?.imageBlocks ?? [])],
        maxSessionTurns: feedback?.context?.extra?.personalApps ? 1 : triage.maxSessionTurns,
      },
      pool: useCli ? null : ctx.triagePool!, dispatch, homeDir, threadId, fallbackTitle, maxAttempts: ctx.continuation === 'retry' ? 1 : triage.maxAttempts,
      usdToCny: globalConfig.usdToCny, pricing: globalConfig, resolveExecution: hooks?.resolveExecution, cliSpawnImpl: ctx.cliSpawnImpl, logger,
    };
    modelResult = await runTriageModel(input);
    verdict = modelResult.verdict;
    if (!modelResult.failure && evidence && verdict.researchQuestion) {
      await suggestResearch(source, verdict.researchQuestion);
    }
  }

  if (!hookFailure && !modelResult?.failure && hooks?.afterTriage) {
    try {
      const after = await hooks.afterTriage({ ...hookCtx, verdict });
      if (after) verdict = normalizeVerdictObj({ ...after }, fallbackTitle);
    } catch (error) {
      logger.warn('afterTriage failed',{ appId, error:String(error) });
      if (triage.intakeMode === 'live')
        verdict = {route:'needs_human',track:'B',title:verdict.title,reason:'策略未能完成核对，请复核。'};
    }
  }
  if (verdict.route === 'auto_acp' && (verdict.track === 'C' || !verdict.acceptance)) {
    const gateReason = verdict.track === 'C'
      ? '自动派发只允许 A 或 B 轨道，已转人工复核。'
      : '自动派发需要可观察的验收条件，已转人工复核。';
    verdict = { ...verdict, route: 'needs_human', track: 'B', reason: gateReason + verdict.reason, followUp: undefined };
  }
  if (verdict.route === 'append_rex' && verdict.track === 'C') {
    verdict = { ...verdict, route: 'needs_human', track: 'B', reason: '转交 Rex 只允许 A 或 B 轨道，已转人工复核。' + verdict.reason };
  }
  const canOffer = feedback?.context?.extra?.personalApps && !feedback.delivery && feedback.kind !== 'requirement'
    && (feedback.source === 'user' || feedback.source === 'delegated');
  if (verdict.replyDraft?.plan && (!canOffer || verdict.route !== 'reply_user' || verdict.followUp)) {
    verdict = { route: 'needs_human', track: 'B', title: verdict.title, reason: '请核对个人应用的提交人和任务范围。' };
  } else if (verdict.followUp && (!canOffer || verdict.route !== 'auto_acp' || !verdict.acceptance)) {
    verdict = { ...verdict, followUp: undefined };
  }
  const mergeId = !existing && verdict.route === 'merge' && verdict.mergeIntoWorkOrderId;
  const target = mergeId ? store.getWorkOrder(mergeId) : null;
  const duplicate = target?.appId === appId && isMergeableWorkOrder(target) ? target : null;
  const rex = verdict.route === 'append_rex' && typeof ctx.daemonConfig.agentFind?.[appId] !== 'object'
    ? (await liveTargets()).find(t => t.blockId === verdict.targetRexBlockId) : undefined;
  let { route, track } = verdict;
  if (route === 'merge' && !duplicate) { route = 'needs_human'; track = 'B'; }
  if (route === 'append_rex' && !rex) { route = 'auto_acp'; if (track === 'C') track = 'A'; }

  const skills = (policySkills?: readonly string[], extraRecommended?: readonly string[]) =>
    resolveSkillsForRoute({ route, track, policySkills, extraRecommended, catalog }).map(s => s.id);
  const defaultSkills = skills(dispatch.injectSkillsByRoute[route], verdict.recommendedSkills);
  const custom = hooks?.selectSkills && await attempt('selectSkills', () =>
    hooks.selectSkills!({ event, route, track, verdict, policy, defaultSkills, availableSkillIds }));
  const injectedSkills = Array.isArray(custom) ? skills(custom) : defaultSkills;
  const ownerAlive = targets?.some(t => t.blockId === existing?.sessionRef);
  return { verdict, route, track, modelResult, duplicate, pairCandidates, rex, ownerAlive, injectedSkills };
}
