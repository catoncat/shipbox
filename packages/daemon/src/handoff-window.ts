import type { DaemonStoreApi } from './types';

/**
 * A handoff window is where a person and an agent continue an order together. Shipbox needs four things from the
 * program that shows it: open one, type into it, tell whether it is still there, and bring it to the front.
 * Field names follow the stored columns. `blockId` is the place that takes messages, `windowId` the frame around it.
 */
export interface HandoffWindow {
  readonly sessionId: string | null;
  readonly windowId: string | null;
  readonly blockId: string | null;
}

export interface HandoffTarget extends HandoffWindow {
  readonly sessionId: string;
  readonly blockId: string;
  readonly sessionLabel: string;
  readonly label: string;
}

/** `closed` needs proof. A failed or partial check is `unknown`, because `closed` lets a worker take the order back. */
export type HandoffState = 'open' | 'closed' | 'unknown';
export interface HandoffReply { readonly ok: boolean; readonly error?: string }

/** The operations for one action, bound to a directory and an app. */
export interface HandoffConnection {
  /** Run the command in a new window. Throw when it did not open. */
  readonly open: (label: string, command: readonly string[], focus?: boolean) => Promise<HandoffWindow>;
  /** Find a place by its stored reference. `complete` is false when the lookup may have missed it. */
  readonly find: (ref: string, sessionId?: string | null) => Promise<{ readonly target?: HandoffTarget; readonly complete: boolean }>;
  /** Type one line and submit it. */
  readonly send: (target: HandoffTarget, line: string) => Promise<HandoffReply>;
  readonly focus: (target: HandoffTarget) => Promise<HandoffReply>;
  /** End what runs there when a person hands the order back. Without it, they close the window themselves. */
  readonly close?: (target: HandoffTarget) => Promise<HandoffReply>;
  /** Places that could take a related report. Without it, reports never join an open window. */
  readonly list?: () => Promise<HandoffTarget[]>;
  /** The text on screen. Without it, a self-heal session counts as busy until its reuse window ends. */
  readonly read?: (target: HandoffTarget) => Promise<string>;
}

export type HandoffProbe = (sessionRef: string | null, ownerRef: string | null) => Promise<HandoffState | undefined>;

export interface HandoffHost {
  /** The program's name in messages, such as "Rex". */
  readonly name: string;
  readonly connect: (cwd?: string, appId?: string) => HandoffConnection;
  /** One read-only check shared by a pass over many orders. `undefined` means another program made the reference. */
  readonly probe: () => HandoffProbe;
}

const windowRefPrefix = 'rex-window:';
/** Rex made the first two forms. Every other host gives its places IDs that start with `handoff:<host>:`. */
const refPrefixes = ['block:', windowRefPrefix, 'handoff:'];

export const isHandoffRef = (ref: string | null | undefined): ref is string => refPrefixes.some(prefix => ref?.startsWith(prefix));
export const handoffWindowRef = (windowId: string | null) => !windowId || isHandoffRef(windowId) ? windowId : windowRefPrefix + windowId;
export const windowIdFromRef = (ref: string | null | undefined) =>
  ref?.startsWith(windowRefPrefix) ? ref.slice(windowRefPrefix.length) : null;
/** A window reference proves that an owner is alive, but nothing can be typed into it. */
export const takesMessages = (ref: string | null | undefined): ref is string => isHandoffRef(ref) && !windowIdFromRef(ref);

export function latestHandoffOwnerRef(store: DaemonStoreApi, workOrderId: string): string | null {
  const run = store.runs.list(workOrderId).sort((a, b) => b.epoch - a.epoch)[0];
  return run?.ownerKind === 'rex' ? run.ownerRef : null;
}
