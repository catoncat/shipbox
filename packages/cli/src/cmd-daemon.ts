import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseAppId, parseFeedbackKind } from '@shipbox/core';
import { doCommand, faultsCommand, resumeCommand, settingsCommand } from './cmd-daemon-faults';
import { adoptRepairCommand } from './cmd-daemon-repair';
import {
  AcpWorkerManager, analyzeBacklogInRex, attachWorkOrderRex, bindDaemonRepo, buildSystemdUserUnit, createDaemonLogger,
  createInboxAdminClient, DaemonStore, DaemonUsageError, getLaunchAgentStatus, getLiveSidecarWorker, installLaunchAgent, LAUNCH_AGENT_LABEL,
  loadDaemonLocalConfig, MAX_CONCURRENT_WORKERS_LIMIT, mergeDaemonConfig, readDaemonLogs, resolveDaemonConfigPath, resolveDaemonDbPath,
  resolveDaemonHttpPort, resolvePolicyForApp, runShipboxDaemon, runWorkerSidecarFromSpec, sanitizeDaemonConfigPatch, saveDaemonLocalConfig,
  shipWorkOrderAction, startLaunchAgent, stopLaunchAgent, syncCloudFeedbacksToStore, SYSTEMD_USER_SERVICE_NAME, triageWorkOrderOrFeedback,
  isAgentRunnerKind, resolutionLabel, triggerWorkOrderAcpWorker, uninstallLaunchAgent, WORK_ORDER_STATUSES,
  type AgentRunnerKind, type AppPolicyOverride, type AttachWorkOrderInRexResult, type DaemonMode, type TriageEngine, type TriagePolicyConfig, type WorkOrderRecord, type WorkOrderStatus,
} from '@shipbox/daemon';
import {
  CliUsageError, loadCliGlobalConfig, parsePositiveInt, resolveHomeDir, resolveInboxConnection, writeJson,
} from './shared';
import {
  DEFAULT_WORK_ORDERS_LIMIT, MAX_WORK_ORDERS_LIMIT, filterAndPaginateWorkOrders,
  findWorkOrderByIdOrThread, formatWorkOrderDetailLines, formatWorkOrderListLines, formatWorkOrderStatus,
} from './work-orders-format';

const VALID_MODES = new Set<string>(['acp-triage', 'notify', 'direct-rex']);
const VALID_ENGINES = new Set<string>(['runner', 'agy-acp', 'heuristic']);

interface DaemonHealthProbe {
  readonly ok?: boolean;
  readonly activeWorkers?: string[];
  readonly sseConnected?: boolean;
  readonly counts?: { readonly triaging?: number; readonly needsHuman?: number; readonly readyReview?: number; readonly totalOpen?: number };
  readonly [k: string]: unknown;
}

function parseWorkOrderStatusFlag(raw: string | undefined): WorkOrderStatus | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim() as WorkOrderStatus;
  if (!WORK_ORDER_STATUSES.includes(trimmed)) {
    throw new CliUsageError(`Invalid --status '${raw}'. Expected one of: ${WORK_ORDER_STATUSES.join(', ')}`);
  }
  return trimmed;
}

function parseBoolFlag(raw: string | undefined, flag: string): boolean | undefined {
  if (raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === 'true') return true;
  if (norm === 'false') return false;
  throw new CliUsageError(`Invalid ${flag} '${raw}'. Expected 'true' or 'false'.`);
}

function parseNonEmptyFlag(raw: string | undefined, flag: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) throw new CliUsageError(`${flag} must be a non-empty string`);
  return trimmed;
}

function requireInboxConnection(cwdArg?: string) {
  const cwd = path.resolve(cwdArg || process.cwd());
  const conn = resolveInboxConnection(cwd, loadCliGlobalConfig(false), false);
  if (!conn) {
    throw new CliUsageError(
      'Inbox is not configured. Set inbox.url and inbox.adminToken in ~/.config/shipbox/config.json (or SHIPBOX_INBOX_URL / SHIPBOX_ADMIN_TOKEN).',
    );
  }
  return conn;
}

async function withDaemonStore<T>(homeDir: string, fn: (store: DaemonStore) => Promise<T> | T): Promise<T> {
  const store = new DaemonStore(resolveDaemonDbPath(homeDir));
  try { return await fn(store); } finally { store.close(); }
}

