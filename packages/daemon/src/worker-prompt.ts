import { existsSync } from 'node:fs';
import type { AcpContentBlock } from './acp-client';
import {
  runWorktreeConflictResolution,
  type ConflictResolvePromptRunner,
} from './conflict-resolve';
import {
  isFixableDeployGateFailure, runDeployGateSelfRepair, type DeployGateRepairRunner,
} from './deploy-repair';
import { resolveHomeDir } from './env';
import {
  fetchThreadImageBlocks, formatFeedbackAttachmentsLines, formatFeedbackConversationLines,
} from './feedback-media';
import type { FeedbackDetail, InboxAdminClient } from './plugin-acp-triage';
import { defaultExecCmd, type ExecCmdFn } from './exec';
import {
  closeWorkOrderAndSyncCloud,
  collectWorkOrderThreadIds,
  enqueueCloudSync,
  isTerminalWorkOrderStatus,
  resolvePrimaryThreadId,
} from './work-order-state';
import {
  formatRiskReviewNote, runHighRiskDiffReview, type RiskReviewPromptRunner,
} from './risk-review';
import { emitSelfHealIncident } from './self-heal';
import { extractUserFacingResolutionNote, shipWorkOrder } from './ship';
import { buildSkillInjectionPrompt, resolveSkillsForRoute, type InstalledSkill } from './skills';
import { cleanOneLine, formatFeedbackDiagnosticsLines, formatFeedbackSubmitterLine } from './triage-prompt';
import type {
  DaemonLogger, DaemonStoreApi, SelfHealIncidentHandler, WorkerLivePhase, WorkerLiveProgress, WorkOrderRecord, WorkOrderStatus,
} from './types';
import { resolveAgySessionCostCny } from './worker-cost';
import { buildWorkOrderContext } from './work-order-context';
import {
  capturePartialWorktreeSummary, cleanupWorktreeIfSafe, readGitHead, sanitizeWorktreeBranch,
  type WorktreeCleanupResult,
} from './worktree';

export interface AcpWorkerRunResult {
  readonly outcome: 'completed' | 'failed' | 'already_running';
  readonly workOrderId: string; readonly workOrder: WorkOrderRecord;
  readonly worktreePath: string | null; readonly acpSessionId: string | null;
  readonly costCny: number | null; readonly error?: string;
}

export interface CancelWorkOrderResult {
  readonly cancelled: boolean; readonly workOrder: WorkOrderRecord | null; readonly message: string;
}

export const CANCELLED_ERROR_TEXT = '已手动中止运行';

export class WorkOrderCancelledError extends Error {
  constructor() { super(CANCELLED_ERROR_TEXT); this.name = 'WorkOrderCancelledError'; }
}

export class WorkOrderHandedOffError extends Error {
  constructor() { super('已无缝转交 Rex 接管'); this.name = 'WorkOrderHandedOffError'; }
}

interface InternalLiveProgress {
  readonly workOrderId: string;
  phase: WorkerLivePhase;
  readonly startedAtMs: number;
  readonly startedAt: string;
  updatedAt: string;
  accountSlot: number | null;
  model: string | null;
  lastActivity: string | null;
}

export class WorkerProgressTracker {
  private readonly byWo = new Map<string, InternalLiveProgress>();

  init(workOrderId: string, model: string | null): void {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    this.byWo.set(workOrderId, {
      workOrderId, phase: 'queued', startedAtMs: nowMs, startedAt: nowIso, updatedAt: nowIso,
      accountSlot: null, model, lastActivity: '排队等待执行槽位',
    });
  }

  update(
    workOrderId: string,
    patch: { readonly phase?: WorkerLivePhase; readonly accountSlot?: number | null; readonly model?: string | null; readonly lastActivity?: string | null },
  ): void {
    const entry = this.byWo.get(workOrderId);
    if (!entry) return;
    if (patch.phase !== undefined) entry.phase = patch.phase;
    if (patch.accountSlot !== undefined) entry.accountSlot = patch.accountSlot;
    if (patch.model !== undefined) entry.model = patch.model;
    if (patch.lastActivity !== undefined) entry.lastActivity = sanitizeActivitySnippet(patch.lastActivity);
    entry.updatedAt = new Date().toISOString();
  }

  delete(workOrderId: string): void { this.byWo.delete(workOrderId); }

  private snapshot(entry: InternalLiveProgress): WorkerLiveProgress {
    return {
      workOrderId: entry.workOrderId, phase: entry.phase, startedAt: entry.startedAt, updatedAt: entry.updatedAt,
      elapsedSec: Math.max(0, Math.floor((Date.now() - entry.startedAtMs) / 1000)),
      accountSlot: entry.accountSlot, model: entry.model, lastActivity: entry.lastActivity,
    };
  }

  get(workOrderId: string): WorkerLiveProgress | null {
    const entry = this.byWo.get(workOrderId);
    return entry ? this.snapshot(entry) : null;
  }

  list(): Readonly<Record<string, WorkerLiveProgress>> {
    const out: Record<string, WorkerLiveProgress> = {};
    for (const [id, entry] of this.byWo.entries()) out[id] = this.snapshot(entry);
    return out;
  }
}

