import { reporterNote } from '@shipbox/core';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { errMsg, resolveHomeDir } from './env';
import { cleanOneLine } from './feedback-media';
import { formatOperatorNotes, formatReporterNotes, type OperatorNote } from './operator-notes';
import { projectScripts } from './package-manager';
import { triageDirectRex, type AcpTriagePluginOptions } from './plugin-acp-triage';
import { resolvePolicyForApp, type RexInteractiveRunner, type RexTakeoverTarget } from './policy';
import { existingDirectory } from './repo';
import { formatResearchBriefContext } from './requirement-research';
import { handoffProbe, hostOf, resolveHandoffHost, sendToHandoff, takeoverHost, type HandoffHostOptions } from './handoff-host';
import { isTerminalRef, terminalTakeover, withdrawTerminal } from './handoff-terminal';
import { handoffWindowRef, latestHandoffOwnerRef, takesMessages } from './handoff-window';
import { agyLauncher, buildAgyTrustedWorkspaceArgs, cliAgentCommand, piCommand, type InteractiveAgentOptions } from './interactive-agent';
import { buildSkillInjectionPrompt, discoverInstalledSkills, resolveSkillsForRoute } from './skills';
import { resolveDaemonDbPath } from './store';
import type { TerminalTakeover } from './client';
import type { DaemonEvent, DaemonPlugin, DispatchResult, TriageDecision, WorkOrderRecord } from './types';
import { enqueueCloudSync } from './cloud-outbox';
import { claimWorkOrderExecution, isTerminalWorkOrderStatus, transitionWorkOrder } from './work-order-transitions';
import { sanitizeWorktreeBranch } from './worktree';

export { defaultExecCmd, type ExecCmdFn, type ExecCmdResult } from './exec';
export { resolveRepoRootForApp } from './repo';
export * from './rex-live';
export * from './handoff-window';
export * from './handoff-host';
export * from './handoff-analysis';
export * from './interactive-agent';

export interface RexPluginOptions extends HandoffHostOptions, InteractiveAgentOptions, AcpTriagePluginOptions {
  readonly autoWakeRex?: boolean;
  readonly nowFn?: () => number;
}

function intakePrompt(ev: DaemonEvent, decision: TriageDecision, skills: string, append: boolean): string {
  const { threadId, appId, payload } = ev;
  const reply = ev.eventType === 'feedback.replied';
  const label = reply ? '反馈补充回复' : append ? '追加相关反馈' : '反馈总控';
  const preview = cleanOneLine(reply ? payload.bodyPreview : payload.title, 240) || decision.title;
  const reason = cleanOneLine(decision.reason ?? decision.verdict?.reason, 240);
  return [
    skills, `[Shipbox ${label}] appId=${appId} workOrder=${decision.workOrderId} threadId=${threadId}`,
    [cleanOneLine(payload.route, 140), cleanOneLine(payload.author, 60), preview, reason].filter(Boolean).join(' | '),
    `先调 feedback_get(id="${threadId}") 核对最新对话、截图和诊断，${append ? '结合当前进度继续处理' : '定位根因'}。`,
    `缺信息时用 feedback_reply(id="${threadId}", status="needs_info", quickReplies=[...]) 追问。`,
    '在独立工作区通过类型检查和测试，遵守项目交付权限。仅部署成功后才能告知上线。',
    append && `确认解决后用 feedback_update(id="${threadId}", status="resolved", resolutionNote="实际结果") 回写。`,
  ].filter(Boolean).join('\n');
}

