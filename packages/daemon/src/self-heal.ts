import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertNotLiveStateInTest, errMsg, resolveHomeDir } from './env';
import { defaultExecCmd } from './exec';
import { QUOTA_ERR_RE, QuotaExhaustedError } from './execution';
import { normalizeRunnerModel } from './policy';
import { acquireProcessLock } from './process-lock';
import { existingDirectory } from './repo';
import { readDaemonLogs } from './launchd';
import { releaseInstall, SHIPBOX_ROOT } from './release-install';
import { daemonService } from './service';
import { resolveHandoffHost, type HandoffHostOptions } from './handoff-host';
import type { HandoffWindow } from './handoff-window';
import { agyLauncher, buildAgyTrustedWorkspaceArgs, piCommand, type InteractiveAgentOptions } from './interactive-agent';
import { healStateDir, readHealState, saveHealState, type SelfRepair } from './self-heal-state';
import { dropRepairWorktree, prepareRepairWorktree } from './self-repair';
import type { AgentRunnerKind, DaemonLogger, DaemonStoreApi, SelfHealIncident, SelfHealPolicyConfig, SelfHealIncidentHandler } from './types';
import { resolveAgyTranscriptPath } from './worker-activity';
import { resolveSidecarLogPath } from './worker-sidecar';

export type SelfHealTriggerOutcome =
  | 'spawned_new' | 'appended_existing' | 'failed'
  | 'skipped_disabled' | 'skipped_excluded' | 'skipped_cooldown' | 'skipped_rate_limit'
  | 'skipped_no_repo' | 'skipped_no_rex' | 'skipped_quota_exhausted' | 'skipped_repaired' | 'skipped_busy';

export interface SelfHealTriggerResult extends Partial<HandoffWindow> {
  readonly outcome: SelfHealTriggerOutcome;
  readonly reason?: string;
  readonly briefPath?: string;
}

export interface ShipboxSelfHealerOptions extends HandoffHostOptions, InteractiveAgentOptions {
  readonly getPolicy: () => SelfHealPolicyConfig;
  readonly getRunner?: () => AgentRunnerKind;
  readonly getDaemonRepoPaths?: () => Readonly<Record<string, string>> | undefined;
  readonly getHttpPort?: () => number;
  readonly store: Pick<DaemonStoreApi, 'blockedByFailure'>;
  readonly logger?: DaemonLogger;
  readonly nowFn?: () => number;
  readonly defaultShipboxRepoRoot?: string;
  /** Automatic recovery deals with failed workers first and reports the ones it cannot get past. */
  readonly isRecovering?: (appId: string) => boolean;
}

export interface ReportIncidentOptions {
  readonly manual?: boolean;
  readonly focus?: boolean;
}

const HOUR_MS = 3_600_000;
const FAULT_WINDOW_MS = 7 * 24 * HOUR_MS;
/** A repair session that never reported back stops blocking the next one after this long. */
const REPAIR_LIMIT_MS = 6 * HOUR_MS;
const MAX_KEPT_BRIEFS = 40;
const NON_INCIDENT_ERR_RE = /已手动中止运行|已无缝转交 Rex 接管|AcpWorkerManager disposed|ACP client disposed/i;

/** Null for an installed release: it has no source history to repair, and the next upgrade would replace the change. */
const runningRepo = (opts: ShipboxSelfHealerOptions) => opts.defaultShipboxRepoRoot ?? (releaseInstall() ? null : SHIPBOX_ROOT);

function shipboxRepo(opts: ShipboxSelfHealerOptions, configured?: string | null) {
  const explicit = existingDirectory(configured?.trim(), opts.homeDir)
    ?? existingDirectory(process.env.SHIPBOX_REPO_ROOT?.trim(), opts.homeDir);
  if (explicit) return explicit;
  const bound = existingDirectory(opts.getDaemonRepoPaths?.()?.shipbox?.trim(), opts.homeDir);
  return [bound, runningRepo(opts)].find(dir => dir && existsSync(path.join(dir, 'packages/daemon/package.json')));
}