async function probeDaemonHealth(httpPort: number): Promise<DaemonHealthProbe | null> {
  if (httpPort <= 0) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${httpPort}/api/health`, { signal: AbortSignal.timeout(1000) });
    if (!res.ok) return null;
    return (await res.json()) as DaemonHealthProbe;
  } catch {
    return null;
  }
}

export function printDaemonHelp(): void {
  process.stdout.write(
    [
      'Usage: shipbox daemon <subcommand> [options]',
      '',
      'Subcommands:',
      '  run                       Stream or poll (--once) feedback events into WorkOrders, ACP, and Rex',
      '  sync                      Import untracked cloud feedbacks into local WorkOrders (--triage, --app, --json)',
      '  triage <id>               Run ACP triage on a WorkOrder or cloud feedback id (--model, --dry-run, --json)',
      '  run-acp <workOrderId>     Run a worker; --handback closes a manual session first (--model, --json)',
      '  do <id> [action] [text]   Run any console action on a WorkOrder; without an action, list what it allows (--json)',
      '  faults                    List stopped WorkOrders by cause (--app, --json)',
      '  resume <faultId>          Resume every WorkOrder with that cause; one goes first (--json)',
      '  cancel <workOrderId>      Cancel an in-flight or queued ACP worker via local shipboxd HTTP API (--json)',
      '  attach <workOrderId>      Resume ACP session or open fresh Rex takeover tab (--new, --json)',
      '  ship <workOrderId>        Merge worktree branch into main and deploy via shipboxd lock (--commit-dirty, --dry-run, --resolution-note, --no-wait, --json)',
      '  analyze                   Open focused AGY Rex session to cluster & plan open backlog (--app, --json)',
      '  policy                    Inspect or update daemon triage/dispatch policy (--app, --max-workers, --triage-model, --economy-worker-model, --heavy-worker-model, --json)',
      '  settings [json]           Read every pipeline setting through the running daemon, or change some (--app)',
      `  install                   Install background service (macOS ${LAUNCH_AGENT_LABEL} LaunchAgent, or print Linux systemd unit) (--dry-run, --no-rex)`,
      '  uninstall                 Bootout and remove the LaunchAgent plist',
      '  start | stop | status     Manage LaunchAgent service state and probe local HTTP health',
      '  restart                   Hot-restart preserving detached workers, or drain active ones (--drain, --force, --cancel, --json)',
      '  adopt-repair <branch>     Check a self-heal repair, switch the running daemon to it, and go back if it does not recover',
      '  logs                      Show recent shipboxd stdout/stderr logs (--tail <n>)',
      '  work-orders               List or inspect local WorkOrders (--app, --status, --kind, --open, --q, --id, --limit, --offset, --full, --json)',
      '  bind-repo <appId> <path>  Save explicit appId -> repoPath mapping in ~/.config/shipbox/daemon.json',
      '',
    ].join('\n'),
  );
}

async function runDaemonRunSubcommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv], allowPositionals: true, strict: true,
    options: {
      once: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false },
      app: { type: 'string' }, 'no-rex': { type: 'boolean', default: false },
      cwd: { type: 'string' }, json: { type: 'boolean', default: false },
    },
  });
  const conn = requireInboxConnection(parsed.values.cwd);
  const appId = parsed.values.app ? parseAppId(parsed.values.app) : undefined;
  const summary = await runShipboxDaemon({
    baseUrl: conn.baseUrl, adminToken: conn.adminToken, appId,
    once: parsed.values.once, dryRun: parsed.values['dry-run'], noRex: parsed.values['no-rex'],
  });
  if (parsed.values.json) writeJson({ ok: true, ...summary, once: Boolean(parsed.values.once), dryRun: Boolean(parsed.values['dry-run']) });
  else if (parsed.values.once) process.stdout.write(`shipboxd sync complete: ${summary.eventsSeen} event(s), cursor=${summary.cursor}\n`);
  return 0;
}

async function runDaemonSyncSubcommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv], allowPositionals: false, strict: true,
    options: {
      triage: { type: 'boolean', default: false }, app: { type: 'string' },
      cwd: { type: 'string' }, json: { type: 'boolean', default: false },
    },
  });
  const conn = requireInboxConnection(parsed.values.cwd);
  const appId = parsed.values.app ? parseAppId(parsed.values.app) : undefined;
  const homeDir = resolveHomeDir();
  return withDaemonStore(homeDir, async store => {
    const res = await syncCloudFeedbacksToStore({
      baseUrl: conn.baseUrl, adminToken: conn.adminToken, store, homeDir, appId,
      autoTriage: parsed.values.triage, logger: createDaemonLogger(),
    });
    if (parsed.values.json) writeJson({ ok: true, ...res, appId: appId ?? null, autoTriage: Boolean(parsed.values.triage) });
    else process.stdout.write(`Synced inbox: imported=${res.imported}, triaged=${res.triaged}, skipped=${res.skipped}\n`);
    return 0;
  });
}

async function runDaemonTriageSubcommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv], allowPositionals: true, strict: true,
    options: {
      model: { type: 'string' }, 'dry-run': { type: 'boolean', default: false },
      cwd: { type: 'string' }, json: { type: 'boolean', default: false },
    },
  });
  const [id, ...extra] = parsed.positionals;
  if (!id || extra.length > 0) throw new CliUsageError('Usage: shipbox daemon triage <workOrderOrFeedbackId> [--model <modelId>] [--dry-run] [--json]');
  const conn = requireInboxConnection(parsed.values.cwd);
  const homeDir = resolveHomeDir();
  return withDaemonStore(homeDir, async store => {
    const res = await triageWorkOrderOrFeedback({
      id, baseUrl: conn.baseUrl, adminToken: conn.adminToken, store, homeDir,
      model: parseNonEmptyFlag(parsed.values.model, '--model'), dryRun: parsed.values['dry-run'], logger: createDaemonLogger(),
    });
    if (parsed.values.json) writeJson({ ok: true, dryRun: Boolean(parsed.values['dry-run']), ...res });
    else {
      const cost = res.costCny !== null ? `  cost=¥${res.costCny.toFixed(4)}` : '';
      process.stdout.write(`${res.workOrder.id}  route=${res.verdict.route}  track=${res.verdict.track}  status=${formatWorkOrderStatus(res.workOrder)}${cost}  ${res.verdict.title}\n  reason: ${res.verdict.reason}\n`);
    }
    return 0;
  });
}

// Let the live daemon serialize console and CLI actions. Never retry an ambiguous POST locally.
async function workerAction<T>(homeDir: string, id: string, action: 'attach-rex' | 'run-acp', body: object): Promise<T | null> {
  const port = resolveDaemonHttpPort(homeDir);
  if (port > 0) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/work-orders/${encodeURIComponent(id)}/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
      });
      const data = await res.json() as T & { error?: string };
      if (!res.ok) throw new CliUsageError(data.error ?? res.statusText);
      return data;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw err;
    }
  }
  if (getLiveSidecarWorker(homeDir, id)) throw new CliUsageError('该工单仍在后台运行，请先恢复守护进程。');
  return null;
}

async function runDaemonRunAcpSubcommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv], allowPositionals: true, strict: true,
    options: { model: { type: 'string' }, runner: { type: 'string' }, handback: { type: 'boolean' }, cwd: { type: 'string' }, json: { type: 'boolean', default: false } },
  });
  const [workOrderId, ...extra] = parsed.positionals;
  const rawRunner = parseNonEmptyFlag(parsed.values.runner, '--runner');
  const runner = rawRunner && isAgentRunnerKind(rawRunner) ? rawRunner : undefined;
  if (!workOrderId || extra.length > 0 || (rawRunner && !runner)) {
    throw new CliUsageError('Usage: shipbox daemon run-acp <workOrderId> [--handback] [--model <modelId>] [--runner <agy-acp|amp-orb|claude|codex|command|pi>] [--json]');
  }
  const homeDir = resolveHomeDir();
  const options = { model: parseNonEmptyFlag(parsed.values.model, '--model'), runner, handback: parsed.values.handback };
  const remote = await workerAction<{ started: boolean }>(homeDir, workOrderId, 'run-acp', options);
  if (remote) {
    const port = resolveDaemonHttpPort(homeDir);
    while (remote.started) {
      const health = await probeDaemonHealth(port);
      if (!health?.activeWorkers) throw new CliUsageError('联系不到守护进程，请查看工单进度，不要重复派单。');
      if (!health.activeWorkers.includes(workOrderId)) break;
      await Bun.sleep(1000);
    }
    return withDaemonStore(homeDir, async store => {
      const workOrder = store.getWorkOrder(workOrderId);
      if (!workOrder || (remote.started && (workOrder.manualControl || ['queued', 'in_progress', 'verifying'].includes(workOrder.status)))) {
        throw new CliUsageError('后台任务已退出，未确认完成，请查看工单状态。');
      }
      const outcome = !remote.started ? 'already_running' : workOrder.workerError ? 'failed' : 'completed';
      if (parsed.values.json) writeJson({ ok: outcome !== 'failed', started: remote.started, workOrder, result: { outcome } });
      else process.stdout.write(`${workOrder.id}  outcome=${outcome}  status=${formatWorkOrderStatus(workOrder)}\n`);
      return outcome === 'failed' ? 1 : 0;
    });
  }
  const logger = createDaemonLogger();
  const conn = resolveInboxConnection(path.resolve(parsed.values.cwd || process.cwd()), loadCliGlobalConfig(false), false);
  const inbox = conn ? createInboxAdminClient(conn.baseUrl, conn.adminToken) : null;
  const store = new DaemonStore(resolveDaemonDbPath(homeDir));
  const workerManager = new AcpWorkerManager({ homeDir, inbox, logger });
  try {
    const res = await triggerWorkOrderAcpWorker({
      workOrderId, store, homeDir, ...options,
      logger, workerManager, inbox, background: false,
    });
    const failed = res.result?.outcome === 'failed';
    if (parsed.values.json) writeJson({ ok: !failed, ...res });
    else {
      const wt = res.workOrder.worktreePath ? `  worktree=${res.workOrder.worktreePath}` : '';
      const sess = res.workOrder.acpSessionId ? `  session=${res.workOrder.acpSessionId}` : '';
      process.stdout.write(`${res.workOrder.id}  outcome=${res.result?.outcome ?? 'completed'}  status=${formatWorkOrderStatus(res.workOrder)}${wt}${sess}\n`);
    }
    return failed ? 1 : 0;
  } finally {
    await workerManager.dispose();
    store.close();
  }
}

async function runDaemonCancelSubcommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({ args: [...argv], allowPositionals: true, strict: true, options: { json: { type: 'boolean', default: false } } });
  const [workOrderId, ...extra] = parsed.positionals;
  if (!workOrderId || extra.length > 0) throw new CliUsageError('Usage: shipbox daemon cancel <workOrderId> [--json]');
  const httpPort = resolveDaemonHttpPort(resolveHomeDir());
  if (httpPort <= 0) throw new CliUsageError('Daemon HTTP API is disabled (httpPort <= 0).');
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${httpPort}/api/work-orders/${encodeURIComponent(workOrderId)}/cancel`, {
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: '{}', signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (parsed.values.json) writeJson({ ok: false, code: 'daemon_unreachable', error: `Unable to reach shipboxd at http://127.0.0.1:${httpPort}: ${message}` });
    else process.stderr.write(`Error [daemon_unreachable]: Unable to reach shipboxd at http://127.0.0.1:${httpPort} (${message})\n`);
    return 1;
  }
  const data = (await res.json().catch(() => ({}))) as {
    ok?: boolean; cancelled?: boolean; code?: string; error?: string; message?: string; workOrder?: WorkOrderRecord;
  };
  if (parsed.values.json) writeJson(data);
  else if (!res.ok) process.stderr.write(`Error [${data.code ?? res.status}]: ${data.error ?? (res.statusText || 'Cancel failed')}\n`);
  else process.stdout.write(`${data.cancelled ? 'Cancelled' : 'Not running'} ${workOrderId}  status=${data.workOrder ? formatWorkOrderStatus(data.workOrder) : '-'}${data.message ? `  ${data.message}` : ''}\n`);
  return res.ok ? 0 : 1;
}

