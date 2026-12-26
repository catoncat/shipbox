import path from 'node:path';
import { resolveHomeDir } from './env';
import { defaultExecCmd, type ExecCmdFn, type ExecCmdResult } from './exec';
import {
  isHandoffRef, windowIdFromRef, type HandoffConnection, type HandoffHost, type HandoffProbe, type HandoffReply, type HandoffTarget,
} from './handoff-window';

export type { ExecCmdFn } from './exec';

export interface RexOptions {
  readonly homeDir?: string;
  /** `null` means that Rex is not available. */
  readonly rexBin?: string | null;
  readonly execCmd?: ExecCmdFn;
  readonly rexLabelBin?: string;
}

const matchesRexId = (known: string, listed: string) => known.startsWith(listed) || listed.startsWith(known);
const isBlockRef = (ref: string | null) => !!ref?.startsWith('block:');

export function resolveRexBinary(homeDir = resolveHomeDir()): string | null {
  const explicit = process.env.SHIPBOX_REX_BIN?.trim();
  const bundled = 'Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex';
  return (explicit ? Bun.which(explicit) : null)
    ?? Bun.which(path.join(homeDir, '.local/bin/rex')) ?? Bun.which('rex') ?? Bun.which(path.join(homeDir, bundled));
}

interface Session { session_id: string; label?: string }
interface Block { block_id?: string; id?: string; window_id?: string; label?: string; title?: string }
interface WindowInfo {
  session_id?: string;
  window_id?: string;
  block_id?: string;
  block_ids?: string[];
  focused_block_id?: string;
  layers?: { blocks?: Block[] }[];
  window?: WindowInfo;
}

const sessionArgs = (sid?: string | null) => sid ? ['-s', sid] : [];
const validId = (id: unknown): id is string => typeof id === 'string' && !!id.trim();

function decode<T>(result: ExecCmdResult): T | null {
  try { return result.exitCode === 0 ? JSON.parse(result.stdout) : null; }
  catch { return null; }
}

const reply = ({ exitCode, stderr }: ExecCmdResult): HandoffReply =>
  exitCode === 0 ? { ok: true } : { ok: false, error: stderr.trim() || String(exitCode) };

