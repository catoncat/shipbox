// A complete console on the public daemon API. It holds no rules about when an action is allowed.
import type { WorkOrderActionInfo, WorkOrderIssue } from '@shipbox/daemon/client';

const USAGE = `Usage: bun integrations/example-console/src/index.ts <command>
  list [bucket]                 Orders in a bucket (default: actionable)
  show <id>                     One order, with every action and why it is blocked
  do <id> <action> [text]       Run an action. reply and note take text
Options: --key <key>  Reuse the key of an earlier reply to retry it safely
Set SHIPBOX_DAEMON_URL to use a daemon other than http://127.0.0.1:4195`;

interface Order { readonly title: string; readonly status: string; readonly issue: WorkOrderIssue | null }
const base = process.env.SHIPBOX_DAEMON_URL ?? 'http://127.0.0.1:4195';

async function api<T>(path: string, body?: object, headers?: Record<string, string>): Promise<T> {
  const res = await fetch(base + path, body && {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const data = await res.json() as T & { code?: string; error?: string };
  if (!res.ok) throw new Error(`${data.code ?? res.status}: ${data.error ?? res.statusText}`);
  return data;
}

const load = (id: string) =>
  api<{ workOrder: Order; actions: WorkOrderActionInfo[] }>('/api/work-orders/' + encodeURIComponent(id));
const line = (order: Order) => `${order.status}  ${order.title}${order.issue ? `  [${order.issue.code}] ${order.issue.message}` : ''}`;

async function main(argv: string[]) {
  const at = argv.indexOf('--key');
  const [, key] = at < 0 ? [] : argv.splice(at, 2);
  const [command, id, name, ...words] = argv;
  if (command === 'list') {
    const { items } = await api<{ items: (Order & { workOrderId: string })[] }>('/api/inbox?bucket=' + encodeURIComponent(id ?? 'actionable'));
    for (const item of items) console.log(`${item.workOrderId}  ${line(item)}`);
  } else if (command === 'show' && id) {
    const { workOrder, actions } = await load(id);
    console.log(line(workOrder));
    for (const { action, blocked } of actions) console.log(blocked ? `  - ${action}: ${blocked.message} (${blocked.code})` : `  + ${action}`);
  } else if (command === 'do' && id && name) {
    const action = (await load(id)).actions.find(a => a.action === name);
    if (!action) throw new Error(`Unknown action '${name}'`);
    if (action.blocked) throw new Error(`${action.blocked.code}: ${action.blocked.message}`);
    const text = words.join(' ');
    if (action.input && !text) throw new Error(`${name} needs text`);
    const sendKey = name === 'reply' ? key ?? crypto.randomUUID() : undefined;
    if (sendKey) console.log(`key ${sendKey}`);
    // The daemon checks again, so an order that changed since the read is refused here.
    await api(action.path, { ...action.body, ...Object.fromEntries((action.input ?? []).map(field => [field, text])) },
      sendKey ? { 'Idempotency-Key': sendKey } : undefined);
    console.log(line((await load(id)).workOrder));
  } else {
    throw new Error(USAGE);
  }
}

await main(process.argv.slice(2)).catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