async function runDaemonAttachSubcommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv], allowPositionals: true, strict: true,
    options: { new: { type: 'boolean', default: false }, json: { type: 'boolean', default: false } },
  });
  const [workOrderId, ...extra] = parsed.positionals;
  if (!workOrderId || extra.length > 0) throw new CliUsageError('Usage: shipbox daemon attach <workOrderId> [--new] [--json]');
  const homeDir = resolveHomeDir();
  const res = await workerAction<AttachWorkOrderInRexResult>(homeDir, workOrderId, 'attach-rex', { forceNew: parsed.values.new })
    ?? await withDaemonStore(homeDir, store => attachWorkOrderRex({ workOrderId, store, homeDir, forceNew: parsed.values.new, logger: createDaemonLogger() }));
  if (parsed.values.json) writeJson({ ok: true, workOrderId, ...res });
  else if (res.terminal) {
    process.stdout.write(res.terminal.started ? `${workOrderId} is already open in a terminal.\n` : `Run this in a terminal to take over ${workOrderId}:\n\n  ${res.terminal.command}\n`);
  } else {
    const sess = res.acpSessionId ? `  acpSession=${res.acpSessionId}` : '';
    process.stdout.write(`Attached ${workOrderId} in Rex: outcome=${res.outcome}  window=${res.rexWindowId ?? '-'}  block=${res.rexBlockId ?? '-'}${sess}\n`);
  }
  return 0;
}

