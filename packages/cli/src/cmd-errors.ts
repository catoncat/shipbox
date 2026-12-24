import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseAppId, parseErrorGroupStatus, parseErrorSource } from '@shipbox/core';
import { resolveError } from './daemon-client';
import { createInboxClient } from './inbox-client';
import { CliUsageError, loadCliGlobalConfig, parsePositiveInt, resolveInboxConnection, writeJson } from './shared';

const HELP = `Usage: shipbox errors <subcommand> [options]

Subcommands:
  list          List runtime error groups (--app, --status, --source, --since, --limit, --cwd, --json)
  get <key>     Show one group with its original messages and stack, by fingerprint or X-Request-Id (--app, --cwd, --json)
  resolve <fingerprint>  Mark every open group with the same cause as handled, through the local daemon (--json)
`;

export async function runErrorsCommand(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    process.stdout.write(HELP);
    return 0;
  }
  if (sub === 'resolve') {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, strict: true, options: { json: { type: 'boolean', default: false } } });
    if (positionals.length !== 1) throw new CliUsageError(HELP);
    const data = await resolveError(positionals[0]!);
    if (values.json) writeJson(data);
    else process.stdout.write(`Resolved ${data.resolved} error group(s).\n`);
    return 0;
  }
  if (sub !== 'list' && sub !== 'get') throw new CliUsageError(`Unknown errors subcommand '${sub}'. Run 'shipbox errors --help'.`);
  const text = { type: 'string' } as const;
  const { values, positionals } = parseArgs({
    args: rest, allowPositionals: true, strict: true,
    options: {
      app: text, cwd: text, json: { type: 'boolean', default: false }, status: text, source: text, since: text, limit: text,
    },
  });
  const filtered = values.status || values.source || values.since || values.limit;
  if (positionals.length !== (sub === 'get' ? 1 : 0) || (sub === 'get' && filtered)) throw new CliUsageError(HELP);
  const conn = resolveInboxConnection(path.resolve(values.cwd || process.cwd()), loadCliGlobalConfig(false));
  if (!conn) throw new CliUsageError('Shipbox inbox is not configured in ~/.config/shipbox/config.json.');
  const client = createInboxClient(conn);
  const appId = values.app ? parseAppId(values.app) : conn.binding?.appId;

  if (sub === 'get') {
    const group = await client.getError(positionals[0]!, appId);
    // The detail is nested evidence, so both forms print it whole.
    writeJson(values.json ? { group } : group);
    return 0;
  }
  const items = await client.listErrors({
    appId, since: values.since, limit: parsePositiveInt(values.limit, '--limit', 200),
    status: values.status ? parseErrorGroupStatus(values.status) : undefined,
    source: values.source ? parseErrorSource(values.source) : undefined,
  });
  if (values.json) writeJson({ appId: appId ?? null, count: items.length, items });
  else if (!items.length) process.stdout.write('No errors found.\n');
  else for (const e of items) process.stdout.write(`${e.fingerprint}  ${e.status}  x${e.countTotal}  ${e.lastSeenAt}  ${e.appId}  ${e.errorName}: ${e.messageTemplate}\n`);
  return 0;
}
