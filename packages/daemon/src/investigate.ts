import { projectResearch } from './project-research';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AcpRpcClient, type AcpContentBlock } from './acp-client';
import { runCliAgentPrompt, type CliRunnerSpawnFn } from './agent-runner';
import { errMsg, loadDaemonGlobalConfig, resolveHomeDir } from './env';
import { defaultExecCmd } from './exec';
import {
  AgentResponseFailureError, detectAcpSoftFailure, QuotaExhaustedError, resolveExecution, resolveHarnessExecution, sumCostCny,
  type ExecutionResolverFn,
} from './execution';
import {
  fetchThreadImageBlocks, formatFeedbackAttachmentsLines, formatFeedbackConversationLines,
} from './feedback-media';
import { HttpApiError } from './http-helpers';
import type { InboxAdminClient } from './inbox-client';
import { formatErrorPrecedentsBlock, listErrorPrecedents } from './error-precedents';
import { isErrorOrder } from './intake-sources';
import { noteText, type OperatorNote } from './operator-notes';
import { projectIndex, type ProjectIndex } from './project-evidence';
import { startReadOnlyRepoMcp, verifyFileCitations } from './repo-readonly-mcp';
import { formatDiscussionContext } from './work-order-discussions';
import { isTerminalWorkOrderStatus, updateWorkOrderMetadata } from './work-order-transitions';
import { Git, resolveLatestMainTarget } from './worktree';
import type { FeedbackDetail } from './triage-prompt';
import type {
  AgentRunnerKind, DaemonLogger, DaemonStoreApi, DispatchPolicyConfig, PendingWorkOrderDiscussion, WorkOrderDiscussion, WorkOrderRecord,
} from './types';
import { isModelCompatibleWithRunner, selectInvestigateModel } from './policy';

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_MCP_CALLS = 12;
const DEFAULT_MAX_RESPONSE_BYTES = 12_288;
const MAX_ANSWER_CHARS = 8_000;

const activeDiscussions = new Map<string, PendingWorkOrderDiscussion>();
export const isDiscussionActive = (workOrderId: string): boolean => activeDiscussions.has(workOrderId);
/** A restart waits for the answer. It lives in this process until it is complete. */
export const hasActiveDiscussions = (): boolean => activeDiscussions.size > 0;
export const getPendingDiscussion = (workOrderId: string): PendingWorkOrderDiscussion | null =>
  activeDiscussions.get(workOrderId) ?? null;

export const READONLY_INVESTIGATION_INSTRUCTIONS = [
  '你是 Shipbox 的【受控只读代码调查员】（STRICT READ-ONLY）。',
  '硬约束：',
  '1. 只能调用 `repo_ro` MCP 服务器上的 3 个只读工具：repo_find({ pattern })、repo_grep({ query, pathGlob? })、repo_read({ path, start?, end? })（工作目录是空只读目录；read_file 只能打开负责人随提问附上的文件，提到附件时只写文件名，不要读其他本地路径，也不要调用 run_command/write_file/edit_file/invoke_subagent）。',
  `2. 工具硬预算：最多 ${DEFAULT_MAX_MCP_CALLS} 次 MCP 调用！先用 repo_grep / repo_find 定位，再用 repo_read 读核心行段，迅速收敛。`,
  '3. 每个代码事实必须来自你亲自通过 repo_ro 读到的文件，标注精确的 `相对路径:行号`（例如 `src/foo.ts:123`）；未读到的不要猜测。',
  '4. 严格区分“代码里能证实的现状”与“必须查线上数据库/运行态或由负责人拍板的事项”。',
  '5. 严禁修改文件、提交代码、部署或对外发送消息。',
].join('\n');

