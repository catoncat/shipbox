import type { FeedbackSummaryItem, RequirementPriority, RequirementsDigestResponse } from '@shipbox/core';
import type { AcpContentBlock, AcpTriageSessionPool } from './acp-client';
import { detectAcpSoftFailure } from './execution';
import {
  fetchThreadImageBlocks, formatFeedbackAttachmentsLines, formatFeedbackConversationLines,
} from './feedback-media';
import type { FeedbackDetail, InboxAdminClient } from './plugin-acp-triage';
import type { DaemonLogger, DaemonStoreApi, WorkOrderRecord } from './types';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const MAX_TOPIC_CHARS = 30;
const MAX_SUMMARY_CHARS = 400;
const MAX_RELATED_IDS = 10;
const VALID_PRIORITIES = new Set<string>(['high', 'medium', 'low']);
const PLACEHOLDER_RE = /^(?:<.+>|none|null|n\/a|无|tbd|todo)$/i;
const PRIORITY_RANK: Readonly<Record<string, number>> = { high: 0, medium: 1, low: 2 };

export interface RequirementDigestOutput {
  readonly topic: string | null;
  readonly priority: RequirementPriority;
  readonly aiSummary: string;
  readonly relatedIds: readonly string[];
  readonly digestUpdatedAt: string;
}

export interface RequirementDigestPromptInput {
  readonly workOrder: WorkOrderRecord;
  readonly threadId: string;
  readonly feedback: FeedbackDetail | null;
  readonly contextDigest: RequirementsDigestResponse | null;
  readonly imageManifestLines?: readonly string[];
}

export interface RunRequirementDigestOptions {
  readonly workOrder: WorkOrderRecord;
  readonly threadId: string;
  readonly feedback?: FeedbackDetail | null;
  readonly store: DaemonStoreApi;
  readonly inbox?: InboxAdminClient | null;
  readonly triagePool?: AcpTriageSessionPool | null;
  readonly model: string;
  readonly cwd: string;
  readonly maxSessionTurns?: number;
  readonly includeScreenshot?: boolean;
  readonly logger?: DaemonLogger;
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

const cleanOneLine = (raw: unknown, maxLen: number): string =>
  typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, maxLen) : '';

const cleanMultiline = (raw: unknown, maxLen: number): string =>
  typeof raw === 'string'
    ? raw.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, maxLen)
    : '';

const sumCostCny = (prev: number | null | undefined, delta: number | null): number | null =>
  delta !== null && Number.isFinite(delta)
    ? Math.round(((prev ?? 0) + delta) * 10_000) / 10_000
    : (prev ?? null);

const priorityRank = (p: string | null | undefined): number =>
  p && p in PRIORITY_RANK ? PRIORITY_RANK[p]! : 3;

const priorityLabel = (p: string | null | undefined): string =>
  p === 'high' ? '高(high)' : p === 'medium' ? '中(medium)' : p === 'low' ? '低(low)' : '未定';

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const fenced = /```(?:json)?\s*\r?\n([\s\S]*?)```/i.exec(trimmed);
  const candidates = [fenced?.[1]?.trim(), trimmed];
  const [firstBrace, lastBrace] = [trimmed.indexOf('{'), trimmed.lastIndexOf('}')];
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  for (const cand of candidates) {
    if (!cand) continue;
    try {
      const parsed = JSON.parse(cand) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {}
  }
  return null;
}