export async function prepareWorkerPromptContext(opts: {
  readonly wo: WorkOrderRecord;
  readonly worktreePath: string;
  readonly repoRoot: string;
  readonly branchName: string;
  readonly allowAutoShip: boolean;
  readonly operatorPrompt?: string;
  readonly homeDir: string;
  readonly catalog: readonly InstalledSkill[];
  readonly store: DaemonStoreApi;
  readonly inbox: InboxAdminClient | null;
  readonly logger?: DaemonLogger;
}): Promise<{
  readonly primaryThreadId: string | null;
  readonly promptText: string;
  readonly promptBlocks: readonly AcpContentBlock[];
}> {
  const { wo, worktreePath, repoRoot, branchName, allowAutoShip, operatorPrompt, catalog, store, inbox, logger } = opts;
  const currentWo = store.getWorkOrder(wo.id) ?? wo;
  const linkedThreads = collectWorkOrderThreadIds(currentWo);
  if (linkedThreads.length > 0 && (inbox || store.enqueueOutbox)) {
    await enqueueCloudSync({
      store, inbox, workOrderId: currentWo.id, threadIds: linkedThreads,
      action: 'update_status', payload: { status: 'in_progress', progressNote: 'AI 工程师正在修复中…' },
      flushNow: Boolean(inbox), logger,
    }).catch(() => {});
  }
  const primaryThreadId = resolvePrimaryThreadId(currentWo);
  let feedback: FeedbackDetail | null = null;
  if (inbox && primaryThreadId) {
    try { feedback = await inbox.getFeedback(primaryThreadId); } catch {}
  }
  const media = inbox && primaryThreadId && feedback
    ? await fetchThreadImageBlocks(inbox, primaryThreadId, feedback, logger)
    : null;
  const resolvedSkills = resolveSkillsForRoute({
    route: currentWo.triageRoute ?? 'auto_acp', track: currentWo.track,
    ...(currentWo.injectedSkills.length > 0 ? { policySkills: currentWo.injectedSkills } : {}), catalog,
  });
  const promptText = buildWorkerPrompt({
    workOrder: currentWo, worktreePath, repoRoot, branchName, allowAutoShip, operatorPrompt,
    skillPrompt: buildSkillInjectionPrompt(resolvedSkills), feedback,
    workOrderContext: buildWorkOrderContext({
      store, appId: currentWo.appId, threadId: primaryThreadId, workOrderId: currentWo.id,
      query: [currentWo.title, currentWo.triageSummary, feedback?.route,
        formatFeedbackDiagnosticsLines(feedback).join(' '), feedback?.message]
        .map(value => cleanOneLine(value, 900)).join(' '),
    }),
    ...(media?.manifestLines.length ? { imageManifestLines: media.manifestLines } : {}),
    ...(media?.hasNonInlineAttachments ? { hasNonInlineAttachments: true } : {}),
  });
  const promptBlocks: AcpContentBlock[] = [
    { type: 'text', text: promptText },
    ...(media?.imageBlocks ?? []),
  ];
  return { primaryThreadId, promptText, promptBlocks };
}

export interface WorkerClarificationQuestion {
  readonly body: string;
  readonly quickReplies: readonly string[];
}

export function extractWorkerQuestion(modelText: string): WorkerClarificationQuestion | null {
  if (!modelText) return null;
  const lines = modelText.split(/\r?\n/);
  let inFence = false;
  let body = '';
  let quickRepliesRaw = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    const qMatch = /^(?:[-*]\s*)?QUESTION[:：]\s*(.+)$/i.exec(line);
    if (qMatch?.[1]) {
      const cand = qMatch[1].trim();
      if (cand && !/^<.+>$/.test(cand) && !/^(?:none|null|n\/a|无)$/i.test(cand)) {
        body = cand.slice(0, 1000);
      }
      continue;
    }
    const rMatch = /^(?:[-*]\s*)?QUICK_REPLIES[:：]\s*(.+)$/i.exec(line);
    if (rMatch?.[1]) {
      const cand = rMatch[1].trim();
      if (cand && !/^<.+>$/.test(cand)) quickRepliesRaw = cand;
    }
  }
  if (!body) return null;
  const seen = new Set<string>();
  const quickReplies: string[] = [];
  if (quickRepliesRaw) {
    for (const part of quickRepliesRaw.split(/[|｜]/)) {
      const item = part.replace(/\s+/g, ' ').trim().slice(0, 60);
      if (item && !seen.has(item) && quickReplies.length < 4) {
        seen.add(item);
        quickReplies.push(item);
      }
    }
  }
  return { body, quickReplies };
}