export interface RunReadOnlyInvestigationOptions {
  readonly appId: string;
  readonly repoRoot: string;
  readonly index?: ProjectIndex;
  readonly model: string;
  readonly runner?: AgentRunnerKind;
  readonly runnerCommand?: string | null;
  readonly blocks: readonly AcpContentBlock[];
  /** Files whose paths the blocks mention. The agent may only read its own directory, so it gets copies there. */
  readonly files?: readonly string[];
  readonly systemPromptAppend?: string;
  readonly homeDir?: string;
  readonly agyBin?: string;
  readonly resolveExecution?: ExecutionResolverFn;
  readonly maxCalls?: number;
  readonly maxResponseBytes?: number;
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly maxAttempts?: number;
  readonly spawnImpl?: CliRunnerSpawnFn;
  readonly logger?: DaemonLogger;
}

export interface RunReadOnlyInvestigationResult {
  readonly ok: boolean;
  readonly text: string;
  readonly rawText: string;
  readonly model: string;
  readonly accountSlot: number | null;
  readonly costCny: number | null;
  readonly sessionId?: string | null;
  readonly headSha: string;
  readonly mcpCalls: number;
  readonly citations: { readonly total: number; readonly verified: number; readonly removed: readonly string[] };
  readonly error?: string;
}

