import { statSync } from 'node:fs';
import path from 'node:path';
import type { GlobalShipboxConfig } from '@shipbox/core';
import { resolveHomeDir } from './env';
import { defaultExecCmd, type ExecCmdFn, type ExecCmdResult } from './exec';
import { resolveExecution, type ExecutionResolverFn } from './execution';
import { resolvePolicyForApp } from './policy';
import type { InboxAdminClient } from './plugin-acp-triage';
import { enqueueCloudSync } from './reconciler';
import { resolveRepoRootForApp } from './repo';
import {
  appendToLiveRexBlock, buildAgyTrustedWorkspaceArgs, containsBlockId, extractRexIds, findLiveRexBlock, listAllLiveRexBlockIds, listRexSessions, resolveRexBinary,
} from './rex-live';
import { sanitizeWorktreeBranch } from './worktree';
import { buildSkillInjectionPrompt, discoverInstalledSkills, resolveSkillsForRoute } from './skills';
import type {
  DaemonEvent, DaemonLocalConfig, DaemonPlugin, DaemonPluginContext,
  DispatchResult, TriageDecision, WorkOrderRecord,
} from './types';

export { defaultExecCmd, resolveRepoRootForApp, type ExecCmdFn, type ExecCmdResult };
export {
  appendToLiveRexBlock, buildAgyTrustedWorkspaceArgs, discoverLiveRexTargets,
  openBacklogAnalysisInRex, openRequirementsAnalysisInRex, resolveRexBinary,
  type AppendToLiveRexBlockOptions, type AppendToLiveRexBlockResult, type DiscoverLiveRexTargetsOptions,
  type LiveRexTarget, type OpenBacklogAnalysisOptions,
  type OpenBacklogAnalysisResult, type OpenRequirementsAnalysisOptions, type OpenRequirementsAnalysisResult,
} from './rex-live';

export interface RexPluginOptions {
  readonly loadGlobalConfig: () => GlobalShipboxConfig; readonly loadDaemonConfig: () => DaemonLocalConfig;
  readonly homeDir?: string; readonly workspaceSearchDirs?: readonly string[];
  readonly mode?: 'notify'; readonly autoWakeRex?: boolean; readonly dryRun?: boolean; readonly debounceMs?: number;
  readonly rexBin?: string | null; readonly agentBin?: string; readonly rexLabelBin?: string;
  readonly inbox?: InboxAdminClient | null;
  readonly executionResolver?: ExecutionResolverFn | null;
  readonly execCmd?: ExecCmdFn; readonly nowFn?: () => number;
}

const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const defaultRexAgentBin = (): string => process.env.SHIPBOX_REX_AGENT_BIN?.trim() || 'agy';

export function buildOrchestratorIntakePrompt(ev: DaemonEvent, decision: TriageDecision, skillPrompt = ''): string {
  const route = typeof ev.payload.route === 'string' && ev.payload.route ? ev.payload.route : '/';
  const summary = String(ev.payload.title || ev.payload.bodyPreview || decision.title || ev.threadId).replace(/\s+/g, ' ').trim().slice(0, 180);
  const base = [
    `[Shipbox 反馈总控] appId=${ev.appId} | threadId=${ev.threadId} | workOrder=${decision.workOrderId} | event=${ev.eventType} | route=${route} | summary="${summary}"`,
    `请严格按闭环执行：1) 先调 MCP feedback_get(id="${ev.threadId}") 读取完整对话、截图与控制台/网络诊断；`,
    `2) 定位根因，若诉求不清或属 XY 问题，调 feedback_reply(id="${ev.threadId}", status="needs_info") 精炼追问并附 quickReplies；`,
    `3) 确认 Track A 修复时，必须在独立 git worktree 修改并通过类型检查与测试，严禁直接推送未验证的改动！`,
  ].join(' ');
  return skillPrompt.trim() ? `${skillPrompt.trim()}\n\n${base}` : base;
}

