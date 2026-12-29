import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseAppId } from '@shipbox/core';
import { backUpDaemon, daemonService, type DataStatus, listDaemonBackups, listLiveSidecarWorkers, type PersonData, restoreDaemon, stopDaemon } from '@shipbox/daemon';
import { probeDaemonHealth } from './cmd-daemon-service';
import { createInboxClient } from './inbox-client';
import { CLI_VERSION, CliUsageError, loadCliGlobalConfig, parsePositiveInt, resolveHomeDir, resolveInboxConnection, writeJson } from './shared';

const HELP = `Usage: shipbox data [subcommand] [options]

Without a subcommand it lists the backups and how long feedback stays. Backups are made every day.

Subcommands:
  backup             Back up the inbox and the orders on this computer now
  restore <name>     Put a backup back. What it replaces is backed up first
  keep <days|forever>  Delete closed feedback and its uploads this many days after its last change.
                     Without --yes it only shows how much that is now
  export <feedback>  Save everything the sender of this feedback sent to the project (--out <file>)
  delete <feedback>  Delete all of that from the inbox, this computer and all backups.
                     Without --yes it only shows how much that is

export and delete also take --app <id> --user <id>, the user your site signed, instead of a feedback id.
All subcommands take --json.
`;

type Backup = { readonly name: string; readonly at: string };

function connect() {
  const conn = resolveInboxConnection(process.cwd(), loadCliGlobalConfig(false));
  if (!conn) throw new CliUsageError('Shipbox inbox is not configured in ~/.config/shipbox/config.json.');
  const { request } = createInboxClient(conn);
  const json = async <T>(endpoint: string, method = 'GET', body?: object) =>
    await (await request(endpoint, { method, ...(body && { body: JSON.stringify(body) }) })).json() as T;
  return { request, json, url: conn.baseUrl };
}

export async function runDataCommand(argv: readonly string[]): Promise<number> {
  const text = { type: 'string' } as const, flag = { type: 'boolean', default: false } as const;
  const { values, positionals: [sub = 'status', target, ...extra] } = parseArgs({
    args: [...argv], allowPositionals: true, strict: true, options: { help: { ...flag, short: 'h' }, json: flag, yes: flag, app: text, user: text, out: text },
  });
  if (values.help || sub === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  const byUser = values.app !== undefined && values.user !== undefined;
  const wantsTarget = sub === 'restore' || sub === 'keep' || ((sub === 'export' || sub === 'delete') && !byUser);
  if (extra.length || wantsTarget !== (target !== undefined)) throw new CliUsageError(HELP);
  const print = (data: object, ...lines: string[]) => values.json ? writeJson(data) : void process.stdout.write(lines.join('\n') + '\n');
  const homeDir = resolveHomeDir();

  if (sub === 'status') {
    const { json, url } = connect();
    const { keepDays, backups, backupError } = await json<DataStatus>('/v1/admin/data');
    const orderBackups = listDaemonBackups(homeDir);
    const list = (items: readonly Backup[]) => items.length ? items.map(({ name, at }) => `  ${at}  ${name}`) : ['  none yet'];
    print({ keepDays, backups, backupError, orderBackups },
      `Closed feedback stays ${keepDays ? `${keepDays} days after its last change` : 'forever'}`,
      `Backups of the inbox ${url}`, ...list(backups), ...(backupError ? [`  The last one failed: ${backupError}`] : []),
      'Backups of the orders and settings on this computer', ...list(orderBackups));
    return backupError ? 1 : 0;
  }
  if (sub === 'backup') {
    const { backup } = await connect().json<{ backup: Backup }>('/v1/admin/data/backups', 'POST');
    const orders = path.basename(backUpDaemon(homeDir, CLI_VERSION));
    print({ inbox: backup.name, orders }, `Inbox: ${backup.name}`, `Orders and settings: ${orders}`);
    return 0;
  }
  if (sub === 'restore') {
    const saved = target!.startsWith('inbox-')
      ? (await connect().json<{ saved: Backup }>(`/v1/admin/data/backups/${encodeURIComponent(target!)}/restore`, 'POST')).saved.name
      : await restoreOrders(homeDir, target!);
    print({ restored: target, saved }, `Restored ${target}`, `What it replaced is in ${saved}`);
    return 0;
  }
  if (sub === 'keep') {
    const keepDays = target === 'forever' ? null : parsePositiveInt(target, 'keep', 3650)!;
    const { json } = connect();
    const expired = keepDays ? (await json<DataStatus>(`/v1/admin/data?keepDays=${keepDays}`)).expired! : 0;
    if (expired && !values.yes) {
      print({ keepDays, expired, changed: false }, `This deletes ${expired} closed report(s) within ten minutes. Run it again with --yes.`);
      return 1;
    }
    await json('/v1/admin/data', 'PATCH', { keepDays });
    print({ keepDays, expired, changed: true }, keepDays ? `Closed feedback now stays ${keepDays} days after its last change` : 'Feedback now stays forever');
    return 0;
  }
  if (sub !== 'export' && sub !== 'delete') throw new CliUsageError(`Unknown data subcommand '${sub}'. Run 'shipbox data --help'.`);

  const { json, request } = connect();
  const query = new URLSearchParams(byUser ? { appId: parseAppId(values.app), user: values.user! } : { feedback: target! });
  const { person } = await json<{ person: PersonData }>(`/v1/admin/person?${query}`);
  const what = `${person.feedback} report(s) ${person.anonymous ? 'by an anonymous sender' : `by ${person.name ?? 'an unnamed sender'}`} in ${person.appId}`;
  if (sub === 'export') {
    const file = path.resolve(values.out ?? `feedback-${person.appId}-${target ?? values.user}.tar.gz`.replaceAll(/[^a-zA-Z0-9._-]/g, '_'));
    if (existsSync(file)) throw new CliUsageError(`${file} already exists`);
    await Bun.write(file, await (await request(`/v1/admin/person/export?${query}`)).bytes(), { mode: 0o600 });
    print({ person, file }, `Saved ${what} to ${file}`);
    return 0;
  }
  if (!values.yes) {
    print({ person, deleted: false }, `This deletes ${what}, with all messages and uploads, also from the backups. It cannot be undone. Run it again with --yes.`);
    return 1;
  }
  await json(`/v1/admin/person?${query}`, 'DELETE');
  print({ person, deleted: true }, `Deleted ${what}`, 'The daemon removes its copies as soon as no agent works on them.');
  return 0;
}

/** The daemon and its workers must be gone, because this replaces the database they write to. */
async function restoreOrders(homeDir: string, name: string): Promise<string> {
  const backup = listDaemonBackups(homeDir).find(b => b.name === name);
  if (!backup) throw new CliUsageError(`Backup '${name}' not found. Run 'shipbox data' for the list.`);
  const service = daemonService(homeDir);
  const assertIdle = async () => {
    const active = new Set([...listLiveSidecarWorkers(homeDir).keys(), ...(await probeDaemonHealth(homeDir))?.activeWorkers ?? []]);
    if (active.size) throw new CliUsageError(`Orders are running: ${[...active].join(', ')}. Wait for them or stop them first.`);
  };
  await assertIdle();
  const { running } = await service.status();
  if (running) await stopDaemon({ service });
  try {
    await assertIdle();
    if (await probeDaemonHealth(homeDir)) throw new CliUsageError('Stop `shipbox daemon run` first.');
    const saved = backUpDaemon(homeDir, 'before-restore');
    restoreDaemon(homeDir, backup.dir);
    return path.basename(saved);
  } finally {
    if (running) await service.start();
  }
}