export function emitSelfHealIncident(
  handler: SelfHealIncidentHandler | undefined, incident: SelfHealIncident, logger?: DaemonLogger,
): void {
  if (!handler) return;
  const report = (e: unknown) => logger?.warn('Self-heal incident handler failed', {
    kind: incident.kind, workOrderId: incident.workOrderId, error: errMsg(e),
  });
  try { void Promise.resolve(handler(incident)).catch(report); } catch (e) { report(e); }
}

export function shouldSkipSelfHealIncident(incident: SelfHealIncident): string | null {
  const err = incident.error.trim();
  if (NON_INCIDENT_ERR_RE.test(err)) return 'expected cancellation or daemon shutdown';
  if (QUOTA_ERR_RE.test(err)) return 'quota or rate limit exhausted';
  // A failed project gate belongs to the project. Only diagnosed daemon failures
  // warrant automatically starting a separate agent in the Shipbox repository.
  if (incident.kind === 'auto_ship_failed' && incident.shipCode !== 'shipbox_bug') {
    return 'project delivery requires review or same-session repair';
  }
  return null;
}

// The filename starts with the event timestamp, independent of subsequent reads or edits.
export function incidentFiles(homeDir: string) {
  const dir = path.join(healStateDir(homeDir), 'incidents');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => /^incident-\d+-.+\.md$/.test(name))
    .sort().reverse().map(name => path.join(dir, name));
}

function readTailText(file: string, maxLines: number, maxChars: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const { size } = fstatSync(fd);
    if (!size) return null;
    const len = Math.min(size, 64 * 1024);
    const buf = Buffer.allocUnsafe(len);
    const n = readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8', 0, n).split(/\r?\n/).map(line => line.split('\r').at(-1) ?? '').filter(line => line.trim());
    return lines.length ? lines.slice(-maxLines).join('\n').slice(-maxChars) : null;
  } catch {
    return null;
  } finally {
    if (fd != null) closeSync(fd);
  }
}

function readLatestBackgroundTaskTail(transcriptPath: string | null | undefined): string | null {
  if (!transcriptPath) return null;
  const tasksDir = path.join(path.dirname(transcriptPath), '../tasks');
  let latest: { name: string; file: string; mtimeMs: number } | null = null;
  try {
    for (const name of readdirSync(tasksDir)) {
      if (!name.endsWith('.log')) continue;
      const file = path.join(tasksDir, name);
      const st = statSync(file, { throwIfNoEntry: false });
      if (st?.isFile() && (!latest || st.mtimeMs > latest.mtimeMs)) latest = { name, file, mtimeMs: st.mtimeMs };
    }
  } catch {
    return null;
  }
  if (!latest) return null;
  const tail = readTailText(latest.file, 15, 1500);
  if (!tail) return null;
  return `file: ${latest.name} (updated ${new Date(latest.mtimeMs).toISOString()})\n${tail}`;
}

function readWorkerLogTail(homeDir: string, workOrderId?: string | null): string | null {
  return workOrderId ? readTailText(resolveSidecarLogPath(homeDir, workOrderId), 10, 1200) : null;
}