export function createRexAgyCodexPlugin(options: RexPluginOptions): DaemonPlugin {
  const homeDir = options.homeDir ?? resolveHomeDir();
  return {
    name: 'rex-agy-codex',
    triage: (ev, ctx) => triageDirectRex(options, ev, ctx),

    async dispatch(decision, ev, { store, logger, dryRun }): Promise<DispatchResult | void> {
      const { workOrderId, route, targetRexBlockId, injectedSkills } = decision;
      const { appId, threadId } = ev;
      const owner = store.getWorkOrder(workOrderId);
      if (route === 'auto_acp' || (!owner?.manualControl && route && route !== 'escalate_rex' && route !== 'append_rex')) return;
      if (dryRun || options.dryRun) return { outcome: 'dry_run', workOrderId };
      const policy = resolvePolicyForApp(options.loadDaemonConfig(), appId);
      const autoWake = options.autoWakeRex ?? policy.autoWakeRex;
      const blockId = owner?.sessionRef;
      if (owner?.manualControl) {
        const repoRoot = decision.repoRoot ?? owner.worktreePath;
        if (ev.eventType === 'feedback.replied' && repoRoot && takesMessages(blockId) && autoWake && policy.mode !== 'notify') {
          const sent = await sendToHandoff({
            ...options, repoRoot, ref: blockId,
            line: `[Shipbox 反馈补充回复] ${threadId}：${cleanOneLine(ev.payload.bodyPreview, 240)}。请查看完整反馈，按人工安排继续。`,
          });
          if (sent) {
            if (owner.status === 'needs_info') {
              claimWorkOrderExecution(store, workOrderId, {
                ownerKind: 'rex', ownerRef: latestHandoffOwnerRef(store, workOrderId) ?? blockId,
                acpSessionId: owner.acpSessionId, workerModel: owner.workerModel,
                sessionRef: blockId, trigger: 'followup', expectedEpoch: owner.executionEpoch, status: 'in_progress',
              });
            }
            return { outcome: 'appended_rex', workOrderId, rexBlockId: blockId };
          }
        }
        const latest = store.getWorkOrder(workOrderId);
        if (latest?.manualControl && latest.executionEpoch === owner.executionEpoch && latest.sessionRef === blockId) {
          transitionWorkOrder(store, {
            id: workOrderId, appId, title: latest.title, track: latest.track, status: 'needs_human',
            workerError: '有新回复未送达接管窗口，请查看反馈后继续。',
          }, { expectedEpoch: owner.executionEpoch });
        }
        return { outcome: 'parked_human', workOrderId };
      }

      function park(reason: string): DispatchResult {
        if (owner && !owner.activeRunId && (owner.status === 'queued' || owner.status === 'triaging')) {
          transitionWorkOrder(store, {
            id: workOrderId, appId, title: owner.title, track: owner.track, status: 'needs_human', workerError: reason,
          }, { expectedEpoch: owner.executionEpoch });
        }
        return { outcome: 'recorded_only', workOrderId };
      }
      if (!autoWake) return park('未启用自动唤起 Rex，请手动接管。');
      const repoRoot = decision.repoRoot;
      if (!repoRoot) return park('未找到项目目录。');
      const host = resolveHandoffHost({ ...options, homeDir });
      if (!host) return park('未找到 Rex。');
      const windows = host.connect(repoRoot, appId);
      const append = async (ref: string, prompt: string, sessionId?: string | null) => {
        const { target } = await windows.find(ref, sessionId);
        return target && (await windows.send(target, prompt)).ok ? target : null;
      };
      const skills = injectedSkills?.length ? buildSkillInjectionPrompt(resolveSkillsForRoute({
        route: route ?? 'escalate_rex', policySkills: injectedSkills, catalog: options.skillsCatalog ?? discoverInstalledSkills(homeDir),
      })) : '';
      const orch = store.getOrchestrator(appId);
      let outcome: 'appended_rex' | 'woke_existing' | 'spawned_new' = 'appended_rex';
      let pane;
      try {
        if (route === 'append_rex' && targetRexBlockId) {
          pane = await append(targetRexBlockId, intakePrompt(ev, decision, skills, true), decision.targetRexSessionId);
        }
        if (!pane) {
          const prompt = intakePrompt(ev, decision, skills, false);
          const warm = orch?.rexBlockId && path.resolve(orch.repoRoot) === path.resolve(repoRoot)
            ? await append(orch.rexBlockId, prompt) : null;
          outcome = warm ? 'woke_existing' : 'spawned_new';
          pane = warm ?? await windows.open(`反馈总控 · ${appId}`, [await agyLauncher({ ...options, homeDir }, { appId }), '-i', prompt], false);
        }
      } catch (e) {
        return park(`${host.name} 交付失败：${errMsg(e)}`);
      }

      const rexBlockId = pane.blockId;
      const rexWindowId = pane.windowId ?? (outcome === 'woke_existing' ? orch?.rexWindowId ?? null : null);
      const sessionRef = rexBlockId ?? handoffWindowRef(rexWindowId);
      const order = owner ?? transitionWorkOrder(store, {
        id: workOrderId, appId, title: decision.title, status: 'in_progress', track: decision.track, threadIds: [threadId],
      });
      if (!order.activeRunId || order.sessionRef !== sessionRef) {
        claimWorkOrderExecution(store, workOrderId, {
          expectedEpoch: order.executionEpoch, ownerKind: 'rex', ownerRef: sessionRef, trigger: 'rex', manualControl: false, status: 'in_progress',
        });
      }
      if (outcome !== 'appended_rex') {
        store.upsertOrchestrator({
          appId, repoRoot, rexWindowId, rexBlockId, lastDispatchedAt: new Date(options.nowFn?.() ?? Date.now()).toISOString(),
        });
      }
      const progressNote = outcome !== 'appended_rex' ? reporterNote('arranging')
        : ev.eventType === 'feedback.replied' ? reporterNote('sessionNotified') : reporterNote('sessionLinked');
      await enqueueCloudSync({
        store, inbox: options.inbox ?? null, workOrderId, threadIds: [...new Set([threadId, ...order.threadIds])],
        action: 'update_status', payload: { status: 'in_progress', progressNote }, flushNow: Boolean(options.inbox), logger,
      }).catch(error => logger.warn('Rex progress sync failed', { workOrderId, error: errMsg(error) }));
      return { outcome, workOrderId, rexWindowId, rexBlockId, sessionRef };
    },
  };
}

