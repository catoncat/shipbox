import { resolveDaemonHttpPort, resolveHomeDir } from '@shipbox/daemon';
import type { InboxItem, OperatorNote, PipelineFault, PipelineFaultResumed, WorkOrderActionInfo } from '@shipbox/daemon/client';
import { CliUsageError } from './shared';

interface OrderResponse {
  readonly workOrder: Omit<InboxItem, 'workOrderId'> & { readonly id: string };
  readonly actions: readonly WorkOrderActionInfo[];
  readonly notes: readonly OperatorNote[];
}

/** Only the running daemon knows what an order can do right now, so there is no offline fallback. */
async function api<T>(route: string, body?: object, options: { key?: string; timeoutMs?: number } = {}): Promise<T> {
  const port = resolveDaemonHttpPort(resolveHomeDir());
  if (port <= 0) throw new CliUsageError('Daemon HTTP API is disabled (httpPort <= 0).');
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    ...(body && {
      method: 'POST', body: JSON.stringify(body),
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

export async function getOrder(id: string) {
  const { workOrder, actions, notes } = await api<OrderResponse>(orderPath(id));
  return { order: workOrder, actions: actions.map(({ action, input, blocked }) => ({ action, input, blocked })), notes };
}

/** Runs an action exactly as the daemon published it. The daemon checks again, so an order that changed since the read is refused. */
export async function runOrderAction(id: string, name: string, text?: string, key?: string) {
  const { actions } = await api<OrderResponse>(orderPath(id));
  const info = actions.find(a => a.action === name);
  if (!info) throw new CliUsageError(`Unknown action '${name}'. Expected one of: ${actions.map(a => a.action).join(', ')}`);
  if (info.blocked) throw new CliUsageError(`${info.blocked.code}: ${info.blocked.message}`);
  if (info.input && !text) throw new CliUsageError(`'${name}' needs text`);
  if (!info.input && text) throw new CliUsageError(`'${name}' takes no text. Use 'note' to tell the worker something, or 'reply' to answer the reporter.`);
  const input = Object.fromEntries((info.input ?? []).map(field => [field, text]));
  // Shipping runs the project's checks and deployment before it answers.
  const { message } = await api<{ message?: string }>(info.path, { ...info.body, ...input }, { key, timeoutMs: 600_000 });
  // The action is done. A failed read here must not look like a failed action.
  const after = await getOrder(id).catch(() => null);
  return {
    ok: true, action: name, message,
    order: after && {
      id, title: after.order.title, status: after.order.status, resolutionKind: after.order.resolutionKind, issue: after.order.issue,
      availableActions: after.actions.filter(a => !a.blocked).map(a => a.action),
    },
  };
}

export const listFaults = (appId?: string) => api<{ items: PipelineFault[] }>(`/api/faults?${query({ app: appId })}`);
export const resumeFault = (id: string) => api<PipelineFaultResumed>(`/api/faults/${encodeURIComponent(id)}/resume`, {});