function writeIncidentBrief(
  homeDir: string, incident: SelfHealIncident, repo: string, port: number, now: number, blockedOrders?: string[],
) {
  const dir = path.join(healStateDir(homeDir), 'incidents');
  assertNotLiveStateInTest(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { error, detail, ...info } = incident;
  const slug = (info.workOrderId || info.appId || 'daemon').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  const file = path.join(dir, `incident-${now}-${slug}-${crypto.randomUUID()}.md`);
  const slotHome = info.accountSlot && info.accountSlot > 1 ? path.join(homeDir, `.agy-${info.accountSlot}`) : homeDir;
  const logs = readDaemonLogs({ homeDir, tail: 35 });
  const transcriptPath = info.acpSessionId && resolveAgyTranscriptPath(slotHome, info.acpSessionId);
  const fields = {
    detectedAt: new Date(now).toISOString(), ...info, blockedOrders, shipboxRepoRoot: repo, daemonHttpUrl: `http://127.0.0.1:${port}`,
    service: daemonService(homeDir).name, daemonErrLog: logs.stderrLogPath,
    transcriptPath,
  };
  const lines = [
    '# Shipbox Self-Heal Incident Brief', '',
    ...Object.entries(fields).filter(([, v]) => v != null).map(([k, v]) => `- ${k}: ${String(v).replace(/\s+/g, ' ')}`),
    '', '## Error', '```text', error.trim().slice(0, 2000), '```',
  ];
  if (detail) lines.push('', '## Extra Detail', '```text', detail.trim().slice(0, 1500), '```');
  const taskTail = readLatestBackgroundTaskTail(transcriptPath || null);
  if (taskTail) lines.push('', '## Latest Background Task', '```text', taskTail, '```');
  const workerLogTail = readWorkerLogTail(homeDir, info.workOrderId);
  if (workerLogTail) lines.push('', '## Worker Log', '```text', workerLogTail, '```');
  if (logs.stderrLines.length) lines.push('', '## shipboxd.err.log', '```text', ...logs.stderrLines, '```');
  writeFileSync(file, lines.join('\n'), { mode: 0o600, flag: 'wx' });
  for (const stale of incidentFiles(homeDir).slice(MAX_KEPT_BRIEFS)) unlinkSync(stale);
  return file;
}

function healPrompt(brief: string, repo: string, port: number, id?: string | null) {
  const follow = id
    ? `先查 GET http://127.0.0.1:${port}/api/work-orders/${id} 核对当前归属、工作区和交付回执。故障已解除且可续跑时只恢复这张单，勿重派已接管、进行中或已结单的工单。`
    : '没有指定工单，勿批量重试。';
  return `[Shipbox 自愈] 读 ${brief}，核对日志和会话。仅当确认是 Shipbox 缺陷才在 ${repo} 按仓库规则修复和验证，只提交到本机。不要推送到任何远程仓库，也不要开 PR，推送待用户看过后再决定。必要时用 shipbox daemon restart。${follow}汇报根因、恢复结果和还没推送的提交。`;
}

function repairPrompt(brief: string, repo: string, id: string, { branch, worktreePath }: Pick<SelfRepair, 'branch' | 'worktreePath'>) {
  return [
    `[Shipbox 自动修复] 读 ${brief}。工单 ${id} 用完了自动恢复的次数。先查清根因，再决定要不要改代码。`,
    `只有确认是 Shipbox 自身缺陷才修改。只在 ${worktreePath}（分支 ${branch}）里改，改完提交到这个分支。`,
    '不要推送，不要自己合并、切换代码或重启守护进程。不要改守护进程配置、交付命令、凭证、数据库结构和任何项目仓库。不要删除或放宽检查和测试。',
    `提交后运行：${process.execPath} ${path.join(repo, 'packages/cli/src/main.ts')} daemon adopt-repair ${branch}`,
    '这个命令会跑完检查、切换代码、等运行中的工单结束后重启，并核对守护进程是否恢复，不恢复会自动退回。它可能要运行很久，请等它结束。成功后受影响的工单会自动继续，不要手动重派。',
    '如果根因不在 Shipbox 代码里（磁盘、权限、网络、项目自身或需求不清楚），未经授权不要改其他仓库、配置或线上状态；直接说明根因、证据，以及待确认后可由你接着执行的处理方案（不要虚构运行方、维护者、负责人等角色往外分派）。',
    '最后汇报根因、改动和结果。',
  ].join('\n');
}

export class ShipboxSelfHealer {
  constructor(private readonly opts: ShipboxSelfHealerOptions) {}

  async reportIncident(incident: SelfHealIncident, options: ReportIncidentOptions = {}): Promise<SelfHealTriggerResult> {
    // A daemon and several detached workers share the same Rex session and budget.
    const home = this.opts.homeDir ?? resolveHomeDir();
    const release = await acquireProcessLock(path.join(healStateDir(home), 'locks/self-heal.lock'), true);
    try { return await this.handle(incident, options, home); }
    finally { release?.(); }
  }

  private async handle(incident: SelfHealIncident, { manual, focus }: ReportIncidentOptions, homeDir: string): Promise<SelfHealTriggerResult> {
    const opts = this.opts;
    const policy = opts.getPolicy();
    const now = (opts.nowFn ?? Date.now)();
    const httpPort = opts.getHttpPort?.() ?? 4195;
    const repo = shipboxRepo(opts, policy.shipboxRepoPath);
    const { appId, kind, error, workOrderId, fault } = incident;
    if (!manual && kind.startsWith('worker_') && opts.isRecovering?.(appId)) {
      return { outcome: 'skipped_excluded', reason: 'automatic recovery handles it first' };
    }
    const excluded = !manual && shouldSkipSelfHealIncident(incident);
    if (!manual && !policy.enabled) {
      const briefPath = !excluded && repo ? writeIncidentBrief(homeDir, incident, repo, httpPort, now) : undefined;
      return { outcome: 'skipped_disabled', reason: 'selfHeal disabled by policy', briefPath };
    }
    if (excluded) return { outcome: 'skipped_excluded', reason: excluded };
    const phase = kind === 'triage_failed' ? kind : kind.startsWith('worker_') ? 'run_failed' : null;
    const exhausted = kind === 'recovery_exhausted' && !manual && workOrderId && fault ? { workOrderId, fault } : null;
    const affected = (manual || exhausted) && workOrderId ? [workOrderId] : phase && error.trim() ? opts.store.blockedByFailure(appId, phase, error) : [];
    // Every session costs money. One order is enough only after recovery gave up on it. Otherwise the same
    // failure has to block several orders of the app.
    if (!manual && !exhausted && (!workOrderId || affected.length < 2 || !affected.includes(workOrderId))) {
      return { outcome: 'skipped_excluded', reason: 'no shared failure blocking multiple orders' };
    }
    if (!repo) return { outcome: 'skipped_no_repo', reason: 'shipbox repository not found' };
    const host = resolveHandoffHost({ ...opts, homeDir });
    if (!host) return { outcome: 'skipped_no_rex', reason: 'rex binary not found' };

    const state = readHealState(homeDir);
    const key = JSON.stringify([appId, phase, error]);
    const repair = exhausted && policy.autoRepair;
    state.launchTimestampsMs = state.launchTimestampsMs.filter(t => now - t < HOUR_MS);
    for (const [k, t] of Object.entries(state.cooldownByKey)) {
      if (now - t >= policy.cooldownMs) delete state.cooldownByKey[k];
    }
    if (exhausted) {
      if (state.repairs.some(r => r.fault === exhausted.fault && now - r.startedAtMs < FAULT_WINDOW_MS)) {
        return { outcome: 'skipped_repaired', reason: 'this fault already had its repair' };
      }
      if (repair && state.repairs.some(r => r.outcome === 'running' && now - r.startedAtMs < REPAIR_LIMIT_MS)) {
        return { outcome: 'skipped_busy', reason: 'another repair is running' };
      }
      if (repair && path.resolve(repo) !== runningRepo(opts)) {
        return { outcome: 'skipped_no_repo', reason: 'the daemon does not run from shipboxRepoPath, so a repair there would not reach it' };
      }
    } else if (!manual && key in state.cooldownByKey) return { outcome: 'skipped_cooldown', reason: 'cooldown active' };

    const active = state.activeSession;
    const finder = host.connect(repo, 'shipbox');
    // A repair needs its own directory, so it never joins an open session.
    const target = !repair && active && now - active.openedAtMs < policy.reuseWindowMs
      ? (await finder.find(active.blockId)).target : undefined;
    if (!target && !manual && state.launchTimestampsMs.length >= policy.maxLaunchesPerHour) {
      return { outcome: 'skipped_rate_limit', reason: `hourly limit reached (${policy.maxLaunchesPerHour}/h)` };
    }

    const briefPath = writeIncidentBrief(homeDir, incident, repo, httpPort, now, manual ? undefined : affected);
    const execCmd = opts.execCmd ?? defaultExecCmd;
    let checkout = { base: '', branch: '', worktreePath: repo };
    if (repair) {
      try { checkout = await prepareRepairWorktree(repo, homeDir, now, execCmd); }
      catch (e) { return { outcome: 'failed', reason: errMsg(e), briefPath }; }
    }
    const windows = repair ? host.connect(checkout.worktreePath, 'shipbox') : finder;
    const prompt = manual ? healPrompt(briefPath, repo, httpPort, workOrderId)
      : repair ? repairPrompt(briefPath, repo, exhausted.workOrderId, checkout)
      : `[Shipbox 故障排查] 读 ${briefPath}，核对 ${affected.join('、')} 的日志、会话和交付回执。只读排查是否存在共同原因，汇报证据和待确认的处理方案（不要虚构运行方、维护者、负责人等角色往外分派）。勿改代码、重启或重派工单。`;
    let ids: HandoffWindow;
    try {
      if (target) {
        const sent = await windows.send(target, prompt);
        if (!sent.ok) throw new Error(sent.error || `${host.name} append failed`);
        if (focus) await windows.focus(target).catch(() => {});
        ids = target;
      } else {
        const runner = (opts.getRunner?.() ?? 'agy-acp') === 'pi' ? 'pi' : 'agy-acp';
        const model = normalizeRunnerModel(runner, policy.model);
        const command = runner === 'pi'
          ? [...piCommand(model), '--', prompt]
          : [
              await agyLauncher({ ...opts, homeDir }, { model, selfHeal: true }), ...buildAgyTrustedWorkspaceArgs([checkout.worktreePath]),
              ...(model ? ['--model', model] : []), '-i', prompt,
            ];
        ids = await windows.open(manual || repair ? '自愈修复 · shipbox' : '故障排查 · shipbox', command, focus ? undefined : false);
        state.launchTimestampsMs.push(now);
      }
    } catch (e) {
      if (repair) await dropRepairWorktree(repo, { ...exhausted, ...checkout, startedAtMs: now, outcome: 'running' }, execCmd);
      if (e instanceof QuotaExhaustedError) return { outcome: 'skipped_quota_exhausted', reason: e.message, briefPath };
      opts.logger?.error('Self-heal delivery failed', { kind: incident.kind, error: errMsg(e), briefPath });
      return { outcome: 'failed', reason: errMsg(e), briefPath };
    }
    const { sessionId, windowId, blockId } = ids;
    const previous = target && active;
    const workOrderIds = new Set([...(previous?.workOrderIds ?? []), ...affected]);
    state.activeSession = blockId ? {
      sessionId, windowId, blockId, workOrderIds: [...workOrderIds],
      openedAtMs: previous?.openedAtMs ?? now, lastAppendedAtMs: now,
    } : null;
    if (exhausted) {
      for (const old of state.repairs) {
        if (now - old.startedAtMs >= FAULT_WINDOW_MS && old.branch) await dropRepairWorktree(repo, old, execCmd);
      }
      state.repairs = [
        ...state.repairs.filter(old => now - old.startedAtMs < FAULT_WINDOW_MS),
        { ...exhausted, ...checkout, startedAtMs: now, outcome: repair ? 'running' : 'investigating' },
      ];
    } else if (!manual) state.cooldownByKey[key] = now;
    saveHealState(homeDir, state);
    const outcome = target ? 'appended_existing' : 'spawned_new';
    opts.logger?.info('Self-heal incident sent', { outcome, blockId, briefPath, manual });
    return { outcome, briefPath, sessionId, windowId, blockId };
  }
}
