import { accessSync, constants, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RequirementsDigestResponse } from '@shipbox/core';
import { resolveHomeDir } from './env';
import { defaultExecCmd, type ExecCmdFn, type ExecCmdResult } from './exec';
import { resolveExecution, type ExecutionResolverFn } from './execution';
import type { FeedbackDetail } from './plugin-acp-triage';
import { buildRequirementsBriefMarkdown } from './requirement-digest';
import { buildSkillInjectionPrompt, discoverInstalledSkills, resolveSkillsForRoute } from './skills';
import type { WorkOrderRecord } from './types';

export { defaultExecCmd, type ExecCmdFn, type ExecCmdResult };

export interface LiveRexTarget {
  readonly sessionId: string;
  readonly sessionLabel: string;
  readonly blockId: string;
  readonly windowId: string | null;
  readonly label: string;
}

export interface DiscoverLiveRexTargetsOptions {
  readonly homeDir?: string;
  readonly rexBin?: string | null;
  readonly execCmd?: ExecCmdFn;
  readonly appId?: string;
  readonly repoRoot?: string | null;
}

export interface AppendToLiveRexBlockOptions {
  readonly sessionId?: string | null;
  readonly blockId: string;
  readonly repoRoot: string;
  readonly prompt: string;
  readonly homeDir?: string;
  readonly rexBin?: string | null;
  readonly execCmd?: ExecCmdFn;
}

export interface AppendToLiveRexBlockResult {
  readonly ok: boolean;
  readonly blockId: string;
  readonly sessionId: string | null;
}

export interface OpenBacklogAnalysisOptions {
  readonly workOrders: readonly WorkOrderRecord[];
  readonly liveTargets: readonly LiveRexTarget[];
  readonly repoRoot: string;
  readonly appId?: string | null;
  readonly homeDir?: string;
  readonly rexBin?: string | null;
  readonly agentBin?: string;
  readonly rexLabelBin?: string;
  readonly execCmd?: ExecCmdFn;
  readonly skillPrompt?: string;
  readonly executionResolver?: ExecutionResolverFn | null;
}

export interface OpenBacklogAnalysisResult {
  readonly briefPath: string;
  readonly count: number;
  readonly sessionId: string | null;
  readonly windowId: string | null;
  readonly blockId: string | null;
}

export interface OpenRequirementsAnalysisOptions {
  readonly localRequirements: readonly WorkOrderRecord[];
  readonly digest: RequirementsDigestResponse | null;
  readonly focusWorkOrder?: WorkOrderRecord | null;
  readonly focusFeedback?: FeedbackDetail | null;
  readonly repoRoot: string;
  readonly appId?: string | null;
  readonly homeDir?: string;
  readonly rexBin?: string | null;
  readonly agentBin?: string;
  readonly rexLabelBin?: string;
  readonly execCmd?: ExecCmdFn;
  readonly executionResolver?: ExecutionResolverFn | null;
}

export type OpenRequirementsAnalysisResult = OpenBacklogAnalysisResult;

const DEFAULT_REX_AGENT_BIN = () => process.env.SHIPBOX_REX_AGENT_BIN?.trim() || 'agy';

const fallbackRexBinForHome = (homeDir: string): string =>
  path.join(homeDir, 'Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex');

const isExec = (p: string): boolean => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };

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
  const candidates = [process.env.SHIPBOX_REX_BIN?.trim(), path.join(homeDir, '.local/bin/rex'), Bun.which('rex') ?? undefined, fallbackRexBinForHome(homeDir)];
  return candidates.find((c): c is string => Boolean(c && isExec(c))) ?? null;
}

export async function listRexSessions(rexBin: string, appId: string, cwd: string, execCmd: ExecCmdFn): Promise<{
  sessions: Array<{ session_id: string; label?: string }> | null;
  preferredSid: string | null;
}> {
  const lsRes = await execCmd(rexBin, ['ls', '--json'], { cwd });
  let sessions: Array<{ session_id: string; label?: string }> | null = null;
  try {
    const parsed = lsRes.exitCode === 0 && lsRes.stdout.trim() ? (JSON.parse(lsRes.stdout) as { sessions?: unknown[] }) : null;
    if (parsed && Array.isArray(parsed.sessions)) {
      sessions = parsed.sessions.filter((s): s is { session_id: string; label?: string } => Boolean((s as { session_id?: string })?.session_id));
    }
  } catch {}
  const repoBase = cwd ? path.basename(cwd) : '';
  const preferredSid = sessions
    ? (sessions.find(s => s.label === appId || (repoBase && s.label === repoBase))?.session_id
      ?? sessions.find(s => s.session_id === process.env.REX_SESSION)?.session_id
      ?? sessions[0]?.session_id ?? null)
    : null;
  return { sessions, preferredSid };
}