export function buildRequirementDigestSystemPrompt(): string {
  return [
    'You are the Shipbox read-only Requirement Digest curator.',
    'STRICT RULE: NEVER invoke tools, read files, inspect repositories, or run shell commands.',
    'Do NOT write code, propose auto-shipping, or draft clarification questions for reporters.',
    'Reply with ONLY one strict JSON object matching this exact schema (no markdown explanation outside JSON):',
    '{',
    '  "topic": "<=30字中文主题归类或null",',
    '  "priority": "high" | "medium" | "low",',
    '  "aiSummary": "<=400字中文整理摘要，依次概括：核心诉求、不同人补充要点（带人名）、附件线索、待人工拍板的问题、与在途/历史的重叠说明",',
    '  "relatedIds": ["fb_..."]',
    '}',
    'Rules:',
    '- topic: concise <=30-char category label (e.g. 排班规则, 报表导出), or null if unclear.',
    '- priority: high (broad/blocking workflow pain or multi-person consensus), medium (useful improvement), low (nice-to-have / early inspiration).',
    '- aiSummary: objective, plain Chinese, <=400 chars.',
    '- relatedIds: ONLY exact IDs copied from otherActiveRequirements / inFlightFeedback / recentHistory below, NEVER invent IDs, NEVER include the target thread ID itself, max 10 items.',
  ].join('\n');
}

export function buildRequirementDigestUserPrompt(input: RequirementDigestPromptInput): string {
  const { workOrder, threadId, feedback, contextDigest, imageManifestLines } = input;
  const title = cleanOneLine(feedback?.title || workOrder.title, 160) || threadId;
  const route = cleanOneLine(feedback?.route, 160);
  const contributors = feedback?.contributors?.filter(Boolean) ?? [];
  const lines: string[] = [
    '[Target Requirement]',
    `id: ${threadId}`,
    `appId: ${workOrder.appId}`,
    `title: ${title}`,
    route ? `route: ${route}` : '',
    feedback?.author ? `author: ${cleanOneLine(feedback.author, 60)}` : '',
    contributors.length > 0 ? `contributors: ${contributors.join(', ')}` : '',
    feedback?.topic ? `existingTopic: ${cleanOneLine(feedback.topic, 60)}` : '',
    feedback?.priority ? `existingPriority: ${feedback.priority}` : '',
    feedback?.aiSummary ? `existingAiSummary: ${cleanOneLine(feedback.aiSummary, 400)}` : '',
  ].filter(Boolean);

  const convLines = formatFeedbackConversationLines(feedback, {
    maxMessages: 30,
    maxBodyChars: 500,
    header: 'messages (chronological):',
  });
  if (convLines.length > 0) {
    lines.push(...convLines);
  } else if (feedback?.message) {
    lines.push(`message: ${cleanMultiline(feedback.message, 1500)}`);
  }

  lines.push(...formatFeedbackAttachmentsLines(feedback));
  if (imageManifestLines?.length) lines.push(...imageManifestLines);

  const otherReqs = (contextDigest?.requirements ?? []).filter(r => r.id !== threadId);
  lines.push('', `otherActiveRequirements (${otherReqs.length}):`);
  if (otherReqs.length === 0) {
    lines.push('(none)');
  } else {
    for (const r of otherReqs.slice(0, 60)) {
      const topic = r.topic ? ` topic=${cleanOneLine(r.topic, 30)}` : '';
      const prio = r.priority ? ` priority=${r.priority}` : '';
      const sum = r.aiSummary ? ` | summary=${cleanOneLine(r.aiSummary, 140)}` : '';
      lines.push(`- ${r.id}${topic}${prio} | title=${cleanOneLine(r.title, 100)}${sum}`);
    }
  }

  const inFlight = (contextDigest?.inFlight ?? []).filter(f => f.id !== threadId);
  lines.push('', `inFlightFeedback (${inFlight.length}):`);
  if (inFlight.length === 0) {
    lines.push('(none)');
  } else {
    for (const f of inFlight.slice(0, 60)) {
      const rt = f.route ? ` route=${cleanOneLine(f.route, 80)}` : '';
      lines.push(`- ${f.id} [${f.status}]${rt} | title=${cleanOneLine(f.title, 100)}`);
    }
  }

  const history = (contextDigest?.recentHistory ?? []).filter(h => h.id !== threadId);
  lines.push('', `recentHistory (${history.length}):`);
  if (history.length === 0) {
    lines.push('(none)');
  } else {
    for (const h of history.slice(0, 40)) {
      const kind = h.kind === 'requirement' ? 'requirement' : 'feedback';
      const note = h.resolutionNotePreview ? ` | note=${cleanOneLine(h.resolutionNotePreview, 140)}` : '';
      const commit = h.resolvedCommit ? ` | commit=${cleanOneLine(h.resolvedCommit, 20)}` : '';
      lines.push(`- ${h.id} [${kind}/${h.status}] title=${cleanOneLine(h.title, 100)}${note}${commit}`);
    }
  }

  return lines.join('\n');
}

