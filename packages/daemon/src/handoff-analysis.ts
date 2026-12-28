import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveHomeDir } from './env';
import { takeoverHost, type HandoffHostOptions } from './handoff-host';
import { terminalTakeover } from './handoff-terminal';
import type { HandoffTarget } from './handoff-window';
import { conversationCommand, type InteractiveAgentOptions } from './interactive-agent';
import type { RexInteractiveRunner } from './policy';
import { buildRequirementsBriefMarkdown, type RequirementsBriefInput } from './requirement-digest';
import type { WorkOrderRecord } from './types';

type AnalysisOptions = HandoffHostOptions & InteractiveAgentOptions & {
  readonly repoRoot: string; readonly appId?: string | null; readonly runner?: RexInteractiveRunner;
};

export interface OpenBacklogAnalysisOptions extends AnalysisOptions {
  readonly workOrders: readonly WorkOrderRecord[];
  readonly liveTargets: readonly HandoffTarget[];
  readonly skillPrompt?: string;
}

export type OpenRequirementsAnalysisOptions = AnalysisOptions & Omit<RequirementsBriefInput, 'appId'>;
export type OpenBacklogAnalysisResult = Awaited<ReturnType<typeof openAnalysis>>;
export type OpenRequirementsAnalysisResult = OpenBacklogAnalysisResult;

async function openAnalysis(
  opts: AnalysisOptions, kind: 'requirements' | 'backlog', label: string,
  markdown: string, count: number, prompt: string,
) {
  const appId = opts.appId?.trim() || 'shipbox';
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const windows = takeoverHost(opts).connect(opts.repoRoot, appId);
  const dir = path.join(homeDir, '.local/state/shipbox');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const briefPath = path.join(dir, `${kind}-brief-${Date.now()}-${crypto.randomUUID()}.md`);
  writeFileSync(briefPath, markdown, { mode: 0o600, flag: 'wx' });
  const command = await conversationCommand(opts, opts.runner ?? 'agy-acp', appId, `请先阅读简报 ${briefPath}\n${prompt}`);
  const ids = await windows.open(label, command, true);
  return { briefPath, count, ...ids, terminal: terminalTakeover(homeDir, ids.blockId) };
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