export function extractRexIds(rawJson: string, fallbackSid: string | null): { sessionId: string | null; windowId: string | null; blockId: string | null } {
  try {
    const d = JSON.parse(rawJson) as Record<string, unknown>;
    const win = (typeof d.window === 'object' && d.window !== null ? d.window : d) as Record<string, unknown>;
    const sessionId = typeof d.session_id === 'string' ? d.session_id : fallbackSid;
    const windowId = (typeof d.window_id === 'string' ? d.window_id : (typeof win.window_id === 'string' ? win.window_id : null));
    const blkIds = Array.isArray(d.block_ids) ? d.block_ids : [];
    let blockId = ([d.block_id, blkIds[0], d.focused_block_id, win.focused_block_id].find(x => typeof x === 'string' && x) as string | undefined) ?? null;
    if (!blockId && Array.isArray(win.layers)) {
      for (const layer of win.layers as Array<{ blocks?: Array<{ block_id?: string }> }>) {
        const hit = layer?.blocks?.find(b => typeof b?.block_id === 'string')?.block_id;
        if (hit) { blockId = hit; break; }
      }
    }
    return { sessionId, windowId, blockId };
  } catch {
    return { sessionId: fallbackSid, windowId: null, blockId: null };
  }
}

function parseBlockList(rawJson: string): Array<Record<string, unknown>> | null {
  try {
    const p = JSON.parse(rawJson) as { blocks?: unknown[] } | unknown[];
    const list = Array.isArray(p) ? p : p?.blocks;
    if (!Array.isArray(list) || !list.every((item): item is Record<string, unknown> => {
      const block = item as Record<string, unknown> | null;
      const id = block?.block_id ?? block?.id;
      return typeof id === 'string' && id.trim().length > 0;
    })) return null;
    return list;
  } catch { return null; }
}

export function containsBlockId(rawJson: string, targetBlockId: string): boolean {
  return parseBlockList(rawJson)?.some(item => item.block_id === targetBlockId || item.id === targetBlockId) ?? false;
}

export async function listAllLiveRexBlockIds(rexBin: string, execCmd: ExecCmdFn): Promise<Set<string> | null> {
  try {
    const lsRes = await execCmd(rexBin, ['ls', '--json']);
    if (lsRes.exitCode !== 0 || !lsRes.stdout.trim()) return null;
    const parsed = JSON.parse(lsRes.stdout) as { sessions?: unknown[] };
    if (!Array.isArray(parsed.sessions)) return null;
    const ids = new Set<string>();
    for (const raw of parsed.sessions) {
      const sid = typeof (raw as { session_id?: unknown })?.session_id === 'string'
        ? (raw as { session_id: string }).session_id.trim()
        : '';
      if (!sid) return null;
      const blk = await execCmd(rexBin, ['block', 'ls', '-s', sid, '--short=false', '--json']);
      const blocks = blk.exitCode === 0 ? parseBlockList(blk.stdout) : null;
      if (!blocks) return null;
      for (const item of blocks) ids.add(String(item.block_id ?? item.id));
    }
    return ids;
  } catch {
    return null;
  }
}

export async function findLiveRexBlock(
  rexBin: string,
  targetBlockId: string,
  appId: string,
  cwd: string,
  execCmd: ExecCmdFn,
): Promise<
  | { readonly alive: true; readonly sessionId: string | null; readonly windowId: string | null; readonly blockId: string }
  | { readonly alive: false; readonly sessions: Array<{ session_id: string; label?: string }> | null; readonly preferredSid: string | null }
