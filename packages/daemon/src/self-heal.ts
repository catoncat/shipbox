import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { errMsg, resolveHomeDir } from './env';
import { QUOTA_ERR_RE, QuotaExhaustedError } from './execution';
import { normalizeRunnerModel } from './policy';
import { acquireProcessLock } from './process-lock';
import { existingDirectory } from './repo';
import { LAUNCH_AGENT_LABEL, readDaemonLogs } from './launchd';
import { buildAgyTrustedWorkspaceArgs, rexClient, resolveRexBinary, type RexOptions, type RexWindow } from './rex-live';
import type { AgentRunnerKind, DaemonLogger, DaemonStoreApi, SelfHealIncident, SelfHealPolicyConfig, SelfHealIncidentHandler } from './types';
import { resolveAgyTranscriptPath } from './worker-activity';
import { resolveSidecarLogPath } from './worker-sidecar';

export type SelfHealTriggerOutcome =
  | 'spawned_new' | 'appended_existing' | 'failed'
  | 'skipped_disabled' | 'skipped_excluded' | 'skipped_cooldown' | 'skipped_rate_limit'
  | 'skipped_no_repo' | 'skipped_no_rex' | 'skipped_quota_exhausted';

export interface SelfHealTriggerResult extends Partial<RexWindow> {
  readonly outcome: SelfHealTriggerOutcome;
  readonly reason?: string;
  readonly briefPath?: string;
}

export interface ShipboxSelfHealerOptions extends RexOptions {
  readonly getPolicy: () => SelfHealPolicyConfig;
  readonly getRunner?: () => AgentRunnerKind;
  readonly getDaemonRepoPaths?: () => Readonly<Record<string, string>> | undefined;
  readonly getHttpPort?: () => number;
  readonly store: Pick<DaemonStoreApi, 'blockedByFailure'>;
  readonly logger?: DaemonLogger;
  readonly nowFn?: () => number;
  readonly defaultShipboxRepoRoot?: string;
}

interface PersistedActiveSession extends RexWindow {
  readonly blockId: string;
  readonly openedAtMs: number;
  readonly lastAppendedAtMs: number;
  readonly workOrderIds: readonly string[];
}

export interface ReportIncidentOptions {
  readonly manual?: boolean;
  readonly focus?: boolean;
}

interface PersistedSelfHealState {
  activeSession: PersistedActiveSession | null;
  launchTimestampsMs: number[];
  cooldownByKey: Record<string, number>;
}

const HOUR_MS = 3_600_000;
const MAX_KEPT_BRIEFS = 40;
const NON_INCIDENT_ERR_RE = /已手动中止运行|已无缝转交 Rex 接管|AcpWorkerManager disposed|ACP client disposed/i;

function shipboxRepo(opts: ShipboxSelfHealerOptions, configured?: string | null) {
  const explicit = existingDirectory(configured?.trim(), opts.homeDir)
    ?? existingDirectory(process.env.SHIPBOX_REPO_ROOT?.trim(), opts.homeDir);
  if (explicit) return explicit;
  const bound = existingDirectory(opts.getDaemonRepoPaths?.()?.shipbox?.trim(), opts.homeDir);
  const fallback = opts.defaultShipboxRepoRoot ?? path.resolve(import.meta.dir, '../../..');
  return [bound, fallback].find(dir => dir && existsSync(path.join(dir, 'packages/daemon/package.json')));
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

const stateDir = (homeDir: string) => path.join(homeDir, '.local/state/shipbox');

const stateFile = (home: string) => path.join(stateDir(home), 'self-heal-state.json');

export function readHealState(homeDir: string): PersistedSelfHealState {
  const file = stateFile(homeDir);
  const state: PersistedSelfHealState = { activeSession: null, launchTimestampsMs: [], cooldownByKey: {} };
  if (!existsSync(file)) return state;
  const { activeSession, launchTimestampsMs, cooldownByKey }: PersistedSelfHealState = JSON.parse(readFileSync(file, 'utf8'));
  if (activeSession?.blockId && Number.isFinite(activeSession.openedAtMs)) state.activeSession = activeSession;
  state.launchTimestampsMs = launchTimestampsMs ?? [];
  state.cooldownByKey = cooldownByKey ?? {};
  return state;
}

export function saveHealState(homeDir: string, state: PersistedSelfHealState) {
  const file = stateFile(homeDir);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, file);
}

