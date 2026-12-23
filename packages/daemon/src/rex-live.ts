import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { defaultExecCmd, type ExecCmdFn, type ExecCmdResult } from './exec';
import { QuotaExhaustedError, resolveExecution, type ExecutionResolverFn } from './execution';
import { normalizeRunnerModel } from './policy';
import { buildRequirementsBriefMarkdown, type RequirementsBriefInput } from './requirement-digest';
import type { DaemonStoreApi, WorkOrderRecord } from './types';

export type { ExecCmdFn } from './exec';

export interface LiveRexTarget {
  readonly sessionId: string;
  readonly sessionLabel: string;
  readonly blockId: string;
  readonly windowId: string | null;
  readonly label: string;
}

export interface RexOptions {
  readonly homeDir?: string;
  readonly rexBin?: string | null;
  readonly execCmd?: ExecCmdFn;
  readonly agentBin?: string;
  readonly rexLabelBin?: string;
  readonly executionResolver?: ExecutionResolverFn | null;
}

export interface DiscoverLiveRexTargetsOptions extends RexOptions {
  readonly appId?: string;
  readonly repoRoot?: string | null;
}

export interface AppendToLiveRexBlockOptions extends RexOptions {
  readonly sessionId?: string | null;
  readonly blockId: string;
  readonly repoRoot: string;
  readonly prompt: string;
}

type AnalysisOptions = RexOptions & { readonly repoRoot: string; readonly appId?: string | null };

export interface OpenBacklogAnalysisOptions extends AnalysisOptions {
  readonly workOrders: readonly WorkOrderRecord[];
  readonly liveTargets: readonly LiveRexTarget[];
  readonly skillPrompt?: string;
}

export type OpenRequirementsAnalysisOptions = AnalysisOptions & Omit<RequirementsBriefInput, 'appId'>;
export type OpenBacklogAnalysisResult = Awaited<ReturnType<typeof openAnalysis>>;
export type OpenRequirementsAnalysisResult = OpenBacklogAnalysisResult;
export interface RexWindow {
  readonly sessionId: string | null;
  readonly windowId: string | null;
  readonly blockId: string | null;
}

const windowRefPrefix = 'rex-window:';
export const rexWindowRef = (id: string | null) => id ? windowRefPrefix + id : null;
export type HandoffState = 'open' | 'closed' | 'unknown';
export const isRexHandoffRef = (ref: string | null) => !!(ref?.startsWith('block:') || ref?.startsWith(windowRefPrefix));
const matchesRexId = (known: string, listed: string) => known.startsWith(listed) || listed.startsWith(known);

export type FocusRexSessionResult =
  | {
      readonly state: 'focused';
      readonly sessionId: string;
      readonly windowId: string | null;
      readonly blockId: string;
    }
  | { readonly state: 'open_unfocused' | 'closed' | 'unknown' };

export interface FocusRexSessionOptions extends RexOptions {
  readonly repoRoot?: string;
  readonly appId?: string | null;
}

export function latestRexOwnerRef(store: DaemonStoreApi, workOrderId: string): string | null {
  const run = store.runs.list(workOrderId).sort((a, b) => b.epoch - a.epoch)[0];
  return run?.ownerKind === 'rex' ? run.ownerRef : null;
}

export function buildAgyTrustedWorkspaceArgs(paths: readonly (string | null | undefined)[]): string[] {
  const unique = new Set<string>();
  for (const raw of paths) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    unique.add(resolved);
    try { unique.add(realpathSync(resolved)); } catch {}
  }
  return unique.size > 0 ? ['--settings', JSON.stringify({ trustedWorkspaces: [...unique] })] : [];
}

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