async function runDaemonShipSubcommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv], allowPositionals: true, strict: true,
    options: {
      'commit-dirty': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'no-wait': { type: 'boolean', default: false },
      'resolution-note': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const [workOrderId, ...extra] = parsed.positionals;
  if (!workOrderId || extra.length > 0) {
    throw new CliUsageError('Usage: shipbox daemon ship <workOrderId> [--commit-dirty] [--dry-run] [--resolution-note <text>] [--no-wait] [--json]');
  }
  const commitDirty = Boolean(parsed.values['commit-dirty']);
  const dryRun = Boolean(parsed.values['dry-run']);
  const waitForLock = !parsed.values['no-wait'];
  const resolutionNote = parseNonEmptyFlag(parsed.values['resolution-note'], '--resolution-note');
  const homeDir = resolveHomeDir();
  const httpPort = resolveDaemonHttpPort(homeDir);
  type ShipResponse = { ok?: boolean; code?: string; message?: string; error?: string; outputTail?: string | null; workOrder?: WorkOrderRecord };
  const printRes = (res: ShipResponse) => {
    if (parsed.values.json) writeJson(res);
    else {
      const resolution = res.ok && res.code === 'shipped' ? resolutionLabel(res.workOrder?.resolutionKind) : '';
      const msg = [resolution, res.message ?? res.error].filter(Boolean).join(' · ') || (res.ok ? 'OK' : 'ship failed');
      process.stdout.write(`${res.ok ? 'OK' : 'BLOCKED'} [${res.code ?? 'unknown'}] ${msg}${res.outputTail ? `\n${res.outputTail}` : ''}\n`);
    }
    return res.ok ? 0 : 1;
  };
  const health = await probeDaemonHealth(httpPort);
  if (health?.ok) {
    try {
      const res = await fetch(`http://127.0.0.1:${httpPort}/api/work-orders/${encodeURIComponent(workOrderId)}/ship`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ commitDirty, dryRun, waitForLock, ...(resolutionNote ? { resolutionNote } : {}) }),
        signal: AbortSignal.timeout(600_000),
      });
      const data = (await res.json().catch(() => ({}))) as ShipResponse;
      if (!data.code && !res.ok) return printRes({ ok: false, code: `http_${res.status}`, error: data.error ?? (res.statusText || 'Ship failed') });
      return printRes(data);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return printRes({ ok: false, code: 'daemon_ship_http_error', error: `shipboxd ship request failed at http://127.0.0.1:${httpPort}: ${message}` });
    }
  }
  return withDaemonStore(homeDir, async store => {
    const conn = resolveInboxConnection(process.cwd(), loadCliGlobalConfig(false), false);
    const inbox = conn ? createInboxAdminClient(conn.baseUrl, conn.adminToken) : null;
    const res = await shipWorkOrderAction({
      workOrderId, store, homeDir, logger: createDaemonLogger(), inbox,
      commitDirty, dryRun, waitForLock, resolutionNote,
    });
    return printRes(res);
  });
}

async function runDaemonAnalyzeSubcommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv], allowPositionals: false, strict: true,
    options: { app: { type: 'string' }, json: { type: 'boolean', default: false } },
  });
  const appId = parsed.values.app ? parseAppId(parsed.values.app) : undefined;
  const homeDir = resolveHomeDir();
  return withDaemonStore(homeDir, async store => {
    const res = await analyzeBacklogInRex({ store, appId, homeDir });
    if (parsed.values.json) writeJson({ ok: true, appId: appId ?? null, ...res });
    else process.stdout.write(`Opened AGY backlog analysis in Rex (${res.count} open WorkOrders): brief=${res.briefPath} window=${res.windowId ?? '-'} block=${res.blockId ?? '-'}\n`);
    return 0;
  });
}

const TRIAGE_BOOL_FLAGS = [
  ['auto-bugfix', 'autoRunBugfix'], ['auto-reply', 'autoReplyNeedsInfo'], ['auto-close-noise', 'autoCloseNoise'],
  ['include-screenshot', 'includeScreenshot'], ['autonomous', 'autonomousDefault'], ['auto-append-rex', 'autoAppendRex'],
  ['auto-check', 'autoCheck'],
] as const;

async function runDaemonPolicySubcommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv], allowPositionals: false, strict: true,
    options: {
      app: { type: 'string' }, mode: { type: 'string' }, engine: { type: 'string' }, runner: { type: 'string' },
      'runner-command': { type: 'string' }, 'hooks-module': { type: 'string' }, 'max-workers': { type: 'string' },
      'triage-model': { type: 'string' }, 'worker-model': { type: 'string' }, 'worker-model-b': { type: 'string' },
      'economy-worker-model': { type: 'string' }, 'no-economy-worker-model': { type: 'boolean' },
      'heavy-worker-model': { type: 'string' }, 'no-heavy-worker-model': { type: 'boolean' },
      'auto-bugfix': { type: 'string' }, 'auto-reply': { type: 'string' },
      'auto-close-noise': { type: 'string' }, 'include-screenshot': { type: 'string' },
      autonomous: { type: 'string' }, 'auto-append-rex': { type: 'string' }, 'auto-ship': { type: 'string' }, 'auto-recover': { type: 'string' }, 'auto-check': { type: 'string' }, json: { type: 'boolean', default: false },
    },
  });
  const appId = parsed.values.app ? parseAppId(parsed.values.app) : undefined;
  const rawMode = parseNonEmptyFlag(parsed.values.mode, '--mode');
  if (rawMode && !VALID_MODES.has(rawMode)) {
    throw new CliUsageError(`Invalid --mode '${rawMode}'. Expected one of: acp-triage, notify, direct-rex`);
  }
  const rawEngine = parseNonEmptyFlag(parsed.values.engine, '--engine');
  if (rawEngine && !VALID_ENGINES.has(rawEngine)) {
    throw new CliUsageError(`Invalid --engine '${rawEngine}'. Expected one of: runner, agy-acp, heuristic`);
  }
  const rawRunner = parseNonEmptyFlag(parsed.values.runner, '--runner');
  if (rawRunner && !isAgentRunnerKind(rawRunner)) {
    throw new CliUsageError(`Invalid --runner '${rawRunner}'. Expected one of: claude, codex, agy-acp, command, amp-orb, pi`);
  }
  const runnerCommand = parseNonEmptyFlag(parsed.values['runner-command'], '--runner-command');
  const hooksModule = parseNonEmptyFlag(parsed.values['hooks-module'], '--hooks-module');
  const triageModel = parseNonEmptyFlag(parsed.values['triage-model'], '--triage-model');
  const workerModel = parseNonEmptyFlag(parsed.values['worker-model'], '--worker-model');
  const workerModelB = parseNonEmptyFlag(parsed.values['worker-model-b'], '--worker-model-b');
  const economyWorkerModel = parseNonEmptyFlag(parsed.values['economy-worker-model'], '--economy-worker-model');
  const disableEconomyWorker = parsed.values['no-economy-worker-model'];
  if (disableEconomyWorker && economyWorkerModel) {
    throw new CliUsageError('Use either --economy-worker-model or --no-economy-worker-model');
  }
  const heavyWorkerModel = parseNonEmptyFlag(parsed.values['heavy-worker-model'], '--heavy-worker-model');
  const disableHeavyWorker = parsed.values['no-heavy-worker-model'];
  if (disableHeavyWorker && heavyWorkerModel) {
    throw new CliUsageError('Use either --heavy-worker-model or --no-heavy-worker-model');
  }
  const maxConcurrentWorkers = parsePositiveInt(parsed.values['max-workers'], '--max-workers', MAX_CONCURRENT_WORKERS_LIMIT);
  const allowAutoShip = parseBoolFlag(parsed.values['auto-ship'], '--auto-ship');
  const autoRecover = parseBoolFlag(parsed.values['auto-recover'], '--auto-recover');
  const triagePatch: { -readonly [K in keyof TriagePolicyConfig]?: TriagePolicyConfig[K] } = {
    ...(rawEngine ? { engine: rawEngine as TriageEngine } : {}),
  };
  for (const [flag, key] of TRIAGE_BOOL_FLAGS) {
    const val = parseBoolFlag(parsed.values[flag], `--${flag}`);
    if (val !== undefined) triagePatch[key] = val;
  }
  const trackModels: Partial<Record<'A' | 'B' | 'C', string>> = {
    ...(workerModel ? { A: workerModel } : {}),
    ...(workerModelB ? { B: workerModelB } : {}),
  };
  const targetRunner = (rawRunner ? rawRunner as AgentRunnerKind : undefined)
    ?? resolvePolicyForApp(loadDaemonLocalConfig(resolveDaemonConfigPath(resolveHomeDir())), appId).dispatch.runner;
  const profilePatch = {
    ...(triageModel ? { triageModel } : {}),
    ...(Object.keys(trackModels).length > 0 ? { workerModelByTrack: trackModels } : {}),
    ...(disableEconomyWorker || economyWorkerModel ? { economyWorkerModel: disableEconomyWorker ? null : economyWorkerModel } : {}),
    ...(disableHeavyWorker || heavyWorkerModel ? { heavyWorkerModel: disableHeavyWorker ? null : heavyWorkerModel } : {}),
  };
  const dispatchPatch = {
    ...(rawRunner ? { runner: rawRunner as AgentRunnerKind } : {}),
    ...(runnerCommand ? { runnerCommand } : {}),
    ...(Object.keys(profilePatch).length > 0 ? { runnerProfiles: { [targetRunner]: profilePatch } } : {}),
    ...(maxConcurrentWorkers !== undefined ? { maxConcurrentWorkers } : {}),
    ...(allowAutoShip !== undefined ? { allowAutoShip } : {}),
    ...(autoRecover !== undefined ? { autoRecover } : {}),
  };
  const overridePatch: AppPolicyOverride = {
    ...(rawMode ? { mode: rawMode as DaemonMode } : {}),
    ...(hooksModule ? { hooksModule } : {}),
    ...(Object.keys(triagePatch).length > 0 ? { triage: triagePatch } : {}),
    ...(Object.keys(dispatchPatch).length > 0 ? { dispatch: dispatchPatch } : {}),
  };
  const updated = Object.keys(overridePatch).length > 0;
  const homeDir = resolveHomeDir();
  const cfgPath = resolveDaemonConfigPath(homeDir);
  const current = loadDaemonLocalConfig(cfgPath);
  const config = updated ? sanitizeDaemonConfigPatch(mergeDaemonConfig(current, appId ? { perApp: { [appId]: overridePatch } } : overridePatch)) : current;
  if (updated) {
    saveDaemonLocalConfig(config, cfgPath);
    const httpPort = resolveDaemonHttpPort(homeDir, undefined, appId);
    if (httpPort > 0) await fetch(`http://127.0.0.1:${httpPort}/api/policy`, { signal: AbortSignal.timeout(500) }).catch(() => {});
  }
  const resolved = resolvePolicyForApp(config, appId);

  if (parsed.values.json) {
    writeJson({ ok: true, updated, configPath: cfgPath, appId: appId ?? null, config, resolved });
  } else {
    const scope = appId ? `app:${appId}` : 'global';
    process.stdout.write([
      `Policy (${scope}) mode=${resolved.mode} httpPort=${resolved.httpPort} engine=${resolved.triage.engine} runner=${resolved.dispatch.runner} maxWorkers=${resolved.dispatch.maxConcurrentWorkers}`,
      `  triageModel=${resolved.triage.model || '(default)'} workerModel.A=${resolved.dispatch.workerModelByTrack.A || '(default)'} workerModel.B=${resolved.dispatch.workerModelByTrack.B || '(default)'}${resolved.hooksModule ? ` hooks=${resolved.hooksModule}` : ''}`,
      `  economyWorkerModel=${resolved.dispatch.economyWorkerModel ?? '(disabled)'} heavyWorkerModel=${resolved.dispatch.heavyWorkerModel ?? '(disabled)'}`,
      `  autonomous=${resolved.triage.autonomousDefault} autoAppendRex=${resolved.triage.autoAppendRex} autoShip=${resolved.dispatch.allowAutoShip} autoRecover=${resolved.dispatch.autoRecover} autoCheck=${resolved.triage.autoCheck} autoBugfix=${resolved.triage.autoRunBugfix} autoReply=${resolved.triage.autoReplyNeedsInfo} autoCloseNoise=${resolved.triage.autoCloseNoise} includeScreenshot=${resolved.triage.includeScreenshot}`,
      '',
    ].join('\n'));
  }
  return 0;
}

