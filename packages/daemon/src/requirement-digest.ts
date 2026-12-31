import { projectResearch, suggestResearch } from './project-research';
import { REQUIREMENT_PRIORITIES, type FeedbackSummaryItem, type GlobalShipboxConfig, type RequirementsDigestResponse } from '@shipbox/core';
import type { AcpTriageSessionPool } from './acp-triage-pool';
import type { CliRunnerSpawnFn } from './agent-runner';
import { loadDaemonHooks } from './hooks';
import { promptTriage } from './triage-model';
import { errMsg } from './env';
import { AgentResponseFailureError, detectAcpSoftFailure, sumCostCny } from './execution';
import {
  fetchThreadImageBlocks, formatFeedbackAttachmentsLines, formatFeedbackConversationLines,
} from './feedback-media';
import { cleanOneLine, extractJsonObject, type FeedbackDetail } from './triage-prompt';
import { FeedbackChangedError, type InboxAdminClient } from './inbox-client';
import { resolvePrimaryThreadId, sameExecution } from './work-order-state';
import { updateWorkOrderMetadata } from './work-order-transitions';
import { MAX_BRIEF_CHARS, writeRequirementBrief } from './requirement-brief';
import { extractResearchBriefRef } from './requirement-research';
import type { DaemonLogger, DaemonStoreApi, ResolvedDaemonPolicy, WorkOrderRecord } from './types';
import { languageRule } from './worker-protocol';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
/** Fits a whole stored research draft: its recommendations come last. */
const MAX_ANALYSIS_CHARS = 12_000;
const PLACEHOLDER_RE = /^(?:<.+>|none|null|n\/a|无|tbd|todo)$/i;
const PRIORITY_LABEL = { high: '高(high)', medium: '中(medium)', low: '低(low)' };

export type RequirementDigestOutput = ReturnType<typeof parseDigest>;

export interface RunRequirementDigestOptions {
  readonly homeDir: string;
  readonly policy: ResolvedDaemonPolicy;
  readonly loadGlobalConfig: () => GlobalShipboxConfig;
  readonly cliSpawnImpl?: CliRunnerSpawnFn;
  readonly workOrder: WorkOrderRecord;
  readonly threadId: string;
  readonly feedback?: FeedbackDetail | null;
  readonly store: DaemonStoreApi;
  readonly inbox?: InboxAdminClient | null;
  readonly triagePool?: AcpTriageSessionPool | null;
  readonly cwd: string;
  readonly logger: DaemonLogger;
  readonly nowIso?: string;
}

export interface RunRequirementDigestResult {
  readonly ok: boolean;
  readonly workOrder: WorkOrderRecord;
  readonly digest: RequirementDigestOutput | null;
  readonly costCny: number | null;
  readonly error?: string;
}

export interface RequirementsBriefInput {
  readonly appId: string | null;
  readonly repoRoot: string;
  readonly focusWorkOrder?: WorkOrderRecord | null;
  readonly focusFeedback?: FeedbackDetail | null;
  readonly localRequirements: readonly WorkOrderRecord[];
  readonly digest: RequirementsDigestResponse | null;
}

const DIGEST_INSTRUCTIONS = `整理需求，NEVER invoke tools。只读反馈和附件，不写代码、不派单、不追问。仅返回 JSON。
{"topic":"最多30字的分类，不明填null","priority":"high|medium|low","aiSummary":"300字内概括诉求、各人补充（署名）、附件线索与已有方案","decisions":["负责人要决定的一件事"],"relatedIds":[]}
aiSummary 和 decisions 直接显示给负责人，用来做决定。decisions 只写必须由负责人决定的事：让某些人看到或操作现在看不到的数据，改变真实收付款或工资、提成、绩效的算法，对真实数据做不可撤销的操作。每条150字内：写清问题、推荐哪个做法和理由、另一种做法的影响。阈值、口径、展示方式、提醒范围这类没说清的地方不要问，在 aiSummary 末尾用一句「默认做法：」写明会怎么做。没有要决定的事填 []，不要把决策点写进 aiSummary。用产品里的说法，不写文件名、字段名、提交号、工单编号和查证过程。
阻碍工作或多人共识为 high，一般改进 medium，初步想法 low。最多关联下文其他工单的10个 ID。`;

