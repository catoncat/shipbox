import { parseArgs } from 'node:util';
import { resolveDaemonHttpPort, resolveHomeDir } from '@shipbox/daemon';
import type { PipelineFault, PipelineFaultResumed } from '@shipbox/daemon/client';
import { CliUsageError, writeJson } from './shared';

/** Only the running daemon knows which order is trying a cause right now, so there is no offline fallback. */
async function api<T>(route: string, method: 'GET' | 'POST'): Promise<T> {
  const port = resolveDaemonHttpPort(resolveHomeDir());
  if (port <= 0) throw new CliUsageError('Daemon HTTP API is disabled (httpPort <= 0).');
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method, signal: AbortSignal.timeout(30_000),
    ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: '{}' } : {}),
  }).catch((error: NodeJS.ErrnoException) => {
    throw error.code === 'ECONNREFUSED' ? new CliUsageError(`shipboxd is not running on port ${port}.`, 1) : error;
  });
  const data = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok) throw new CliUsageError(data.error ?? res.statusText, 1);
  return data;
}

export async function faultsCommand(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv], strict: true, options: { app: { type: 'string' }, json: { type: 'boolean', default: false } },
  });
  const data = await api<{ items: PipelineFault[] }>(`/api/faults${values.app ? '?app=' + encodeURIComponent(values.app) : ''}`, 'GET');
  if (values.json) writeJson(data);
  else if (!data.items.length) process.stdout.write('No stopped work orders.\n');
  for (const fault of values.json ? [] : data.items) {
    const next = fault.nextAt ? `  next=${fault.nextAt}` : '';
    process.stdout.write(`${fault.id}  ${fault.state}  ${fault.cause}  ${fault.appId ?? 'all apps'}${next}\n`);
    // The first line of a failed check is always the same. The next one says what failed.
    for (const line of fault.message.split('\n').filter(Boolean).slice(0, 2)) process.stdout.write(`  ${line}\n`);
    for (const order of fault.orders) process.stdout.write(`    ${order.id}  ${order.title}${order.blocked ? `  [${order.blocked.message}]` : ''}\n`);
  }
  return 0;
}

export async function resumeCommand(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv], allowPositionals: true, strict: true, options: { json: { type: 'boolean', default: false } },
  });
  const [id, ...extra] = positionals;
  if (!id || extra.length) throw new CliUsageError("Usage: shipbox daemon resume <faultId> [--json]. 'shipbox daemon faults' lists the ids.");
  const data = await api<PipelineFaultResumed>(`/api/faults/${encodeURIComponent(id)}/resume`, 'POST');
  if (values.json) writeJson(data);
  else {
    process.stdout.write(`Resuming ${data.resumed.length} work order(s). One goes first, the others follow once it gets past the cause.\n`);
    for (const order of data.blocked) process.stdout.write(`Left out ${order.id}: ${order.message}\n`);
  }
  return 0;
}