// A lookup owns a single session snapshot. An incomplete scan never proves a manual owner is gone.
export function rexClient(opts: RexOptions, cwd?: string, appId = '') {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const bin = opts.rexBin === undefined ? resolveRexBinary(homeDir) : opts.rexBin;
  if (!bin) throw new Error('rex binary not found (set SHIPBOX_REX_BIN or install Rex)');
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

  async function scan(target?: string, sid?: string | null, limited = false) {
    const list = sid ? [{ session_id: sid }] : await sessions();
    const targets: LiveRexTarget[] = [];
    let complete = list !== null;
    for (const session of list?.slice(0, limited ? 5 : undefined) ?? []) {
      const sessionId = session.session_id;
      const res = decode<Block[] | {blocks: Block[]}>(await run('block', 'ls', '-s', sessionId, '--short=false', '--json'));
      const blocks = Array.isArray(res) ? res : res?.blocks;
      if (!Array.isArray(blocks)) { complete = false; continue; }
      for (const block of blocks) {
        const blockId = block?.block_id ?? block?.id;
        if (!validId(blockId)) { complete = false; continue; }
        if (target && target !== blockId) continue;
        targets.push({
          sessionId, sessionLabel: session.label?.trim() || sessionId,
          blockId, windowId: block.window_id || null, label: block.label?.trim() || block.title?.trim() || blockId,
        });
        if (target || (limited && targets.length === 20)) return { targets, complete };
      }
    }
    return { targets, complete };
  }

  async function find(blockId: string, sid?: string | null) {
    const { targets, complete } = await scan(blockId, sid);
    return { target: targets.at(0), complete };
  }

  async function send(target: LiveRexTarget, prompt: string) {
    const args = ['-s', target.sessionId, '-b', target.blockId];
    const sent = await run('send', ...args, '--', prompt);
    return sent.exitCode === 0 ? run('send-key', ...args, 'enter') : sent;
  }

  async function append(blockId: string, prompt: string, sid?: string | null) {
    const { target } = await find(blockId, sid);
    return target && (await send(target, prompt)).exitCode === 0 ? target : null;
  }

  async function launcher(input: { order?: WorkOrderRecord; healModel?: string; model?: string } = {}) {
    if (opts.agentBin?.trim()) return opts.agentBin.trim();
    const { order, healModel, model } = input;
    const agyModel = normalizeRunnerModel('agy-acp', healModel ?? model ?? order?.workerModel);
    const resolved = opts.executionResolver && await resolveExecution({
      homeDir, model: agyModel,
      ...(healModel !== undefined ? { purpose: 'self_heal' } : { purpose: 'handoff', appId, workOrderId: order?.id }),
    }, opts.executionResolver);
    if (healModel !== undefined && resolved?.exhausted) {
      throw new QuotaExhaustedError(agyModel, resolved.fallbackFromModel, resolved.exhaustedReason);
    }
    return resolved?.launcherPath || resolved?.bin || process.env.SHIPBOX_REX_AGENT_BIN?.trim() || 'agy';
  }

  async function spawn(label: string, command: string[], focus?: boolean): Promise<RexWindow> {
    if (!cwd) throw new Error('Rex launch requires a working directory');
    const list = await sessions();
    const preferred = list?.[0]?.session_id;
    const fresh = list?.length === 0 && !process.env.REX_SESSION;
    const where = fresh ? ['session', 'new', appId, '--window', label] : ['window', 'new', ...sessionArgs(preferred)];
    const focusArgs = !fresh && focus !== undefined ? [`--focus=${focus}`] : [];
    const res = await run(...where, '--cwd', cwd, '--keep-open', ...focusArgs, '--json', '--', ...command);
    if (res.exitCode !== 0) throw new Error(`(${res.exitCode}) ${res.stderr.trim() || res.stdout.trim()}`);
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
  }

  const focus = (target: LiveRexTarget) => run('block', 'focus', target.blockId, '-s', target.sessionId);
  async function capture(target: LiveRexTarget) {
    const res = await run('capture', '-s', target.sessionId, '-b', target.blockId, '--trim', '--unwrap');
    return res.exitCode === 0 ? res.stdout : '';
  }
  return { find, scan, send, append, launcher, spawn, focus, capture };
}

export async function listAllLiveRexBlockIds(rexBin: string, execCmd: ExecCmdFn): Promise<Set<string> | null> {
  try {
    const { targets, complete } = await rexClient({ rexBin, execCmd }).scan();
    return complete ? new Set(targets.map(t => t.blockId)) : null;
  } catch { return null; }
}