export interface AttachWorkOrderInRexOptions extends HandoffHostOptions, InteractiveAgentOptions {
  readonly workOrder: WorkOrderRecord; readonly repoRoot: string;
  readonly ownerRef?: string | null;
  readonly customerWorkspace?: string;
  readonly forceNew?: boolean; readonly skillPrompt?: string;
  readonly resumePrompt?: string; readonly autoContinue?: boolean; readonly handedOffFromWorker?: boolean;
  readonly allowAutoShip?: boolean;
  readonly discussionBrief?: string;
  readonly diagnosticLines?: readonly string[];
  readonly takeoverTarget: RexTakeoverTarget;
}
export interface AttachWorkOrderInRexResult {
  readonly outcome: 'resumed_acp' | 'woke_existing' | 'spawned_new';
  readonly rexWindowId: string | null; readonly rexBlockId: string | null; readonly acpSessionId: string | null;
  readonly runner?: RexInteractiveRunner;
  readonly model?: string | null;
  /** Set when the person has to run a command in their own terminal. */
  readonly terminal?: TerminalTakeover | null;
}

function buildRexShipAction(woId: string, allowAutoShip = false): string {
  const action = allowAutoShip ? '直接执行' : '询问是否执行';
  return `${action} \`shipbox daemon ship ${woId}\`。不要另行合入或推送，按命令回执汇报，仅在确认部署后告知用户已上线`;
}

export function buildRexNotesPrompt(
  wo: WorkOrderRecord, notes: readonly Pick<OperatorNote, 'body' | 'sourceThreadId' | 'files' | 'origin'>[], allowAutoShip: boolean,
): string {
  const body = [formatOperatorNotes(notes, true), formatReporterNotes(notes)].filter(Boolean).join(' ');
  if (!body) return '';
  // Rex terminal input must fit on one line.
  const prompt = `[Shipbox workOrder=${wo.id}] ${body.replace(/\s+/g, ' ')}`;
  if (!isTerminalWorkOrderStatus(wo.status)) return prompt;
  return `${prompt}。先核对上次处理结果，如需改代码，验证并提交到分支 ${sanitizeWorktreeBranch(wo.id)} 后，请${buildRexShipAction(wo.id, allowAutoShip)}。`;
}

function handoffPrompt(wo: WorkOrderRecord, opts: AttachWorkOrderInRexOptions, resume: boolean): string | undefined {
  const custom = opts.resumePrompt?.trim();
  if (!custom && (opts.autoContinue === false || isTerminalWorkOrderStatus(wo.status))) return;
  if (resume && custom) return custom;
  if (resume && wo.status === 'ready_review' && !wo.worktreePath) {
    return '[Shipbox 接管] 原工作区已清理。先核对上轮结论和反馈，无需改代码可回复用户并结单，否则说明待办。';
  }
  const ship = buildRexShipAction(wo.id, opts.allowAutoShip);
  const error = cleanOneLine(wo.workerError, 400);
  if (resume) {
    const task = opts.handedOffFromWorker ? '从中断处继续' : wo.status === 'ready_review' ? '核对待验收改动和交付失败原因' : '检查当前进度';
    return `[Shipbox 接管] 后台已停，${task}。${error} 验证并提交后，请${ship}。`;
  }
  const thread = wo.primaryThreadId ?? wo.threadIds[0];
  return [
    opts.skillPrompt, `[Shipbox 接管] appId=${wo.appId} workOrder=${wo.id} track=${wo.track} ${wo.title}`,
    wo.acceptance && `验收条件：${wo.acceptance}`,
    wo.triageReason, formatResearchBriefContext(wo.workerSummary, 1200) ?? wo.workerSummary?.slice(0, 600), opts.discussionBrief, error, ...opts.diagnosticLines ?? [], custom,
    thread && `先调 feedback_get(id="${thread}") 查看完整反馈与诊断。`,
    `请在当前工作区验证并提交到分支 ${sanitizeWorktreeBranch(wo.id)} 后，${ship}。`,
  ].filter(Boolean).join('\n');
}

