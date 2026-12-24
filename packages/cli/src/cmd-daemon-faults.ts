import { parseArgs } from 'node:util';
import { changeSettings, getOrder, getSettings, listFaults, resumeFault, runOrderAction } from './daemon-client';
import { CliUsageError, writeJson } from './shared';

export async function faultsCommand(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv], strict: true, options: { app: { type: 'string' }, json: { type: 'boolean', default: false } },
  });
  const data = await listFaults(values.app);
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
  const data = await resumeFault(id);
  if (values.json) writeJson(data);
  else {
    process.stdout.write(`Resuming ${data.resumed.length} work order(s). One goes first, the others follow once it gets past the cause.\n`);
    for (const order of data.blocked) process.stdout.write(`Left out ${order.id}: ${order.message}\n`);
  }
  return 0;
}

/** Every setting the web console can change, in the shape of daemon.json. */
export async function settingsCommand(argv: readonly string[]): Promise<number> {
  const { values, positionals: [raw, ...extra] } = parseArgs({ args: [...argv], allowPositionals: true, strict: true, options: { app: { type: 'string' }, json: { type: 'boolean' } } });
  if (extra.length) throw new CliUsageError("Usage: shipbox daemon settings [--app <appId>] ['<json change>']");
  let change: unknown;
  try {
    change = raw === undefined ? undefined : JSON.parse(raw);
  } catch {
    throw new CliUsageError('The change must be JSON, such as \'{"dispatch":{"maxConcurrentWorkers":2}}\'');
  }
  if (change === undefined) {
    writeJson(await getSettings(values.app));
    return 0;
  }
  if (typeof change !== 'object' || change === null || Array.isArray(change)) throw new CliUsageError('The change must be a JSON object');
  const result = await changeSettings(change as Record<string, unknown>, values.app);
  writeJson(result);
  return result.ok ? 0 : 1;
}

/** The same actions as the web console, read from the daemon so that a new one needs no change here. */
export async function doCommand(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv], allowPositionals: true, strict: true,
    options: { 'idempotency-key': { type: 'string' }, json: { type: 'boolean', default: false } },
  });
  const [id, action, ...words] = positionals;
  if (!id) throw new CliUsageError('Usage: shipbox daemon do <workOrderId> [action] [text] [--idempotency-key <key>] [--json]. Without an action, list what the order allows.');
  if (!action) {
    const data = await getOrder(id);
    if (values.json) writeJson(data);
    else {
      process.stdout.write(`${data.order.id}  ${data.order.status}  ${data.order.title}\n`);
      for (const { action: name, input, blocked } of data.actions) {
        process.stdout.write(blocked ? `  - ${name}  ${blocked.message}\n` : `  + ${name}${input ? ' <text>' : ''}\n`);
      }
    }
    return 0;
  }
  const result = await runOrderAction(id, action, words.join(' ').trim() || undefined, values['idempotency-key']);
  if (values.json) writeJson(result);
  else process.stdout.write(`${action} ${id}  status=${result.order?.status ?? 'unknown'}${result.message ? `  ${result.message}` : ''}\n`);
  return 0;
}