function related(digest: RequirementsDigestResponse | null | undefined, selfId?: string) {
  const others = (rows: readonly FeedbackSummaryItem[] = []) => rows.filter(r => r.id !== selfId);
  return {
    requirements: others(digest?.requirements).slice(0, 60),
    inFlight: others(digest?.inFlight).slice(0, 60),
    history: others(digest?.recentHistory).slice(0, 40),
  };
}

function contextLine(r: FeedbackSummaryItem): string {
  const note = cleanOneLine(r.resolutionNotePreview || r.aiSummary, 140);
  return [
    `- ${r.id} [${r.kind ?? 'feedback'}/${r.status}] ${cleanOneLine(r.title, 120)}`,
    r.topic, r.priority, cleanOneLine(r.route, 80), note, cleanOneLine(r.resolvedCommit, 20),
  ].filter(Boolean).join(' | ');
}

function digestContext(rows: ReturnType<typeof related>) {
  return [
    '其他需求', ...rows.requirements.map(contextLine),
    '在途反馈', ...rows.inFlight.map(contextLine),
    '近期结单', ...rows.history.map(contextLine),
  ];
}

function parseDigest(raw: string, rows: ReturnType<typeof related>, nowIso?: string) {
  const obj = extractJsonObject(raw);
  if (!obj) throw new Error('Requirement digest output did not contain a valid JSON object');
  const aiSummary = typeof obj.aiSummary === 'string'
    ? obj.aiSummary.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() : '';
  if (!aiSummary || PLACEHOLDER_RE.test(aiSummary)) throw new Error('Requirement digest output missing non-empty aiSummary');
  const decisions = (Array.isArray(obj.decisions) ? obj.decisions : [])
    .map(item => typeof item === 'string' ? item.replace(/\s+/g, ' ').replace(/^\s*\d+[.、)]\s*/, '').trim() : '')
    .filter(item => item && !PLACEHOLDER_RE.test(item));
  const topic = cleanOneLine(obj.topic, 30);
  const value = cleanOneLine(obj.priority, 12).toLowerCase();
  const priority = REQUIREMENT_PRIORITIES.find(p => p === value) ?? 'medium';
  const known = new Set(Object.values(rows).flat().map(row => row.id));
  const ids = new Set<string>();
  for (const raw of Array.isArray(obj.relatedIds) ? obj.relatedIds : []) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (known.has(id) && SAFE_ID_RE.test(id)) ids.add(id);
    if (ids.size === 10) break;
  }
  return {
    topic: topic && !PLACEHOLDER_RE.test(topic) ? topic : null, priority, aiSummary: writeRequirementBrief(aiSummary, decisions),
    relatedIds: [...ids], digestUpdatedAt: nowIso ?? new Date().toISOString(),
  };
}

