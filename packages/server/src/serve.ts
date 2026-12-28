import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInboxApp, type InboxAppOptions } from './app';
import { backUpBeforeUpgrade } from './upgrade-backup';
import { version } from '../package.json';

export interface ServeInboxOptions extends InboxAppOptions {
  readonly host: string;
  readonly port: number;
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
export function serveInbox({ host, port, ...options }: ServeInboxOptions): RunningInbox {
  let handle: ((req: Request) => Response | Promise<Response>) | undefined;
  // Take the port first. A second inbox on the same data must fail before it touches the database.
  const server = Bun.serve({
    hostname: host, port, idleTimeout: 0,
    fetch: req => handle?.(req) ?? new Response('Starting', { status: 503 }),
  });
  try {
    const backup = backUpBeforeUpgrade(options.dataDir, version);
    const inbox = createInboxApp({ ...options, widgetBundlePath: options.widgetBundlePath ?? builtWidget() });
    handle = req => inbox.app.fetch(req, server);
    return { url: `http://${server.hostname}:${server.port}`, backup, close: () => { server.stop(true); inbox.close(); } };
  } catch (error) {
    server.stop(true);
    throw error;
  }
}
