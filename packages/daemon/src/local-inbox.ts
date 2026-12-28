import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { InboxConfig } from '@shipbox/core';
import { serveInbox, type RunningInbox } from '@shipbox/server';
import { errMsg } from './env';
import { resolveLaunchAgentPaths } from './launchd';
import type { DaemonLogger } from './types';

const HOST = '127.0.0.1';
const PORTS = [4190, 4191, 4192, 4193, 4194, 4196, 4197, 4198, 4199];
const RETRY_MS = 5_000;

const open = (homeDir: string, port: number, adminToken: string): RunningInbox =>
  serveInbox({ host: HOST, port, adminToken, dataDir: path.join(resolveLaunchAgentPaths(homeDir).stateDir, 'inbox') });

/** Settings for an inbox on this computer. Starts it once, so a problem shows up before anything is saved. */
export function createLocalInbox(homeDir: string, ports: readonly number[] = PORTS): InboxConfig {
  const adminToken = randomBytes(32).toString('hex');
  for (const port of ports) {
    try {
      open(homeDir, port, adminToken).close();
      return { url: `http://${HOST}:${port}`, adminToken, local: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error(`Ports ${ports[0]} to ${ports.at(-1)} are in use`);
}

/** Runs the inbox beside the daemon. Pages contain its address, so it waits for its port instead of taking another. */
export function hostLocalInbox(homeDir: string, inbox: InboxConfig, logger?: DaemonLogger): { readonly close: () => void } {
  let running: RunningInbox | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = () => {
    try {
      running = open(homeDir, Number(new URL(inbox.url).port), inbox.adminToken);
      logger?.info('Inbox listening', { url: running.url, ...(running.backup ? { backup: running.backup } : {}) });
    } catch (error) {
      logger?.error('Could not start the inbox; trying again', { url: inbox.url, error: errMsg(error) });
      timer = setTimeout(start, RETRY_MS);
    }
  };
  start();
  return { close: () => { clearTimeout(timer); running?.close(); } };
}