export async function runRequirementDigest(opts: RunRequirementDigestOptions): Promise<RunRequirementDigestResult> {
  const { workOrder, threadId, inbox, logger, store, triagePool, policy, homeDir, cliSpawnImpl } = opts;
  const { triage, dispatch, hooksModule } = policy;
  let model = triage.model;
  let costCny: number | null = null;
  let digest: RequirementDigestOutput | null = null;
  let error: string | undefined;
  try {
    if (triage.engine === 'heuristic') throw new Error('AI triage disabled');
    const [feedback, contextDigest] = await Promise.all([
      opts.feedback === undefined ? inbox?.getFeedback(threadId).catch(() => null) ?? null : opts.feedback,
      inbox?.getRequirementsDigest?.({ appId: workOrder.appId, limit: 80, historyLimit: 30 }).catch(() => null) ?? null,
    ]);
    const media = triage.includeScreenshot && inbox && feedback
      ? await fetchThreadImageBlocks(inbox, threadId, feedback, logger) : null;
    const rows = related(contextDigest, threadId);
    const research = { stage: 'digest' as const, homeDir, order: workOrder, feedback, hooksModule, logger };
    const evidence = await projectResearch(research);
    const text = [
      `[Target Requirement] ${threadId} | ${workOrder.appId} | ${cleanOneLine(feedback?.title || workOrder.title, 160)}`,
      [feedback?.route, feedback?.author, feedback?.contributors?.join(', '), feedback?.topic, feedback?.priority].filter(Boolean).join(' | '),
      cleanOneLine(feedback?.aiSummary, MAX_BRIEF_CHARS),
      workOrder.workerSummary && `已有分析：${cleanOneLine(workOrder.workerSummary, MAX_ANALYSIS_CHARS)}`,
      ...formatFeedbackConversationLines(feedback, '对话'),
      ...media?.manifestLines ?? formatFeedbackAttachmentsLines(feedback),
      ...digestContext(rows),
      evidence,
    ].filter(Boolean).join('\n');
    const res = await promptTriage({
      policy, homeDir, logger, pool: triagePool, pricing: opts.loadGlobalConfig(), cliSpawnImpl,
      resolveExecution: async ctx => (await loadDaemonHooks(hooksModule, opts.cwd))?.resolveExecution?.(ctx),
      prompt: {
        appId: workOrder.appId, cwd: opts.cwd, model, systemPromptAppend: `${DIGEST_INSTRUCTIONS}\n${languageRule(dispatch.language)}`,
        maxSessionTurns: triage.maxSessionTurns, blocks: [{ type: 'text', text }, ...media?.imageBlocks ?? []],
      },
    });
    model = res.effectiveModel || model;
    costCny = res.costCny;
    const softFailure = detectAcpSoftFailure(res.text);
    if (softFailure) throw new Error(softFailure);
    digest = parseDigest(res.text, rows, opts.nowIso);
    const question = evidence && extractJsonObject(res.text)?.researchQuestion;
    if (typeof question === 'string' && question) await suggestResearch(research, question);
    if (!sameExecution(workOrder, store.getWorkOrder(workOrder.id))) throw new Error('工单已变化，请重新整理');
    if (inbox) {
      const patched = await inbox.updateFeedbackStatus(threadId, {
        ...digest, expectedMessageId: feedback?.messages?.findLast(m => m.role !== 'system')?.id,
      }).catch(err => {
        if (err instanceof FeedbackChangedError) throw err;
        return false;
      });
      if (!patched) logger?.warn('Cloud rejected requirement digest, keeping local summary', { threadId });
    }
  } catch (err) {
    digest = null;
    if (err instanceof AgentResponseFailureError) costCny = err.costCny;
    error = errMsg(err);
    logger?.warn('Requirement digest failed', { threadId, error });
  }

  // A paid but unusable response still costs money. Curation never changes the execution or its activity time.
  const latest = store.getWorkOrder(workOrder.id);
  if (!latest) return { ok: false, workOrder, digest: null, costCny, error: 'Requirement no longer exists' };
  if (!sameExecution(workOrder, latest)) digest = null;
  const saved = digest || costCny !== null ? updateWorkOrderMetadata(store, latest.id, {
    ...(digest ? { triageSummary: digest.aiSummary, triageModel: model } : {}),
    triageCostCny: sumCostCny(latest.triageCostCny, costCny), updatedAt: latest.updatedAt,
  }, latest.executionEpoch) : latest;
  return { ok: !!digest, workOrder: saved, digest, costCny, error };
}

type PoolEntry = Pick<FeedbackSummaryItem, 'id' | 'appId' | 'title' | 'updatedAt'> &
  Partial<FeedbackSummaryItem> & { workOrderId?: string; researchPath?: string | null };