// The filename starts with the event timestamp, independent of subsequent reads or edits.
export function incidentFiles(homeDir: string) {
  const dir = path.join(stateDir(homeDir), 'incidents');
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
  const dir = path.join(stateDir(homeDir), 'incidents');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { error, detail, ...info } = incident;
  const slug = (info.workOrderId || info.appId || 'daemon').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  const file = path.join(dir, `incident-${now}-${slug}-${crypto.randomUUID()}.md`);
  const slotHome = info.accountSlot && info.accountSlot > 1 ? path.join(homeDir, `.agy-${info.accountSlot}`) : homeDir;
  const logs = readDaemonLogs({ homeDir, tail: 35 });
  const transcriptPath = info.acpSessionId && resolveAgyTranscriptPath(slotHome, info.acpSessionId);
  const fields = {
    detectedAt: new Date(now).toISOString(), ...info, blockedOrders, shipboxRepoRoot: repo, daemonHttpUrl: `http://127.0.0.1:${port}`,
    launchAgent: LAUNCH_AGENT_LABEL, daemonErrLog: logs.stderrLogPath,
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
    ? `先查 GET http://127.0.0.1:${port}/api/work-orders/${id} 核对负责人、工作区和交付回执。故障已解除且可续跑时只恢复这张单，勿重派已接管、进行中或已结单的工单。`
    : '没有指定工单，勿批量重试。';
  return `[Shipbox 自愈] 读 ${brief}，核对日志和会话。仅当确认是 Shipbox 缺陷才在 ${repo} 按仓库规则修复、验证和交付，必要时用 shipbox daemon restart。${follow}汇报根因和恢复结果。`;
}

export class ShipboxSelfHealer {
  constructor(private readonly opts: ShipboxSelfHealerOptions) {}

  async reportIncident(incident: SelfHealIncident, options: ReportIncidentOptions = {}): Promise<SelfHealTriggerResult> {
    // A daemon and several detached workers share the same Rex session and budget.
    const home = this.opts.homeDir ?? resolveHomeDir();
    const release = await acquireProcessLock(path.join(stateDir(home), 'locks/self-heal.lock'), true);
    try { return await this.handle(incident, options, home); }
    finally { release?.(); }
  }

  private async handle(incident: SelfHealIncident, { manual, focus }: ReportIncidentOptions, homeDir: string): Promise<SelfHealTriggerResult> {
    const opts = this.opts;
    const policy = opts.getPolicy();
    const now = (opts.nowFn ?? Date.now)();
    const httpPort = opts.getHttpPort?.() ?? 4195;
    const repo = shipboxRepo(opts, policy.shipboxRepoPath);
    const excluded = !manual && shouldSkipSelfHealIncident(incident);
    if (!manual && !policy.enabled) {
      const briefPath = !excluded && repo ? writeIncidentBrief(homeDir, incident, repo, httpPort, now) : undefined;
      return { outcome: 'skipped_disabled', reason: 'selfHeal disabled by policy', briefPath };
    }
    if (excluded) return { outcome: 'skipped_excluded', reason: excluded };
    const { appId, kind, error, workOrderId } = incident;
    const phase = kind === 'triage_failed' ? kind : kind.startsWith('worker_') ? 'run_failed' : null;
    const affected = manual && workOrderId ? [workOrderId] : phase && error.trim() ? opts.store.blockedByFailure(appId, phase, error) : [];
    if (!manual && (!workOrderId || affected.length < 2 || !affected.includes(workOrderId))) {
      return { outcome: 'skipped_excluded', reason: 'no shared failure blocking multiple orders' };
    }
    if (!repo) return { outcome: 'skipped_no_repo', reason: 'shipbox repository not found' };
    const rexBin = opts.rexBin === undefined ? resolveRexBinary(homeDir) : opts.rexBin;
    if (!rexBin) return { outcome: 'skipped_no_rex', reason: 'rex binary not found' };

    const state = readHealState(homeDir);
    const key = JSON.stringify([appId, phase, error]);
    state.launchTimestampsMs = state.launchTimestampsMs.filter(t => now - t < HOUR_MS);
    for (const [k, t] of Object.entries(state.cooldownByKey)) {
      if (now - t >= policy.cooldownMs) delete state.cooldownByKey[k];
    }
    if (!manual && key in state.cooldownByKey) return { outcome: 'skipped_cooldown', reason: 'cooldown active' };

    const rex = rexClient({ ...opts, rexBin }, repo, 'shipbox');
    const active = state.activeSession;
    const target = active && now - active.openedAtMs < policy.reuseWindowMs
      ? (await rex.find(active.blockId)).target : undefined;
    if (!target && !manual && state.launchTimestampsMs.length >= policy.maxLaunchesPerHour) {
      return { outcome: 'skipped_rate_limit', reason: `hourly limit reached (${policy.maxLaunchesPerHour}/h)` };
    }

    const briefPath = writeIncidentBrief(homeDir, incident, repo, httpPort, now, manual ? undefined : affected);
    const prompt = manual ? healPrompt(briefPath, repo, httpPort, workOrderId)
      : `[Shipbox 故障排查] 读 ${briefPath}，核对 ${affected.join('、')} 的日志、会话和交付回执。只读排查是否存在共同原因，汇报证据和恢复建议。勿改代码、重启或重派工单。`;
    let ids: RexWindow;
    try {
      if (target) {
        const sent = await rex.send(target, prompt);
        if (sent.exitCode !== 0) throw new Error(sent.stderr || 'Rex append failed');
        if (focus) await rex.focus(target).catch(() => {});
        ids = target;
      } else {
        const rexRunner = (opts.getRunner?.() ?? 'agy-acp') === 'pi' ? 'pi' : 'agy-acp';
        const model = normalizeRunnerModel(rexRunner, policy.model);
        const command = rexRunner === 'pi'
          ? [
              process.env.SHIPBOX_PI_BIN?.trim() || 'pi', ...(model ? ['--model', model] : []),
              '--thinking', 'high', '--approve', '--', prompt,
            ]
          : [
              await rex.launcher({ healModel: model }), ...buildAgyTrustedWorkspaceArgs([repo]),
              ...(model ? ['--model', model] : []), '-i', prompt,
            ];
        ids = await rex.spawn(manual ? '自愈修复 · shipbox' : '故障排查 · shipbox', command, focus ? undefined : false);
        state.launchTimestampsMs.push(now);
      }
    } catch (e) {
      if (e instanceof QuotaExhaustedError) return { outcome: 'skipped_quota_exhausted', reason: e.message, briefPath };
      opts.logger?.error('Self-heal Rex delivery failed', { kind: incident.kind, error: errMsg(e), briefPath });
      return { outcome: 'failed', reason: errMsg(e), briefPath };
    }
    const { sessionId, windowId, blockId } = ids;
    const previous = target && active;
    const workOrderIds = new Set([...(previous?.workOrderIds ?? []), ...affected]);
    state.activeSession = blockId ? {
      sessionId, windowId, blockId, workOrderIds: [...workOrderIds],
      openedAtMs: previous?.openedAtMs ?? now, lastAppendedAtMs: now,
    } : null;
    if (!manual) state.cooldownByKey[key] = now;
    saveHealState(homeDir, state);
    const outcome = target ? 'appended_existing' : 'spawned_new';
    opts.logger?.info('Self-heal incident sent', { outcome, blockId, briefPath, manual });
    return { outcome, briefPath, sessionId, windowId, blockId };
  }
}
