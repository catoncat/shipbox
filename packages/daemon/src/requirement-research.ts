import { projectResearch, suggestResearch } from './project-research';
import { noteText, type OperatorNote } from './operator-notes';
import { researchDigest } from './research-context';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { AcpRpcClient, type AcpContentBlock } from './acp-client';
import { runCliAgentPrompt } from './agent-runner';
import { errMsg, loadDaemonGlobalConfig, resolveHomeDir } from './env';
import {
  AgentResponseFailureError, detectAcpSoftFailure, QuotaExhaustedError, resolveExecution, sumCostCny,
  type ExecutionResolverFn,
} from './execution';
import { normalizeRunnerModel } from './policy';
import {
  fetchThreadImageBlocks, formatFeedbackAttachmentsLines, formatFeedbackConversationLines,
} from './feedback-media';
import type { InboxAdminClient } from './inbox-client';
import type { FeedbackDetail } from './triage-prompt';
import type { AgentRunnerKind, DaemonLogger, DaemonStoreApi, OwnerLanguage, WorkOrderRecord } from './types';
import { languageRule } from './worker-protocol';
import { updateWorkOrderMetadata } from './work-order-transitions';

const RESEARCH_TIMEOUT_MS = 8 * 60_000;
const RESEARCH_IDLE_MS = 3 * 60_000;
const MAX_SUMMARY_CHARS = 8_000;
const RESEARCH_PREFIX_RE = /^\[需求预研草稿(?:\s*·\s*([^\]]+))?\]\s*([\s\S]*)$/;

export function extractResearchBriefRef(workerSummary?: string | null): { readonly path: string | null; readonly excerpt: string } | null {
  if (!workerSummary) return null;
  const match = RESEARCH_PREFIX_RE.exec(workerSummary.trim());
  if (!match) return null;
  return { path: match[1]?.trim() || null, excerpt: (match[2] || '').trim() };
}

export function formatResearchBriefContext(workerSummary?: string | null, maxExcerptChars = 1200): string | null {
  const ref = extractResearchBriefRef(workerSummary);
  if (!ref) return null;
  const header = ref.path
    ? `PRIOR RESEARCH BRIEF (read ${ref.path} before re-scanning the codebase; verify current files before editing):`
    : 'PRIOR RESEARCH BRIEF (verify current files before editing):';
  const body = ref.excerpt.length > maxExcerptChars ? `${ref.excerpt.slice(0, maxExcerptChars)}\n…` : ref.excerpt;
  return `${header}\n${body}`;
}

export interface RunRequirementResearchOptions {
  readonly hooksModule?: string | null;
  readonly workOrder: WorkOrderRecord;
  readonly threadId: string;
  readonly feedback?: FeedbackDetail | null;
  readonly store: DaemonStoreApi;
  readonly inbox?: InboxAdminClient | null;
  readonly runner: AgentRunnerKind;
  readonly model: string;
  readonly cwd: string;
  readonly homeDir?: string;
  readonly agyBin?: string;
  readonly executionResolver?: ExecutionResolverFn | null;
  readonly runnerCommand?: string | null;
  readonly focusPrompt?: string | null;
  readonly language?: OwnerLanguage;
  readonly includeScreenshot?: boolean;
  readonly logger?: DaemonLogger;
  readonly nowIso?: string;
  readonly runPrompt?: (blocks: readonly AcpContentBlock[]) => Promise<{ text: string; costCny: number | null }>;
}

export interface RunRequirementResearchResult {
  readonly ok: boolean;
  readonly workOrder: WorkOrderRecord;
  readonly researchPath: string | null;
  readonly summary: string | null;
  readonly costCny: number | null;
  readonly error?: string;
}

