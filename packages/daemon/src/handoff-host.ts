import { resolveHomeDir } from './env';
import { isTerminalRef, terminalHost, terminalState } from './handoff-terminal';
import { isHandoffRef, type HandoffHost, type HandoffProbe, type HandoffState, type HandoffTarget } from './handoff-window';
import { resolveRexBinary, rexHost, type RexOptions } from './rex-live';

export interface HandoffHostOptions extends RexOptions {
  /** The program that shows handoff windows. Rex by default, when it is installed. `null` turns them off. */
  readonly handoffHost?: HandoffHost | null;
}

/** The program that Shipbox can open windows in by itself. */
export function resolveHandoffHost(opts: HandoffHostOptions): HandoffHost | null {
  if (opts.handoffHost !== undefined) return opts.handoffHost;
  const bin = opts.rexBin === undefined ? resolveRexBinary(opts.homeDir ?? resolveHomeDir()) : opts.rexBin;
  return bin ? rexHost(bin, opts) : null;
}

/** For an action that a person started. Without a program, they get a command to run in their own terminal. */
export const takeoverHost = (opts: HandoffHostOptions): HandoffHost =>
  resolveHandoffHost(opts) ?? terminalHost(opts.homeDir ?? resolveHomeDir());

/** The program that holds an existing window. It can differ from the one that opens the next window. */
export const hostOf = (ref: string | null | undefined, opts: HandoffHostOptions): HandoffHost | null =>
  isTerminalRef(ref) ? terminalHost(opts.homeDir ?? resolveHomeDir()) : resolveHandoffHost(opts);

/** `undefined` only when neither reference is a handoff window. Anything the host cannot vouch for is `unknown`. */
export function handoffProbe(host: HandoffHost | null, homeDir = resolveHomeDir()): HandoffProbe {
  const probe = host?.probe();
  return async (sessionRef, ownerRef) => isTerminalRef(sessionRef) ? terminalState(homeDir, sessionRef) : isHandoffRef(sessionRef) || isHandoffRef(ownerRef)
    ? await probe?.(sessionRef, ownerRef).catch(() => undefined) ?? 'unknown' : undefined;
}

export type FocusHandoffResult =
  | { readonly state: 'focused'; readonly target: HandoffTarget }
  | { readonly state: 'open_unfocused' | Exclude<HandoffState, 'open'> };

/** Bring the window that holds this order to the front. */
export async function focusHandoff(
  host: HandoffHost | null, refs: { readonly sessionRef: string | null; readonly ownerRef: string | null }, cwd?: string, appId?: string | null,
): Promise<FocusHandoffResult> {
  const { sessionRef, ownerRef } = refs;
  const known = [...new Set([sessionRef, ownerRef].filter(isHandoffRef))];
  if (!known.length) return { state: 'closed' };
  if (!host) return { state: 'unknown' };
  const connection = host.connect(cwd, appId?.trim() || '');
  for (const ref of known) {
    const { target, complete } = await connection.find(ref);
    if (target) {
      await connection.focus(target).catch(() => {});
      return { state: 'focused', target };
    }
    if (!complete) return { state: 'unknown' };
  }
  const state = await handoffProbe(host)(sessionRef, ownerRef) ?? 'unknown';
  return { state: state === 'open' ? 'open_unfocused' : state };
}

export async function discoverLiveRexTargets(
  opts: HandoffHostOptions & { readonly appId?: string; readonly repoRoot?: string | null } = {},
): Promise<HandoffTarget[]> {
  try { return await resolveHandoffHost(opts)?.connect(opts.repoRoot ?? undefined, opts.appId).list?.() ?? []; }
  catch { return []; }
}

/** Deliver a line to an open window. `null` keeps the message pending: the window is gone or its program is offline. */
export async function sendToHandoff(
  opts: HandoffHostOptions & { readonly ref: string; readonly repoRoot: string; readonly line: string },
): Promise<HandoffTarget | null> {
  try {
    const connection = hostOf(opts.ref, opts)?.connect(opts.repoRoot);
    const { target } = await connection?.find(opts.ref) ?? {};
    return target && connection && (await connection.send(target, opts.line)).ok ? target : null;
  } catch { return null; }
}