export function collectKnownDigestIds(
  contextDigest: RequirementsDigestResponse | null | undefined,
  selfId: string,
): Set<string> {
  const ids = new Set<string>();
  if (!contextDigest) return ids;
  for (const list of [contextDigest.requirements, contextDigest.inFlight, contextDigest.recentHistory]) {
    for (const item of list ?? []) {
      const id = typeof item?.id === 'string' ? item.id.trim() : '';
      if (id && id !== selfId && SAFE_ID_RE.test(id)) ids.add(id);
    }
  }
  return ids;
}

export function parseRequirementDigestOutput(
  rawText: string,
  opts: {
    readonly selfId: string;
    readonly knownIds: ReadonlySet<string>;
    readonly nowIso?: string;
  },
): RequirementDigestOutput {
  const obj = extractJsonObject(rawText);
  if (!obj) throw new Error('Requirement digest output did not contain a valid JSON object');

  const rawTopic = obj.topic === null || obj.topic === undefined ? '' : cleanOneLine(obj.topic, MAX_TOPIC_CHARS);
  const topic = rawTopic && !PLACEHOLDER_RE.test(rawTopic) ? rawTopic : null;

  const rawPriority = typeof obj.priority === 'string' ? obj.priority.trim().toLowerCase() : '';
  const priority: RequirementPriority = VALID_PRIORITIES.has(rawPriority)
    ? (rawPriority as RequirementPriority)
    : 'medium';

  const aiSummary = cleanMultiline(obj.aiSummary, MAX_SUMMARY_CHARS);
  if (!aiSummary || PLACEHOLDER_RE.test(aiSummary)) {
    throw new Error('Requirement digest output missing non-empty aiSummary');
  }

  const seen = new Set<string>();
  const relatedIds: string[] = [];
  if (Array.isArray(obj.relatedIds)) {
    for (const rawId of obj.relatedIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!id || id === opts.selfId || seen.has(id) || !SAFE_ID_RE.test(id)) continue;
      if (!opts.knownIds.has(id)) continue;
      seen.add(id);
      relatedIds.push(id);
      if (relatedIds.length >= MAX_RELATED_IDS) break;
    }
  }

  return {
    topic,
    priority,
    aiSummary,
    relatedIds,
    digestUpdatedAt: opts.nowIso ?? new Date().toISOString(),
  };
}