async function runDaemonInstallSubcommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv], allowPositionals: true, strict: true,
    options: { 'dry-run': { type: 'boolean', default: false }, 'no-rex': { type: 'boolean', default: false }, json: { type: 'boolean', default: false } },
  });
  if (!parsed.values['dry-run']) {
    const persistedInbox = loadCliGlobalConfig(false).inbox;
    if (!persistedInbox?.url?.trim() || !persistedInbox?.adminToken?.trim()) {
      throw new CliUsageError(
        'LaunchAgent cannot inherit ephemeral shell environment variables. Persist inbox.url and inbox.adminToken in ~/.config/shipbox/config.json before running `shipbox daemon install`.',
      );
    }
  }
  if (process.platform !== 'darwin') {
    const unit = buildSystemdUserUnit({
      cliMainPath: path.resolve(import.meta.dir, 'main.ts'),
      noRex: parsed.values['no-rex'],
    });
    if (parsed.values.json) writeJson({ platform: process.platform, serviceName: SYSTEMD_USER_SERVICE_NAME, unit });
    else {
      process.stdout.write(`# Save to ~/.config/systemd/user/${SYSTEMD_USER_SERVICE_NAME}, then run:\n#   systemctl --user daemon-reload && systemctl --user enable --now ${SYSTEMD_USER_SERVICE_NAME}\n\n${unit}`);
    }
    return 0;
  }
  const res = await installLaunchAgent({
    cliMainPath: path.resolve(import.meta.dir, 'main.ts'),
    dryRun: parsed.values['dry-run'],
    noRex: parsed.values['no-rex'],
  });
  if (parsed.values.json) writeJson(res);
  else if (res.dryRun) process.stdout.write(res.plistXml);
  else process.stdout.write(`Installed and loaded LaunchAgent: ${res.plistPath}\n`);
  return 0;
}