> {
  const { sessions, preferredSid } = await listRexSessions(rexBin, appId, cwd, execCmd);
  const matchBlock = (stdout: string) =>
    parseBlockList(stdout)?.find(item => item.block_id === targetBlockId || item.id === targetBlockId);
  if (sessions && sessions.length > 0) {
    const ordered = preferredSid
      ? [preferredSid, ...sessions.map(s => s.session_id).filter(id => id !== preferredSid)]
      : sessions.map(s => s.session_id);
    for (const sid of ordered) {
      const blk = await execCmd(rexBin, ['block', 'ls', '-s', sid, '--short=false', '--json'], { cwd });
      if (blk.exitCode !== 0) continue;
      const hit = matchBlock(blk.stdout);
      if (hit) {
        const windowId = typeof hit.window_id === 'string' && hit.window_id ? hit.window_id : null;
        return { alive: true, sessionId: sid, windowId, blockId: targetBlockId };
      }
    }
  } else {
    const blk = await execCmd(rexBin, ['block', 'ls', '--short=false', '--json'], { cwd });
    const hit = blk.exitCode === 0 ? matchBlock(blk.stdout) : undefined;
    if (hit) {
      const windowId = typeof hit.window_id === 'string' && hit.window_id ? hit.window_id : null;
      return { alive: true, sessionId: null, windowId, blockId: targetBlockId };
    }
  }
  return { alive: false, sessions, preferredSid };
}

export async function discoverLiveRexTargets(opts: DiscoverLiveRexTargetsOptions = {}): Promise<LiveRexTarget[]> {
  try {
    const homeDir = opts.homeDir ?? resolveHomeDir();
    const execCmd = opts.execCmd ?? defaultExecCmd;
    const rexBin = opts.rexBin !== undefined ? opts.rexBin : resolveRexBinary(homeDir);
    if (!rexBin) return [];
    const cwd = opts.repoRoot ?? undefined;
    const lsRes = await execCmd(rexBin, ['ls', '--json'], cwd ? { cwd } : undefined);
    if (lsRes.exitCode !== 0 || !lsRes.stdout.trim()) return [];
    const parsed = JSON.parse(lsRes.stdout) as { sessions?: unknown[] };
    const rawSessions = Array.isArray(parsed.sessions)
      ? parsed.sessions.filter((s): s is { session_id: string; label?: string } => Boolean((s as { session_id?: string })?.session_id))
      : [];
    if (rawSessions.length === 0) return [];

    const appId = opts.appId?.trim() || '';
    const repoBase = opts.repoRoot ? path.basename(opts.repoRoot) : '';
    const rank = (s: { session_id: string; label?: string }): number => {
      if (appId && s.label === appId) return 0;
      if (repoBase && s.label === repoBase) return 1;
      if (process.env.REX_SESSION && s.session_id === process.env.REX_SESSION) return 2;
      return 3;
    };
    const prioritized = [...rawSessions].sort((a, b) => rank(a) - rank(b)).slice(0, 5);

    const targets: LiveRexTarget[] = [];
    for (const sess of prioritized) {
      if (targets.length >= 20) break;
      const blkRes = await execCmd(rexBin, ['block', 'ls', '-s', sess.session_id, '--short=false', '--json'], cwd ? { cwd } : undefined);
      if (blkRes.exitCode !== 0 || !blkRes.stdout.trim()) continue;
      const sessionLabel = (sess.label?.trim() || sess.session_id);
      for (const blk of parseBlockList(blkRes.stdout) ?? []) {
        if (targets.length >= 20) break;
        const blockId = typeof blk.block_id === 'string' ? blk.block_id : (typeof blk.id === 'string' ? blk.id : '');
        if (!blockId) continue;
        const windowId = typeof blk.window_id === 'string' && blk.window_id ? blk.window_id : null;
        const label = (typeof blk.label === 'string' && blk.label.trim())
          || (typeof blk.title === 'string' && blk.title.trim())
          || blockId;
        targets.push({ sessionId: sess.session_id, sessionLabel, blockId, windowId, label });
      }
    }
    return targets;
  } catch {
    return [];
  }
}