export function extractNoCodeResolution(modelText: string): string | null {
  if (!modelText) return null;
  let inFence = false;
  let declaredNoCode = false;
  let userSummary = '';
  for (const rawLine of modelText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    const ncMatch = /^(?:[-*]\s*)?(?:NO_CODE_CHANGE[:：]\s*(true|yes|1)|RESOLUTION[:：]\s*no_code_change)\s*$/i.exec(line);
    if (ncMatch) {
      declaredNoCode = true;
      continue;
    }
    const sumMatch = /^(?:[-*]\s*)?USER_SUMMARY[:：]\s*(.+)$/i.exec(line);
    if (sumMatch?.[1]) {
      const cand = sumMatch[1].trim().replace(/`/g, '');
      if (cand && !/^<.+>$/.test(cand) && !/^(?:none|null|n\/a|无)$/i.test(cand)) {
        userSummary = cand.slice(0, 1000);
      }
    }
  }
  if (!declaredNoCode || !userSummary || userSummary.length < 6) return null;
  return userSummary;
}

export interface WorkerDeferToRequirement {
  readonly brief: string;
  readonly userSummary: string;
  readonly topic?: string;
}

const DEFER_PLACEHOLDER_RE = /^(?:<.+>|none|null|n\/a|无|tbd|todo)$/i;
const DIRECTIVE_START_RE = /^(?:[-*]\s*)?(?:DEFER_TO_REQUIREMENT|REQUIREMENT_BRIEF|USER_SUMMARY|TOPIC|QUESTION|QUICK_REPLIES|NO_CODE_CHANGE|RESOLUTION|SIDE_DIAGNOSTIC)\s*[:：]/i;

export function extractWorkerDeferToRequirement(modelText: string): WorkerDeferToRequirement | null {
  if (!modelText) return null;
  let inFence = false;
  let declaredDefer = false;
  let topic = '';
  const briefLines: string[] = [];
  const summaryLines: string[] = [];
  let active: 'brief' | 'summary' | null = null;
  for (const rawLine of modelText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('```')) { inFence = !inFence; active = null; continue; }
    if (inFence) continue;
    if (!line) { active = null; continue; }
    const deferMatch = /^(?:[-*]\s*)?DEFER_TO_REQUIREMENT\s*[:：]\s*(true|yes|1|false|no|0)\s*$/i.exec(line);
    if (deferMatch?.[1]) {
      declaredDefer = /^(?:true|yes|1)$/i.test(deferMatch[1]);
      active = null;
      continue;
    }
    const topicMatch = /^(?:[-*]\s*)?TOPIC\s*[:：]\s*(.+)$/i.exec(line);
    if (topicMatch?.[1]) {
      const cand = topicMatch[1].replace(/\s+/g, ' ').trim();
      if (cand && !DEFER_PLACEHOLDER_RE.test(cand)) topic = cand.slice(0, 60);
      active = null;
      continue;
    }
    const briefMatch = /^(?:[-*]\s*)?REQUIREMENT_BRIEF\s*[:：]\s*(.*)$/i.exec(line);
    if (briefMatch) {
      briefLines.length = 0;
      const first = (briefMatch[1] ?? '').trim();
      if (first) briefLines.push(first);
      active = 'brief';
      continue;
    }
    const sumMatch = /^(?:[-*]\s*)?USER_SUMMARY\s*[:：]\s*(.*)$/i.exec(line);
    if (sumMatch) {
      summaryLines.length = 0;
      const first = (sumMatch[1] ?? '').trim().replace(/`/g, '');
      if (first) summaryLines.push(first);
      active = 'summary';
      continue;
    }
    if (DIRECTIVE_START_RE.test(line) || line.startsWith('#')) { active = null; continue; }
    if (active === 'brief') briefLines.push(line);
    else if (active === 'summary') summaryLines.push(line.replace(/`/g, ''));
  }
  const brief = briefLines.join('\n').trim().slice(0, 1600);
  const userSummary = summaryLines.join(' ').replace(/\s+/g, ' ').trim().slice(0, 800);
  if (!declaredDefer || brief.length < 6 || userSummary.length < 6) return null;
  if (DEFER_PLACEHOLDER_RE.test(brief) || DEFER_PLACEHOLDER_RE.test(userSummary)) return null;
  return { brief, userSummary, ...(topic ? { topic } : {}) };
}

export function sanitizeActivitySnippet(raw: string | null | undefined, maxLen = 180): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function buildWorkerPrompt(opts: {
  readonly workOrder: WorkOrderRecord;
  readonly worktreePath: string;
  readonly repoRoot?: string;
  readonly branchName?: string;
  readonly allowAutoShip?: boolean;
  readonly operatorPrompt?: string;
  readonly skillPrompt: string;
  readonly feedback: FeedbackDetail | null;
  readonly imageManifestLines?: readonly string[];
  readonly hasNonInlineAttachments?: boolean;
  readonly workOrderContext?: string;
}): string {
  const { workOrder, worktreePath, skillPrompt, feedback, imageManifestLines, hasNonInlineAttachments } = opts;
  const threadId = workOrder.primaryThreadId ?? workOrder.threadIds[0] ?? 'unknown';
  const branchName = opts.branchName ?? sanitizeWorktreeBranch(workOrder.id);
  const allowAutoShip = opts.allowAutoShip ?? true;
  const parts: string[] = [];
  if (skillPrompt.trim()) parts.push(skillPrompt.trim());
  const diagLines = formatFeedbackDiagnosticsLines(feedback);
  const diagScopeRule = diagLines.length > 0
    ? 'DIAGNOSTICS SCOPE RULE: Investigate listed consoleErrors/failedRequests/correlatedBackendErrors when relevant to the user\'s feedback (use requestId/fingerprint to pinpoint the backend cause directly). If a 5xx or uncaught error is clearly unrelated to this task, DO NOT expand code edits to fix it; instead add one line `SIDE_DIAGNOSTIC: <fp or method path -> status>: <1-sentence observation>` in your summary.'
    : '';
  const hasMultiMsgOrAttachments = Boolean(
    (feedback?.messages?.length ?? 0) > 1
    || feedback?.messages?.some(m => (m.evidences?.length ?? 0) > 0),
  );
  const conversationLines = hasMultiMsgOrAttachments
    ? formatFeedbackConversationLines(feedback, { maxMessages: 12, maxBodyChars: 500, header: 'conversationMessages:' })
    : [];
  const attachmentLines = formatFeedbackAttachmentsLines(feedback);
  const attachmentRule = hasNonInlineAttachments && threadId !== 'unknown'
    ? `ATTACHMENTS RULE: Some user attachments are non-image documents or omitted from inline preview. Call MCP feedback_get(id="${threadId}") first to download and read all attachments locally before implementing.`
    : imageManifestLines?.length
      ? `ATTACHMENTS RULE: Inspect EVERY attached image block below in order (especially user-uploaded files and follow-up replies, not only Image #1).${threadId !== 'unknown' ? ` Call MCP feedback_get(id="${threadId}") if you need full local files or extra metadata.` : ''}`
      : attachmentLines.length > 0 && threadId !== 'unknown'
        ? `ATTACHMENTS RULE: This thread contains user attachments; call MCP feedback_get(id="${threadId}") to download and inspect them locally before implementing.`
        : '';
  const operatorNote = opts.operatorPrompt?.trim()
    ? `operatorInstructions:\n${opts.operatorPrompt.trim().slice(0, 2000)}`
    : '';
  const repoTarget = opts.repoRoot ? ` in ${opts.repoRoot}` : '';
  const headlessGuardrailRule = [
    'HEADLESS ACP EXECUTION GUARDRAIL (STRICT): You are running in a single-turn headless ACP session where ending your turn exits immediately (or stalls 600s waiting for callbacks).',
    '- NEVER spawn async `invoke_subagent` or `swarm` workers, and NEVER call `swarm_wait` or end your turn waiting for background callbacks. Execute ALL file reads, searches, edits, builds, and verification synchronously inside this single session.',
    '- When modifying frontend/UI files, you MUST pass the repository\'s documented lint/typecheck/build/test gates (per AGENTS.md / package.json, e.g. check:strict, lint, typecheck, build) AND complete live visual verification against a running local/preview server (via the project\'s `verify-*` skill, `probe-ui`, or headless Chrome screenshot/DOM inspection) before committing. Include concrete verification evidence (commands run + live visual verification result) in your final summary; never rely on static compilation alone.',
  ].join('\n');
  const questionRule =
    'BUSINESS AMBIGUITY GATE: If checking the code/data reveals a key unknown that changes business behavior, calculation rules, or acceptance and cannot be determined from the feedback/screenshot/code, DO NOT guess or ship a speculative change. Leave worktree edits unshipped and end your reply with:\n'
    + 'QUESTION: <1-2 plain-Chinese sentences for the end user referencing only visible page/button/number terms, no git hashes/code paths/internal jargon>\n'
    + 'QUICK_REPLIES: <optional 2-4 short options separated by |>';
  const deferRule =
    'REQUIREMENT DEFERRAL GATE (high bar, fail-open): Default is ALWAYS to implement and ship the smallest reversible increment — NEVER defer ordinary bugs, UI tweaks, adding a field/filter/export/dialog, or minor rule tweaks where a safe default works. ONLY after reading actual repo code and leaving 0 commits, if the task hits one of three objective criteria: (a) requires a brand-new multi-module subsystem or external integration/credentials not in the repo, (b) requires destructive/irreversible schema or policy changes with conflicting business rules that cannot be safely defaulted, or (c) is a pure reference/background dump with no actionable code target — leave 0 commits and end with:\n'
    + 'DEFER_TO_REQUIREMENT: true\n'
    + 'TOPIC: <optional <=30字 theme>\n'
    + 'REQUIREMENT_BRIEF: <code-grounded investigation brief: files inspected, objective boundary hit, options, open decisions>\n'
    + 'USER_SUMMARY: <1-2 plain-Chinese sentences informing the reporter this has been collected into the requirements pool and can be appended to anytime, no code paths/git hashes>';
  const deliveryWorkflow = allowAutoShip
    ? [
      'DELIVERY WORKFLOW (Direct-to-main, no GitHub PR — serialized by daemon):',
      `1. Implement and verify the fix inside this isolated git worktree (${worktreePath}, branch ${branchName}), running required typecheck/tests/visual checks.`,
      '2. Follow this repository\'s AGENTS.md delivery workflow (when running `shipbox release write`, pass `--conv <current_session_id>` or rely on `ANTIGRAVITY_CONVERSATION_ID` so concurrent workers do not claim each other\'s turns). Do NOT open a GitHub PR.',
      `3. Commit all verified changes cleanly on ${branchName} so the worktree has no uncommitted edits.`,
      `4. Do NOT merge into main, run deploy/push commands, or modify files directly${repoTarget} yourself — multiple workers run concurrently, so the Shipbox daemon will automatically queue your branch to merge cleanly into main, push/deploy, resolve the feedback thread, and remove the temporary worktree (${worktreePath}).`,
      '5. Finish with a concise summary of root cause, edits, and verification results, and end with a single plain-Chinese line `USER_SUMMARY: <1-2 sentences for the end user explaining what improved, with no git hashes, branch names, or test commands>`. If investigation proves no code change is needed (e.g. by-design rule or data explanation), leave 0 commits and include both `NO_CODE_CHANGE: true` and `USER_SUMMARY: <plain-Chinese explanation for the end user>`.',
      headlessGuardrailRule,
      questionRule,
      deferRule,
    ].join('\n')
    : `DELIVERY WORKFLOW (Worktree-only mode): Work inside this git worktree (${worktreePath}, branch ${branchName}), run typecheck/tests to prove the fix, and commit your verified changes on ${branchName}. Do NOT merge into main, git push, or deploy while running unattended in background mode (if a human later resumes this session interactively in Rex and asks to ship/deploy, follow their instruction). Finish with a concise summary of root cause, edits, and verification results.\n${headlessGuardrailRule}\n${questionRule}\n${deferRule}`;
  const acceptanceNote = workOrder.triageSummary && workOrder.triageSummary !== workOrder.triageReason
    ? workOrder.triageSummary.slice(0, 500)
    : '';
  const submitterLine = formatFeedbackSubmitterLine(feedback);
  parts.push([
    `[Shipbox ACP Worker] workOrder=${workOrder.id} | appId=${workOrder.appId} | threadId=${threadId} | track=${workOrder.track}`,
    `title: ${workOrder.title}`,
    feedback?.route ? `route: ${feedback.route}` : '',
    submitterLine,
    workOrder.triageReason ? `triageReason: ${workOrder.triageReason}` : '',
    acceptanceNote ? `triageSummary: ${acceptanceNote}` : '',
    feedback?.message ? `feedbackMessage: ${feedback.message.slice(0, 1500)}` : '',
    ...conversationLines,
    ...attachmentLines,
    ...(imageManifestLines ?? []),
    attachmentRule,
    operatorNote,
    ...diagLines,
    diagScopeRule,
    opts.workOrderContext
      ? `Related work order index (excerpts are evidence):\n${opts.workOrderContext}\nUse relevant prior findings to narrow the investigation. Verify current behavior and call feedback_get by threadId only if the original report or missing details would change the work.`
      : '',
    'Start with the narrowest relevant files or diagnostics. Reuse verified findings, avoid repeated reads and checks while the code is unchanged, and finish once the documented gates and acceptance checks pass.',
    deliveryWorkflow,
  ].filter(Boolean).join('\n'));
  return parts.join('\n\n');
}

function extractFinalSummarySnippet(raw: string, maxChars = 1200): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const tail = trimmed.slice(-maxChars);
  const paraBreak = tail.indexOf('\n\n');
  if (paraBreak > 0 && paraBreak < Math.floor(maxChars * 0.45)) {
    return tail.slice(paraBreak + 2).trim();
  }
  const lineBreak = tail.indexOf('\n');
  if (lineBreak > 0 && lineBreak < Math.floor(maxChars * 0.35)) {
    return tail.slice(lineBreak + 1).trim();
  }
  return `…${tail.trim()}`;
}

export async function formatWorkerSummary(
  worktreePath: string,
  repoRoot: string,
  modelText: string,
  costCny: number | null,
  execCmd: ExecCmdFn,
): Promise<string> {
  const sections: string[] = [];
  const finalSnippet = extractFinalSummarySnippet(modelText, 1200);
  if (finalSnippet) sections.push(finalSnippet);
  if (existsSync(worktreePath)) {
    const [st, diff] = await Promise.all([
      execCmd('git', ['status', '-sb'], { cwd: worktreePath }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' })),
      execCmd('git', ['diff', '--stat'], { cwd: worktreePath }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' })),
    ]);
    if (st.exitCode === 0 && st.stdout.trim()) sections.push(`git status:\n${st.stdout.trim().slice(0, 500)}`);
    if (diff.exitCode === 0 && diff.stdout.trim()) sections.push(`git diff --stat:\n${diff.stdout.trim().slice(0, 500)}`);
  } else {
    const headLog = await execCmd('git', ['log', '-n', '1', '--oneline'], { cwd: repoRoot }).catch(() => ({ exitCode: 1, stdout: '', stderr: '' }));
    if (headLog.exitCode === 0 && headLog.stdout.trim()) sections.push(`main HEAD:\n${headLog.stdout.trim().slice(0, 200)}`);
  }
  if (costCny !== null) sections.push(`workerCostCny: ¥${costCny.toFixed(4)}`);
  return sections.join('\n\n') || 'ACP worker completed with no output';
}

function sumOptionalCostCny(base: number | null, delta: number | null): number | null {
  const validDelta = typeof delta === 'number' && Number.isFinite(delta) && delta >= 0 ? delta : null;
  if (validDelta === null) return base;
  return Number(((base ?? 0) + validDelta).toFixed(4));
}

export const DEFAULT_MAX_SHIP_RECOVERY_ROUNDS = 3;

export async function finalizeWorkerRun(opts: {
  readonly wo: WorkOrderRecord;
  readonly repoRoot: string;
  readonly homeDir: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseMainHead: string | null;
  readonly acpSessionId: string | null;
  readonly activeAccountSlot: number | null;
  readonly activeModel: string | null;
  readonly modelText: string;
  readonly costCny: number | null;
  readonly allowAutoShip: boolean;
  readonly autoReplyNeedsInfo?: boolean;
  readonly replyOnShip?: boolean;
  readonly shipCommand: string | null | undefined;
  readonly verifyCommand?: string | null;
  readonly canAutoShipNow: boolean;
  readonly primaryThreadId: string | null;
  readonly store: DaemonStoreApi;
  readonly inbox: InboxAdminClient | null;
  readonly execCmd: ExecCmdFn;
  readonly logger?: DaemonLogger;
  readonly onPhaseChange?: (phase: WorkerLivePhase, activity: string) => void;
  readonly onIncident?: SelfHealIncidentHandler;
  readonly resolveConflict?: ConflictResolvePromptRunner;
  readonly repairDeployGate?: DeployGateRepairRunner;
  readonly maxShipRecoveryRounds?: number;
  readonly isAborted?: () => boolean;
  /** Present only when dispatch policy `highRiskReview` is on; gates the first auto-ship attempt. */
  readonly reviewHighRisk?: RiskReviewPromptRunner;
  readonly highRiskReviewModel?: string;
}): Promise<AcpWorkerRunResult> {
  const {
    wo, repoRoot, homeDir, worktreePath, branchName, baseMainHead, acpSessionId,
    activeAccountSlot, activeModel, modelText, costCny, allowAutoShip, shipCommand,
    canAutoShipNow, primaryThreadId, store, inbox, execCmd, logger, onPhaseChange, onIncident,
    resolveConflict, repairDeployGate, reviewHighRisk, highRiskReviewModel,
  } = opts;
  const autoReplyNeedsInfo = opts.autoReplyNeedsInfo ?? true;
  const readFreshWo = (): WorkOrderRecord => store.getWorkOrder(wo.id) ?? wo;
  const initialFreshWo = readFreshWo();
  if (isTerminalWorkOrderStatus(initialFreshWo.status)) {
    logger?.info('Skipping worker finalization because WorkOrder is already closed', {
      workOrderId: wo.id, status: initialFreshWo.status,
    });
    return {
      outcome: 'completed', workOrderId: wo.id, workOrder: initialFreshWo,
      worktreePath: initialFreshWo.worktreePath, acpSessionId: initialFreshWo.acpSessionId, costCny: null,
    };
  }
  const transcriptCostCny = await resolveAgySessionCostCny(acpSessionId, { homeDir, logger });
  const rpcRunCostCny = typeof costCny === 'number' && Number.isFinite(costCny) && costCny >= 0 ? costCny : null;
  const effectiveRunCostCny = transcriptCostCny !== null && (rpcRunCostCny === null || transcriptCostCny > rpcRunCostCny)
    ? transcriptCostCny
    : rpcRunCostCny;
  const rawSummary = await formatWorkerSummary(worktreePath, repoRoot, modelText, effectiveRunCostCny, execCmd);
  const existingCost = typeof initialFreshWo.workerCostCny === 'number' && Number.isFinite(initialFreshWo.workerCostCny) ? initialFreshWo.workerCostCny : null;
  const sameSession = Boolean(initialFreshWo.acpSessionId && acpSessionId && initialFreshWo.acpSessionId.trim() === acpSessionId.trim());
  const combinedRpcCost = sumOptionalCostCny(existingCost, rpcRunCostCny);
  let totalWorkerCostCny = sameSession
    ? (transcriptCostCny !== null ? Math.round(Math.max(combinedRpcCost ?? 0, transcriptCostCny) * 10_000) / 10_000 : combinedRpcCost)
    : sumOptionalCostCny(existingCost, effectiveRunCostCny);
  let runTotalCostCny = effectiveRunCostCny;

  const workerQuestion = extractWorkerQuestion(modelText);
  if (workerQuestion) {
    const freshBeforeQ = readFreshWo();
    if (isTerminalWorkOrderStatus(freshBeforeQ.status)) {
      return {
        outcome: 'completed', workOrderId: wo.id, workOrder: freshBeforeQ,
        worktreePath: freshBeforeQ.worktreePath, acpSessionId: freshBeforeQ.acpSessionId, costCny: runTotalCostCny,
      };
    }
    const targetTid = resolvePrimaryThreadId(freshBeforeQ) ?? primaryThreadId;
    let delivered = false;
    if (autoReplyNeedsInfo && inbox && targetTid) {
      delivered = await inbox.replyFeedback(targetTid, {
        body: workerQuestion.body,
        status: 'needs_info',
        ...(workerQuestion.quickReplies.length > 0 ? { quickReplies: workerQuestion.quickReplies } : {}),
      }).catch((err) => {
        logger?.warn('Worker QUESTION auto-reply failed; parking in needs_human', {
          workOrderId: wo.id, threadId: targetTid, error: err instanceof Error ? err.message : String(err),
        });
        return false;
      });
    }
    const keptWt = existsSync(worktreePath) ? worktreePath : null;
    const questionNote = delivered
      ? `[Worker 提出业务追问，已暂停发布并发送给用户：${workerQuestion.body}]`
      : `[Worker 提出业务追问，已暂停发布待人工确认：${workerQuestion.body}]`;
    const curForQ = readFreshWo();
    if (isTerminalWorkOrderStatus(curForQ.status)) {
      return {
        outcome: 'completed', workOrderId: wo.id, workOrder: curForQ,
        worktreePath: curForQ.worktreePath, acpSessionId: curForQ.acpSessionId, costCny: runTotalCostCny,
      };
    }
    const parked = store.upsertWorkOrder({
      id: curForQ.id, appId: curForQ.appId, title: curForQ.title,
      status: delivered ? 'needs_info' : 'needs_human',
      track: curForQ.track, worktreePath: keptWt, acpSessionId, sessionRef: acpSessionId,
      accountSlot: activeAccountSlot, workerModel: activeModel,
      workerCostCny: totalWorkerCostCny,
      workerSummary: `${rawSummary}\n\n${questionNote}`,
      workerError: null,
    });
    return { outcome: 'completed', workOrderId: wo.id, workOrder: parked, worktreePath: keptWt, acpSessionId, costCny };
  }

  const wtHeadBeforeClean = existsSync(worktreePath) ? await readGitHead(worktreePath, execCmd) : null;
  const hasWorkerCommit = Boolean(wtHeadBeforeClean && baseMainHead && wtHeadBeforeClean !== baseMainHead);
  const cleanup = await cleanupWorktreeIfSafe({ homeDir, repoRoot, worktreePath, branchName, baseHead: baseMainHead, execCmd, logger });

  const workerDefer = !hasWorkerCommit && cleanup.reason !== 'kept_unmerged'
    ? extractWorkerDeferToRequirement(modelText)
    : null;
  if (workerDefer) {
    const freshBeforeDefer = readFreshWo();
    if (isTerminalWorkOrderStatus(freshBeforeDefer.status)) {
      return {
        outcome: 'completed', workOrderId: wo.id, workOrder: freshBeforeDefer,
        worktreePath: freshBeforeDefer.worktreePath, acpSessionId: freshBeforeDefer.acpSessionId, costCny: runTotalCostCny,
      };
    }
    const nowIso = new Date().toISOString();
    const finalWt = cleanup.cleaned ? null : (existsSync(worktreePath) ? worktreePath : null);
    const { workOrder: deferredWo } = await closeWorkOrderAndSyncCloud({
      store,
      workOrderId: wo.id,
      fallbackWorkOrder: freshBeforeDefer,
      status: 'collected',
      kind: 'requirement',
      track: 'C',
      worktreePath: finalWt,
      acpSessionId,
      sessionRef: acpSessionId,
      accountSlot: activeAccountSlot,
      workerModel: activeModel,
      workerCostCny: totalWorkerCostCny,
      triageSummary: workerDefer.brief,
      workerSummary: `${rawSummary}\n\n[代码核查后转入需求池 · 0 提交 · 已附调查简报]`,
      workerError: null,
      updatedAt: nowIso,
      inbox,
      updateStatusPayload: {
        kind: 'requirement',
        status: 'open',
        aiSummary: workerDefer.brief,
        ...(workerDefer.topic ? { topic: workerDefer.topic } : {}),
        progressNote: '已收录至需求池，可随时继续补充资料',
        digestUpdatedAt: nowIso,
      },
      primaryReplyPayload: { body: workerDefer.userSummary, status: 'open' },
      flushNow: Boolean(inbox),
      logger,
    });
    return { outcome: 'completed', workOrderId: wo.id, workOrder: deferredWo, worktreePath: finalWt, acpSessionId, costCny: runTotalCostCny };
  }

  if (allowAutoShip && canAutoShipNow && cleanup.reason === 'kept_unmerged') {
    const freshBeforeShip = readFreshWo();
    if (isTerminalWorkOrderStatus(freshBeforeShip.status)) {
      return {
        outcome: 'completed', workOrderId: wo.id, workOrder: freshBeforeShip,
        worktreePath: freshBeforeShip.worktreePath, acpSessionId: freshBeforeShip.acpSessionId, costCny: runTotalCostCny,
      };
    }
    let shipSummary = rawSummary;
    if (reviewHighRisk) {
      const review = await runHighRiskDiffReview({
        workOrder: freshBeforeShip, worktreePath, baseRef: baseMainHead, execCmd, runPrompt: reviewHighRisk,
        model: highRiskReviewModel, logger,
        isFatalError: err => err instanceof WorkOrderCancelledError || err instanceof WorkOrderHandedOffError,
      });
      totalWorkerCostCny = sumOptionalCostCny(totalWorkerCostCny, review.costCny);
      runTotalCostCny = sumOptionalCostCny(runTotalCostCny, review.costCny);
      const reviewNote = formatRiskReviewNote(review);
      if (reviewNote) shipSummary = `${rawSummary}\n\n${reviewNote}`;
      if (review.outcome === 'blocked') {
        const cur = readFreshWo();
        if (isTerminalWorkOrderStatus(cur.status)) {
          return { outcome: 'completed', workOrderId: wo.id, workOrder: cur, worktreePath: cur.worktreePath, acpSessionId: cur.acpSessionId, costCny: runTotalCostCny };
        }
        const blockedWo = store.upsertWorkOrder({
          id: cur.id, appId: cur.appId, title: cur.title, status: 'ready_review', track: cur.track,
          worktreePath, acpSessionId, sessionRef: acpSessionId,
          accountSlot: activeAccountSlot, workerModel: activeModel,
          workerCostCny: totalWorkerCostCny, workerSummary: shipSummary,
          workerError: `高风险语义审查拦截：${review.reason ?? ''}`.slice(0, 1000),
        });
        return { outcome: 'completed', workOrderId: wo.id, workOrder: blockedWo, worktreePath, acpSessionId, costCny: runTotalCostCny };
      }
    }
    const persistVerifying = (summary: string): WorkOrderRecord => {
      const cur = readFreshWo();
      return store.upsertWorkOrder({
        id: cur.id, appId: cur.appId, title: cur.title, status: 'verifying', track: cur.track,
        worktreePath, acpSessionId, sessionRef: acpSessionId,
        accountSlot: activeAccountSlot, workerModel: activeModel,
        workerCostCny: totalWorkerCostCny, workerSummary: summary, workerError: null,
      });
    };
    const attemptShip = (targetWo: WorkOrderRecord) => shipWorkOrder({
      workOrder: targetWo, repoRoot, store, homeDir,
      shipCommand, inbox, execCmd, logger, waitForLock: true, fromWorkerHandoff: true,
      replyPrimaryThread: opts.replyOnShip,
      resolutionNote: extractUserFacingResolutionNote(modelText, targetWo.title, true),
    });

    onPhaseChange?.('shipping', '正在合入主分支并部署');
    let shipRes = await attemptShip(persistVerifying(shipSummary));
    const maxRecoveryRounds = Math.max(0, opts.maxShipRecoveryRounds ?? DEFAULT_MAX_SHIP_RECOVERY_ROUNDS);
    let recoveryRounds = 0;
    let recoveryErrorSuffix = '';

    while (!shipRes.ok && recoveryRounds < maxRecoveryRounds && !opts.isAborted?.()) {
      const curBeforeRecovery = readFreshWo();
      if (isTerminalWorkOrderStatus(curBeforeRecovery.status)) break;

      if (shipRes.code === 'merge_conflict' && shipRes.conflictSource === 'branch_merge' && shipRes.mainBranch && resolveConflict) {
        const targetFiles = shipRes.conflictFiles ?? [];
        onPhaseChange?.('resolving_conflict', targetFiles.length > 0
          ? `原会话解冲突（第 ${recoveryRounds + 1} 轮 · ${targetFiles.length} 个文件）`
          : `原会话解冲突（第 ${recoveryRounds + 1} 轮）`);
        const resolveRes = await runWorktreeConflictResolution({
          workOrder: curBeforeRecovery,
          worktreePath,
          branchName,
          mainBranch: shipRes.mainBranch,
          targetRef: shipRes.conflictTargetRef,
          initialConflictFiles: targetFiles,
          verifyCommand: opts.verifyCommand,
          execCmd,
          runPrompt: resolveConflict,
          logger,
        });
        totalWorkerCostCny = sumOptionalCostCny(totalWorkerCostCny, resolveRes.costCny);
        runTotalCostCny = sumOptionalCostCny(runTotalCostCny, resolveRes.costCny);
        if (!resolveRes.ok) {
          recoveryErrorSuffix = resolveRes.reason ? `（原会话解冲突未通过：${resolveRes.reason}）` : '';
          break;
        }
        recoveryRounds += 1;
        if (resolveRes.method === 'acp_resolved') {
          shipSummary = `${shipSummary}\n\n[原会话已解决合并冲突（${resolveRes.conflictFiles.join(', ')}）并重试部署]`;
        }
        onPhaseChange?.('shipping', '冲突已解决，重新合入主分支并部署');
        shipRes = await attemptShip(persistVerifying(shipSummary));
        continue;
      }

      if (repairDeployGate && isFixableDeployGateFailure(shipRes)) {
        onPhaseChange?.('running', `部署门禁拦截，原会话热缓存自修（第 ${recoveryRounds + 1} 轮）`);
        const rep = await runDeployGateSelfRepair({
          workOrderId: wo.id, worktreePath, branchName, shipRes, runRepair: repairDeployGate, execCmd, logger,
        });
        totalWorkerCostCny = sumOptionalCostCny(totalWorkerCostCny, rep.costCny);
        runTotalCostCny = sumOptionalCostCny(runTotalCostCny, rep.costCny);
        if (!rep.ok) {
          recoveryErrorSuffix = rep.reason ? `（原会话门禁自修未通过：${rep.reason}）` : '';
          break;
        }
        recoveryRounds += 1;
        shipSummary = `${shipSummary}\n\n[部署门禁未通过，已由原会话自动修复 ${recoveryRounds} 轮并重试部署]`;
        onPhaseChange?.('shipping', '门禁自修已提交，重新合入并部署');
        shipRes = await attemptShip(persistVerifying(shipSummary));
        continue;
      }

      break;
    }

    if (!shipRes.ok && !recoveryErrorSuffix && recoveryRounds >= maxRecoveryRounds && maxRecoveryRounds > 0) {
      recoveryErrorSuffix = `（已自动重试 ${recoveryRounds} 轮仍未收敛，自动合入已暂停，需人工接管）`;
    }
    if (shipRes.ok) {
      return {
        outcome: 'completed', workOrderId: wo.id, workOrder: shipRes.workOrder,
        worktreePath: shipRes.workOrder.worktreePath, acpSessionId, costCny: runTotalCostCny,
      };
    }
    const curAfterFail = readFreshWo();
    if (isTerminalWorkOrderStatus(curAfterFail.status)) {
      return {
        outcome: 'completed', workOrderId: wo.id, workOrder: curAfterFail,
        worktreePath: curAfterFail.worktreePath, acpSessionId: curAfterFail.acpSessionId, costCny: runTotalCostCny,
      };
    }
    const shipErrorSummary = `${shipRes.message}${recoveryErrorSuffix}`.slice(0, 1000);
    const shipNote = shipRes.code === 'deploy_failed'
      ? `[自动部署失败，已保留待处理：${shipErrorSummary}]`
      : `[待人工合入：${shipErrorSummary}]`;
    const persistedWorkerError = shipRes.code === 'deploy_failed'
      ? (shipRes.workOrder.workerError ?? shipErrorSummary)
      : shipErrorSummary;
    const reviewWo = store.upsertWorkOrder({
      id: curAfterFail.id, appId: curAfterFail.appId, title: curAfterFail.title, status: 'ready_review', track: curAfterFail.track,
      worktreePath: shipRes.workOrder.worktreePath, acpSessionId, sessionRef: acpSessionId,
      accountSlot: activeAccountSlot, workerModel: activeModel,
      workerCostCny: totalWorkerCostCny,
      workerSummary: `${shipSummary}\n\n${shipNote}`,
      workerError: persistedWorkerError.slice(0, 1000),
    });
    if (shipRes.code === 'deploy_failed' || shipRes.code === 'merge_conflict') {
      emitSelfHealIncident(onIncident, {
        kind: 'auto_ship_failed', appId: curAfterFail.appId, workOrderId: wo.id, threadId: resolvePrimaryThreadId(curAfterFail) ?? primaryThreadId,
        title: curAfterFail.title, targetRepoRoot: repoRoot, worktreePath: reviewWo.worktreePath,
        acpSessionId, accountSlot: activeAccountSlot, workerModel: activeModel,
        shipCode: shipRes.code, error: shipErrorSummary, detail: shipRes.outputTail,
      }, logger);
    }
    return { outcome: 'completed', workOrderId: wo.id, workOrder: reviewWo, worktreePath: reviewWo.worktreePath, acpSessionId, costCny: runTotalCostCny };
  }

  const noCodeResolution = !hasWorkerCommit && cleanup.cleaned
    && (cleanup.reason === 'empty_and_cleaned' || cleanup.reason === 'merged_and_cleaned')
    ? extractNoCodeResolution(modelText)
    : null;
  if (allowAutoShip && canAutoShipNow && noCodeResolution) {
    const freshBeforeNoCode = readFreshWo();
    if (isTerminalWorkOrderStatus(freshBeforeNoCode.status)) {
      return {
        outcome: 'completed', workOrderId: wo.id, workOrder: freshBeforeNoCode,
        worktreePath: freshBeforeNoCode.worktreePath, acpSessionId: freshBeforeNoCode.acpSessionId, costCny: runTotalCostCny,
      };
    }
    const { workOrder: resolvedWo } = await closeWorkOrderAndSyncCloud({
      store,
      workOrderId: wo.id,
      fallbackWorkOrder: freshBeforeNoCode,
      status: 'shipped',
      worktreePath: null,
      acpSessionId,
      sessionRef: acpSessionId,
      accountSlot: activeAccountSlot,
      workerModel: activeModel,
      workerCostCny: totalWorkerCostCny,
      workerSummary: `${rawSummary}\n\n[无需改代码 · 已自动回复排查结论并结单]`,
      workerError: null,
      inbox,
      primaryReplyPayload: { body: noCodeResolution, status: 'resolved' },
      updateStatusPayload: { status: 'resolved', resolutionNote: noCodeResolution },
      updateStatusSecondaryOnly: true,
      flushNow: Boolean(inbox),
      logger,
    });
    return { outcome: 'completed', workOrderId: wo.id, workOrder: resolvedWo, worktreePath: null, acpSessionId, costCny: runTotalCostCny };
  }

  const afterMainHead = await readGitHead(repoRoot, execCmd);
  const mergedOnMain = Boolean(
    allowAutoShip && cleanup.cleaned && cleanup.mergedIntoHead
    && (hasWorkerCommit || (cleanup.reason === 'already_removed' && baseMainHead && afterMainHead && afterMainHead !== baseMainHead)),
  );
  const freshBeforeFallback = readFreshWo();
  if (isTerminalWorkOrderStatus(freshBeforeFallback.status)) {
    return {
      outcome: 'completed', workOrderId: wo.id, workOrder: freshBeforeFallback,
      worktreePath: freshBeforeFallback.worktreePath, acpSessionId: freshBeforeFallback.acpSessionId, costCny: runTotalCostCny,
    };
  }
  const fallbackPrimaryTid = resolvePrimaryThreadId(freshBeforeFallback) ?? primaryThreadId;
  let cloudStatus: string | null = null;
  if (inbox && fallbackPrimaryTid) {
    try { cloudStatus = (await inbox.getFeedback(fallbackPrimaryTid))?.status ?? null; } catch {}
  }
  const finalStatus: WorkOrderStatus = mergedOnMain || cloudStatus === 'resolved'
    ? 'shipped'
    : (cloudStatus === 'wontfix' ? 'dropped' : 'ready_review');
  const finalWorktreePath = cleanup.cleaned ? null : worktreePath;
  const cleanupNote = cleanup.cleaned
    ? (mergedOnMain ? '[已合入主分支并自动清理 worktree]' : '[worktree 已自动清理]')
    : '';
  const workerSummary = cleanupNote ? `${rawSummary}\n\n${cleanupNote}` : rawSummary;
  if (mergedOnMain && cloudStatus !== 'resolved' && (inbox || store.enqueueOutbox)) {
    const note = extractUserFacingResolutionNote(modelText, freshBeforeFallback.title, true);
    const { workOrder: shippedWo } = await closeWorkOrderAndSyncCloud({
      store,
      workOrderId: wo.id,
      fallbackWorkOrder: freshBeforeFallback,
      status: 'shipped',
      worktreePath: finalWorktreePath,
      acpSessionId,
      sessionRef: acpSessionId,
      accountSlot: activeAccountSlot,
      workerModel: activeModel,
      workerCostCny: totalWorkerCostCny,
      workerSummary,
      workerError: null,
      inbox,
      updateStatusPayload: { status: 'resolved', resolutionNote: note },
      flushNow: Boolean(inbox),
      logger,
    });
    return { outcome: 'completed', workOrderId: wo.id, workOrder: shippedWo, worktreePath: finalWorktreePath, acpSessionId, costCny: runTotalCostCny };
  }
  const updated = store.upsertWorkOrder({
    id: freshBeforeFallback.id, appId: freshBeforeFallback.appId, title: freshBeforeFallback.title, status: finalStatus, track: freshBeforeFallback.track,
    worktreePath: finalWorktreePath, acpSessionId, sessionRef: acpSessionId,
    accountSlot: activeAccountSlot, workerModel: activeModel,
    workerCostCny: totalWorkerCostCny, workerSummary, workerError: null,
  });
  return { outcome: 'completed', workOrderId: wo.id, workOrder: updated, worktreePath: finalWorktreePath, acpSessionId, costCny };
}

export async function persistWorkerFailure(opts: {
  readonly wo: WorkOrderRecord;
  readonly wasCancelled: boolean;
  readonly errorMsg: string;
  readonly worktreePath: string | null;
  readonly acpSessionId: string | null;
  readonly executionResolved: boolean;
  readonly activeAccountSlot: number | null;
  readonly activeModel: string | null;
  readonly store: DaemonStoreApi;
  readonly execCmd: ExecCmdFn;
  readonly logger?: DaemonLogger;
}): Promise<AcpWorkerRunResult> {
  const { wo, wasCancelled, errorMsg, worktreePath, acpSessionId, executionResolved, activeAccountSlot, activeModel, store, execCmd, logger } = opts;
  let updated = wo;
  try {
    const current = store.getWorkOrder(wo.id);
    if (!wasCancelled && current && (current.status === 'shipped' || current.status === 'dropped')) {
      return { outcome: 'completed', workOrderId: wo.id, workOrder: current, worktreePath: current.worktreePath, acpSessionId: current.acpSessionId, costCny: null };
    }
    const wtExists = Boolean(worktreePath && existsSync(worktreePath));
    const partialSummary = wtExists ? await capturePartialWorktreeSummary(worktreePath!, execCmd) : null;
    updated = store.upsertWorkOrder({
      id: wo.id, appId: wo.appId, title: wo.title, status: 'needs_human', track: wo.track,
      ...(wtExists ? { worktreePath } : {}),
      ...(acpSessionId ? { acpSessionId, sessionRef: acpSessionId } : {}),
      ...(executionResolved ? { accountSlot: activeAccountSlot, workerModel: activeModel } : {}),
      ...(partialSummary ? { workerSummary: partialSummary } : {}),
      workerError: errorMsg.slice(0, 1000),
    });
  } catch (storeErr) {
    logger?.warn('Failed to persist ACP worker failure status', {
      appId: wo.appId, workOrderId: wo.id, error: storeErr instanceof Error ? storeErr.message : String(storeErr),
    });
  }
  return { outcome: 'failed', workOrderId: wo.id, workOrder: updated, worktreePath, acpSessionId, costCny: null, error: errorMsg };
}

export async function cleanupWorkOrderWorktreeIfSafe(
  wo: WorkOrderRecord,
  opts: { readonly repoRoot: string; readonly store: DaemonStoreApi; readonly homeDir?: string; readonly execCmd?: ExecCmdFn; readonly logger?: DaemonLogger },
): Promise<{ readonly workOrder: WorkOrderRecord; readonly cleanup: WorktreeCleanupResult | null }> {
  if (!wo.worktreePath) return { workOrder: wo, cleanup: null };
  const cleanup = await cleanupWorktreeIfSafe({
    homeDir: opts.homeDir ?? resolveHomeDir(), repoRoot: opts.repoRoot, worktreePath: wo.worktreePath,
    branchName: sanitizeWorktreeBranch(wo.id), execCmd: opts.execCmd ?? defaultExecCmd, logger: opts.logger,
  });
  if (!cleanup.cleaned) return { workOrder: wo, cleanup };
  const updated = opts.store.upsertWorkOrder({
    id: wo.id, appId: wo.appId, title: wo.title, status: wo.status, track: wo.track, worktreePath: null,
  });
  return { workOrder: updated, cleanup };
}