export async function runRequirementDigest(opts: RunRequirementDigestOptions): Promise<RunRequirementDigestResult> {
  if (!opts.triagePool) {
    return { ok: false, workOrder: opts.workOrder, digest: null, costCny: null, error: 'ACP triage pool unavailable' };
  }
  const { workOrder, threadId, inbox, logger } = opts;
  try {
    let feedback = opts.feedback ?? null;
    if (!feedback && inbox) {
      feedback = await inbox.getFeedback(threadId).catch(err => {
        logger?.warn('Requirement digest failed to fetch feedback detail', {
          workOrderId: workOrder.id, threadId, error: err instanceof Error ? err.message : String(err),
        });
        return null;
      });
    }
    const contextDigest = inbox?.getRequirementsDigest
      ? await inbox.getRequirementsDigest({ appId: workOrder.appId, limit: 80, historyLimit: 30 }).catch(err => {
        logger?.warn('Requirement digest failed to fetch requirements context', {
          appId: workOrder.appId, error: err instanceof Error ? err.message : String(err),
        });
        return null;
      })
      : null;

    const media = opts.includeScreenshot !== false && inbox && feedback
      ? await fetchThreadImageBlocks(inbox, threadId, feedback, logger)
      : null;

    const blocks: AcpContentBlock[] = [{
      type: 'text',
      text: buildRequirementDigestUserPrompt({
        workOrder,
        threadId,
        feedback,
        contextDigest,
        ...(media?.manifestLines.length ? { imageManifestLines: media.manifestLines } : {}),
      }),
    }];
    if (media?.imageBlocks.length) blocks.push(...media.imageBlocks);

    const res = await opts.triagePool.prompt({
      appId: workOrder.appId,
      cwd: opts.cwd,
      model: opts.model,
      systemPromptAppend: buildRequirementDigestSystemPrompt(),
      maxSessionTurns: opts.maxSessionTurns ?? 15,
      blocks,
    });
    const softFailure = detectAcpSoftFailure(res.text);
    if (softFailure) throw new Error(softFailure);

    const knownIds = collectKnownDigestIds(contextDigest, threadId);
    const digest = parseRequirementDigestOutput(res.text, {
      selfId: threadId,
      knownIds,
      nowIso: opts.nowIso,
    });

    if (inbox) {
      const patched = await inbox.updateFeedbackStatus(threadId, {
        topic: digest.topic,
        priority: digest.priority,
        aiSummary: digest.aiSummary,
        relatedIds: [...digest.relatedIds],
        digestUpdatedAt: digest.digestUpdatedAt,
      }).catch(err => {
        logger?.warn('Failed to patch requirement digest to cloud', {
          workOrderId: workOrder.id, threadId, error: err instanceof Error ? err.message : String(err),
        });
        return false;
      });
      if (!patched) {
        logger?.warn('Cloud rejected requirement digest patch; keeping local summary', {
          workOrderId: workOrder.id, threadId,
        });
      }
    }

    const latest = opts.store.getWorkOrder(workOrder.id) ?? workOrder;
    const nextCost = sumCostCny(latest.triageCostCny, res.costCny);
    const updated = opts.store.upsertWorkOrder({
      id: latest.id,
      appId: latest.appId,
      title: latest.title,
      kind: latest.kind ?? 'requirement',
      status: latest.status,
      track: latest.track,
      triageSummary: digest.aiSummary,
      triageModel: opts.model,
      ...(nextCost !== null ? { triageCostCny: nextCost } : {}),
      // Preserve updatedAt so curation-only writes do not falsely re-trigger needsDigest.
      updatedAt: latest.updatedAt,
    });
    return { ok: true, workOrder: updated, digest, costCny: res.costCny };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger?.warn('Requirement digest failed; keeping work order calm in collected state', {
      workOrderId: workOrder.id, threadId, error,
    });
    return { ok: false, workOrder, digest: null, costCny: null, error };
  }
}

function isDigestStale(updatedAt: string, digestUpdatedAt: string | null | undefined): boolean {
  if (!digestUpdatedAt) return true;
  const [updMs, digMs] = [Date.parse(updatedAt), Date.parse(digestUpdatedAt)];
  if (!Number.isFinite(digMs)) return true;
  return Number.isFinite(updMs) && updMs > digMs;
}

function appendContextSections(lines: string[], digest: RequirementsDigestResponse | null, skipId?: string): void {
  const inFlight = (digest?.inFlight ?? []).filter(f => f.id !== skipId);
  lines.push('## In-Flight Feedback (在途问题/功能工单)', '');
  if (inFlight.length === 0) {
    lines.push('(none)', '');
  } else {
    for (const f of inFlight) {
      lines.push(`- \`${f.id}\` [${f.status}] ${cleanOneLine(f.title, 120)}${f.route ? ` (${f.route})` : ''}`);
    }
    lines.push('');
  }
  const history = (digest?.recentHistory ?? []).filter(h => h.id !== skipId);
  lines.push('## Recent Resolved / Wontfix History (近期历史结单)', '');
  if (history.length === 0) {
    lines.push('(none)', '');
  } else {
    for (const h of history) {
      const kind = h.kind === 'requirement' ? '需求' : '工单';
      const note = h.resolutionNotePreview ? ` — ${cleanOneLine(h.resolutionNotePreview, 160)}` : '';
      const commit = h.resolvedCommit ? ` (\`${cleanOneLine(h.resolvedCommit, 16)}\`)` : '';
      lines.push(`- \`${h.id}\` [${kind}/${h.status}] ${cleanOneLine(h.title, 120)}${note}${commit}`);
    }
    lines.push('');
  }
}