export async function appendToLiveRexBlock(opts: AppendToLiveRexBlockOptions): Promise<AppendToLiveRexBlockResult> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const execCmd = opts.execCmd ?? defaultExecCmd;
  const rexBin = opts.rexBin !== undefined ? opts.rexBin : resolveRexBinary(homeDir);
  const initialSid = opts.sessionId?.trim() || null;
  if (!rexBin || !opts.blockId.trim()) return { ok: false, blockId: opts.blockId, sessionId: initialSid };

  try {
    let resolvedSid: string | null = initialSid;
    let isAlive = false;
    if (resolvedSid) {
      const blk = await execCmd(rexBin, ['block', 'ls', '-s', resolvedSid, '--short=false', '--json'], { cwd: opts.repoRoot });
      isAlive = blk.exitCode === 0 && containsBlockId(blk.stdout, opts.blockId);
    } else {
      const { sessions } = await listRexSessions(rexBin, '', opts.repoRoot, execCmd);
      if (sessions && sessions.length > 0) {
        for (const sess of sessions) {
          const blk = await execCmd(rexBin, ['block', 'ls', '-s', sess.session_id, '--short=false', '--json'], { cwd: opts.repoRoot });
          if (blk.exitCode === 0 && containsBlockId(blk.stdout, opts.blockId)) {
            isAlive = true;
            resolvedSid = sess.session_id;
            break;
          }
        }
      } else {
        const blk = await execCmd(rexBin, ['block', 'ls', '--short=false', '--json'], { cwd: opts.repoRoot });
        isAlive = blk.exitCode === 0 && containsBlockId(blk.stdout, opts.blockId);
      }
    }
    if (!isAlive) return { ok: false, blockId: opts.blockId, sessionId: resolvedSid };

    const sendArgs = [...(resolvedSid ? ['send', '-s', resolvedSid] : ['send']), '-b', opts.blockId, '--', opts.prompt];
    const sendRes = await execCmd(rexBin, sendArgs, { cwd: opts.repoRoot });
    if (sendRes.exitCode !== 0) return { ok: false, blockId: opts.blockId, sessionId: resolvedSid };

    const keyArgs = [...(resolvedSid ? ['send-key', '-s', resolvedSid] : ['send-key']), '-b', opts.blockId, 'enter'];
    const enterRes = await execCmd(rexBin, keyArgs, { cwd: opts.repoRoot });
    return { ok: enterRes.exitCode === 0, blockId: opts.blockId, sessionId: resolvedSid };
  } catch {
    return { ok: false, blockId: opts.blockId, sessionId: initialSid };
  }
}