const RESEARCH_INSTRUCTIONS = [
  '你是 Shipbox 需求预研协作者（STRICT READ-ONLY）。',
  '硬约束：严禁修改任何文件、严禁创建分支或提交、严禁写入数据库、严禁部署或给提报人发消息；仅做只读代码/数据结构/附件核实，15 轮内收敛。',
  '请输出结构化 Markdown，严格包含以下 4 节，标题和正文都用给负责人看的语言：',
  '## 现状与核实',
  '- 基于仓库真实文件、字段或附件核对事实，标明关键文件路径或字段；未验证项如实注明，不推测。',
  '## 可行方案对比',
  '- 给出 2 个可行方案（含改动面、风险、成本对比）并标注「推荐」；如属单店定制表/工具，明确评估放「个人迷你应用」还是「主站」。',
  '## 待与业务方确认的问题',
  '- 分开列出已证实事实、仍缺事实和应由谁提供。仅向提交人核实使用情况，权限和规则交负责人决定，每项单列推荐与风险。',
  '## 建议分期与最小落地范围',
  '- 给出最小可验收的一期范围（可直接作为后续派单边界）。',
].join('\n');

export function buildRequirementResearchPrompt(
  wo: WorkOrderRecord,
  feedback: FeedbackDetail | null,
  notes: readonly Pick<OperatorNote, 'body' | 'createdAt' | 'files'>[],
  focusPrompt?: string | null,
  language: OwnerLanguage = 'auto',
): string {
  const lines = [
    RESEARCH_INSTRUCTIONS,
    languageRule(language),
    '',
    `工单：${wo.id} | 应用：${wo.appId} | 状态：${wo.status} | 标题：${wo.title}`,
    wo.triageSummary ? `已有摘要：${wo.triageSummary}` : '',
    wo.triageReason ? `分诊线索：${wo.triageReason}` : '',
    focusPrompt?.trim() ? `本次预研重点：${focusPrompt.trim()}` : '',
  ].filter(Boolean);

  if (notes.length > 0) {
    lines.push('', '负责人补充说明：', ...notes.slice(-5).map(n => `- [${n.createdAt.slice(0, 16)}] ${noteText(n)}`));
  }

  if (feedback) {
    lines.push(
      '',
      `反馈线程：${feedback.id} | 路由：${feedback.route || '/'} | 提报人：${feedback.author || 'unknown'}`,
      ...formatFeedbackConversationLines(feedback, '对话记录'),
      ...formatFeedbackAttachmentsLines(feedback),
    );
  }
  return lines.join('\n');
}

function saveResearchArtifact(homeDir: string, workOrderId: string, content: string): string {
  const dir = path.join(homeDir, '.local', 'state', 'shipbox', 'research');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, `${workOrderId}.md`);
  writeFileSync(filePath, content.endsWith('\n') ? content : `${content}\n`, { mode: 0o600 });
  try { chmodSync(filePath, 0o600); } catch {}
  return filePath;
}