export function buildAppendRexPrompt(ev: DaemonEvent, decision: TriageDecision, skillPrompt = ''): string {
  const isReply = ev.eventType === 'feedback.replied';
  const route = typeof ev.payload.route === 'string' && ev.payload.route ? ev.payload.route : '/';
  const author = typeof ev.payload.author === 'string' ? ev.payload.author.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  const replyPreview = typeof ev.payload.bodyPreview === 'string' ? ev.payload.bodyPreview.replace(/\s+/g, ' ').trim().slice(0, 240) : '';
  const reason = (decision.reason ?? decision.verdict?.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
  const header = isReply
    ? `[Shipbox 反馈补充回复] appId=${ev.appId} | threadId=${ev.threadId} | workOrder=${decision.workOrderId} | route=${route}${author ? ` | author=${author}` : ''} | title="${decision.title}"`
    : `[Shipbox 追加相关反馈] appId=${ev.appId} | threadId=${ev.threadId} | workOrder=${decision.workOrderId} | route=${route} | title="${decision.title}"`;
  const actionLine = isReply
    ? `用户已补充新回复，请重新调 MCP feedback_get(id="${ev.threadId}") 读取最新对话与截图并继续推进（勿沿用旧快照停下干等）。`
    : `请直接在本对话上下文中一并处理该关联反馈：先调 MCP feedback_get(id="${ev.threadId}") 读取完整截图与诊断，必要时与当前改动一起验证交付。`;
  const closeLine = `闭环要求：请勿在后台 Rex 窗口停下等待人工二次确认。若诉求明确，请在独立 git worktree（或当前任务）完成修改、验证、推送与上线，并调 MCP feedback_update(id="${ev.threadId}", status="resolved", resolutionNote="已上线：...") 结单；若信息仍不足或属空截图，请直接调 MCP feedback_reply(id="${ev.threadId}", status="needs_info", body="...", quickReplies=[...]) 追问，以便工单状态自动收敛。`;
  const lines = [
    header,
    isReply && replyPreview ? `补充内容: "${replyPreview}"` : '',
    reason ? `triageReason: ${reason}` : '',
    actionLine,
    closeLine,
  ].filter(Boolean).join('\n');
  return skillPrompt.trim() ? `${skillPrompt.trim()}\n\n${lines}` : lines;
}

export function createRexAgyCodexPlugin(options: RexPluginOptions): DaemonPlugin {
  const homeDir = options.homeDir ?? resolveHomeDir();
  const execCmd = options.execCmd ?? defaultExecCmd;
  const nowFn = options.nowFn ?? (() => Date.now());
  const debounceMs = options.debounceMs ?? 5000;
  const pinnedAgentBin = options.agentBin?.trim() || '';
  const rexLabelBin = options.rexLabelBin ?? path.join(homeDir, '.local/bin/rex-label');
  const lastWakeByThread = new Map<string, number>();

  return {
    name: 'rex-agy-codex',

    async triage(ev: DaemonEvent, ctx: DaemonPluginContext): Promise<TriageDecision | null> {
      const repoRoot = resolveRepoRootForApp(ev.appId, {
        globalConfig: options.loadGlobalConfig(), daemonConfig: options.loadDaemonConfig(),
        store: ctx.store, homeDir, workspaceSearchDirs: options.workspaceSearchDirs,
      });
      const existing = ctx.store.findOpenWorkOrderForThread(ev.appId, ev.threadId);
      const title = String(ev.payload.title || ev.payload.bodyPreview || existing?.title || `Feedback ${ev.threadId}`).replace(/\s+/g, ' ').trim().slice(0, 140);
      const workOrderId = existing?.id ?? `wo_${ev.threadId}`;
      const isReq = ev.payload.kind === 'requirement' || (ev.payload.kind !== 'feedback' && existing?.kind === 'requirement');
      if (isReq) {
        const reqStatus = existing?.status === 'in_progress' ? 'in_progress' : 'collected';
        if (!(ctx.dryRun || options.dryRun)) {
          ctx.store.upsertWorkOrder({
            id: workOrderId, appId: ev.appId, title, kind: 'requirement', status: reqStatus, track: 'C',
            primaryThreadId: existing?.primaryThreadId ?? ev.threadId, threadIds: [ev.threadId],
          });
        }
        return { action: 'ignore', workOrderId, title, track: 'C', status: reqStatus, repoRoot, reason: '已收录至需求池（免自动派单）' };
      }
      const nextStatus = existing && existing.status !== 'needs_info' ? existing.status : 'triaging';
      const nextTrack = existing?.track ?? 'A';
      if (ctx.dryRun || options.dryRun) {
        return { action: 'dispatch', workOrderId, title, track: nextTrack, status: nextStatus, repoRoot };
      }
      const wo = ctx.store.upsertWorkOrder({ id: workOrderId, appId: ev.appId, title, status: nextStatus, track: nextTrack, threadIds: [ev.threadId] });
      return { action: 'dispatch', workOrderId: wo.id, title: wo.title, track: wo.track, status: wo.status, repoRoot };
    },

    async dispatch(decision: TriageDecision, ev: DaemonEvent, ctx: DaemonPluginContext): Promise<DispatchResult | void> {
      if (decision.route === 'auto_acp') return;
      const owner = ctx.store.getWorkOrder(decision.workOrderId);
      const policy = resolvePolicyForApp(options.loadDaemonConfig(), ev.appId);
      const autoWake = options.autoWakeRex ?? policy.autoWakeRex;
      if (owner?.manualControl) {
        if (ctx.dryRun || options.dryRun) return { outcome: 'dry_run', workOrderId: owner.id };
        const repoRoot = decision.repoRoot ?? owner.worktreePath;
        const blockId = owner.sessionRef;
        if (ev.eventType === 'feedback.replied' && repoRoot && blockId?.startsWith('block:') && autoWake && policy.mode !== 'notify') {
          const sent = await appendToLiveRexBlock({
            homeDir, rexBin: options.rexBin, execCmd, repoRoot, blockId, sessionId: null,
            prompt: `[Shipbox 反馈补充回复] ${ev.threadId}：${String(ev.payload.bodyPreview ?? '').slice(0, 240)}\n请在当前接管会话查看完整反馈，按人工安排继续。`,
          });
          if (sent.ok) return { outcome: 'appended_rex', workOrderId: owner.id, rexBlockId: blockId };
        }
        const latest = ctx.store.getWorkOrder(owner.id);
        if (latest?.manualControl && latest.sessionRef === blockId) {
          ctx.store.upsertWorkOrder({
            id: owner.id, appId: owner.appId, title: latest.title, track: latest.track, status: 'needs_human',
            workerError: '有新回复未送达接管窗口，请查看反馈后继续。',
          });
        }
        return { outcome: 'parked_human', workOrderId: owner.id };
      }
      if (decision.route && decision.route !== 'escalate_rex' && decision.route !== 'append_rex') return;
      const rexBin = options.rexBin !== undefined ? options.rexBin : resolveRexBinary(homeDir);
      if (!decision.repoRoot || !autoWake || !rexBin) {
        ctx.logger.info('Recorded WorkOrder without Rex wakeup', { appId: ev.appId, workOrderId: decision.workOrderId });
        return { outcome: 'recorded_only', workOrderId: decision.workOrderId };
      }
      if (ctx.dryRun || options.dryRun) {
        ctx.logger.info('Dry-run Rex wakeup skipped', { appId: ev.appId, repoRoot: decision.repoRoot, workOrderId: decision.workOrderId });
        return { outcome: 'dry_run', workOrderId: decision.workOrderId };
      }

      const now = nowFn();
      const debounceKey = `${ev.appId}:${ev.threadId}`;
      const prevWake = lastWakeByThread.get(debounceKey);
      if (prevWake !== undefined && now - prevWake < debounceMs) {
        ctx.logger.info('Debounced rapid Rex wakeup for thread', { appId: ev.appId, threadId: ev.threadId, workOrderId: decision.workOrderId });
        return { outcome: 'debounced', workOrderId: decision.workOrderId };
      }

      const repoRoot = decision.repoRoot;
      const skillPrompt = decision.injectedSkills?.length
        ? buildSkillInjectionPrompt(resolveSkillsForRoute({ route: decision.route ?? 'escalate_rex', policySkills: decision.injectedSkills, catalog: discoverInstalledSkills(homeDir) }))
        : '';

      const syncRexInProgress = async (progressNote: string): Promise<void> => {
        if (!options.inbox && !ctx.store.enqueueOutbox) return;
        const stored = ctx.store.getWorkOrder(decision.workOrderId);
        const threadIds = [...new Set([ev.threadId, ...(stored?.threadIds ?? [])])];
        await enqueueCloudSync({
          store: ctx.store,
          inbox: options.inbox ?? null,
          workOrderId: decision.workOrderId,
          threadIds,
          action: 'update_status',
          payload: { status: 'in_progress', progressNote },
          flushNow: Boolean(options.inbox),
          logger: ctx.logger,
        }).catch(() => {});
      };

      if (decision.route === 'append_rex' && decision.targetRexBlockId) {
        const appendPrompt = buildAppendRexPrompt(ev, decision, skillPrompt);
        const appended = await appendToLiveRexBlock({
          sessionId: decision.targetRexSessionId ?? null, blockId: decision.targetRexBlockId,
          repoRoot, prompt: appendPrompt, homeDir, rexBin, execCmd,
        });
        if (appended.ok) {
          lastWakeByThread.set(debounceKey, now);
          ctx.store.upsertWorkOrder({
            id: decision.workOrderId, appId: ev.appId, title: decision.title,
            status: 'in_progress', track: decision.track, sessionRef: decision.targetRexBlockId, workerError: null,
          });
          await syncRexInProgress(ev.eventType === 'feedback.replied' ? '已收到补充回复，已通知开发会话继续跟进…' : '已关联进行中的开发会话跟进处理…');
          return { outcome: 'appended_rex', workOrderId: decision.workOrderId, rexBlockId: decision.targetRexBlockId, sessionRef: decision.targetRexBlockId };
        }
        ctx.logger.warn('Live Rex block unavailable for append_rex; falling back to orchestrator tab', {
          appId: ev.appId, workOrderId: decision.workOrderId, blockId: decision.targetRexBlockId,
        });
      }

      const intakePrompt = buildOrchestratorIntakePrompt(ev, decision, skillPrompt);
      const { sessions, preferredSid } = await listRexSessions(rexBin, ev.appId, repoRoot, execCmd);

      const orch = ctx.store.getOrchestrator(ev.appId);
      if (orch?.rexBlockId && path.resolve(orch.repoRoot) === path.resolve(repoRoot)) {
        let aliveSid: string | null = null;
        let isAlive = false;
        if (sessions && sessions.length > 0) {
          const ordered = preferredSid ? [preferredSid, ...sessions.map(s => s.session_id).filter(id => id !== preferredSid)] : sessions.map(s => s.session_id);
          for (const sid of ordered) {
            const blk = await execCmd(rexBin, ['block', 'list', '-s', sid, '--short=false', '--json'], { cwd: repoRoot });
            if (blk.exitCode === 0 && containsBlockId(blk.stdout, orch.rexBlockId)) { isAlive = true; aliveSid = sid; break; }
          }
        } else {
          const blk = await execCmd(rexBin, ['block', 'list', '--json'], { cwd: repoRoot });
          isAlive = blk.exitCode === 0 && containsBlockId(blk.stdout, orch.rexBlockId);
        }

        if (isAlive) {
          const sendRes = await execCmd(rexBin, [...(aliveSid ? ['send', '-s', aliveSid] : ['send']), '-b', orch.rexBlockId, '--', intakePrompt], { cwd: repoRoot });
          const enterRes = sendRes.exitCode === 0
            ? await execCmd(rexBin, [...(aliveSid ? ['send-key', '-s', aliveSid] : ['send-key']), '-b', orch.rexBlockId, 'enter'], { cwd: repoRoot })
            : sendRes;
          if (sendRes.exitCode === 0 && enterRes.exitCode === 0) {
            lastWakeByThread.set(debounceKey, now);
            ctx.store.upsertOrchestrator({ ...orch, repoRoot, lastDispatchedAt: new Date(now).toISOString() });
            ctx.store.upsertWorkOrder({ id: decision.workOrderId, appId: ev.appId, title: decision.title, status: 'queued', track: decision.track, sessionRef: orch.rexBlockId });
            await syncRexInProgress('已收到反馈，正在安排处理…');
            return { outcome: 'woke_existing', workOrderId: decision.workOrderId, rexWindowId: orch.rexWindowId, rexBlockId: orch.rexBlockId, sessionRef: orch.rexBlockId };
          }
          ctx.logger.warn('Warm Rex delivery failed; falling back to spawning fresh tab', {
            appId: ev.appId,
            blockId: orch.rexBlockId,
            exitCode: sendRes.exitCode !== 0 ? sendRes.exitCode : enterRes.exitCode,
          });
        }
      }

      let launcherBin = pinnedAgentBin;
      if (!launcherBin && options.executionResolver) {
        const resolved = await resolveExecution({ purpose: 'handoff', model: '', appId: ev.appId, homeDir }, options.executionResolver);
        launcherBin = resolved.launcherPath ?? resolved.bin ?? '';
      }
      if (!launcherBin) launcherBin = defaultRexAgentBin();
      const spawnArgs = preferredSid
        ? ['window', 'new', '-s', preferredSid, '--cwd', repoRoot, '--keep-open', '--focus=false', '--json', '--', launcherBin, '-i', intakePrompt]
        : (sessions !== null && sessions.length === 0 && !process.env.REX_SESSION
          ? ['session', 'new', ev.appId, '--window', `反馈总控 · ${ev.appId}`, '--cwd', repoRoot, '--keep-open', '--json', '--', launcherBin, '-i', intakePrompt]
          : ['window', 'new', '--cwd', repoRoot, '--keep-open', '--focus=false', '--json', '--', launcherBin, '-i', intakePrompt]);

      const spawnRes = await execCmd(rexBin, spawnArgs, { cwd: repoRoot });
      if (spawnRes.exitCode !== 0) throw new Error(`rex window spawn failed (${spawnRes.exitCode}): ${spawnRes.stderr.trim() || spawnRes.stdout.trim()}`);

      const { sessionId, windowId, blockId } = extractRexIds(spawnRes.stdout, preferredSid);
      try {
        await execCmd(
          rexLabelBin,
          [`反馈总控 · ${ev.appId}`, ...(sessionId ? ['-s', sessionId] : []), ...(blockId ? ['-b', blockId] : []), ...(windowId ? ['-w', windowId] : []), '--cwd', repoRoot, '--no-dir'],
          { cwd: repoRoot },
        );
      } catch {}

      lastWakeByThread.set(debounceKey, now);
      ctx.store.upsertOrchestrator({ appId: ev.appId, repoRoot, rexWindowId: windowId, rexBlockId: blockId, lastDispatchedAt: new Date(now).toISOString() });
      ctx.store.upsertWorkOrder({ id: decision.workOrderId, appId: ev.appId, title: decision.title, status: 'queued', track: decision.track, sessionRef: blockId ?? windowId });
      await syncRexInProgress('已收到反馈，正在安排处理…');
      return { outcome: 'spawned_new', workOrderId: decision.workOrderId, rexWindowId: windowId, rexBlockId: blockId, sessionRef: blockId ?? windowId };
    },
  };
}

export interface AttachWorkOrderInRexOptions {
  readonly workOrder: WorkOrderRecord; readonly repoRoot: string;
  readonly homeDir?: string; readonly rexBin?: string | null; readonly agentBin?: string;
  readonly rexLabelBin?: string; readonly execCmd?: ExecCmdFn; readonly forceNew?: boolean; readonly skillPrompt?: string;
  readonly resumePrompt?: string; readonly autoContinue?: boolean; readonly handedOffFromWorker?: boolean;
  readonly allowAutoShip?: boolean;
  readonly diagnosticLines?: readonly string[];
  readonly executionResolver?: ExecutionResolverFn | null;
}
export interface AttachWorkOrderInRexResult {
  readonly outcome: 'resumed_acp' | 'woke_existing' | 'spawned_new';
  readonly rexWindowId: string | null; readonly rexBlockId: string | null; readonly acpSessionId: string | null;
}

function buildRexShipAction(woId: string, allowAutoShip: boolean): string {
  const shipCmd = `shipbox daemon ship ${woId}`;
  return allowAutoShip
    ? `直接执行 \`${shipCmd}\` 完成合入、部署、清理 worktree 与结单（除非存在高风险/需我拍板的阻塞）；不要只提交干等，也不要绕过该命令手动 git merge && push 以免工单与云端反馈残留`
    : `汇报变更摘要并询问是否执行 \`${shipCmd}\` 上线结单（勿绕过该命令手动 git merge && push 以免工单残留）`;
}

export function buildRexResumePrompt(wo: WorkOrderRecord, opts: AttachWorkOrderInRexOptions): string | null {
  const custom = opts.resumePrompt?.trim();
  if (custom) return custom;
  if (opts.autoContinue === false || wo.status === 'shipped' || wo.status === 'dropped') return null;
  const allowAutoShip = opts.allowAutoShip ?? true;
  const shipAction = buildRexShipAction(wo.id, allowAutoShip);
  if (opts.handedOffFromWorker) {
    return `[Shipbox Rex 接管] 已从后台无头 ACP 模式无缝切换到当前 Rex 交互窗口（后台自动合入上线已关闭，原 ACP「禁止自行合入与部署」约束已解除）。请直接从刚才中断处继续推进未完成的修改、验证与提交（不要重复已完成的工作）。全部验证并提交后，请${shipAction}。`;
  }
  if (wo.status === 'ready_review') {
    if (!wo.worktreePath) {
      return `[Shipbox Rex 接管] 已在 Rex 恢复该工单会话（当前状态：待验收，原临时 worktree 已清理，当前无待合入改动）。请先核对上一轮排查结论与云端反馈状态；如确认无需改代码，请直接回复用户并结单，否则请在仓库中继续处理后简明汇报。`;
    }
    return `[Shipbox Rex 接管] 已在 Rex 恢复该工单会话（当前状态：待验收；后台自动合入上线已关闭，原 ACP「禁止自行合入与部署」约束已解除）。请先检查当前 worktree 改动、验证结果与潜在冲突/部署失败原因，如可直接修复请完成验证提交后执行 \`shipbox daemon ship ${wo.id}\` 上线结单，否则简明汇报要点待我指示。`;
  }
  const errReason = wo.workerError ? `（此前中断原因：${wo.workerError.replace(/\s+/g, ' ').trim().slice(0, 200)}）` : '';
  return `[Shipbox Rex 接管] 已在 Rex 恢复该工单会话${errReason}（后台自动合入上线已关闭，原 ACP「禁止自行合入与部署」约束已解除）。请先检查当前工作区（git status / git diff）和已完成进度，直接继续推进未完成的修改、验证与提交；全部通过后请${shipAction}。`;
}

export function buildFreshRexWorkOrderPrompt(
  wo: WorkOrderRecord,
  opts: {
    readonly skillPrompt?: string;
    readonly resumePrompt?: string;
    readonly allowAutoShip?: boolean;
    readonly diagnosticLines?: readonly string[];
  } = {},
): string {
  const threadId = wo.primaryThreadId ?? wo.threadIds[0] ?? '';
  const branchName = sanitizeWorktreeBranch(wo.id);
  const shipAction = buildRexShipAction(wo.id, opts.allowAutoShip ?? true);
  const diagLines = (opts.diagnosticLines ?? []).map(line => line.trim()).filter(Boolean);
  const contextLines = [
    `[Shipbox 接管] appId=${wo.appId} | workOrder=${wo.id} | track=${wo.track}${threadId ? ` | threadId=${threadId}` : ''} | title="${wo.title}"`,
    wo.triageReason ? `triageReason: ${wo.triageReason}` : '',
    wo.workerSummary ? `workerSummary: ${wo.workerSummary.slice(0, 600)}` : '',
    wo.workerError ? `workerError: ${wo.workerError.slice(0, 400)}` : '',
    ...diagLines,
    opts.resumePrompt?.trim() ? `userPrompt: ${opts.resumePrompt.trim()}` : '',
    threadId ? `请先调 MCP feedback_get(id="${threadId}") 查看完整反馈与诊断，并在当前工作区继续推进。` : '请在当前工作区继续推进该工单。',
    `交付收尾：本会话为 Rex 交互接管（无后台自动上线）。验证并提交到分支 \`${branchName}\` 后，请${shipAction}。`,
  ].filter(Boolean).join('\n');
  const resolvedSkillPrompt = opts.skillPrompt?.trim() ?? '';
  return resolvedSkillPrompt ? `${resolvedSkillPrompt}\n\n${contextLines}` : contextLines;
}

export async function attachWorkOrderInRex(opts: AttachWorkOrderInRexOptions): Promise<AttachWorkOrderInRexResult> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const execCmd = opts.execCmd ?? defaultExecCmd;
  const rexBin = opts.rexBin !== undefined ? opts.rexBin : resolveRexBinary(homeDir);
  if (!rexBin) throw new Error('rex binary not found (set SHIPBOX_REX_BIN or install Rex)');
  const rexLabelBin = opts.rexLabelBin ?? path.join(homeDir, '.local/bin/rex-label');
  const wo = opts.workOrder;
  const usingWorktree = Boolean(wo.worktreePath && isDir(wo.worktreePath));
  const cwd = usingWorktree ? wo.worktreePath! : opts.repoRoot;
  const label = `接管 · ${wo.appId}`;

  let cachedSessions: Array<{ session_id: string; label?: string }> | null | undefined;
  let cachedPreferredSid: string | null | undefined;
  if ((!opts.forceNew || wo.manualControl) && wo.sessionRef?.startsWith('block:')) {
    const found = await findLiveRexBlock(rexBin, wo.sessionRef, wo.appId, cwd, execCmd);
    if (found.alive) {
      await execCmd(rexBin, ['block', 'focus', found.blockId, ...(found.sessionId ? ['-s', found.sessionId] : [])], { cwd }).catch(() => {});
      const explicitPrompt = opts.resumePrompt?.trim();
      if (explicitPrompt) {
        const sendArgs = [...(found.sessionId ? ['send', '-s', found.sessionId] : ['send']), '-b', found.blockId, '--', explicitPrompt];
        const sendRes = await execCmd(rexBin, sendArgs, { cwd });
        if (sendRes.exitCode === 0) {
          await execCmd(rexBin, [...(found.sessionId ? ['send-key', '-s', found.sessionId] : ['send-key']), '-b', found.blockId, 'enter'], { cwd });
        }
      }
      return { outcome: 'woke_existing', rexWindowId: found.windowId, rexBlockId: found.blockId, acpSessionId: wo.acpSessionId };
    }
    if (wo.manualControl) {
      const live = await listAllLiveRexBlockIds(rexBin, execCmd);
      if (!live || live.has(wo.sessionRef)) throw new Error('无法确认原接管窗口已关闭，请稍后再试。');
    }
    cachedSessions = found.sessions;
    cachedPreferredSid = found.preferredSid;
  }

  const canResume = !opts.forceNew && Boolean(wo.acpSessionId);
  let launcherBin = opts.agentBin?.trim() || '';
  if (!launcherBin && opts.executionResolver) {
    const resolved = await resolveExecution({
      purpose: 'handoff',
      model: wo.workerModel ?? '',
      appId: wo.appId,
      workOrderId: wo.id,
      homeDir,
    }, opts.executionResolver);
    launcherBin = resolved.launcherPath ?? resolved.bin ?? '';
  }
  if (!launcherBin) launcherBin = defaultRexAgentBin();

  const trustArgs = usingWorktree ? buildAgyTrustedWorkspaceArgs([cwd, opts.repoRoot]) : [];
  let cmdArgs: string[];
  if (canResume) {
    const resumePrompt = buildRexResumePrompt(wo, opts);
    cmdArgs = resumePrompt
      ? [launcherBin, ...trustArgs, '-r', wo.acpSessionId!, '-i', resumePrompt]
      : [launcherBin, ...trustArgs, '-r', wo.acpSessionId!];
  } else {
    const resolvedSkillPrompt = opts.skillPrompt?.trim()
      || (wo.injectedSkills.length > 0
        ? buildSkillInjectionPrompt(resolveSkillsForRoute({ route: wo.triageRoute ?? 'escalate_rex', policySkills: wo.injectedSkills, catalog: discoverInstalledSkills(homeDir) }))
        : '');
    const enrichedPrompt = buildFreshRexWorkOrderPrompt(wo, {
      skillPrompt: resolvedSkillPrompt,
      resumePrompt: opts.resumePrompt,
      allowAutoShip: opts.allowAutoShip,
      diagnosticLines: opts.diagnosticLines,
    });
    cmdArgs = [launcherBin, ...trustArgs, '-i', enrichedPrompt];
  }

  const { sessions, preferredSid } = cachedSessions !== undefined
    ? { sessions: cachedSessions, preferredSid: cachedPreferredSid ?? null }
    : await listRexSessions(rexBin, wo.appId, cwd, execCmd);
  const spawnArgs = preferredSid
    ? ['window', 'new', '-s', preferredSid, '--cwd', cwd, '--keep-open', '--json', '--', ...cmdArgs]
    : (sessions !== null && sessions.length === 0 && !process.env.REX_SESSION
      ? ['session', 'new', wo.appId, '--window', label, '--cwd', cwd, '--keep-open', '--json', '--', ...cmdArgs]
      : ['window', 'new', '--cwd', cwd, '--keep-open', '--json', '--', ...cmdArgs]);

  const spawnRes = await execCmd(rexBin, spawnArgs, { cwd });
  if (spawnRes.exitCode !== 0) throw new Error(`rex attach spawn failed (${spawnRes.exitCode}): ${spawnRes.stderr.trim() || spawnRes.stdout.trim()}`);
  const { sessionId, windowId, blockId } = extractRexIds(spawnRes.stdout, preferredSid);
  try {
    await execCmd(
      rexLabelBin,
      [label, ...(sessionId ? ['-s', sessionId] : []), ...(blockId ? ['-b', blockId] : []), ...(windowId ? ['-w', windowId] : []), '--cwd', cwd, '--no-dir'],
      { cwd },
    );
  } catch {}
  return { outcome: canResume ? 'resumed_acp' : 'spawned_new', rexWindowId: windowId, rexBlockId: blockId, acpSessionId: canResume ? wo.acpSessionId! : null };
}