export function buildRequirementsBriefMarkdown(input: RequirementsBriefInput): {
  readonly markdown: string;
  readonly count: number;
} {
  const cloudById = new Map<string, FeedbackSummaryItem>();
  for (const item of input.digest?.requirements ?? []) cloudById.set(item.id, item);

  const lines: string[] = [];
  if (input.focusWorkOrder) {
    const wo = input.focusWorkOrder;
    const tid = wo.primaryThreadId ?? wo.threadIds[0] ?? wo.id;
    const fb = input.focusFeedback;
    const cloud = fb ?? cloudById.get(tid) ?? null;
    const contributors = cloud?.contributors?.filter(Boolean) ?? [];
    const relatedIds = cloud?.relatedIds?.filter(Boolean) ?? [];
    const stale = isDigestStale(cloud?.updatedAt ?? wo.updatedAt, cloud?.digestUpdatedAt);

    lines.push(
      `# Shipbox Requirement Focus Brief — ${cleanOneLine(cloud?.title || wo.title, 140)}`,
      '',
      `- generatedAt: ${new Date().toISOString()}`,
      `- appId: ${wo.appId}`,
      `- repoRoot: ${input.repoRoot}`,
      `- workOrderId: ${wo.id}`,
      `- threadId: ${tid}`,
      `- status: ${wo.status} | topic: ${cloud?.topic || '(未归类)'} | priority: ${priorityLabel(cloud?.priority)} | needsDigest: ${stale ? '是' : '否'}`,
      `- contributors: ${contributors.join('、') || cloud?.author || '(未知)'}`,
      `- messages: ${cloud?.messageCount ?? fb?.messages?.length ?? 1} | attachments: ${cloud?.evidenceCount ?? 0}`,
      relatedIds.length > 0 ? `- relatedIds: ${relatedIds.join(', ')}` : '- relatedIds: (none)',
      '',
      '## AI 整理摘要 / 调查简报',
      '',
      cloud?.aiSummary || wo.triageSummary || '(尚未整理)',
      '',
      '## 完整多方补充记录',
      '',
    );
    const msgs = fb?.messages ?? [];
    if (msgs.length > 0) {
      for (const m of msgs) {
        lines.push(`### [${m.role}] ${cleanOneLine(m.author, 60) || 'unknown'} (${m.createdAt})`);
        lines.push(m.body.trim() || '(空文本)');
        const evLines = (m.evidences ?? [])
          .filter(ev => ev.asset?.id)
          .map(ev => `- 附件: ${ev.asset!.originalName || ev.asset!.id} (${ev.asset!.ext}, id=\`${ev.asset!.id}\`)${ev.note ? ` — ${cleanOneLine(ev.note, 120)}` : ''}`);
        if (evLines.length > 0) lines.push('', ...evLines);
        lines.push('');
      }
    } else if (fb?.message) {
      lines.push(fb.message.trim(), '');
    } else {
      lines.push('(云端详情暂不可用，请调用 MCP feedback_get 拉取最新对话与附件)', '');
    }
    const attLines = formatFeedbackAttachmentsLines(fb);
    if (attLines.length > 0) lines.push('## 附件清单', '', ...attLines, '');

    const otherReqs = (input.digest?.requirements ?? []).filter(r => r.id !== tid);
    if (otherReqs.length > 0) {
      lines.push('## 其他活跃需求（供关联参考）', '');
      for (const r of otherReqs.slice(0, 30)) {
        lines.push(`- \`${r.id}\` [${priorityLabel(r.priority)}${r.topic ? ` · ${r.topic}` : ''}] ${cleanOneLine(r.title, 100)}`);
      }
      lines.push('');
    }
    appendContextSections(lines, input.digest, tid);
    return { markdown: lines.join('\n'), count: 1 };
  }

  type PoolEntry = {
    readonly id: string;
    readonly workOrderId: string | null;
    readonly appId: string;
    readonly title: string;
    readonly topic: string | null;
    readonly priority: string | null;
    readonly aiSummary: string | null;
    readonly relatedIds: readonly string[];
    readonly contributors: readonly string[];
    readonly messageCount?: number;
    readonly evidenceCount?: number;
    readonly updatedAt: string;
    readonly digestUpdatedAt: string | null;
  };
  const entries = new Map<string, PoolEntry>();
  for (const r of input.digest?.requirements ?? []) {
    entries.set(r.id, {
      id: r.id, workOrderId: null, appId: r.appId, title: r.title,
      topic: r.topic ?? null, priority: r.priority ?? null, aiSummary: r.aiSummary ?? null,
      relatedIds: r.relatedIds ?? [], contributors: r.contributors ?? (r.author ? [r.author] : []),
      messageCount: r.messageCount, evidenceCount: r.evidenceCount,
      updatedAt: r.updatedAt, digestUpdatedAt: r.digestUpdatedAt ?? null,
    });
  }
  for (const wo of input.localRequirements) {
    const tid = wo.primaryThreadId ?? wo.threadIds[0] ?? wo.id;
    const prev = entries.get(tid);
    if (prev) {
      entries.set(tid, { ...prev, workOrderId: wo.id, aiSummary: prev.aiSummary ?? wo.triageSummary });
    } else {
      entries.set(tid, {
        id: tid, workOrderId: wo.id, appId: wo.appId, title: wo.title,
        topic: null, priority: null, aiSummary: wo.triageSummary,
        relatedIds: [], contributors: [], updatedAt: wo.updatedAt, digestUpdatedAt: null,
      });
    }
  }
  const ordered = [...entries.values()].sort((a, b) =>
    (priorityRank(a.priority) - priorityRank(b.priority))
    || ((Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
    || a.id.localeCompare(b.id));

  lines.push(
    '# Shipbox Requirements Pool Briefing',
    '',
    `- generatedAt: ${new Date().toISOString()}`,
    `- appId: ${input.appId || 'all'}`,
    `- repoRoot: ${input.repoRoot}`,
    `- activeRequirements: ${ordered.length}`,
    `- inFlightFeedback: ${input.digest?.inFlight.length ?? 0}`,
    `- recentHistory: ${input.digest?.recentHistory.length ?? 0}`,
    '',
    '## Active Requirements (按优先级与更新时间排序)',
    '',
  );
  if (ordered.length === 0) {
    lines.push('(none)', '');
  } else {
    for (const item of ordered) {
      const stale = isDigestStale(item.updatedAt, item.digestUpdatedAt);
      lines.push(`### ${item.id}${item.workOrderId ? ` (${item.workOrderId})` : ''} — ${cleanOneLine(item.title, 120)}`);
      lines.push(`- appId: ${item.appId} | priority: ${priorityLabel(item.priority)} | topic: ${item.topic || '(未归类)'} | needsDigest: ${stale ? '待整理' : '已整理'}`);
      const stats: string[] = [];
      if (item.contributors.length > 0) stats.push(`参与人: ${item.contributors.join('、')} (${item.contributors.length}人)`);
      if (item.messageCount !== undefined) stats.push(`消息: ${item.messageCount}条`);
      if (item.evidenceCount !== undefined) stats.push(`附件: ${item.evidenceCount}个`);
      if (stats.length > 0) lines.push(`- ${stats.join(' | ')}`);
      if (item.relatedIds.length > 0) lines.push(`- relatedIds: ${item.relatedIds.join(', ')}`);
      lines.push(`- aiSummary: ${item.aiSummary ? cleanOneLine(item.aiSummary, 400) : '(尚未整理)'}`);
      lines.push('');
    }
  }
  appendContextSections(lines, input.digest);
  return { markdown: lines.join('\n'), count: ordered.length };
}