export async function runRequirementResearch(opts: RunRequirementResearchOptions): Promise<RunRequirementResearchResult> {
  const { workOrder: wo, threadId, store, inbox, runner, model, cwd, logger } = opts;
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const feedback = opts.feedback !== undefined
    ? opts.feedback
    : (inbox ? await inbox.getFeedback(threadId).catch(() => null) : null);
  const notes = store.operatorNotes.list(wo.id);
  const source = { stage: 'research' as const, homeDir, order: wo, feedback, focus: opts.focusPrompt,
    hooksModule: opts.hooksModule, logger };
  const evidence = await projectResearch(source);
  const promptText = [buildRequirementResearchPrompt(wo, feedback, notes, opts.focusPrompt, opts.language), evidence]
    .filter(Boolean).join('\n\n');
  const media = opts.includeScreenshot !== false && feedback && inbox
    ? await fetchThreadImageBlocks(inbox, threadId, feedback, logger).catch(() => null)
    : null;
  const blocks: AcpContentBlock[] = [{ type: 'text', text: promptText }, ...(media?.imageBlocks ?? [])];

  let costCny: number | null = null;
  let effectiveModel = model;
  let accountSlot: number | null = null;
  let sessionId: string | null = null;
  try {
    let rawText = '';
    if (opts.runPrompt) {
      const res = await opts.runPrompt(blocks);
      rawText = res.text;
      costCny = res.costCny;
    } else if (runner === 'agy-acp') {
      const normalized = normalizeRunnerModel('agy-acp', model);
      let env: Readonly<Record<string, string | undefined>> | undefined;
      let bin = opts.agyBin;
      if (!bin && opts.executionResolver) {
        const account = await resolveExecution({
          purpose: 'triage', model: normalized, appId: wo.appId, homeDir, fallbackModel: normalized,
        }, opts.executionResolver);
        if (account.exhausted) throw new QuotaExhaustedError(normalized, normalized, account.exhaustedReason);
        bin = account.bin ?? undefined;
        env = account.env;
        effectiveModel = account.model ?? normalized;
        accountSlot = account.slot ?? null;
      } else {
        effectiveModel = normalized;
      }
      const client = new AcpRpcClient({ writable: true, agyBin: bin, env, homeDir, logger });
      try {
        await client.openSession({ cwd, model: effectiveModel, systemPromptAppend: RESEARCH_INSTRUCTIONS });
        const res = await client.prompt(blocks, { timeoutMs: RESEARCH_TIMEOUT_MS, idleTimeoutMs: RESEARCH_IDLE_MS });
        rawText = res.text;
        costCny = res.costCny;
        sessionId = res.sessionId;
      } finally {
        await client.dispose();
      }
    } else {
      const globalConfig = loadDaemonGlobalConfig(false, homeDir);
      const res = await runCliAgentPrompt({
        runner, cwd, blocks, model, tools: 'readonly', allowWrite: false,
        runnerCommand: opts.runnerCommand,
        usdToCny: globalConfig.usdToCny, pricing: globalConfig, homeDir,
        timeoutMs: RESEARCH_TIMEOUT_MS, idleTimeoutMs: RESEARCH_IDLE_MS, logger,
      });
      rawText = res.text;
      costCny = res.costCny;
      sessionId = res.sessionId;
    }

    const softError = detectAcpSoftFailure(rawText);
    if (softError) throw new Error(softError);
    const lead = evidence ? rawText.trimEnd().match(/(?:^|\n)RESEARCH_QUESTION:[ \t]*([^\n]+)$/) : null;
    const trimmed = (lead ? rawText.slice(0, lead.index) : rawText).trim();
    if (!trimmed) throw new Error('Requirement research returned empty output');
    if (lead) await suggestResearch(source, lead[1]);

    const header = `# 需求预研：${wo.title}\n\n- 工单：\`${wo.id}\`（${wo.appId}）\n- 时间：${opts.nowIso ?? new Date().toISOString()}\n- 模型：${effectiveModel}\n\n`;
    const researchPath = saveResearchArtifact(homeDir, wo.id, `${header}${trimmed}`);
    const digest = researchDigest(trimmed,feedback);
    const summary = trimmed.length > MAX_SUMMARY_CHARS ? `${trimmed.slice(0, MAX_SUMMARY_CHARS)}\n\n…（完整预研稿见 ${researchPath}）` : trimmed;
    const latest = store.getWorkOrder(wo.id) ?? wo;
    const updated = updateWorkOrderMetadata(store, latest.id, {
      workerSummary: `[需求预研草稿 · ${researchPath}]\n\n${digest}\n\n${summary}`,
      workerCostCny: sumCostCny(latest.workerCostCny, costCny),
      updatedAt: latest.updatedAt,
    }, latest.executionEpoch);
    store.recordWorkOrderEvent({
      workOrderId: latest.id,
      kind: 'research_completed',
      fromStatus: latest.status,
      toStatus: latest.status,
      model: effectiveModel,
      accountSlot,
      acpSessionId: sessionId,
      costCny,
      summary: `需求预研完成：${researchPath}`,
      error: null,
    });
    return { ok: true, workOrder: updated, researchPath, summary, costCny };
  } catch (error) {
    if (error instanceof AgentResponseFailureError && error.costCny !== null) costCny = error.costCny;
    const message = errMsg(error);
    logger?.warn('Requirement research failed', { workOrderId: wo.id, error: message });
    return { ok: false, workOrder: store.getWorkOrder(wo.id) ?? wo, researchPath: null, summary: null, costCny, error: message };
  }
}
