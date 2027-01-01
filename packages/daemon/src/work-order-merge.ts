import { deliveryScope } from './delivery-scope';
import { HttpApiError } from './http-helpers';
import type { OperatorNote } from './operator-notes';
import type { ActionContext } from './work-order-eligibility';
import { isSplitParent, type Blocker } from './work-order-split-schedule';
import { collectWorkOrderThreadIds } from './work-order-state';
import { isTerminalWorkOrderStatus, transitionWorkOrder, updateWorkOrderMetadata } from './work-order-transitions';
import type { WorkOrderRecord } from './types';

export type MergeRole = 'primary' | 'source';

export function mergeCandidateBlocker(
  ctx: Pick<ActionContext, 'store' | 'workerActive'>,
  wo: WorkOrderRecord,
  role: MergeRole,
): Blocker<string> | null {
  if (isTerminalWorkOrderStatus(wo.status)) {
    // A finished source is only quoted, so its state does not matter.
    return role === 'source' ? null : { code: 'merge_terminal_order', message: '已结束的工单不能作为主工单。' };
  }
  if (isSplitParent(ctx.store, wo) || Boolean(wo.parentId)) {
    return { code: 'merge_split_order', message: '已拆分或子工单不支持合并。' };
  }
  if (wo.manualControl) {
    return { code: 'manual_control', message: '工单已由人工接管，请先交还自动开发。' };
  }
  if (wo.status === 'verifying' || wo.status === 'triaging') {
    return { code: 'merge_active_order', message: '处理中的工单不能合并，请先中止或等待当前步骤结束。' };
  }
  if (role === 'source' && (Boolean(wo.activeRunId) || ctx.workerActive(wo.id) || wo.status === 'in_progress')) {
    return { code: 'merge_active_order', message: '处理中的工单不能被合并，请先中止。' };
  }
  return null;
}

export interface MergeWorkOrdersInput {
  readonly primaryId: string;
  readonly sourceIds: readonly string[];
  /** What the owner wants done with the selection. */
  readonly body?: string;
}

export interface MergeWorkOrdersResult {
  readonly primary: WorkOrderRecord;
  readonly mergedSources: readonly WorkOrderRecord[];
  /** Finished orders that the primary only quotes. */
  readonly relatedIds: readonly string[];
  readonly linkedThreadIds: readonly string[];
}

function appendUniqueLines(base: string | null | undefined, additions: readonly string[]): string | null {
  const lines = [base?.trim() ?? ''].filter(Boolean);
  for (const part of additions) {
    const clean = part.trim();
    if (!clean) continue;
    if (!lines.some(existing => existing.includes(clean))) lines.push(clean);
  }
  return lines.length ? lines.join('\n') : null;
}

function formatSourceSummary(src: WorkOrderRecord): string {
  const detail = (src.triageSummary?.trim() || src.triageReason?.trim() || '').replace(/\s+/g, ' ').slice(0, 300);
  const head = `[已合并工单 ${src.id}] ${src.title}`;
  return detail && detail !== src.title ? `${head}：${detail}` : head;
}

