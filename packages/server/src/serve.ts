import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInboxApp, type InboxAppOptions } from './app';
import { backUpBeforeUpgrade, InboxBackups } from './backup';
import { version } from '../package.json';

const CARE_INTERVAL_MS = 10 * 60_000;

export interface ServeInboxOptions extends Omit<InboxAppOptions, 'backups' | 'restore'> {
  readonly host: string;
  readonly port: number;
  /** Where daily backups go. Another disk also protects against losing this one. */
  readonly backupDir?: string;
}

export interface RunningInbox {
  readonly url: string;
  /** Where the database was copied, when this version opened it for the first time. */
  readonly backup: string | null;
  readonly close: () => void;
}

const builtWidget = (): string => {
  const dist = path.resolve(import.meta.dir, '../../widget/dist');
  const single = path.join(dist, 'widget.js');
  return existsSync(single) ? single : path.join(dist, 'widget.iife.js');
};

/** Runs an inbox in this process. Throws when the port is taken. */
export function serveInbox({ host, port, backupDir, ...options }: ServeInboxOptions): RunningInbox {
  let handle: ((req: Request) => Response | Promise<Response>) | undefined;
  // Take the port first. A second inbox on the same data must fail before it touches the database.
  const server = Bun.serve({
    hostname: host, port, idleTimeout: 0,
    fetch: req => handle?.(req) ?? new Response('Starting', { status: 503 }),
  });
  try {
    const backups = new InboxBackups(options.dataDir, backupDir);
    const backup = backUpBeforeUpgrade(options.dataDir, version, backups);
    const open = () => {
      const opened = createInboxApp({ ...options, widgetBundlePath: options.widgetBundlePath ?? builtWidget(), backups, restore });
      handle = req => opened.app.fetch(req, server);
      return opened;
    };
    const restore = (name: string) => {
      backups.assertExists(name);
      inbox.close();
      try { return backups.restore(name); } finally { inbox = open(); }
    };
    let inbox = open();
    const care = setInterval(() => {
      try { inbox.store.deleteExpired(); } catch (error) { console.error('[shipbox-inbox] could not delete expired feedback:', error); }
      backups.createIfDue(version);
    }, CARE_INTERVAL_MS);
    return {
      url: `http://${server.hostname}:${server.port}`, backup,
      close: () => { clearInterval(care); server.stop(true); inbox.close(); },
    };
  } catch (error) {
    server.stop(true);
    throw error;
  }
}
