import { withLocalSources } from './delivery-source';
import { existsSync } from 'node:fs';
import { type deliveryEvidence, resolveDaemonConfigPath, resolveDaemonHttpPort, resolveHomeDir, TEST_LIVE_STATE_GUARD_ENV } from '@shipbox/daemon';
import type {
  DaemonLocalConfig, InboxItem, OperatorNote, PipelineFault, PipelineFaultResumed, ResolvedDaemonPolicy, WorkOrderActionInfo,
} from '@shipbox/daemon/client';
import { CliUsageError } from './shared';

interface OrderResponse {
  readonly workOrder: Omit<InboxItem, 'workOrderId'> & { readonly id: string };
  readonly actions: readonly WorkOrderActionInfo[];
  readonly notes: readonly OperatorNote[];
  readonly deliveries?: readonly ReturnType<typeof deliveryEvidence>[];
}

/** Only the running daemon knows what an order can do right now, so there is no offline fallback. */
export async function api<T>(route: string, body?: object, options: { method?: 'PATCH'; key?: string; timeoutMs?: number } = {}): Promise<T> {
  const homeDir = resolveHomeDir();
  if (process.env[TEST_LIVE_STATE_GUARD_ENV] && !process.env.SHIPBOX_DAEMON_HTTP_PORT?.trim() && !existsSync(resolveDaemonConfigPath(homeDir))) {
    throw new CliUsageError('Refusing to connect to default live daemon port during tests; configure httpPort in an isolated daemon.json or SHIPBOX_DAEMON_HTTP_PORT.');
  }
  const port = resolveDaemonHttpPort(homeDir);
  if (port <= 0) throw new CliUsageError('Daemon HTTP API is disabled (httpPort <= 0).');
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    ...(body && {
      method: options.method ?? 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(options.key && { 'Idempotency-Key': options.key }) },
    }),
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ECONNREFUSED') throw new CliUsageError(`shipboxd is not running on port ${port}.`);
    if (body) throw new CliUsageError(`No answer from shipboxd (${error.message}). The request may still be running. Read the current state before trying again.`);
    throw error;
  });
  const data = await res.json().catch(() => ({})) as T & { ok?: boolean; code?: string; error?: string; outputTail?: string | null };
  // Some actions report a failure in the body of a 200 response.
  if (!res.ok || data.ok === false || data.error) {
    const reason = data.error ?? (res.statusText || `HTTP ${res.status}`);
    throw new CliUsageError([data.code ? `${data.code}: ${reason}` : reason, data.outputTail].filter(Boolean).join('\n'));
  }
  return data;
}

const query = (params: Record<string, string | undefined>) =>
  new URLSearchParams(Object.entries(params).filter((e): e is [string, string] => Boolean(e[1]))).toString();
const orderPath = (id: string) => `/api/work-orders/${encodeURIComponent(id)}`;

export async function listOrders(filter: { appId?: string; bucket?: string; q?: string; limit?: number }) {
  const { items } = await api<{ items: InboxItem[] }>(`/api/inbox?${query({ app: filter.appId, bucket: filter.bucket ?? 'actionable', q: filter.q })}`);
  return {
    total: items.length,
    items: items.slice(0, filter.limit ?? 50).map(i => ({
      id: i.workOrderId, title: i.title, appId: i.appId, kind: i.kind, status: i.status, stage: i.stage, issue: i.issue,
      threadId: i.primaryThreadId, updatedAt: i.updatedAt, availableActions: i.availableActions,
    })),
  };
}

export async function getOwnerHistory(id: string, appId: string) {
  const data = await api<ReturnType<typeof import('@shipbox/daemon').readOwnerHistory>>(
    orderPath(id) + '?' + query({ appId, ownerHistoryOnly: '1' }),
  );
  if (data.id !== id || data.appId !== appId || !Array.isArray(data.ownerHistory)) {
    throw new CliUsageError('Owner history unavailable for this order.');
  }
  return { id, appId, title: data.title, threadIds: data.threadIds, ownerHistory: data.ownerHistory };
}

export async function getOrder(id: string, appId?: string) {
  const path = orderPath(id) + (appId ? '?appId=' + encodeURIComponent(appId) : '');
  const { workOrder, actions, notes, deliveries } = await api<OrderResponse>(path);
  if (appId && workOrder.appId !== appId) throw new CliUsageError(`WorkOrder not found for '${id}'.`);
  return { order: workOrder, deliveries: deliveries && withLocalSources(workOrder.appId, deliveries), actions: actions.map(({ action, input, blocked }) => ({ action, input, blocked })), notes };
}

