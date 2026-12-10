import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import { resolveExecution, type ExecutionResolverFn } from './execution';
import { LAUNCH_AGENT_LABEL, readDaemonLogs } from './launchd';
import { appendToLiveRexBlock, buildAgyTrustedWorkspaceArgs, extractRexIds, findLiveRexBlock, listRexSessions, resolveRexBinary } from './rex-live';
import type { DaemonLogger, DaemonStoreApi, SelfHealIncident, SelfHealPolicyConfig, WorkOrderRecord } from './types';
import { resolveAgyTranscriptPath } from './worker-activity';

export type SelfHealTriggerOutcome =
  | 'spawned_new'
  | 'appended_existing'
  | 'skipped_disabled'
  | 'skipped_excluded'
  | 'skipped_cooldown'
  | 'skipped_rate_limit'
  | 'skipped_no_repo'
  | 'skipped_no_rex'
  | 'skipped_quota_exhausted'
  | 'failed';

export interface SelfHealTriggerResult {
  readonly outcome: SelfHealTriggerOutcome;
  readonly reason?: string;
  readonly briefPath?: string;
  readonly sessionId?: string | null;
  readonly windowId?: string | null;
  readonly blockId?: string | null;
}

export interface ShipboxSelfHealerOptions {
  readonly homeDir?: string;
  readonly getPolicy: () => SelfHealPolicyConfig;
  readonly getDaemonRepoPaths?: () => Readonly<Record<string, string>> | undefined;
  readonly getHttpPort?: () => number;
  readonly store?: Pick<DaemonStoreApi, 'listOpenWorkOrders' | 'getWorkOrder'>;
  readonly logger?: DaemonLogger;
  readonly rexBin?: string | null;
  readonly agentBin?: string;
  readonly rexLabelBin?: string;
  readonly executionResolver?: ExecutionResolverFn | null;
  readonly execCmd?: ExecCmdFn;
  readonly nowFn?: () => number;
  readonly defaultShipboxRepoRoot?: string;
}