export async function runReadOnlyInvestigation(
  opts: RunReadOnlyInvestigationOptions,
): Promise<RunReadOnlyInvestigationResult> {
  const homeDir = opts.homeDir ?? resolveHomeDir();
  const index = opts.index ?? await projectIndex(opts.repoRoot);
  const maxAttempts = opts.maxAttempts ?? 2;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const systemPromptAppend = [READONLY_INVESTIGATION_INSTRUCTIONS, opts.systemPromptAppend].filter(Boolean).join('\n\n');

  if (opts.runner && opts.runner !== 'agy-acp') {
    const config = loadDaemonGlobalConfig(false, homeDir);
    const execution = await resolveHarnessExecution(opts.runner, {
      purpose: 'triage', model: opts.model, appId: opts.appId, homeDir,
    }, opts.resolveExecution);
    if (execution.exhausted) throw new QuotaExhaustedError(opts.model, opts.model, execution.exhaustedReason);
    const res = await runCliAgentPrompt({
      runner: opts.runner,
      runnerCommand: opts.runnerCommand,
      cwd: opts.repoRoot,
      blocks: opts.blocks,
      systemPrompt: [
        '仅做只读调查。用可用的只读工具查项目和随提问附带的文件，不执行命令或修改文件。引用代码用 相对路径:行号。无法访问的内容明确说明，勿猜测。',
        opts.systemPromptAppend,
      ].filter(Boolean).join('\n\n'),
      usdToCny: config.usdToCny,
      pricing: config,
      homeDir,
      tools: 'readonly',
      allowWrite: false,
      model: execution.model || opts.model || null,
      bin: execution.bin,
      env: execution.env,
      timeoutMs,
      idleTimeoutMs,
      logger: opts.logger,
      spawnImpl: opts.spawnImpl,
    });
    const soft = detectAcpSoftFailure(res.text);
    if (soft) {
      return {
        ok: false, text: '', rawText: res.text, model: execution.model || opts.model,
        accountSlot: execution.slot ?? null, costCny: res.costCny, headSha: index.sha,
        mcpCalls: 0, citations: { total: 0, verified: 0, removed: [] }, error: soft,
      };
    }
    const checked = await verifyFileCitations(index, res.text.trim());
    return {
      ok: checked.text.length > 0, text: checked.text, rawText: res.text.trim(),
      model: execution.model || opts.model, accountSlot: execution.slot ?? null,
      costCny: res.costCny, sessionId: res.sessionId, headSha: index.sha, mcpCalls: 0,
      citations: { total: checked.total, verified: checked.verified, removed: checked.removed },
    };
  }

  const excludeSlots = new Set<number>();
  let totalCost: number | null = null;
  let lastError = 'Read-only investigation failed';
  let lastModel = opts.model;
  let lastSlot: number | null = null;
  let lastMcpCalls = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const emptyDir = mkdtempSync(path.join(tmpdir(), 'shipbox-ro-investigate-'));
    const copies = [...new Set(opts.files)].filter(file => existsSync(file)).map((file, i) => [file, path.join(emptyDir, `${i + 1}-${path.basename(file)}`)] as const);
    for (const [file, copy] of copies) copyFileSync(file, copy);
    chmodSync(emptyDir, 0o500);
    const blocks = opts.blocks.map(block => block.type === 'text'
      ? { ...block, text: copies.reduce((text, [file, copy]) => text.replaceAll(file, () => copy), block.text) } : block);
    const mcp = startReadOnlyRepoMcp(index, {
      maxCalls: opts.maxCalls ?? DEFAULT_MAX_MCP_CALLS,
      maxResponseBytes: opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
    });
    let client: AcpRpcClient | undefined;
    try {
      const account = opts.resolveExecution
        ? await resolveExecution({
          purpose: 'triage', model: opts.model, appId: opts.appId, homeDir, fallbackModel: opts.model, excludeSlots,
        }, opts.resolveExecution)
        : null;
      if (account?.exhausted) throw new QuotaExhaustedError(opts.model, opts.model, account.exhaustedReason);
      const effectiveModel = account?.model || opts.model;
      lastModel = effectiveModel;
      lastSlot = account?.slot ?? null;

      const env: Record<string, string | undefined> = {
        ...account?.env,
        REX_BLOCK: undefined,
        REX_SERVER: undefined,
      };

      client = new AcpRpcClient({
        agyBin: opts.agyBin ?? account?.bin ?? undefined,
        homeDir,
        env,
        writable: false,
        mcpServers: [{ type: 'http', name: mcp.serverName, url: mcp.url, headers: mcp.headers }],
        allowedMcpServers: [mcp.serverName],
        logger: opts.logger,
        spawnImpl: opts.spawnImpl,
      });
      await client.openSession({ cwd: emptyDir, model: effectiveModel, systemPromptAppend });
      const res = await client.prompt(blocks, { timeoutMs, idleTimeoutMs });
      lastMcpCalls = mcp.getCallCount();
      const soft = detectAcpSoftFailure(res.text);
      if (soft) {
        throw new AgentResponseFailureError('soft_failure', soft, effectiveModel, lastSlot, res);
      }
      const rawText = res.text.trim();
      if (!rawText) {
        throw new AgentResponseFailureError('malformed_response', 'Empty read-only investigation response', effectiveModel, lastSlot, res);
      }
      totalCost = sumCostCny(totalCost, res.costCny);
      const checked = await verifyFileCitations(index, rawText);
      return {
        ok: true,
        text: checked.text,
        rawText,
        model: effectiveModel,
        accountSlot: lastSlot,
        costCny: totalCost,
        sessionId: res.sessionId,
        headSha: index.sha,
        mcpCalls: lastMcpCalls,
        citations: { total: checked.total, verified: checked.verified, removed: checked.removed },
      };
    } catch (err) {
      lastMcpCalls = mcp.getCallCount();
      lastError = errMsg(err);
      if (err instanceof AgentResponseFailureError) {
        totalCost = sumCostCny(totalCost, err.costCny);
        if (err.accountSlot != null) excludeSlots.add(err.accountSlot);
      }
      if (attempt < maxAttempts && !(err instanceof QuotaExhaustedError)) {
        opts.logger?.warn('Retrying read-only investigation', { appId: opts.appId, attempt, error: lastError });
        continue;
      }
      break;
    } finally {
      await client?.dispose().catch(() => {});
      mcp.stop();
      try { chmodSync(emptyDir, 0o700); rmSync(emptyDir, { recursive: true, force: true }); } catch {}
    }
  }

  return {
    ok: false, text: '', rawText: '', model: lastModel, accountSlot: lastSlot,
    costCny: totalCost, headSha: index.sha, mcpCalls: lastMcpCalls,
    citations: { total: 0, verified: 0, removed: [] }, error: lastError,
  };
}

