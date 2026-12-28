import { readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { ExecutionResolverFn } from './execution';
import { acquireProcessLock } from './process-lock';
import { createDaemonLogger } from './env';
import { loadDaemonHooks } from './hooks';
import { createInboxAdminClient } from './inbox-client';
import { runAcpWorker } from './acp-worker-run';
import { WorkerAccounts } from './acp-worker-accounts';
import { WorkerProgressTracker, WorkOrderCancelledError, WorkOrderHandedOffError } from './worker-runtime';
import { loadDaemonLocalConfig, resolveDaemonConfigPath, resolveDaemonHttpPort, resolvePolicyForApp } from './policy';
import { configureSplitLimits } from './work-order-split';
import { ShipboxSelfHealer } from './self-heal';
import { DaemonStore } from './store';
import type { DaemonLogger, SelfHealIncident, WorkOrderRecord } from './types';
import { ExecutionOwnershipError } from './work-order-transitions';
import { getLiveSidecarWorker, isSidecarPublishing, listLiveSidecarWorkers, matchesSidecarOwner, removeSidecarWorkerRecord, resolveSidecarWorkersDir, writeSidecarWorkerRecord, type WorkerSidecarSpec } from './worker-sidecar';

// One sidecar per order: publish the selection before a sibling reads the load.
export function shareSidecarLoad(
  home: string, store: DaemonStore, resolve: ExecutionResolverFn, signal: AbortSignal,
  publish: (slot: number) => void,
): ExecutionResolverFn {
  return async ctx => {
    const check = () => signal.throwIfAborted();
    const unlock = await acquireProcessLock(path.join(resolveSidecarWorkersDir(home), 'account.lock'), true, check);
    try {
      const counts = new Map(ctx.activeSlotCounts);
      for (const peer of listLiveSidecarWorkers(home, store).values()) {
        const slot = peer.accountSlot;
        if (peer.workOrderId !== ctx.workOrderId && slot != null && peer.phase !== 'shipping') {
          counts.set(slot, (counts.get(slot) ?? 0) + 1);
        }
      }
      const account = await resolve({ ...ctx, activeSlotCounts: counts });
      check();
      if (account?.slot != null && !account.exhausted) publish(account.slot);
      return account;
    } finally {
      unlock?.();
    }
  };
}

export function createTrackedIncidentHandler(handler?: (incident: SelfHealIncident) => void | Promise<unknown>) {
  const pending = new Set<Promise<unknown>>();
  return {
    onIncident: handler && ((incident: SelfHealIncident) => {
      const task = Promise.resolve().then(() => handler(incident)).finally(() => pending.delete(task));
      pending.add(task);
      return task;
    }),
    async flush(timeoutMs = 15_000) {
      if (pending.size) await Promise.race([Promise.allSettled(pending), Bun.sleep(timeoutMs)]);
    },
  };
}

export async function runWorkerSidecarFromSpec(specPath: string): Promise<number> {
  const raw = readFileSync(specPath, 'utf8');
  unlinkSync(specPath);
  const spec: WorkerSidecarSpec = JSON.parse(raw);
  const { homeDir, workOrderId, runId } = spec;
  const logger = createDaemonLogger();
  const store = new DaemonStore(spec.dbPath);
  try {
    const wo = store.getWorkOrder(workOrderId);
    const record = getLiveSidecarWorker(homeDir, workOrderId, store);
    if (!wo || !matchesSidecarOwner(spec, wo) || record?.pid !== process.pid || store.runs.get(runId)?.ownerKind !== 'sidecar') {
      logger.warn('Detached worker no longer owns this run', { workOrderId });
      return 1;
    }
    return await runSidecar(spec, wo, store, logger);
  } finally {
    if (runId) store.atomic(() => removeSidecarWorkerRecord(homeDir, workOrderId, process.pid, runId));
    store.close();
  }
}

async function runSidecar(spec: WorkerSidecarSpec, wo: WorkOrderRecord, store: DaemonStore, logger: DaemonLogger) {
  const { homeDir, workOrderId, executionEpoch, runId } = spec;
  const cfgPath = resolveDaemonConfigPath(homeDir);
  const inbox = spec.baseUrl && spec.adminToken ? createInboxAdminClient(spec.baseUrl, spec.adminToken) : null;
  const config = () => loadDaemonLocalConfig(cfgPath);
  configureSplitLimits(config().splitLimits ?? null);
  const policy = () => resolvePolicyForApp(config(), wo.appId);
  const hooks = await loadDaemonHooks(policy().hooksModule, spec.repoRoot).catch(err => {
    logger.warn('Failed to load daemon hooks in sidecar', { error: String(err) });
    return null;
  });
  const executionResolver = hooks?.resolveExecution;
  const healer = !spec.noRex && new ShipboxSelfHealer({
    homeDir, store, logger, executionResolver,
    getPolicy: () => policy().selfHeal,
    isRecovering: () => policy().dispatch.autoRecover,
    getRunner: () => policy().dispatch.runner,
    getDaemonRepoPaths: () => config().repoPaths,
    getHttpPort: () => resolveDaemonHttpPort(homeDir),
  });
  const incidents = createTrackedIncidentHandler(healer ? inc => healer.reportIncident(inc) : undefined);
  const controller = new AbortController();
  const progress = new WorkerProgressTracker(workOrderId, spec.workerModel);
  let last = progress.current;
  const syncProgress = () => {
    if (controller.signal.aborted) return;
    const snapshot = progress.current;
    if (!matchesSidecarOwner(spec, store.getWorkOrder(workOrderId))) {
      if (!isSidecarPublishing(store, { phase: snapshot?.phase ?? 'starting_acp', runId })) {
        logger.warn('Detached worker lost ownership; aborting run', { workOrderId, pid: process.pid, runId });
        controller.abort(new ExecutionOwnershipError(workOrderId, executionEpoch));
      }
      return;
    }
    if (!snapshot || snapshot === last) return;
    store.atomic(() => {
      if (getLiveSidecarWorker(homeDir, workOrderId, store)?.pid !== process.pid) return;
      writeSidecarWorkerRecord(homeDir, {
        ...snapshot, executionEpoch, runId, pid: process.pid, processMatch: 'worker-run',
        ...(spec.guiSessionId ? { guiSessionId: spec.guiSessionId } : {}),
      });
      last = snapshot;
    });
  };
  const cancel = () => controller.abort(new WorkOrderCancelledError());
  const handoff = () => {
    if (progress.current?.phase !== 'shipping') controller.abort(new WorkOrderHandedOffError());
  };
  process.on('SIGTERM', cancel);
  process.on('SIGINT', cancel);
  process.on('SIGUSR1', handoff);
  const timer = setInterval(syncProgress, 500).unref();
  try {
    const { outcome } = await runAcpWorker({
      wo, progress, signal: controller.signal, accounts: new WorkerAccounts(),
      opts: { ...spec, store, logger, inbox, onIncident: incidents.onIncident,
        executionResolver: executionResolver && shareSidecarLoad(homeDir, store, executionResolver, controller.signal,
          accountSlot => { progress.update({accountSlot}); syncProgress(); }),
      },
    });
    logger.info('Detached ACP worker sidecar finished', { workOrderId, pid: process.pid, outcome });
    return 0;
  } finally {
    clearInterval(timer);
    process.off('SIGTERM', cancel);
    process.off('SIGINT', cancel);
    process.off('SIGUSR1', handoff);
    await incidents.flush();
  }
}