/** Runs an action exactly as the daemon published it. The daemon checks again, so an order that changed since the read is refused. */
export async function runOrderAction(id: string, name: string, text?: string, key?: string, commit?: string) {
  const { actions } = await api<OrderResponse>(orderPath(id));
  const info = actions.find(a => a.action === name);
  if (!info) throw new CliUsageError(`Unknown action '${name}'. Expected one of: ${actions.map(a => a.action).join(', ')}`);
  if (info.blocked) throw new CliUsageError(`${info.blocked.code}: ${info.blocked.message}`);
  const closeWithMeta = name === 'close';
  if (info.input && !text) throw new CliUsageError(`'${name}' needs text`);
  if (!info.input && !closeWithMeta && text) throw new CliUsageError(`'${name}' takes no text. Use 'note' to tell the worker something, or 'reply' to answer the reporter.`);
  if (!closeWithMeta && commit) throw new CliUsageError(`'${name}' takes no commit. Pass commit only with 'close'.`);
  const input: Record<string, unknown> = info.input
    ? Object.fromEntries(info.input.map(field => [field, text]))
    : closeWithMeta
      ? { ...(text ? { resolutionNote: text } : {}), ...(commit ? { resolvedCommit: commit } : {}) }
      : {};
  // Shipping runs the project's checks and deployment before it answers.
  const { message } = await api<{ message?: string }>(info.path, { ...info.body, ...input }, { key, timeoutMs: 600_000 });
  return { ok: true, action: name, message, order: await orderAfter(id) };
}

/** The write is done. A failed read here must not look like a failed write. */
async function orderAfter(id: string) {
  const after = await getOrder(id).catch(() => null);
  return after && {
    id, title: after.order.title, status: after.order.status, resolutionKind: after.order.resolutionKind, issue: after.order.issue,
    availableActions: after.actions.filter(a => !a.blocked).map(a => a.action),
  };
}

/** The daemon validates the plan twice: when it is saved and, bound to its hash, when the orders are created. */
export async function splitOrder(id: string, items: unknown, mode?: string) {
  const { parent } = await api<{ parent: InboxItem }>(`${orderPath(id)}/split/propose`, { items });
  const { children, requirements } = await api<{ children: { id: string; title: string }[]; requirements: { id: string; title: string }[] }>(
    `${orderPath(id)}/split/apply`, { expectedPlanHash: parent.splitPlan?.planHash, mode });
  const brief = (o: { id: string; title: string }) => ({ id: o.id, title: o.title });
  return { ok: true, children: children.map(brief), requirements: requirements.map(brief), order: await orderAfter(id) };
}

export const listFaults = (appId?: string) => api<{ items: PipelineFault[] }>(`/api/faults?${query({ app: appId })}`);
export const resumeFault = (id: string) => api<PipelineFaultResumed>(`/api/faults/${encodeURIComponent(id)}/resume`, {});

export const reviewLead = (id: string, decision: string) => api(`/api/observations/${encodeURIComponent(id)}/review`, { decision });
export const resolveError = (fingerprint: string) => api<{ resolved: number }>(`/api/errors/${encodeURIComponent(fingerprint)}/resolve`, {});

interface PolicyResponse {
  readonly config: DaemonLocalConfig;
  readonly resolved: ResolvedDaemonPolicy;
  readonly availableModels: readonly string[];
  readonly modelsByRunner?: Readonly<Record<string, readonly string[]>>;
}

export async function getSettings(appId?: string) {
  const { config, resolved, availableModels, modelsByRunner } = await api<PolicyResponse>(`/api/policy?${query({ app: appId })}`);
  return { appId: appId ?? null, resolved, stored: appId ? config.perApp?.[appId] ?? {} : config, models: modelsByRunner ?? availableModels };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** The daemon ignores names it does not know and keeps numbers within limits, so compare what it saved with the request. */
function differences(asked: unknown, saved: unknown, setting = ''): { setting: string; asked: unknown; saved: unknown }[] {
  if (isObject(asked)) {
    return Object.entries(asked).flatMap(([key, value]) => differences(value, isObject(saved) ? saved[key] : undefined, setting ? `${setting}.${key}` : key));
  }
  return Bun.deepEquals(asked, saved) ? [] : [{ setting, asked, saved: saved ?? null }];
}

export async function changeSettings(change: Record<string, unknown>, appId?: string) {
  const { config, resolved } = await api<PolicyResponse>(
    `/api/policy?${query({ app: appId })}`, appId ? { perApp: { [appId]: change } } : change, { method: 'PATCH' });
  const notSaved = differences(change, appId ? config.perApp?.[appId] : config);
  return { ok: !notSaved.length, appId: appId ?? null, notSaved, resolved };
}