/** The reply of the AI when a message asks to start work instead of just answering. */
const START_WORK = /^\W*START_WORK\b/;
const isIdeaWorkOrder = (wo: Pick<WorkOrderRecord, 'kind' | 'status'>) => wo.kind === 'requirement' || wo.status === 'collected';

export interface DiscussWorkOrderOptions {
  readonly workOrder: WorkOrderRecord;
  readonly question: string;
  readonly files?: readonly string[];
  readonly repoRoot: string;
  readonly store: DaemonStoreApi;
  readonly inbox?: InboxAdminClient | null;
  readonly dispatch: DispatchPolicyConfig;
  readonly includeScreenshot?: boolean;
  /** A message that needs more than an answer, or that got none, becomes a note for the next round. */
  readonly mayStart?: boolean;
  readonly model?: string;
  readonly homeDir?: string;
  readonly agyBin?: string;
  readonly resolveExecution?: ExecutionResolverFn;
  readonly workerActive?: (id: string) => boolean;
  readonly logger?: DaemonLogger;
  readonly investigateFn?: (opts: RunReadOnlyInvestigationOptions) => Promise<RunReadOnlyInvestigationResult>;
}

export type DiscussWorkOrderResult = { readonly workOrder: WorkOrderRecord } & (
  | { readonly discussion: WorkOrderDiscussion; readonly note?: undefined }
  | { readonly note: OperatorNote; readonly discussion?: undefined });

function buildDiscussPrompt(
  wo: WorkOrderRecord,
  question: string,
  index: ProjectIndex,
  feedback: FeedbackDetail | null,
  priorDiscussions: readonly WorkOrderDiscussion[],
  notes: readonly OperatorNote[],
  mayStart: boolean,
  priorErrorHandling?: string,
): string {
  const lines = [
    `工单：${wo.id} | 应用：${wo.appId} | 状态：${wo.status} | 标题：${wo.title}`,
    index.map,
    wo.triageReason ? `已有分诊简报：\n${wo.triageReason.slice(0, 1200)}` : '',
    wo.triageSummary && wo.triageSummary !== wo.triageReason ? `已有摘要：\n${wo.triageSummary.slice(0, 1200)}` : '',
    wo.acceptance ? `验收条件：${wo.acceptance}` : '',
    notes.length ? `负责人之前发的消息：\n${notes.map(note => `- ${noteText(note).slice(0, 600)}`).join('\n')}` : '',
    isTerminalWorkOrderStatus(wo.status) && wo.workerSummary ? `最近一轮的处理结果：\n${wo.workerSummary.slice(0, 6000)}` : '',
    priorErrorHandling ?? '',
    formatDiscussionContext(priorDiscussions) ?? '',
  ].filter(Boolean);
  if (feedback) {
    lines.push(
      '',
      `反馈线程：${feedback.id} | 路由：${feedback.route || '/'} | 提交人：${feedback.author || 'unknown'}`,
      ...formatFeedbackConversationLines(feedback, '原始反馈对话'),
      ...formatFeedbackAttachmentsLines(feedback),
    );
  }
  lines.push(
    '',
    '【负责人这次说的话（仅负责人可见，不会发给提交人，不会改代码）】',
    question,
    '',
    ...(mayStart ? isIdeaWorkOrder(wo) ? [
      '这是一条想法，目前只是只读讨论、不改代码。先判断负责人这次说的话是不是明确拍板开始开发：',
      '- 只有负责人明确要求现在开始开发、按推荐处理或把这条想法转入正式开发（例如「按你推荐的来」「开始做」「开始开发」「就按这个改」）时，才不要回答，整个回复只写一行 START_WORK。他的原话和前面的讨论会一起转为正式工单并交给能改代码的 AI。',
      '- 只要他在提问、补充细节、讨论方案、提出顾虑，或者拿不准他是不是要立刻开工，都不要写 START_WORK，按下面的要求留在想法里回答。',
      '',
    ] : [
      '这张工单已经结束。先判断他要的是一个回答，还是要有人再做事：',
      '- 他只想知道或弄懂一件事，而且上面的资料和代码足够回答：按下面的要求回答。',
      '- 他要求改动、调研或处理，说哪里不对、没做好、没解决，叫你去查 ERP 或数据库，或者要查线上数据、日志、正在运行的配置才能回答：不要回答，整个回复只写一行 START_WORK。他的原话会交给能改代码、能查数据的 AI。拿不准时也这样写。',
      '',
    ] : []),
    '用负责人的语言回答，写给不看代码的人，在手机上一屏能读完。先用一两句话给结论，再说使用的人会看到什么变化。他在补充想法时，用几句话写出现在完整的想法是什么。',
    '还需要他决定的事，或者要查线上数据才知道的事，单独列出，每件附上你的推荐。',
    '最后一行写「依据：」，用 `相对路径:行号` 列出你通过 repo_ro 亲眼核实到的代码。',
  );
  return lines.join('\n');
}