function buildBacklogBriefMarkdown(opts: OpenBacklogAnalysisOptions): string {
  const lines: string[] = [
    '# Shipbox Backlog Briefing',
    '',
    `- generatedAt: ${new Date().toISOString()}`,
    `- appId: ${opts.appId || 'all'}`,
    `- repoRoot: ${opts.repoRoot}`,
    `- openWorkOrders: ${opts.workOrders.length}`,
    `- liveRexTargets: ${opts.liveTargets.length}`,
    '',
    '## Open WorkOrders',
    '',
  ];
  if (opts.workOrders.length === 0) {
    lines.push('(none)');
  } else {
    for (const wo of opts.workOrders) {
      lines.push(`### ${wo.id} — ${wo.title}`);
      lines.push(`- appId: ${wo.appId} | status: ${wo.status} | track: ${wo.track} | route: ${wo.triageRoute ?? 'none'}`);
      lines.push(`- threadIds: ${wo.threadIds.join(', ') || '(none)'}`);
      if (wo.triageReason) lines.push(`- triageReason: ${wo.triageReason}`);
      if (wo.triageSummary && wo.triageSummary !== wo.triageReason) lines.push(`- triageSummary: ${wo.triageSummary}`);
      if (wo.acpSessionId) lines.push(`- acpSessionId: ${wo.acpSessionId}`);
      if (wo.sessionRef) lines.push(`- sessionRef: ${wo.sessionRef}`);
      if (wo.worktreePath) lines.push(`- worktreePath: ${wo.worktreePath}`);
      if (wo.injectedSkills.length > 0) lines.push(`- injectedSkills: ${wo.injectedSkills.join(', ')}`);
      lines.push('');
    }
  }
  lines.push('## Live Rex Sessions & Blocks', '');
  if (opts.liveTargets.length === 0) {
    lines.push('(none)');
  } else {
    for (const t of opts.liveTargets) {
      lines.push(`- session=${t.sessionLabel} (${t.sessionId}) | blockId=${t.blockId} | windowId=${t.windowId ?? '-'} | label=${t.label}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

async function spawnLabeledRexAnalysisWindow(opts: {
  readonly homeDir: string;
  readonly repoRoot: string;
  readonly targetLabel: string;
  readonly tabLabel: string;
  readonly prompt: string;
  readonly errorPrefix: string;
  readonly rexBin?: string | null;
  readonly agentBin?: string;
  readonly rexLabelBin?: string;
  readonly execCmd?: ExecCmdFn;
  readonly executionResolver?: ExecutionResolverFn | null;
}): Promise<{ readonly sessionId: string | null; readonly windowId: string | null; readonly blockId: string | null }> {
  const execCmd = opts.execCmd ?? defaultExecCmd;
  const rexBin = opts.rexBin !== undefined ? opts.rexBin : resolveRexBinary(opts.homeDir);
  if (!rexBin) throw new Error('rex binary not found (set SHIPBOX_REX_BIN or install Rex)');
  let launcherBin = opts.agentBin?.trim() || '';
  if (!launcherBin && opts.executionResolver) {
    const resolved = await resolveExecution({ purpose: 'handoff', model: '', homeDir: opts.homeDir }, opts.executionResolver);
    launcherBin = resolved.launcherPath ?? resolved.bin ?? '';
  }
  if (!launcherBin) launcherBin = DEFAULT_REX_AGENT_BIN();
  const rexLabelBin = opts.rexLabelBin ?? path.join(opts.homeDir, '.local/bin/rex-label');
  const { sessions, preferredSid } = await listRexSessions(rexBin, opts.targetLabel, opts.repoRoot, execCmd);
  const spawnArgs = preferredSid
    ? ['window', 'new', '-s', preferredSid, '--cwd', opts.repoRoot, '--keep-open', '--focus=true', '--json', '--', launcherBin, '-i', opts.prompt]
    : (sessions !== null && sessions.length === 0 && !process.env.REX_SESSION
      ? ['session', 'new', opts.targetLabel, '--window', opts.tabLabel, '--cwd', opts.repoRoot, '--keep-open', '--json', '--', launcherBin, '-i', opts.prompt]
      : ['window', 'new', '--cwd', opts.repoRoot, '--keep-open', '--focus=true', '--json', '--', launcherBin, '-i', opts.prompt]);

  const spawnRes = await execCmd(rexBin, spawnArgs, { cwd: opts.repoRoot });
  if (spawnRes.exitCode !== 0) {
    throw new Error(`${opts.errorPrefix} (${spawnRes.exitCode}): ${spawnRes.stderr.trim() || spawnRes.stdout.trim()}`);
  }
  const { sessionId, windowId, blockId } = extractRexIds(spawnRes.stdout, preferredSid);
  try {
    await execCmd(
      rexLabelBin,
      [opts.tabLabel, ...(sessionId ? ['-s', sessionId] : []), ...(blockId ? ['-b', blockId] : []), ...(windowId ? ['-w', windowId] : []), '--cwd', opts.repoRoot, '--no-dir'],
      { cwd: opts.repoRoot },
    );
  } catch {}
  return { sessionId, windowId, blockId };
}

export async function openBacklogAnalysisInRex(opts: OpenBacklogAnalysisOptions): Promise<OpenBacklogAnalysisResult> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const stateDir = path.join(homeDir, '.local', 'state', 'shipbox');
  mkdirSync(stateDir, { recursive: true });
  const briefPath = path.join(stateDir, `backlog-brief-${Date.now()}.md`);
  writeFileSync(briefPath, buildBacklogBriefMarkdown(opts), 'utf8');

  const skillPrompt = opts.skillPrompt !== undefined
    ? opts.skillPrompt.trim()
    : buildSkillInjectionPrompt(
      resolveSkillsForRoute({ route: 'needs_human', catalog: discoverInstalledSkills(homeDir) }),
    );
  const targetLabel = opts.appId?.trim() || 'shipbox';
  const tabLabel = `堆积分析 · ${targetLabel}`;
  const corePrompt = [
    `[Shipbox 堆积任务聚类分析] app=${targetLabel} | openWorkOrders=${opts.workOrders.length} | liveRexTargets=${opts.liveTargets.length}`,
    `请先完整读取简报文件：${briefPath}`,
    '目标：',
    '1) 对全部未关闭工单按页面/模块/根因做聚类，合并成最少的可并行执行批次（Wave Plan）；',
    '2) 明确指出哪些工单可以直接追加到现有的活跃 Rex 对话（给出对应 sessionId、blockId 与 label），避免重复开窗口；',
    '3) 按全权限自动推进原则，给出简洁清晰的 Wave 执行计划，或直接开始按批次推进（必要时通过 MCP feedback_get 拉取完整截图与诊断）。',
  ].join('\n');
  const prompt = skillPrompt ? `${skillPrompt}\n\n${corePrompt}` : corePrompt;
  const ids = await spawnLabeledRexAnalysisWindow({
    homeDir, repoRoot: opts.repoRoot, targetLabel, tabLabel, prompt,
    errorPrefix: 'rex backlog analysis spawn failed',
    rexBin: opts.rexBin, agentBin: opts.agentBin, rexLabelBin: opts.rexLabelBin,
    execCmd: opts.execCmd, executionResolver: opts.executionResolver,
  });
  return { briefPath, count: opts.workOrders.length, ...ids };
}

export async function openRequirementsAnalysisInRex(opts: OpenRequirementsAnalysisOptions): Promise<OpenRequirementsAnalysisResult> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const stateDir = path.join(homeDir, '.local', 'state', 'shipbox');
  mkdirSync(stateDir, { recursive: true });
  const briefPath = path.join(stateDir, `requirements-brief-${Date.now()}.md`);
  const { markdown, count } = buildRequirementsBriefMarkdown({
    appId: opts.appId ?? opts.focusWorkOrder?.appId ?? null,
    repoRoot: opts.repoRoot,
    focusWorkOrder: opts.focusWorkOrder,
    focusFeedback: opts.focusFeedback,
    localRequirements: opts.localRequirements,
    digest: opts.digest,
  });
  writeFileSync(briefPath, markdown, 'utf8');

  const focus = opts.focusWorkOrder ?? null;
  const targetLabel = (opts.appId ?? focus?.appId)?.trim() || 'shipbox';
  const shortTitle = focus ? focus.title.replace(/\s+/g, ' ').trim().slice(0, 20) || focus.id : '';
  const tabLabel = focus ? `需求跟进 · ${shortTitle}` : `需求梳理 · ${targetLabel}`;
  const focusTid = focus ? (focus.primaryThreadId ?? focus.threadIds[0] ?? focus.id) : null;
  const prompt = focus
    ? [
      `[Shipbox 需求交互跟进] app=${targetLabel} | workOrder=${focus.id} | threadId=${focusTid} | title="${focus.title}"`,
      `请先完整读取需求简报文件：${briefPath}`,
      '协作模式（重要）：这是需求梳理与方案对齐会话，请先与我交互讨论，**不要在未与我确认方案前擅自改代码或直接上线**。',
      '请协助我完成：',
      `1) 结合简报（必要时调 MCP feedback_get(id="${focusTid}") 下载查看全部附件与最新多人补充）梳理核心诉求、分歧点与待拍板问题；`,
      '2) 对照仓库现有代码、在途工单（inFlight）与近期已落地/暂缓历史（recentHistory），指出重叠、冲突或可复用能力；',
      '3) 给出 1-3 个可行方案与最小增量切分建议，先向我提问/对齐；',
      `4) 讨论形成结论后，主动使用 MCP feedback_update(id="${focusTid}", ...) 回写整理结果（topic / priority / aiSummary / relatedIds，或在我拍板后调整 kind/status）。`,
      `5) 交付闭环（重要）：若本会话拍板后直接实施上线，或后续合入主干交付了该需求，务必在发版后调 MCP feedback_reply(id="${focusTid}", status="resolved", body="<用户白话上线说明>", resolvedCommit="<sha>", releaseNoteId="<id>") 回复提报人并结单，勿只停在 in_progress 造成需求池残留。`,
    ].join('\n')
    : [
      `[Shipbox 需求池交互梳理] app=${targetLabel} | activeRequirements=${count}`,
      `请先完整读取需求池简报文件：${briefPath}`,
      '协作模式（重要）：这是需求池梳理与排期会话，请与我交互讨论，**不要在未与我对齐前擅自改代码或批量上线**。',
      '请协助我完成：',
      '1) 识别需求池内可合并的主题，以及与在途工单（inFlight）、近期已落地/暂缓历史（recentHistory）的重叠或冲突；',
      '2) 标注待整理/待多人拍板的关键缺口，推荐**下一个最值得推进的 1-2 个议题**并说明理由（结合价值、多人共识与改动成本）；',
      '3) 必要时调 MCP feedback_get(id="...") 查看完整多人对话与附件；',
      '4) 与我确认结论后，通过 MCP feedback_update(id="...", topic/priority/aiSummary/relatedIds/kind/status) 回写云端需求池；',
      '5) 交付闭环：若其中某项需求在拍板后直接开发并合入主干上线，务必在发版后调 MCP feedback_reply(id="...", status="resolved", body="<用户白话上线说明>", resolvedCommit="<sha>", releaseNoteId="<id>") 回复提报人并结单。',
    ].join('\n');

  const ids = await spawnLabeledRexAnalysisWindow({
    homeDir, repoRoot: opts.repoRoot, targetLabel, tabLabel, prompt,
    errorPrefix: 'rex requirements analysis spawn failed',
    rexBin: opts.rexBin, agentBin: opts.agentBin, rexLabelBin: opts.rexLabelBin,
    execCmd: opts.execCmd, executionResolver: opts.executionResolver,
  });
  return { briefPath, count, ...ids };
}