function parseNonNegativeOffset(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new CliUsageError(`--offset must be a non-negative integer (got '${raw}')`);
  return n;
}

async function runDaemonWorkOrdersSubcommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv], allowPositionals: true, strict: true,
    options: {
      app: { type: 'string' }, status: { type: 'string' }, kind: { type: 'string' },
      open: { type: 'boolean', default: false }, q: { type: 'string' }, id: { type: 'string' },
      limit: { type: 'string' }, offset: { type: 'string' }, full: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });
  const appId = parsed.values.app ? parseAppId(parsed.values.app) : undefined;
  const status = parseWorkOrderStatusFlag(parsed.values.status);
  const kind = parsed.values.kind ? parseFeedbackKind(parsed.values.kind) : undefined;
  const targetId = parseNonEmptyFlag(parsed.values.id, '--id') ?? parsed.positionals[0]?.trim() ?? undefined;
  const limit = parsePositiveInt(parsed.values.limit, '--limit', MAX_WORK_ORDERS_LIMIT) ?? DEFAULT_WORK_ORDERS_LIMIT;
  const offset = parseNonNegativeOffset(parsed.values.offset);
  const q = parsed.values.q?.trim() || undefined;
  return withDaemonStore(resolveHomeDir(), store => {
    if (targetId) {
      const wo = store.getWorkOrder(targetId)
        ?? findWorkOrderByIdOrThread(store.listWorkOrders({ appId }), targetId);
      if (!wo) throw new CliUsageError(`WorkOrder not found for '${targetId}'.`);
      if (parsed.values.json) writeJson({ workOrder: wo });
      else process.stdout.write(formatWorkOrderDetailLines(wo, store.deliveries.list(wo.id).at(-1)));
      return 0;
    }
    const [allItems, cursor] = [store.listWorkOrders({ appId, status }), store.getCursor()];
    const page = filterAndPaginateWorkOrders(allItems, {
      kind, openOnly: parsed.values.open, q, limit, offset, full: parsed.values.full,
    });
    if (parsed.values.json) {
      writeJson({
        appId: appId ?? null, status: status ?? null, kind: kind ?? null,
        openOnly: Boolean(parsed.values.open), q: q ?? null, cursor, ...page,
      });
      return 0;
    }
    process.stdout.write(formatWorkOrderListLines(page));
    return 0;
  });
}

function runDaemonBindRepoSubcommand(argv: readonly string[]): number {
  const parsed = parseArgs({ args: [...argv], allowPositionals: true, strict: true, options: { json: { type: 'boolean', default: false } } });
  const [rawAppId, rawRepoPath, ...extra] = parsed.positionals;
  if (!rawAppId || !rawRepoPath || extra.length > 0) throw new CliUsageError('Usage: shipbox daemon bind-repo <appId> <repoPath> [--json]');
  const bound = bindDaemonRepo(rawAppId, rawRepoPath, resolveDaemonConfigPath(resolveHomeDir()));
  if (parsed.values.json) writeJson(bound);
  else process.stdout.write(`Bound '${bound.appId}' -> ${bound.repoPath} (${bound.configPath})\n`);
  return 0;
}

async function runDaemonLogsSubcommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs({
    args: [...argv], allowPositionals: true, strict: true,
    options: { tail: { type: 'string' }, json: { type: 'boolean', default: false } },
  });
  const logs = readDaemonLogs({ tail: parsePositiveInt(parsed.values.tail, '--tail', 5000) ?? 50 });
  if (parsed.values.json) { writeJson(logs); return 0; }
  if (logs.stdoutLines.length === 0 && logs.stderrLines.length === 0) { process.stdout.write('(no shipboxd logs yet)\n'); return 0; }
  if (logs.stdoutLines.length > 0) process.stdout.write(`==> ${logs.stdoutLogPath} <==\n${logs.stdoutLines.join('\n')}\n`);
  if (logs.stderrLines.length > 0) process.stdout.write(`==> ${logs.stderrLogPath} <==\n${logs.stderrLines.join('\n')}\n`);
  return 0;
}

const DAEMON_SUBCOMMANDS: Readonly<Record<string, (argv: readonly string[]) => number | Promise<number>>> = {
  run: runDaemonRunSubcommand, sync: runDaemonSyncSubcommand, triage: runDaemonTriageSubcommand,
  'run-acp': runDaemonRunAcpSubcommand, cancel: runDaemonCancelSubcommand, attach: runDaemonAttachSubcommand,
  ship: runDaemonShipSubcommand, analyze: runDaemonAnalyzeSubcommand, policy: runDaemonPolicySubcommand,
  install: runDaemonInstallSubcommand, 'work-orders': runDaemonWorkOrdersSubcommand,
  'bind-repo': runDaemonBindRepoSubcommand, logs: runDaemonLogsSubcommand, 'adopt-repair': adoptRepairCommand,
  faults: faultsCommand, resume: resumeCommand, do: doCommand, settings: settingsCommand,
};