interface PersistedActiveSession {
  readonly sessionId: string | null;
  readonly windowId: string | null;
  readonly blockId: string;
  readonly openedAtMs: number;
  readonly lastAppendedAtMs: number;
  readonly workOrderIds?: readonly string[];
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
const SELF_HEAL_TAB_LABEL = '自愈修复 · shipbox';
const NON_INCIDENT_ERR_RE = /已手动中止运行|已无缝转交 Rex 接管|AcpWorkerManager disposed|ACP client disposed/i;
const QUOTA_ERR_RE = /配额均已耗尽|quota\s+(?:reached|exceeded|exhausted|limit)|third[- ]party quota reached|insufficient quota|rate[- ]?limit exceeded|too many requests|please switch to gemini models|upgrade your subscription/i;

const isDir = (p: string): boolean => { try { return statSync(p).isDirectory(); } catch { return false; } };
const expandHome = (raw: string, homeDir: string): string => (raw.startsWith('~/') ? path.join(homeDir, raw.slice(2)) : path.resolve(raw));
const isShipboxRepo = (p: string): boolean => isDir(p) && existsSync(path.join(p, 'packages', 'daemon', 'package.json'));

export function resolveShipboxRepoRoot(opts: {
  readonly configuredRepoPath?: string | null;
  readonly daemonRepoPaths?: Readonly<Record<string, string>>;
  readonly homeDir?: string;
  readonly defaultRepoRoot?: string;
}): string | null {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const explicit = [opts.configuredRepoPath?.trim(), process.env.SHIPBOX_REPO_ROOT?.trim()].filter((v): v is string => Boolean(v));
  for (const raw of explicit) {
    const resolved = expandHome(raw, homeDir);
    if (isDir(resolved)) return resolved;
  }
  const bound = opts.daemonRepoPaths?.shipbox?.trim();
  if (bound) {
    const resolved = expandHome(bound, homeDir);
    if (isShipboxRepo(resolved)) return resolved;
  }
  const fallback = opts.defaultRepoRoot ?? path.resolve(import.meta.dir, '../../..');
  return isShipboxRepo(fallback) ? fallback : null;
}

export function isQuotaOrRateLimitError(errorMsg: string): boolean {
  return QUOTA_ERR_RE.test(errorMsg);
}

export function emitSelfHealIncident(
  handler: ((incident: SelfHealIncident) => void | Promise<unknown>) | undefined,
  incident: SelfHealIncident,
  logger?: DaemonLogger,
): void {
  if (!handler) return;
  try {
    void Promise.resolve(handler(incident)).catch(err => {
      logger?.warn('Self-heal incident handler failed', {
        kind: incident.kind, workOrderId: incident.workOrderId ?? null,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  } catch (err) {
    logger?.warn('Self-heal incident handler threw synchronously', {
      kind: incident.kind, workOrderId: incident.workOrderId ?? null,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export function shouldSkipSelfHealIncident(incident: SelfHealIncident): string | null {
  const err = incident.error.trim();
  if (NON_INCIDENT_ERR_RE.test(err)) return 'expected cancellation or daemon shutdown';
  if (isQuotaOrRateLimitError(err)) return 'quota or rate limit exhausted';
  if (
    incident.kind === 'auto_ship_failed'
    && incident.shipCode
    && incident.shipCode !== 'deploy_failed'
    && incident.shipCode !== 'merge_conflict'
  ) {
    return `non-unexpected ship guard code: ${incident.shipCode}`;
  }
  return null;
}

export function buildIncidentFingerprint(incident: SelfHealIncident): string {
  const scope = incident.workOrderId?.trim() || incident.threadId?.trim() || incident.appId?.trim() || 'daemon';
  const normalizedErr = incident.error
    .toLowerCase()
    .replace(/\b[0-9a-f]{7,40}\b/g, '#')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${incident.kind}:${scope}:${normalizedErr}`;
}

function resolveStateDir(homeDir: string): string {
  return path.join(path.resolve(homeDir), '.local', 'state', 'shipbox');
}

function loadState(statePath: string, nowMs: number, cooldownMs: number): PersistedSelfHealState {
  const empty: PersistedSelfHealState = { activeSession: null, launchTimestampsMs: [], cooldownByKey: {} };
  if (!existsSync(statePath)) return empty;
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<PersistedSelfHealState>;
    const launches = Array.isArray(raw.launchTimestampsMs)
      ? raw.launchTimestampsMs.filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && nowMs - n < HOUR_MS)
      : [];
    const cooldownByKey: Record<string, number> = {};
    if (raw.cooldownByKey && typeof raw.cooldownByKey === 'object') {
      const keepWindow = Math.max(cooldownMs, HOUR_MS);
      for (const [k, v] of Object.entries(raw.cooldownByKey)) {
        if (typeof v === 'number' && Number.isFinite(v) && nowMs - v < keepWindow) cooldownByKey[k] = v;
      }
    }
    const act = raw.activeSession;
    const activeSession: PersistedActiveSession | null =
      act && typeof act.blockId === 'string' && act.blockId.trim() && typeof act.openedAtMs === 'number' && Number.isFinite(act.openedAtMs)
        ? {
          sessionId: typeof act.sessionId === 'string' && act.sessionId ? act.sessionId : null,
          windowId: typeof act.windowId === 'string' && act.windowId ? act.windowId : null,
          blockId: act.blockId.trim(),
          openedAtMs: act.openedAtMs,
          lastAppendedAtMs: typeof act.lastAppendedAtMs === 'number' && Number.isFinite(act.lastAppendedAtMs) ? act.lastAppendedAtMs : act.openedAtMs,
          ...(Array.isArray(act.workOrderIds)
            ? { workOrderIds: [...new Set(act.workOrderIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim()))] }
            : {}),
        }
        : null;
    return { activeSession, launchTimestampsMs: launches, cooldownByKey };
  } catch {
    return empty;
  }
}

function saveState(statePath: string, state: PersistedSelfHealState): void {
  const dir = path.dirname(statePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(tmpPath, 0o600); } catch {}
  renameSync(tmpPath, statePath);
  try { chmodSync(statePath, 0o600); } catch {}
}

function pruneOldBriefs(dir: string): void {
  try {
    const files = readdirSync(dir)
      .filter(name => name.startsWith('incident-') && name.endsWith('.md'))
      .map(name => ({ name, full: path.join(dir, name), mtime: statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const stale of files.slice(MAX_KEPT_BRIEFS)) {
      try { unlinkSync(stale.full); } catch {}
    }
  } catch {}
}

function writeIncidentBrief(opts: {
  readonly homeDir: string;
  readonly incident: SelfHealIncident;
  readonly shipboxRepoRoot: string;
  readonly httpPort: number;
  readonly nowMs: number;
  readonly openWorkOrders: readonly WorkOrderRecord[];
}): string {
  const { homeDir, incident, shipboxRepoRoot, httpPort, nowMs, openWorkOrders } = opts;
  const incidentsDir = path.join(resolveStateDir(homeDir), 'incidents');
  mkdirSync(incidentsDir, { recursive: true, mode: 0o700 });
  const slug = (incident.workOrderId || incident.appId || 'daemon').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
  const briefPath = path.join(incidentsDir, `incident-${nowMs}-${slug}.md`);

  const slotHome = typeof incident.accountSlot === 'number' && incident.accountSlot > 1
    ? path.join(homeDir, `.agy-${incident.accountSlot}`)
    : homeDir;
  const transcriptPath = incident.acpSessionId ? resolveAgyTranscriptPath(slotHome, incident.acpSessionId) : null;
  const daemonLogs = readDaemonLogs({ homeDir, tail: 35 });

  const lines: string[] = [
    '# Shipbox Self-Heal Incident Brief',
    '',
    `- detectedAt: ${new Date(nowMs).toISOString()}`,
    `- kind: ${incident.kind}`,
    `- appId: ${incident.appId}`,
    `- workOrderId: ${incident.workOrderId ?? '(none)'}`,
    `- threadId: ${incident.threadId ?? '(none)'}`,
    ...(incident.title ? [`- title: ${incident.title}`] : []),
    ...(incident.shipCode ? [`- shipCode: ${incident.shipCode}`] : []),
    `- daemonHttpUrl: http://127.0.0.1:${httpPort}`,
    `- shipboxRepoRoot: ${shipboxRepoRoot}`,
    `- launchAgent: ${LAUNCH_AGENT_LABEL}`,
    ...(incident.targetRepoRoot ? [`- targetRepoRoot: ${incident.targetRepoRoot}`] : []),
    ...(incident.worktreePath ? [`- worktreePath: ${incident.worktreePath}`] : []),
    ...(incident.acpSessionId ? [`- acpSessionId: ${incident.acpSessionId}`] : []),
    ...(incident.accountSlot !== undefined && incident.accountSlot !== null ? [`- accountSlot: ${incident.accountSlot} (slotHome=${slotHome})`] : []),
    ...(incident.workerModel ? [`- workerModel: ${incident.workerModel}`] : []),
    ...(transcriptPath ? [`- transcriptPath: ${transcriptPath}`] : []),
    `- daemonErrLog: ${daemonLogs.stderrLogPath}`,
    '',
    '## Error',
    '',
    '```text',
    incident.error.trim().slice(0, 2000),
    '```',
  ];

  if (incident.detail?.trim()) {
    lines.push('', '## Extra Detail', '', '```text', incident.detail.trim().slice(0, 1500), '```');
  }

  lines.push('', '## Open WorkOrders Snapshot', '');
  if (openWorkOrders.length === 0) {
    lines.push('(none)');
  } else {
    for (const wo of openWorkOrders.slice(0, 25)) {
      lines.push(`- ${wo.id} | app=${wo.appId} | status=${wo.status} | track=${wo.track} | sessionRef=${wo.sessionRef ?? '-'} | acp=${wo.acpSessionId ?? '-'} | title=${wo.title}`);
      if (wo.workerError) lines.push(`  error: ${wo.workerError.replace(/\s+/g, ' ').trim().slice(0, 220)}`);
    }
  }

  if (daemonLogs.stderrLines.length > 0) {
    lines.push('', '## shipboxd.err.log (last 35 lines)', '', '```text', ...daemonLogs.stderrLines, '```');
  }
  lines.push('');

  writeFileSync(briefPath, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
  pruneOldBriefs(incidentsDir);
  return briefPath;
}

export function buildSelfHealPrompt(opts: {
  readonly incident: SelfHealIncident;
  readonly briefPath: string;
  readonly shipboxRepoRoot: string;
  readonly httpPort: number;
  readonly isAppend: boolean;
}): string {
  const { incident, briefPath, shipboxRepoRoot, httpPort, isAppend } = opts;
  const errPreview = incident.error.replace(/\s+/g, ' ').trim().slice(0, 200);
  const woLabel = incident.workOrderId ? `workOrder=${incident.workOrderId}` : `thread=${incident.threadId ?? 'none'}`;
  const apiBase = `http://127.0.0.1:${httpPort}`;

  if (isAppend) {
    return [
      `[Shipbox 自动自愈 · 追加异常] kind=${incident.kind} | appId=${incident.appId} | ${woLabel} | error="${errPreview}"`,
      `新增事故简报：${briefPath}`,
      `请在本自愈会话中一并排查根因，修完后确认该受阻任务（若尚未被人工 Rex 接管或关闭）已恢复推进。`,
    ].join('\n');
  }

  const recoveryHint = incident.workOrderId
    ? `优先查 GET ${apiBase}/api/work-orders/${incident.workOrderId}：若 sessionRef 已是活跃 Rex block 或状态已为 shipped/dropped，严禁重复派发；若仍为 needs_human，有 acpSessionId/部分 worktree 改动时调 POST .../attach-rex 续跑，或根因已修复后调 POST .../run-acp 重跑；若为 ready_review 且部署失败，修好后调 POST .../ship 或在 Rex 接管收尾；若为 triage_failed，调 POST .../triage 重分诊。`
    : `检查 GET ${apiBase}/api/work-orders?status=needs_human，对未接管的受阻工单逐一恢复推进。`;

  return [
    `[Shipbox 自动自愈] kind=${incident.kind} | appId=${incident.appId} | ${woLabel} | error="${errPreview}"`,
    `请先完整读取事故简报：${briefPath}`,
    '按以下闭环自动修复并恢复流水线：',
    `1) 排查根因：结合简报里的 shipboxd.err.log、目标工单 transcript.jsonl（含子代理与 tasks 日志）及 worktree 状态，判断是 shipbox 自身 bug、目标仓库问题还是偶发异常。`,
    `2) 若为 shipbox 缺陷：在 ${shipboxRepoRoot} 按仓库 AGENTS.md 修复（若主工作区有他人未提交改动须切独立 worktree），补最小回归测试并跑 bun run typecheck && bun test packages/daemon/test/，验证通过后 commit 并 push 到 origin/main。`,
    `3) 安全重启 shipboxd（仅在改动了 shipbox 代码时）：优先执行 \`shipbox daemon restart\`（优雅排空等待在途无头 ACP 任务结束后自动重启）；若为尚未支持该接口的旧进程，确认 GET ${apiBase}/api/work-orders 无活跃 liveProgress 后再执行 \`launchctl kickstart -k gui/$(id -u)/${LAUNCH_AGENT_LABEL}\`。`,
    `4) 恢复受阻流水线任务：${recoveryHint}`,
    '5) 完成后简明汇报：根因、改动提交（含验证结果）、是否重启 shipboxd、以及受阻工单当前恢复状态。',
  ].join('\n');
}

export class ShipboxSelfHealer {
  private readonly opts: ShipboxSelfHealerOptions;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(options: ShipboxSelfHealerOptions) {
    this.opts = options;
  }

  reportIncident(incident: SelfHealIncident, opts?: ReportIncidentOptions): Promise<SelfHealTriggerResult> {
    const run = this.chain.catch(() => {}).then(() => this.handleIncidentSerialized(incident, opts));
    this.chain = run.then(() => {}, () => {});
    return run;
  }

  private async handleIncidentSerialized(incident: SelfHealIncident, opts?: ReportIncidentOptions): Promise<SelfHealTriggerResult> {
    const manual = Boolean(opts?.manual);
    const shouldFocus = Boolean(opts?.focus);
    const homeDir = this.opts.homeDir ?? resolveHomeDir();
    const policy = this.opts.getPolicy();
    const nowMs = (this.opts.nowFn ?? Date.now)();
    const httpPort = this.opts.getHttpPort?.() ?? 4195;
    const shipboxRepoRoot = resolveShipboxRepoRoot({
      configuredRepoPath: policy.shipboxRepoPath,
      daemonRepoPaths: this.opts.getDaemonRepoPaths?.(),
      homeDir,
      defaultRepoRoot: this.opts.defaultShipboxRepoRoot,
    });

    if (!manual && !policy.enabled) {
      let briefPath: string | undefined;
      if (!shouldSkipSelfHealIncident(incident) && shipboxRepoRoot) {
        try {
          briefPath = writeIncidentBrief({
            homeDir, incident, shipboxRepoRoot, httpPort, nowMs,
            openWorkOrders: this.opts.store?.listOpenWorkOrders() ?? [],
          });
        } catch {}
      }
      this.opts.logger?.info('Self-heal incident recorded (auto self-heal disabled)', {
        kind: incident.kind, workOrderId: incident.workOrderId ?? null, briefPath: briefPath ?? null,
      });
      return {
        outcome: 'skipped_disabled',
        reason: 'selfHeal disabled by policy',
        ...(briefPath ? { briefPath } : {}),
      };
    }

    if (!manual) {
      const skipReason = shouldSkipSelfHealIncident(incident);
      if (skipReason) return { outcome: 'skipped_excluded', reason: skipReason };
    }

    if (!shipboxRepoRoot) {
      this.opts.logger?.warn('Self-heal skipped: shipbox repository path not found', { kind: incident.kind, workOrderId: incident.workOrderId ?? null });
      return { outcome: 'skipped_no_repo', reason: 'shipbox repository not found' };
    }

    const rexBin = this.opts.rexBin !== undefined ? this.opts.rexBin : resolveRexBinary(homeDir);
    if (!rexBin) {
      this.opts.logger?.warn('Self-heal skipped: rex binary not found', { kind: incident.kind, workOrderId: incident.workOrderId ?? null });
      return { outcome: 'skipped_no_rex', reason: 'rex binary not found' };
    }

    const execCmd = this.opts.execCmd ?? defaultExecCmd;
    const statePath = path.join(resolveStateDir(homeDir), 'self-heal-state.json');
    const state = loadState(statePath, nowMs, policy.cooldownMs);
    const fingerprint = buildIncidentFingerprint(incident);
    const lastSeen = state.cooldownByKey[fingerprint];
    if (!manual && lastSeen !== undefined && nowMs - lastSeen < policy.cooldownMs) {
      this.opts.logger?.info('Self-heal suppressed by incident cooldown', { kind: incident.kind, workOrderId: incident.workOrderId ?? null, fingerprint });
      return { outcome: 'skipped_cooldown', reason: `cooldown active (${policy.cooldownMs}ms)` };
    }

    const openWorkOrders = this.opts.store?.listOpenWorkOrders() ?? [];
    const mergeWoIds = (prev?: readonly string[]): string[] => {
      const set = new Set<string>(prev ?? []);
      if (incident.workOrderId?.trim()) set.add(incident.workOrderId.trim());
      return [...set];
    };
    const canReuseActive = Boolean(state.activeSession && nowMs - state.activeSession.openedAtMs < policy.reuseWindowMs);

    if (canReuseActive && state.activeSession) {
      const found = await findLiveRexBlock(rexBin, state.activeSession.blockId, 'shipbox', shipboxRepoRoot, execCmd);
      if (found.alive) {
        const briefPath = writeIncidentBrief({ homeDir, incident, shipboxRepoRoot, httpPort, nowMs, openWorkOrders });
        const prompt = buildSelfHealPrompt({ incident, briefPath, shipboxRepoRoot, httpPort, isAppend: true });
        const appended = await appendToLiveRexBlock({
          sessionId: found.sessionId ?? state.activeSession.sessionId,
          blockId: found.blockId,
          repoRoot: shipboxRepoRoot,
          prompt,
          homeDir,
          rexBin,
          execCmd,
        });
        if (appended.ok) {
          const targetSid = appended.sessionId ?? found.sessionId;
          if (shouldFocus) {
            await execCmd(rexBin, ['block', 'focus', found.blockId, ...(targetSid ? ['-s', targetSid] : [])], { cwd: shipboxRepoRoot }).catch(() => {});
          }
          state.activeSession = {
            sessionId: targetSid,
            windowId: found.windowId ?? state.activeSession.windowId,
            blockId: found.blockId,
            openedAtMs: state.activeSession.openedAtMs,
            lastAppendedAtMs: nowMs,
            workOrderIds: mergeWoIds(state.activeSession.workOrderIds),
          };
          state.cooldownByKey[fingerprint] = nowMs;
          try { saveState(statePath, state); } catch {}
          this.opts.logger?.info('Appended self-heal incident to live Rex tab', {
            kind: incident.kind, workOrderId: incident.workOrderId ?? null, blockId: found.blockId, briefPath, manual,
          });
          return {
            outcome: 'appended_existing', briefPath,
            sessionId: state.activeSession.sessionId, windowId: state.activeSession.windowId, blockId: found.blockId,
          };
        }
      }
      state.activeSession = null;
    }

    if (!manual && state.launchTimestampsMs.length >= policy.maxLaunchesPerHour) {
      this.opts.logger?.warn('Self-heal suppressed by hourly launch cap', {
        kind: incident.kind, workOrderId: incident.workOrderId ?? null, maxLaunchesPerHour: policy.maxLaunchesPerHour,
      });
      return { outcome: 'skipped_rate_limit', reason: `hourly limit reached (${policy.maxLaunchesPerHour}/h)` };
    }

    let launcherBin = this.opts.agentBin?.trim() || '';
    const model = policy.model.trim();
    if (!launcherBin && this.opts.executionResolver) {
      const resolved = await resolveExecution({ purpose: 'self_heal', model, homeDir }, this.opts.executionResolver);
      if (resolved.exhausted || resolved.source === 'exhausted') {
        this.opts.logger?.warn('Self-heal skipped: execution resolver reported quota exhausted', { model, kind: incident.kind });
        return { outcome: 'skipped_quota_exhausted', reason: resolved.exhaustedReason ?? 'quota exhausted' };
      }
      launcherBin = resolved.launcherPath ?? resolved.bin ?? '';
    }
    if (!launcherBin) launcherBin = process.env.SHIPBOX_REX_AGENT_BIN?.trim() || 'agy';

    const briefPath = writeIncidentBrief({ homeDir, incident, shipboxRepoRoot, httpPort, nowMs, openWorkOrders });
    const prompt = buildSelfHealPrompt({ incident, briefPath, shipboxRepoRoot, httpPort, isAppend: false });
    const cmdArgs = [
      launcherBin,
      ...buildAgyTrustedWorkspaceArgs([shipboxRepoRoot]),
      ...(model ? ['--model', model] : []),
      '-i', prompt,
    ];
    const focusFlag = shouldFocus ? [] : ['--focus=false'];
    const { sessions, preferredSid } = await listRexSessions(rexBin, 'shipbox', shipboxRepoRoot, execCmd);
    const spawnArgs = preferredSid
      ? ['window', 'new', '-s', preferredSid, '--cwd', shipboxRepoRoot, '--keep-open', ...focusFlag, '--json', '--', ...cmdArgs]
      : (sessions !== null && sessions.length === 0 && !process.env.REX_SESSION
        ? ['session', 'new', 'shipbox', '--window', SELF_HEAL_TAB_LABEL, '--cwd', shipboxRepoRoot, '--keep-open', '--json', '--', ...cmdArgs]
        : ['window', 'new', '--cwd', shipboxRepoRoot, '--keep-open', ...focusFlag, '--json', '--', ...cmdArgs]);

    const spawnRes = await execCmd(rexBin, spawnArgs, { cwd: shipboxRepoRoot });
    if (spawnRes.exitCode !== 0) {
      const reason = `rex self-heal spawn failed (${spawnRes.exitCode}): ${spawnRes.stderr.trim() || spawnRes.stdout.trim()}`;
      this.opts.logger?.error('Failed to spawn self-heal Rex tab', { kind: incident.kind, workOrderId: incident.workOrderId ?? null, error: reason });
      return { outcome: 'failed', reason, briefPath };
    }

    const { sessionId, windowId, blockId } = extractRexIds(spawnRes.stdout, preferredSid);
    const rexLabelBin = this.opts.rexLabelBin ?? path.join(homeDir, '.local', 'bin', 'rex-label');
    try {
      await execCmd(
        rexLabelBin,
        [SELF_HEAL_TAB_LABEL, ...(sessionId ? ['-s', sessionId] : []), ...(blockId ? ['-b', blockId] : []), ...(windowId ? ['-w', windowId] : []), '--cwd', shipboxRepoRoot, '--no-dir'],
        { cwd: shipboxRepoRoot },
      );
    } catch {}

    state.launchTimestampsMs.push(nowMs);
    state.cooldownByKey[fingerprint] = nowMs;
    if (blockId) {
      state.activeSession = {
        sessionId, windowId, blockId, openedAtMs: nowMs, lastAppendedAtMs: nowMs,
        workOrderIds: mergeWoIds(),
      };
    }
    try { saveState(statePath, state); } catch {}

    this.opts.logger?.info('Spawned shipbox self-heal session in Rex', {
      kind: incident.kind, workOrderId: incident.workOrderId ?? null, model, launcherBin, sessionId, windowId, blockId, briefPath, manual,
    });
    return { outcome: 'spawned_new', briefPath, sessionId, windowId, blockId };
  }
}
