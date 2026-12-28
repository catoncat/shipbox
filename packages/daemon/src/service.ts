import { existsSync } from 'node:fs';
import {
  buildLaunchAgentPlist, getLaunchAgentStatus, installLaunchAgent, LAUNCH_AGENT_LABEL, plistHasAbandonProcessGroup,
  resolveLaunchAgentPaths, startLaunchAgent, stopLaunchAgent, uninstallLaunchAgent, writeLaunchAgentPlist,
} from './launchd';
import {
  buildSystemdUserUnit, getSystemdStatus, installSystemdUnit, startSystemdUnit, stopSystemdUnit, systemdKeepsWorkers,
  systemdUnitPath, SYSTEMD_USER_SERVICE_NAME, uninstallSystemdUnit, writeSystemdUnit,
} from './systemd';

export interface ServiceStatus { readonly loaded: boolean; readonly pid: number | null; readonly running: boolean }

/** The background service that keeps the daemon running for one user. */
export interface DaemonService {
  readonly name: string;
  readonly file: string;
  readonly installed: () => boolean;
  readonly define: (opts?: { readonly noRex?: boolean }) => string;
  /** Replace the definition without starting it. A running service keeps the old one until it stops. */
  readonly write: (definition: string) => Promise<void>;
  /** Write the definition, start it now and at every login. Resolves to a note for the person, if any. */
  readonly install: (definition: string) => Promise<string | null>;
  readonly uninstall: () => Promise<boolean>;
  /** Start the service, or restart it at once when it runs. */
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
  readonly status: () => Promise<ServiceStatus>;
}

const launchd = (homeDir?: string): DaemonService => {
  const file = resolveLaunchAgentPaths(homeDir).plistPath;
  return {
    name: LAUNCH_AGENT_LABEL, file, installed: () => existsSync(file),
    define: opts => buildLaunchAgentPlist({ homeDir, ...opts }),
    write: async definition => writeLaunchAgentPlist(definition, homeDir),
    install: async definition => { await installLaunchAgent({ homeDir, definition }); return null; },
    uninstall: async () => (await uninstallLaunchAgent({ homeDir })).removed,
    start: () => startLaunchAgent({ homeDir }), stop: () => stopLaunchAgent({ homeDir }), status: () => getLaunchAgentStatus({ homeDir }),
  };
};

const systemd = (homeDir?: string): DaemonService => {
  const file = systemdUnitPath(homeDir);
  return {
    name: SYSTEMD_USER_SERVICE_NAME, file, installed: () => existsSync(file),
    define: opts => buildSystemdUserUnit({ homeDir, ...opts }),
    write: definition => writeSystemdUnit(definition, { homeDir }), install: definition => installSystemdUnit(definition, { homeDir }),
    uninstall: () => uninstallSystemdUnit({ homeDir }),
    start: () => startSystemdUnit({ homeDir }), stop: () => stopSystemdUnit({ homeDir }), status: () => getSystemdStatus({ homeDir }),
  };
};

export const daemonService = process.platform === 'darwin' ? launchd : systemd;

/** True if workers survive when the service manager restarts the daemon. */
export const serviceKeepsWorkers = process.platform === 'darwin' ? plistHasAbandonProcessGroup : systemdKeepsWorkers;