// Probe once per pass with --autostart=false so checking an old owner never starts a fresh Rex server.
export function rexHandoffProbe(homeDir: string, execCmd: ExecCmdFn, rexBin?: string | null) {
  const read: ExecCmdFn = (bin, args, opts) => execCmd(bin, [...args, '--autostart=false'], opts);
  let blocks: Promise<Set<string> | null> | undefined;
  let windows: Promise<string[] | null> | undefined;
  return async (sessionRef: string | null, ownerRef: string | null): Promise<HandoffState | undefined> => {
    const windowRef = [ownerRef, sessionRef].find(ref => ref?.startsWith(windowRefPrefix));
    const windowId = windowRef?.slice(windowRefPrefix.length);
    const blockId = [sessionRef, ownerRef].find(ref => ref?.startsWith('block:'));
    if (!windowId && !blockId) return undefined;
    const rex = rexBin === undefined ? resolveRexBinary(homeDir) : rexBin;
    if (!rex) return 'unknown';
    const [blockIds, windowIds] = await Promise.all([
      blockId ? blocks ??= listAllLiveRexBlockIds(rex, read) : undefined,
      windowId ? windows ??= read(rex, ['window', 'ls', '--all', '--short=false', '--quiet']).then(result => {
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

export async function focusExistingRexSession(
  opts: FocusRexSessionOptions,
  sessionRef: string | null,
  ownerRef: string | null = null,
): Promise<FocusRexSessionResult> {
  if (!isRexHandoffRef(sessionRef) && !isRexHandoffRef(ownerRef)) return { state: 'closed' };
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const rexBin = opts.rexBin === undefined ? resolveRexBinary(homeDir) : opts.rexBin;
  if (!rexBin) return { state: 'unknown' };
  const rex = rexClient({ ...opts, rexBin }, opts.repoRoot, opts.appId?.trim() || '');
  const blockId = [sessionRef, ownerRef].find(ref => ref?.startsWith('block:'));
  if (blockId) {
    const { target, complete } = await rex.find(blockId);
    if (target) {
      await rex.focus(target).catch(() => {});
      return { state: 'focused', sessionId: target.sessionId, windowId: target.windowId, blockId: target.blockId };
    }
    if (!complete) return { state: 'unknown' };
  }
  const windowRef = [ownerRef, sessionRef].find(ref => ref?.startsWith(windowRefPrefix));
  const windowId = windowRef?.slice(windowRefPrefix.length);
  if (windowId) {
    const { targets, complete } = await rex.scan();
    const match = targets.find(t => t.windowId && matchesRexId(windowId, t.windowId));
    if (match) {
      await rex.focus(match).catch(() => {});
      return { state: 'focused', sessionId: match.sessionId, windowId: match.windowId, blockId: match.blockId };
    }
    if (!complete) return { state: 'unknown' };
  }
  const probeState = await rexHandoffProbe(homeDir, opts.execCmd ?? defaultExecCmd, rexBin)(sessionRef, ownerRef);
  return { state: probeState === 'open' ? 'open_unfocused' : probeState === 'closed' ? 'closed' : 'unknown' };
}

export async function discoverLiveRexTargets(opts: DiscoverLiveRexTargetsOptions = {}): Promise<LiveRexTarget[]> {
  try {
    const rex = rexClient(opts, opts.repoRoot ?? undefined, opts.appId);
    return (await rex.scan(undefined, undefined, true)).targets;
  } catch { return []; }
}

export async function appendToLiveRexBlock(opts: AppendToLiveRexBlockOptions) {
  const { blockId, sessionId = null } = opts;
  try {
    const rex = rexClient(opts, opts.repoRoot);
    const sent = await rex.append(blockId, opts.prompt, sessionId);
    return { blockId, sessionId: sent?.sessionId ?? sessionId, ok: !!sent };
  } catch { /* Keep the note pending if Rex is offline. */ }
  return { blockId, sessionId, ok: false };
}

async function openAnalysis(
  opts: AnalysisOptions, kind: 'requirements' | 'backlog', label: string,
  markdown: string, count: number, prompt: string,
) {
  const rex = rexClient(opts, opts.repoRoot, opts.appId?.trim() || 'shipbox');
  const dir = path.join(opts.homeDir ?? resolveHomeDir(), '.local/state/shipbox');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const briefPath = path.join(dir, `${kind}-brief-${Date.now()}-${crypto.randomUUID()}.md`);
  writeFileSync(briefPath, markdown, { mode: 0o600, flag: 'wx' });
  const ids = await rex.spawn(label, [await rex.launcher(), '-i', `请先阅读简报 ${briefPath}\n${prompt}`], true);
  return { briefPath, count, ...ids };
}

export async function openBacklogAnalysisInRex(opts: OpenBacklogAnalysisOptions) {
  const { workOrders, liveTargets } = opts;
  const fields = ['id', 'appId', 'title', 'status', 'track', 'triageRoute', 'threadIds', 'triageReason',
    'triageSummary', 'acpSessionId', 'sessionRef', 'worktreePath', 'injectedSkills'] satisfies (keyof WorkOrderRecord)[];
  const orders = workOrders.map(wo => Object.fromEntries(fields.map(k => [k, wo[k]])));
  const markdown = '# Shipbox Backlog Briefing\n\n' + JSON.stringify({ orders, liveTargets }, null, 2);
  const skills = opts.skillPrompt ?? '';
  return openAnalysis(opts, 'backlog', `堆积分析 · ${opts.appId || 'shipbox'}`, markdown, orders.length,
    `${skills}\n按根因合并未关闭工单，给出执行顺序和可并行批次。指出能复用的活跃 sessionId 和 blockId，避免重复派工。必要时用 feedback_get 查看完整反馈。`);
}

export async function openRequirementsAnalysisInRex(opts: OpenRequirementsAnalysisOptions) {
  const focus = opts.focusWorkOrder;
  const appId = opts.appId || focus?.appId || 'shipbox';
  const { markdown, count } = buildRequirementsBriefMarkdown({ ...opts, appId: opts.appId ?? focus?.appId ?? null });
  const label = focus ? `需求跟进 · ${focus.title.replace(/\s+/g, ' ').trim().slice(0, 20) || focus.id}` : `需求梳理 · ${appId}`;
  const topic = focus
    ? `梳理 ${focus.primaryThreadId ?? focus.threadIds[0] ?? focus.id} 的诉求和分歧，给出可行方案与最小改动。`
    : '合并重复主题，结合价值、共识和成本推荐最值得推进的 1-2 项。';
  const prompt = [
    topic, '用 feedback_get 核对会话及附件，对照在途与历史工单。不要在未与我确认方案前擅自改代码或上线。',
    '确认后用 feedback_update 回写结论。若后续实际部署成功，用 feedback_reply(status="resolved", resolvedCommit="...", releaseNoteId="...", body="...") 向提报人说明。',
  ].join('\n');
  return openAnalysis({ ...opts, appId }, 'requirements', label, markdown, count, prompt);
}