function summary(item: PoolEntry) {
  const current = item.digestUpdatedAt && Date.parse(item.digestUpdatedAt) >= Date.parse(item.updatedAt);
  const people = item.contributors?.join('、') || item.author;
  return [
    `### ${item.id} ${item.workOrderId ?? ''} — ${cleanOneLine(item.title, 120)}`,
    [item.appId, item.priority && PRIORITY_LABEL[item.priority], item.topic, current ? '已整理' : '待整理', people].filter(Boolean).join(' | '),
    item.messageCount != null && `${item.messageCount}条消息，${item.evidenceCount ?? 0}个附件`,
    item.relatedIds?.length && '关联 ' + item.relatedIds.join(', '),
    item.researchPath && `已有预研稿（可直接读取）：${item.researchPath}`,
    item.aiSummary,
  ].filter(Boolean).join('\n');
}

function entry(id: string, wo: WorkOrderRecord, detail?: Partial<FeedbackSummaryItem> | null): PoolEntry {
  const research = extractResearchBriefRef(wo.workerSummary);
  return {
    id, appId: wo.appId, title: wo.title, updatedAt: wo.updatedAt,
    ...detail, workOrderId: wo.id, aiSummary: detail?.aiSummary ?? wo.triageSummary,
    researchPath: research?.path ?? null,
  };
}

export function buildRequirementsBriefMarkdown(input: RequirementsBriefInput): { markdown: string; count: number } {
  const { focusWorkOrder: focus, focusFeedback: fb, digest } = input;
  const id = focus ? resolvePrimaryThreadId(focus) ?? focus.id : undefined;
  const context = related(digest, id);
  const lines = [`# Shipbox 需求梳理 · ${input.appId || 'all'}`, `- repoRoot: ${input.repoRoot}`, `- generatedAt: ${new Date().toISOString()}`];
  let count = 1;
  if (focus && id) {
    const item = entry(id, focus, fb ?? digest?.requirements.find(r => r.id === id));
    const research = extractResearchBriefRef(focus.workerSummary);
    lines.push('', summary(item), `- status: ${focus.status}`);
    if (research) {
      lines.push(
        '',
        '## 已有只读需求预研草稿',
        ...(research.path ? [`- 完整草稿文件：\`${research.path}\`（请先直接核对，避免重复扫描）`] : []),
        '',
        research.excerpt,
      );
    }
    lines.push('', '## 完整多方补充记录');
    for (const msg of fb?.messages ?? []) {
      lines.push('', `### [${msg.role}] ${cleanOneLine(msg.author, 60)} (${msg.createdAt})`, msg.body.trim());
      for (const { asset, note } of msg.evidences ?? []) {
        if (asset) lines.push(`- ${asset.originalName} (id=${asset.id}) ${cleanOneLine(note, 120)}`);
      }
    }
    if (!fb?.messages?.length) lines.push(fb?.message || '请用 feedback_get 拉取最新对话与附件。');
    lines.push(...formatFeedbackAttachmentsLines(fb), '', '## 其他活跃需求', ...context.requirements.slice(0, 30).map(contextLine));
  } else {
    const pool = new Map<string, PoolEntry>(digest?.requirements.map(r => [r.id, r]));
    for (const wo of input.localRequirements) {
      const key = resolvePrimaryThreadId(wo) ?? wo.id;
      pool.set(key, entry(key, wo, pool.get(key)));
    }
    const rank = (r: PoolEntry) => r.priority ? REQUIREMENT_PRIORITIES.indexOf(r.priority) : REQUIREMENT_PRIORITIES.length;
    const sorted = [...pool.values()].sort((a, b) =>
      rank(a) - rank(b) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id));
    count = sorted.length;
    lines.push('', `## 活跃需求（${count}）`, ...sorted.map(summary));
  }
  lines.push('', '## 在途反馈', ...context.inFlight.map(contextLine), '', '## 近期结单', ...context.history.map(contextLine), '');
  return { markdown: lines.join('\n'), count };
}