export async function attachWorkOrderInRex(opts: AttachWorkOrderInRexOptions): Promise<AttachWorkOrderInRexResult> {
  const wo = opts.workOrder;
  const worktree = existingDirectory(wo.worktreePath, opts.homeDir);
  if (wo.worktreePath && !worktree) throw new Error('无法确认原工作区，请先核对工单的工作目录。');
  const cwd = worktree ?? opts.repoRoot;
  const label = `接管 · ${wo.appId}`;

  const homeDir = resolveHomeDir(opts.homeDir);
  const host = hostOf(wo.sessionRef, opts) ?? takeoverHost(opts);
  const windows = host.connect(cwd, wo.appId);
  // An unused command can be replaced by one that includes the new message.
  if (opts.resumePrompt?.trim() && isTerminalRef(wo.sessionRef)) withdrawTerminal(homeDir, wo.sessionRef);
  if ((!opts.forceNew || wo.manualControl) && takesMessages(wo.sessionRef)) {
    const { target, complete } = await windows.find(wo.sessionRef);
    if (target) {
      await windows.focus(target).catch(() => {});
      const prompt = opts.resumePrompt?.trim();
      if (prompt && !(await windows.send(target, prompt)).ok) throw new Error(`未能送达原 ${host.name} 窗口，请检查后重试。`);
      return {
        outcome: 'woke_existing', rexWindowId: target.windowId, rexBlockId: target.blockId, acpSessionId: wo.acpSessionId,
        terminal: terminalTakeover(homeDir, target.blockId),
      };
    }
    if (wo.manualControl && !complete) throw new Error('无法确认原接管窗口已关闭，请稍后再试。');
  }
  if (wo.manualControl && !isTerminalWorkOrderStatus(wo.status)) {
    const state = await handoffProbe(host, homeDir)(wo.sessionRef, opts.ownerRef ?? null);
    if (state !== 'closed') throw new Error(state === 'open'
      ? `原接管窗口仍在，请回到 ${host.name} 继续，或关闭原窗口后重新接管。`
      : '无法确认原接管窗口已关闭，请核对窗口后重试。');
  }

  const customer = opts.customerWorkspace;
  const target = opts.takeoverTarget;
  const resume = target.resumeSessionId;
  const task = handoffPrompt(wo, opts, !!resume);
  const prompt = customer && task
    ? [`本工单的产品工作树是 ${cwd}，客户工作树是 ${customer}。先核对两处已有改动。通用代码提交到产品工作树，本户模块、测试、配置、资料和更新说明则提交到客户工作树。禁止修改共享目录或自行部署。`,
      projectScripts(cwd).script('customer:modules') && '修改本户模块后，在产品工作树运行 bun run customer:modules 验证。', task].filter(Boolean).join('\n')
    : task;
  let effectiveAcpSessionId = resume;
  let args: string[];
  if (target.rexRunner === 'pi') {
    args = piCommand(target.model);
    if (resume) args.push('--session', resume);
    else {
      effectiveAcpSessionId = randomUUID();
      args.push('--session-id', effectiveAcpSessionId);
    }
  } else if (target.rexRunner !== 'agy-acp') {
    args = cliAgentCommand(target.rexRunner, { model: target.model, resume, prompt, customerWorkspace: customer });
  } else {
    args = ['env', '-u', 'SHIPBOX_DAEMON_DB', `SHIPBOX_LEDGER_DB=${resolveDaemonDbPath(opts.homeDir)}`];
    // Fresh AGY sessions choose their own ID after launch. Resumes already have historical billing windows.
    if (!resume) args.push(`SHIPBOX_REX_WORK_ORDER_ID=${wo.id}`);
    args.push(await agyLauncher(opts, {
      appId: wo.appId, workOrderId: wo.id, model: target.launcherModel ?? wo.workerModel,
      resumeSlot: resume ? wo.accountSlot : undefined,
    }));
    if (worktree) args.push(...buildAgyTrustedWorkspaceArgs([worktree, customer ?? opts.repoRoot]));
    if (resume) {
      if (target.model) args.push('--model', target.model);
      args.push('-r', resume);
    }
  }
  if (resume && target.rexRunner === 'codex' && process.env.SHIPBOX_CODEX_ACP_BIN?.trim()) {
    args.unshift('env', 'CODEX_HOME=' + (process.env.CODEX_HOME || path.join(homeDir, '.codex')));
  }
  if (customer) args.unshift('env', `SHIPBOX_APP_ID=${wo.appId}`, `SHIPBOX_CUSTOMER_WORKSPACE=${customer}`);
  if (prompt && target.rexRunner === 'pi') args.push('--', prompt);
  if (prompt && target.rexRunner === 'agy-acp') args.push('-i', prompt);
  const { windowId, blockId } = await takeoverHost(opts).connect(cwd, wo.appId).open(label, args);
  return {
    outcome: resume ? 'resumed_acp' : 'spawned_new',
    rexWindowId: windowId,
    rexBlockId: blockId,
    acpSessionId: effectiveAcpSessionId,
    runner: target.rexRunner,
    model: target.model || null,
    terminal: terminalTakeover(homeDir, blockId),
  };
}