export function mergeWorkOrders(
  ctx: Pick<ActionContext, 'store' | 'workerActive'>,
  input: MergeWorkOrdersInput,
): MergeWorkOrdersResult {
  const { store } = ctx;
  const primaryId = input.primaryId.trim();
  const uniqueSources = [...new Set(input.sourceIds.map(id => id.trim()).filter(Boolean))];
  if (!uniqueSources.length || uniqueSources.includes(primaryId)) {
    throw new HttpApiError(400, 'merge_invalid_sources', '请选择至少一个其他工单作为被合并工单。');
  }

  return store.atomic(() => {
    const primary = store.getWorkOrder(primaryId);
    if (!primary) throw new HttpApiError(404, 'not_found', `WorkOrder '${primaryId}' not found`);

    const sources: WorkOrderRecord[] = [];
    for (const id of uniqueSources) {
      const src = store.getWorkOrder(id);
      if (!src) throw new HttpApiError(404, 'not_found', `WorkOrder '${id}' not found`);
      if (src.appId !== primary.appId) {
        throw new HttpApiError(409, 'merge_different_apps', '只能合并同一项目的工单。');
      }
      sources.push(src);
    }

    const primaryBlock = mergeCandidateBlocker(ctx, primary, 'primary');
    if (primaryBlock) throw new HttpApiError(409, primaryBlock.code, primaryBlock.message);

    for (const src of sources) {
      const srcBlock = mergeCandidateBlocker(ctx, src, 'source');
      if (srcBlock) throw new HttpApiError(409, srcBlock.code, srcBlock.message);
    }

    const existingThreads = new Set(collectWorkOrderThreadIds(primary));
    const newlyLinked: string[] = [];
    const threadLastMessages = new Map<string, string>();
    const summaryAdditions: string[] = [];
    const acceptanceAdditions: string[] = [];
    const finished = sources.filter(src => isTerminalWorkOrderStatus(src.status));
    const open = sources.filter(src => !finished.includes(src));
    const restricted = open.length && [primary, ...open].some(order => deliveryScope(store, order.id) !== 'ship');
    const noteLines: string[] = open.length ? ['已合并以下工单到本工单统一处理：'] : [];
    const copiedFiles: string[] = [];
    const migratedNotes: OperatorNote[] = [];
    const mergedSources: WorkOrderRecord[] = [];
    const closureNote = `已合并至工单 ${primary.id}「${primary.title}」`;

    for (const src of open) {
      const srcThreads = collectWorkOrderThreadIds(src);
      for (const tid of srcThreads) {
        if (!existingThreads.has(tid)) {
          existingThreads.add(tid);
          newlyLinked.push(tid);
        }
        const msgId = store.lastThreadMessageId(src.id, tid);
        if (msgId && !store.lastThreadMessageId(primary.id, tid)) {
          threadLastMessages.set(tid, msgId);
        }
      }

      const summaryLine = formatSourceSummary(src);
      summaryAdditions.push(summaryLine);
      const srcAcceptance = src.acceptance?.trim();
      if (srcAcceptance) acceptanceAdditions.push(srcAcceptance);

      const pendingNotes = store.operatorNotes.pending(src.id);
      const itemParts = [`- ${src.title}（${src.id}）`];
      if (src.triageSummary?.trim()) itemParts.push(`  说明：${src.triageSummary.trim().slice(0, 400)}`);
      else if (src.triageReason?.trim()) itemParts.push(`  说明：${src.triageReason.trim().slice(0, 400)}`);
      if (srcAcceptance) itemParts.push(`  验收：${srcAcceptance}`);
      for (const note of pendingNotes) {
        if (note.origin !== 'merge') {
          migratedNotes.push(note);
          continue;
        }
        if (note.files?.length) copiedFiles.push(...note.files);
        itemParts.push(`  补充说明：${note.body.trim().slice(0, 300)}`);
      }
      for (const { question, answer, files } of store.discussions.recent(src.id, 2)) {
        itemParts.push([`  问过 AI：${question.trim().slice(0, 300)}`, answer && `  AI 回答：${answer.trim().slice(0, 700)}`].filter(Boolean).join('\n'));
        if (files?.length) copiedFiles.push(...files);
      }
      noteLines.push(itemParts.join('\n'));

      const closed = transitionWorkOrder(store, {
        id: src.id,
        appId: src.appId,
        title: src.title,
        track: src.track,
        status: 'dropped',
        workerSummary: closureNote,
        workerError: null,
      }, { expectedEpoch: src.executionEpoch, resolutionNote: closureNote });
      mergedSources.push(closed);
    }

    const allThreads = [...existingThreads];
    const nextPrimaryThreadId = primary.primaryThreadId ?? allThreads[0] ?? null;
    const nextSummary = appendUniqueLines(primary.triageSummary, summaryAdditions);
    const nextAcceptance = appendUniqueLines(primary.acceptance, acceptanceAdditions);

    const updatedPrimary = updateWorkOrderMetadata(store, primary.id, {
      primaryThreadId: nextPrimaryThreadId,
      threadIds: allThreads,
      triageSummary: nextSummary,
      acceptance: nextAcceptance,
    }, primary.executionEpoch);

    for (const [tid, msgId] of threadLastMessages) {
      store.recordThreadMessage(updatedPrimary.id, tid, msgId);
    }

    if (finished.length) {
      noteLines.push('相关的已结束工单，结果保持不变，只作参考（用 order_get 查看详情）：', ...finished.map(src => `- ${src.title}（${src.id}）`));
    }
    const mergedAt = new Date().toISOString();
    for (const note of migratedNotes) {
      store.operatorNotes.add(updatedPrimary.id, note.body, note.createdAt, note.sourceThreadId, note.files, note.origin);
    }
    store.operatorNotes.add(
      updatedPrimary.id,
      noteLines.join('\n'),
      mergedAt,
      undefined,
      copiedFiles.length ? [...new Set(copiedFiles)] : undefined,
      'merge',
    );
    if (restricted) store.operatorNotes.add(updatedPrimary.id, '/local', mergedAt, undefined, [], 'merge');
    if (input.body) store.operatorNotes.add(updatedPrimary.id, input.body);

    return {
      primary: store.getWorkOrder(updatedPrimary.id) ?? updatedPrimary,
      mergedSources,
      relatedIds: finished.map(src => src.id),
      linkedThreadIds: newlyLinked,
    };
  });
}