// A connection owns a single session snapshot. An incomplete scan never proves a manual owner is gone.
function connectRex(bin: string, opts: RexOptions, cwd?: string, appId = '') {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const exec = opts.execCmd ?? defaultExecCmd;
  const run = (...args: string[]) => exec(bin, args, cwd ? { cwd } : undefined);
  let snapshot: Session[] | null | undefined;

  async function sessions() {
    if (snapshot !== undefined) return snapshot;
    const list = decode<{sessions: Session[]}>(await run('ls', '--json'))?.sessions;
    if (!Array.isArray(list) || !list.every(s => validId(s?.session_id))) return snapshot = null;
    const base = cwd && path.basename(cwd);
    const rank = (s: Session) => appId && s.label === appId ? 0 : base && s.label === base ? 1
      : s.session_id === process.env.REX_SESSION ? 2 : 3;
    return snapshot = list.sort((a, b) => rank(a) - rank(b));
  }

  async function scan(wanted?: string, sid?: string | null, limited = false) {
    const list = sid ? [{ session_id: sid }] : await sessions();
    const targets: HandoffTarget[] = [];
    let complete = list !== null;
    for (const session of list?.slice(0, limited ? 5 : undefined) ?? []) {
      const sessionId = session.session_id;
      const res = decode<Block[] | {blocks: Block[]}>(await run('block', 'ls', '-s', sessionId, '--short=false', '--json'));
      const blocks = Array.isArray(res) ? res : res?.blocks;
      if (!Array.isArray(blocks)) { complete = false; continue; }
      for (const block of blocks) {
        const blockId = block?.block_id ?? block?.id;
        if (!validId(blockId)) { complete = false; continue; }
        if (wanted && wanted !== blockId) continue;
        targets.push({
          sessionId, sessionLabel: session.label?.trim() || sessionId,
          blockId, windowId: block.window_id || null, label: block.label?.trim() || block.title?.trim() || blockId,
        });
        if (wanted || (limited && targets.length === 20)) return { targets, complete };
      }
    }
    return { targets, complete };
  }

  const connection: HandoffConnection = {
    async open(label, command, focus) {
      if (!cwd) throw new Error('Rex launch requires a working directory');
      const list = await sessions();
      const preferred = list?.[0]?.session_id;
      const fresh = list?.length === 0 && !process.env.REX_SESSION;
      const where = fresh ? ['session', 'new', appId, '--window', label] : ['window', 'new', ...sessionArgs(preferred)];
      const focusArgs = !fresh && focus !== undefined ? [`--focus=${focus}`] : [];
      const res = await run(...where, '--cwd', cwd, '--keep-open', ...focusArgs, '--json', '--', ...command);
      if (res.exitCode !== 0) throw new Error(`Rex 未能打开窗口（${res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`}）。`);
      const info = decode<WindowInfo>(res);
      const win = info?.window ?? info;
      const sessionId = info?.session_id || preferred || null;
      const windowId = info?.window_id || win?.window_id || null;
      const blockId = info?.block_id || info?.block_ids?.[0] || info?.focused_block_id || win?.focused_block_id
        || win?.layers?.flatMap(l => l.blocks ?? []).find(b => b.block_id)?.block_id || null;
      const labelBin = opts.rexLabelBin ?? path.join(homeDir, '.local/bin/rex-label');
      await exec(labelBin, [
        label, ...sessionArgs(sessionId), ...(blockId ? ['-b', blockId] : []), ...(windowId ? ['-w', windowId] : []), '--cwd', cwd, '--no-dir',
      ], { cwd }).catch(() => {});
      return { sessionId, windowId, blockId };
    },
    async find(ref, sid) {
      const windowId = windowIdFromRef(ref);
      const { targets, complete } = await scan(windowId ? undefined : ref, sid);
      return { target: windowId ? targets.find(t => t.windowId && matchesRexId(windowId, t.windowId)) : targets.at(0), complete };
    },
    async send(target, line) {
      const args = ['-s', target.sessionId, '-b', target.blockId];
      const sent = await run('send', ...args, '--', line);
      return reply(sent.exitCode === 0 ? await run('send-key', ...args, 'enter') : sent);
    },
    focus: async target => reply(await run('block', 'focus', target.blockId, '-s', target.sessionId)),
    close: async target => reply(await run('block', 'close', target.blockId, '-s', target.sessionId)),
    list: async () => (await scan(undefined, undefined, true)).targets,
    async read(target) {
      const res = await run('capture', '-s', target.sessionId, '-b', target.blockId, '--trim', '--unwrap');
      return res.exitCode === 0 ? res.stdout : '';
    },
  };
  return { connection, scan };
}

// Probe once per pass with --autostart=false so checking an old owner never starts a fresh Rex server.
function rexProbe(bin: string, execCmd: ExecCmdFn): HandoffProbe {
  const read: ExecCmdFn = (cmd, args, opts) => execCmd(cmd, [...args, '--autostart=false'], opts);
  let blocks: Promise<Set<string> | null> | undefined;
  let windows: Promise<string[] | null> | undefined;
  const liveBlocks = () => connectRex(bin, { execCmd: read }).scan()
    .then(({ targets, complete }) => complete ? new Set(targets.map(t => t.blockId)) : null).catch(() => null);
  return async (sessionRef, ownerRef) => {
    const refs = [sessionRef, ownerRef].filter(isHandoffRef);
    if (!refs.length || !refs.every(ref => isBlockRef(ref) || windowIdFromRef(ref))) return undefined;
    const windowId = windowIdFromRef(ownerRef) ?? windowIdFromRef(sessionRef);
    const blockId = [sessionRef, ownerRef].find(isBlockRef);
    const [blockIds, windowIds] = await Promise.all([
      blockId ? blocks ??= liveBlocks() : undefined,
      windowId ? windows ??= read(bin, ['window', 'ls', '--all', '--short=false', '--quiet']).then(result => {
        if (result.exitCode !== 0) return null;
        const ids = result.stdout.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        return ids.every(id => /^[\w:-]+$/.test(id)) ? ids : null;
      }).catch(() => null) : undefined,
    ]);
    // Older Rex responses can use short IDs. An ambiguous prefix is not proof of absence.
    if ((blockId && [...(blockIds ?? [])].some(id => matchesRexId(blockId, id)))
      || (windowId && windowIds?.some(id => matchesRexId(windowId, id)))) return 'open';
    return (blockId && !blockIds) || (windowId && !windowIds) ? 'unknown' : 'closed';
  };
}

export const rexHost = (bin: string, opts: RexOptions = {}): HandoffHost => ({
  name: 'Rex',
  connect: (cwd, appId) => connectRex(bin, opts, cwd, appId).connection,
  probe: () => rexProbe(bin, opts.execCmd ?? defaultExecCmd),
});