async function dispatchDaemonSubcommand(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { printDaemonHelp(); return 0; }
  const handler = DAEMON_SUBCOMMANDS[sub];
  if (handler) return handler(rest);

  const simpleFlags = () => parseArgs({
    args: [...rest], allowPositionals: false, strict: true,
    options: { json: { type: 'boolean', default: false } },
  });

  if (sub === 'uninstall') {
    const parsed = simpleFlags();
    const res = await uninstallLaunchAgent();
    if (parsed.values.json) writeJson(res);
    else process.stdout.write(`Uninstalled LaunchAgent (${res.plistPath})\n`);
    return 0;
  }
  if (sub === 'start' || sub === 'stop') {
    const parsed = simpleFlags();
    if (sub === 'start') await startLaunchAgent();
    else await stopLaunchAgent();
    if (parsed.values.json) writeJson({ ok: true, action: sub });
    else process.stdout.write(`${sub === 'start' ? 'Started' : 'Stopped'} ${LAUNCH_AGENT_LABEL}\n`);
    return 0;
  }
  if (sub === 'worker-run') {
    const parsed = parseArgs({
      args: [...rest], allowPositionals: false, strict: true,
      options: { spec: { type: 'string' } },
    });
    const specPath = parsed.values.spec?.trim();
    if (!specPath) throw new CliUsageError('worker-run requires --spec <path>');
    return runWorkerSidecarFromSpec(specPath);
  }
  if (sub === 'restart') {
    const parsed = parseArgs({
      args: [...rest], allowPositionals: false, strict: true,
      options: {
        drain: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        cancel: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
      },
    });
    if (parsed.values.force) {
      await startLaunchAgent();
      if (parsed.values.json) writeJson({ ok: true, state: 'restarting', forced: true });
      else process.stdout.write(`Force-restarted ${LAUNCH_AGENT_LABEL} via launchctl kickstart -k\n`);
      return 0;
    }
    const homeDir = resolveHomeDir();
    const httpPort = resolveDaemonHttpPort(homeDir);
    const res = await fetch(`http://127.0.0.1:${httpPort}/api/daemon/restart`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cancel: Boolean(parsed.values.cancel), drain: Boolean(parsed.values.drain) }),
      signal: AbortSignal.timeout(4000),
    }).catch(() => null);
    if (res && res.ok) {
      const body = (await res.json()) as { state?: string; activeWorkers?: string[]; preservedWorkers?: string[]; message?: string };
      if (parsed.values.json) writeJson(body);
      else {
        const list = body.preservedWorkers?.length ? body.preservedWorkers : body.activeWorkers;
        process.stdout.write(`${body.message || `state=${body.state}`}${list?.length ? ` [${list.join(', ')}]` : ''}\n`);
      }
      return 0;
    }
    if (res && res.status === 404) {
      throw new DaemonUsageError('Running shipboxd predates graceful drain-restart; wait until idle and run `shipbox daemon restart --force`.', 1);
    }
    if (parsed.values.cancel) {
      if (parsed.values.json) writeJson({ ok: true, state: 'idle', message: 'shipboxd is not running' });
      else process.stdout.write('shipboxd is not running; nothing to cancel\n');
      return 0;
    }
    await startLaunchAgent();
    if (parsed.values.json) writeJson({ ok: true, state: 'started' });
    else process.stdout.write(`shipboxd was stopped; started ${LAUNCH_AGENT_LABEL}\n`);
    return 0;
  }
  if (sub === 'status') {
    const parsed = simpleFlags();
    const homeDir = resolveHomeDir();
    const httpPort = resolveDaemonHttpPort(homeDir);
    const [st, health] = await Promise.all([getLaunchAgentStatus({ homeDir }), probeDaemonHealth(httpPort)]);
    if (parsed.values.json) writeJson({ ...st, httpPort, health });
    else {
      const drainSuffix = (health as { draining?: boolean } | null)?.draining ? ' draining=true' : '';
      const apiSummary = health
        ? `api=http://127.0.0.1:${httpPort} sse=${Boolean(health.sseConnected)}${drainSuffix} actionable=${(health.counts?.needsHuman ?? 0) + (health.counts?.readyReview ?? 0)}`
        : 'api=unreachable';
      process.stdout.write(
        `${st.label}: ${st.running ? `running (pid ${st.pid ?? '?'})` : st.loaded ? 'loaded (idle)' : 'stopped'} | plist=${st.plistExists ? st.plistPath : 'missing'} | ${apiSummary}\n`,
      );
    }
    return 0;
  }

  throw new CliUsageError(`Unknown daemon subcommand '${sub}'. Run 'shipbox daemon --help'.`);
}

export async function runDaemonCommand(argv: readonly string[]): Promise<number> {
  try {
    return await dispatchDaemonSubcommand(argv);
  } catch (err) {
    if (err instanceof DaemonUsageError) throw new CliUsageError(err.message, err.exitCode);
    throw err;
  }
}