/** Investigation may inherit the project profile, never another tool's triage override. */
export function investigationTarget(dispatch: DispatchPolicyConfig, stage: 'research' | 'discussion', requested?: string) {
  const target = dispatch.modelRoutes?.investigate;
  const runner = target?.runner ?? dispatch.runner;
  const base = dispatch.runnerProfiles[dispatch.runner]?.triageModel;
  const model = requested?.trim() || (target?.model ?? (stage === 'research'
    ? dispatch.investigateModel || base || dispatch.workerModelByTrack.C
    : selectInvestigateModel(dispatch, base)));
  if (model && !isModelCompatibleWithRunner(runner, model)) throw new HttpApiError(400, 'invalid_model', '所选模型与当前工具不匹配。');
  return { runner, model };
}

export async function discussWorkOrder(opts: DiscussWorkOrderOptions): Promise<DiscussWorkOrderResult> {
  const { workOrder: wo, store, inbox, logger, mayStart = false } = opts;
  if (activeDiscussions.has(wo.id)) {
    throw new HttpApiError(409, 'discussion_active', '当前工单正在问 AI，请稍候。');
  }
  if (opts.workerActive?.(wo.id) || wo.activeRunId) {
    throw new HttpApiError(409, 'worker_active', '工单正在处理中，暂不能同时问 AI。');
  }
  const { runner, model } = investigationTarget(opts.dispatch, 'discussion', opts.model);
  const asked = store.discussions.ask({ workOrderId: wo.id, question: opts.question, files: opts.files });
  activeDiscussions.set(wo.id, { question: asked.question, files: asked.files, startedAt: asked.createdAt });
  try {
    // The checkout may be behind or on another branch. The answer has to describe what was shipped.
    const repo = new Git(opts.repoRoot, defaultExecCmd);
    const index = await projectIndex(opts.repoRoot, (await resolveLatestMainTarget(repo, await repo.main(await repo.branch() ?? '')))?.sha);
    const threadId = wo.primaryThreadId ?? wo.threadIds[0] ?? null;
    const feedback = threadId && inbox ? await inbox.getFeedback(threadId).catch(() => null) : null;
    const prior = store.discussions.recent(wo.id, 20).filter(d => d.id !== asked.id);
    const media = opts.includeScreenshot !== false && threadId && feedback && inbox
      ? await fetchThreadImageBlocks(inbox, threadId, feedback, logger, { maxImages: 4, maxSingleBytes: 3_145_728, maxTotalBytes: 6_291_456 }).catch(() => null)
      : null;
    const priorErrorHandling = isErrorOrder(wo)
      ? formatErrorPrecedentsBlock(
        listErrorPrecedents(store, wo.appId, {
          excludeWorkOrderId: wo.id,
          query: `${wo.title} ${asked.question}`,
          maxPrecedents: 10,
          maxMutes: 8,
        }),
      )
      : '';
    const evidence = await projectResearch({ stage: 'discussion', order: wo, feedback,
      focus: asked.question, homeDir: opts.homeDir, logger: opts.logger });
    const promptText = [buildDiscussPrompt(wo, noteText({ body: asked.question, files: asked.files }), index, feedback, prior,
      store.operatorNotes.list(wo.id).slice(-6), mayStart, priorErrorHandling || undefined), evidence].filter(Boolean).join('\n\n');
    const blocks: AcpContentBlock[] = [{ type: 'text', text: promptText }, ...(media?.imageBlocks ?? [])];
    const run = opts.investigateFn ?? runReadOnlyInvestigation;
    const res = await run({
      appId: wo.appId,
      repoRoot: opts.repoRoot,
      index,
      model,
      runner,
      runnerCommand: opts.dispatch.runnerCommand,
      blocks,
      files: [...prior.flatMap(d => d.files ?? []), ...asked.files ?? []],
      homeDir: opts.homeDir,
      agyBin: opts.agyBin,
      resolveExecution: opts.resolveExecution,
      logger,
    });
    const charge = () => {
      const latest = store.getWorkOrder(wo.id) ?? wo;
      return updateWorkOrderMetadata(store, latest.id, {
        triageCostCny: sumCostCny(latest.triageCostCny, res.costCny),
        updatedAt: new Date().toISOString(),
      }, latest.executionEpoch);
    };
    const recordDiscussionEvent = (
      updated: WorkOrderRecord,
      kind: 'discussion_completed' | 'discussion_failed',
      summary: string,
      error: string | null,
    ) => {
      store.recordWorkOrderEvent({
        workOrderId: updated.id,
        kind,
        fromStatus: updated.status,
        toStatus: updated.status,
        model: res.model || model || null,
        accountSlot: res.accountSlot,
        costCny: res.costCny,
        acpSessionId: res.sessionId ?? null,
        summary,
        error,
      });
    };
    const idea = isIdeaWorkOrder(wo);
    const answered = res.ok && !!res.text.trim();
    const shouldStart = mayStart && !res.error && (idea ? answered && START_WORK.test(res.text) : (!answered || START_WORK.test(res.text)));
    if (shouldStart) return store.atomic(() => {
      store.discussions.withdraw(asked.id);
      const updated = charge();
      if (res.costCny != null) {
        recordDiscussionEvent(
          updated,
          'discussion_completed',
          `问 AI 转为开工（${res.headSha.slice(0, 10)}，${res.mcpCalls} 次只读调用）`,
          null,
        );
      }
      return { note: store.operatorNotes.add(wo.id, asked.question, asked.createdAt, undefined, asked.files), workOrder: updated };
    });
    if (!answered) {
      if (res.costCny != null) {
        store.atomic(() => {
          const updated = charge();
          recordDiscussionEvent(
            updated,
            'discussion_failed',
            `问 AI 失败（${res.headSha.slice(0, 10)}，${res.mcpCalls} 次只读调用）`,
            res.error || 'AI 只读调查未返回有效内容',
          );
        });
      }
      throw new HttpApiError(502, 'discuss_failed', res.error || 'AI 只读调查未返回有效内容');
    }
    const answer = res.text.trim().length > MAX_ANSWER_CHARS
      ? `${res.text.trim().slice(0, MAX_ANSWER_CHARS)}\n…`
      : res.text.trim();

    return store.atomic(() => {
      const discussion = store.discussions.answer(asked.id, {
        answer,
        model: res.model || model || null,
        accountSlot: res.accountSlot,
        costCny: res.costCny,
        headSha: res.headSha,
      });
      const updated = charge();
      recordDiscussionEvent(
        updated,
        'discussion_completed',
        `问 AI 完成（${res.headSha.slice(0, 10)}，${res.mcpCalls} 次只读调用，引用 ${res.citations.verified}/${res.citations.total}）`,
        null,
      );
      return { discussion, workOrder: updated };
    });
  } finally {
    activeDiscussions.delete(wo.id);
  }
}
