import { detectAcpSoftFailure, terminalAcpError } from '../../../packages/daemon/src/execution';
import { resolutionLabel } from '../../../packages/daemon/src/resolution';
import {
  CLOUD_STATUS_LABELS,
  DEPLOY_FAILED_RE,
  EXPECTED_CLOUD_BY_LOCAL,
  LIVE_PHASE_LABELS,
  MERGE_CONFLICT_RE,
  QUOTA_ERROR_RE,
  REQUIREMENT_CLOUD_STATUS_LABELS,
  REX_CLOSED_RE,
  SHUTDOWN_ERROR_RE,
  REVIEW_BLOCK_RE,
  TIMEOUT_ERROR_RE,
} from './constants';
import type {
  DetailCacheEntry,
  DiagnosticEntry,
  FormattedLiveProgress,
  InboxOverviewStats,
  ParsedTriageSections,
  ParsedWorkerSummary,
  SelfHealActiveSession,
  SelfHealSessionState,
  StateDescriptor,
  WorkerErrorInfo,
  WorkerLiveProgress,
  WorkOrderDetailResponse,
  WorkOrderFields,
  WorkOrderMetrics,
  WorkOrderSummary,
} from './types';

export function shortId(id: string | null | undefined, len = 10): string {
  const s = String(id || '');
  return s.length <= len ? s : s.slice(0, len);
}

export function compactOrderRef(id: string | null | undefined): string {
  const s = String(id || '').replace(/^wo_fb_/, '').replace(/^wo_/, '');
  return shortId(s, 8);
}

export function formatCost(c: unknown): string {
  return typeof c === 'number' && Number.isFinite(c) ? '¥' + c.toFixed(c > 0 && c < 0.01 ? 4 : 2) : '';
}

export function formatCostPair(own: number, client: number): string {
  const clientText = formatCost(client);
  if (!clientText) return '';
  const ownText = formatCost(own);
  if (!ownText || Math.abs(own - client) < 0.005) return clientText;
  return `自耗 ${ownText} · 对外 ${clientText}`;
}

export function computeWorkOrderCostBreakdown(wo: WorkOrderFields | null | undefined): {
  readonly triage: number;
  readonly worker: number;
  readonly total: number;
  readonly own: number;
} {
  if (!wo) return { triage: 0, worker: 0, total: 0, own: 0 };
  const triage = typeof wo.triageCostCny === 'number' && Number.isFinite(wo.triageCostCny) && wo.triageCostCny > 0 ? wo.triageCostCny : 0;
  const worker = typeof wo.workerCostCny === 'number' && Number.isFinite(wo.workerCostCny) && wo.workerCostCny > 0 ? wo.workerCostCny : 0;
  const total = triage + worker;
  const own = typeof wo.ownCostCny === 'number' && Number.isFinite(wo.ownCostCny) && wo.ownCostCny >= 0 ? wo.ownCostCny : total;
  return { triage, worker, total, own };
}

export function formatRowCost(wo: WorkOrderFields | null | undefined): string {
  const { worker, total, own } = computeWorkOrderCostBreakdown(wo);
  if (total <= 0) return '';
  const text = formatCostPair(own, total);
  return worker > 0 ? text : `分诊 ${text}`;
}

export function formatTotalWorkOrderCost(wo: WorkOrderFields | null | undefined): string {
  const { triage, worker, total, own } = computeWorkOrderCostBreakdown(wo);
  if (total <= 0) return '';
  const pair = formatCostPair(own, total);
  if (worker > 0) {
    return triage > 0
      ? `总耗 ${pair}（分诊 ${formatCost(triage)} + 执行 ${formatCost(worker)}）`
      : `总耗 ${pair}`;
  }
  return `仅分诊 ${pair}`;
}

export function formatDuration(sec: number | null | undefined, compact = false): string {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
  const total = Math.round(sec);
  if (total < 60) return `${total}s`;
  if (total < 3600) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    if (compact || s === 0 || m >= 20) return `${m}m`;
    return `${m}m ${s}s`;
  }
  if (total < 86400) {
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  return h > 0 ? `${d}d ${h}h` : `${d}d`;
}

export function formatClosures(ov: InboxOverviewStats) {
  const total = `已结单 ${ov.shippedCount}`;
  const summary = ov.deployedCount == null ? total
    : `${total} · 已上线 ${ov.deployedCount} · 合入未部署 ${ov.mergedOnlyCount} · 无需改代码 ${ov.answeredCount}`;
  if (!ov.deployedCount || ov.oneShotRate == null) return { summary, rate: '—', sample: '暂无上线样本' };
  return { summary, rate: `${Math.round(ov.oneShotRate * 100)}%`, sample: `上线单中 ${ov.oneShotCount}/${ov.deployedCount} 无返工或重试` };
}

export function computeLeadSec(wo: WorkOrderFields | null | undefined, nowMs = Date.now()): number | null {
  if (!wo) return null;
  const m = wo.metrics;
  if (typeof m?.totalLeadSec === 'number' && Number.isFinite(m.totalLeadSec) && m.totalLeadSec >= 0) {
    return m.totalLeadSec;
  }
  const startMs = parseIsoMs(m?.reportedAt || wo.createdAt);
  if (!startMs) return null;
  if (wo.status === 'shipped' || wo.status === 'dropped') {
    const endMs = parseIsoMs(m?.closedAt || m?.shippedAt || wo.updatedAt);
    if (!endMs || endMs < startMs) return 0;
    return Math.round((endMs - startMs) / 1000);
  }
  return Math.max(0, Math.round((nowMs - startMs) / 1000));
}

export function resolveSelfHealState(session: SelfHealActiveSession | null | undefined): SelfHealSessionState {
  if (!session || !session.blockId) return 'closed';
  if (session.state === 'running' || session.state === 'idle' || session.state === 'resolved' || session.state === 'closed') {
    return session.state;
  }
  if (typeof session.running === 'boolean') {
    return session.running ? 'running' : session.alive ? 'idle' : 'closed';
  }
  return session.alive ? 'running' : 'closed';
}

export function getSelfHealSessionForUi(session: SelfHealActiveSession | null | undefined): {
  readonly session: SelfHealActiveSession;
  readonly state: 'running' | 'idle';
  readonly unresolvedIds: readonly string[];
} | null {
  if (!session) return null;
  const state = resolveSelfHealState(session);
  if (state === 'running') {
    const ids = Array.isArray(session.unresolvedWorkOrderIds)
      ? session.unresolvedWorkOrderIds
      : Array.isArray(session.workOrderIds)
        ? session.workOrderIds
        : [];
    return { session, state: 'running', unresolvedIds: ids };
  }
  if (state === 'idle') {
    const ids = Array.isArray(session.unresolvedWorkOrderIds)
      ? session.unresolvedWorkOrderIds
      : Array.isArray(session.workOrderIds)
        ? session.workOrderIds
        : [];
    if (ids.length > 0 || (session.workOrderIds?.length ?? 0) === 0) {
      return { session, state: 'idle', unresolvedIds: ids };
    }
  }
  return null;
}

export function isRexClosed(wo: WorkOrderFields | null | undefined): boolean {
  return Boolean(wo?.workerError && REX_CLOSED_RE.test(String(wo.workerError)));
}

export function isRexOwned(wo: WorkOrderFields | null | undefined): boolean {
  return Boolean(
    wo?.sessionRef && /^(?:block|rex-window):/.test(String(wo.sessionRef)) && wo.status !== 'shipped' && wo.status !== 'dropped' && !isRexClosed(wo),
  );
}

export function isOpenOrder(wo: WorkOrderFields | null | undefined): boolean {
  return Boolean(wo && wo.status !== 'shipped' && wo.status !== 'dropped');
}

export function isRequirementOrder(wo: WorkOrderFields | null | undefined): boolean {
  return Boolean(wo && (wo.kind === 'requirement' || wo.status === 'collected'));
}

export function isInProgressRequirement(
  wo: WorkOrderFields | null | undefined,
  cloudStatus?: string | null,
): boolean {
  if (!wo || wo.status !== 'collected') return false;
  const cs = String(cloudStatus ?? wo.cloudStatus ?? '').trim();
  return cs === 'in_progress';
}

export function hasSplitPending(wo: WorkOrderFields | null | undefined): boolean {
  return Boolean(wo && wo.splitPlan && !wo.splitPlan.appliedKey && wo.status !== 'shipped' && wo.status !== 'dropped');
}

export function interruptedRequest(wo: WorkOrderFields) {
  if (wo.status !== 'ready_review' && wo.status !== 'needs_human') return;
  const reply = wo.workerError || wo.workerSummary?.split('\n\ngit status:\n', 1)[0];
  return reply && terminalAcpError(reply)?.[2];
}

export function providerSummaryFailure(wo: WorkOrderFields | null | undefined): string | null {
  if (!wo?.workerSummary) return null;
  const clean = String(wo.workerSummary)
    .split('\n\ngit status:\n', 1)[0]
    .replace(/\n*\[(?:worktree 已自动清理|已合入主分支[^\]]*)\]\s*$/, '')
    .trim();
  return detectAcpSoftFailure(clean);
}

export function hasQuotaSummaryWarning(wo: WorkOrderFields | null | undefined): boolean {
  return Boolean(wo?.workerSummary && QUOTA_ERROR_RE.test(String(wo.workerSummary)));
}

export function hasMergeConflictBlocker(wo: WorkOrderFields | null | undefined): boolean {
  if (!wo || wo.status === 'shipped' || wo.status === 'dropped') return false;
  return Boolean(wo.workerError && MERGE_CONFLICT_RE.test(String(wo.workerError)));
}

export function hasDeployFailureBlocker(wo: WorkOrderFields | null | undefined): boolean {
  if (!wo || wo.status === 'shipped' || wo.status === 'dropped') return false;
  return Boolean(wo.workerError && DEPLOY_FAILED_RE.test(String(wo.workerError)));
}

export function truncateOneLine(raw: unknown, maxLen = 110): string {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  return s.length <= maxLen ? s : s.slice(0, maxLen - 1) + '…';
}

export function cleanFileLinksToCode(md: string): string {
  return md.replace(/\[([^\]]+)\]\(file:\/\/[^)]+\)/g, '`$1`');
}

/** Parse raw agent workerSummary into user-facing conclusion, cleaned changes markdown, and verification notes. */
export function parseWorkerSummary(raw: string | null | undefined): ParsedWorkerSummary {
  const empty: ParsedWorkerSummary = { userSummary: '', changesMarkdown: '', verificationMarkdown: '' };
  if (!raw || !raw.trim()) return empty;
  let text = raw.replace(/\r\n/g, '\n').trim();

  const researchMatch = /^\[需求预研草稿(?:\s*·\s*([^\]]+))?\]\s*([\s\S]*)$/.exec(text);
  if (researchMatch) {
    return {
      userSummary: '',
      changesMarkdown: '',
      verificationMarkdown: '',
      researchPath: researchMatch[1]?.trim() || '',
      researchMarkdown: cleanFileLinksToCode((researchMatch[2] || '').trim()),
    };
  }

  // Legacy summary trailers describe an attempt, not the current resolution.
  text = text.replace(/\n*\[(?:已合入主分支|无需改代码|自动部署失败|待人工合入)[^\]]*\]\s*/g, '\n');
  text = text.replace(/\n*git status:\n[\s\S]*?(?=\n{2,}|\nworkerCostCny:|$)/gi, '\n');
  text = text.replace(/\n*workerCostCny:\s*¥[\d.]+\s*/gi, '\n');

  let userSummary = '';
  const usMatch = /(?:^|\n)\s*USER_SUMMARY\s*[:：]\s*([^\n][\s\S]*?)(?=\n{2,}###|\n{2,}|$)/i.exec(text);
  if (usMatch?.[1]) {
    userSummary = usMatch[1].replace(/\s+/g, ' ').trim();
    text = text.replace(usMatch[0], '\n').trim();
  }

  // Extract ### 更新说明 block if USER_SUMMARY was absent.
  const updateHeadingRe = /(?:^|\n)#{2,3}\s*(?:更新说明|用户说明)[^\n]*\n([\s\S]*?)(?=\n#{2,3}\s+|$)/i;
  const updMatch = updateHeadingRe.exec(text);
  if (updMatch?.[1]) {
    if (!userSummary) userSummary = updMatch[1].replace(/^\s*[-*]\s+/gm, '').replace(/\s+/g, ' ').trim();
    text = text.replace(updMatch[0], '\n').trim();
  }

  let verificationMarkdown = '';
  const verHeadingRe = /(?:^|\n)#{2,3}\s*(?:Verification|验证结果|验证|测试与验证)[^\n]*\n([\s\S]*?)(?=\n#{2,3}\s+|$)/i;
  const verMatch = verHeadingRe.exec(text);
  if (verMatch?.[1]) {
    verificationMarkdown = cleanFileLinksToCode(verMatch[1].trim());
    text = text.replace(verMatch[0], '\n').trim();
  }

  const changesMarkdown = cleanFileLinksToCode(text.replace(/\n{3,}/g, '\n\n').trim());
  return {
    userSummary: userSummary.replace(/^已上线[:：]\s*/, '').trim(),
    changesMarkdown,
    verificationMarkdown,
  };
}

/** Deduplicate triageReason and triageSummary, lifting numbered acceptance criteria into clean rows. */
export function parseTriageSections(wo: WorkOrderFields): ParsedTriageSections {
  const reason = String(wo.triageReason || '').trim();
  let rest = String(wo.triageSummary || '').trim();
  if (reason && rest === reason) rest = '';
  else if (reason && rest.startsWith(reason)) rest = rest.slice(reason.length).trim();

  const acceptanceItems: string[] = [];
  const accMatch = /(?:^|\n)\s*验收\s*[:：]\s*([\s\S]*?)(?=\n\s*\[|$)/.exec(rest);
  if (accMatch?.[1]) {
    const rawAcc = accMatch[1].trim();
    const parts = rawAcc
      .split(/(?:^|[\s；;，,]+)(?=\d+[.、]\s*)/)
      .map(s => s.replace(/^\d+[.、]\s*/, '').trim())
      .filter(Boolean);
    if (parts.length > 0) acceptanceItems.push(...parts);
    else if (rawAcc) acceptanceItems.push(rawAcc);
    rest = rest.replace(accMatch[0], '').trim();
  }

  // Strip duplicate repeated reason inside multi-turn triageSummary if exact substring.
  if (reason && rest && rest.includes(reason)) {
    rest = rest.replace(reason, '').replace(/^\s*[-—·\n]+/, '').trim();
  }
  return { reason: reason || (!acceptanceItems.length ? rest : ''), acceptanceItems, extraNotes: reason ? rest : '' };
}

export function formatWorkerError(raw: unknown): WorkerErrorInfo | null {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (QUOTA_ERROR_RE.test(s)) {
    return {
      short: '额度不足',
      tone: 'danger',
      message: '模型额度已用尽（请切换有额度账号或改用 Gemini 重试）',
      detail: truncateOneLine(s, 110),
    };
  }
  if (REX_CLOSED_RE.test(s)) {
    return {
      short: '接管已停',
      tone: 'warning',
      message: 'Rex 接管窗口已关闭，可重新打开接管或交还自动开发',
      detail: '',
    };
  }
  if (MERGE_CONFLICT_RE.test(s)) {
    return {
      short: '合并冲突',
      tone: 'warning',
      message: truncateOneLine(s, 220),
      detail: '后台自动合入已暂停，不会继续重试；点「在 Rex 恢复会话」手动处理后上线',
    };
  }
  if (TIMEOUT_ERROR_RE.test(s)) {
    return {
      short: '超时',
      tone: 'danger',
      message: '无头执行超时（worktree 现场已保留，可在 Rex 恢复会话继续）',
      detail: truncateOneLine(s, 110),
    };
  }
  if (DEPLOY_FAILED_RE.test(s)) {
    return {
      short: '部署失败',
      tone: 'danger',
      message: truncateOneLine(s, 220),
      detail: '后台自动部署已暂停，不会继续重试；请点「在 Rex 恢复会话」或修复后点部署',
    };
  }
  if (SHUTDOWN_ERROR_RE.test(s)) {
    return {
      short: '已中断',
      tone: 'warning',
      message: '守护进程重启中断（可重试或转入 Rex）',
      detail: '',
    };
  }
  if (REVIEW_BLOCK_RE.test(s)) {
    return {
      short: '待复核',
      tone: 'warning',
      message: truncateOneLine(s, 220),
      detail: '高风险改动发布前审查未通过，需人工复核或修复后重跑',
    };
  }
  return { short: '执行异常', tone: 'danger', message: truncateOneLine(s, 220), detail: '' };
}

export function formatAccountSlot(wo: WorkOrderFields | null | undefined): string {
  return typeof wo?.accountSlot === 'number' && Number.isInteger(wo.accountSlot) && wo.accountSlot >= 0
    ? `Slot #${wo.accountSlot}`
    : '';
}

export function formatProvenance(wo: WorkOrderFields | null | undefined): string {
  if (!wo) return '';
  const slot = formatAccountSlot(wo);
  const model = typeof wo.workerModel === 'string' && wo.workerModel.trim() ? wo.workerModel.trim() : '';
  return [slot, model].filter(Boolean).join(' · ');
}

export function shortModelName(model: string | null | undefined): string {
  const s = String(model || '').trim();
  if (!s) return '';
  return s.replace(/^gemini-/, 'gem-').replace(/^claude-/, '');
}

export function parseIsoMs(iso: string | null | undefined): number {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? ms : 0;
}

export function formatElapsedSec(elapsedSec: number | null | undefined, startedAt?: string | null): string {
  let sec = typeof elapsedSec === 'number' && Number.isFinite(elapsedSec) && elapsedSec >= 0 ? Math.floor(elapsedSec) : -1;
  if (sec < 0 && startedAt) {
    const startMs = parseIsoMs(startedAt);
    if (startMs > 0) sec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  }
  if (sec < 0) return '';
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

export function formatSlotHash(slotNum: number | null | undefined): string {
  return typeof slotNum === 'number' && Number.isInteger(slotNum) && slotNum >= 0 ? `#${slotNum}` : '';
}

function queueWaitLabel(reason?: WorkerLiveProgress['queueReason']): string | undefined {
  if (reason === 'project_limit') return '本项目并发已满';
  if (reason === 'global_limit') return '全局并发已满';
}

export function formatLiveProgress(wo: WorkOrderFields | null | undefined): FormattedLiveProgress | null {
  if (!wo) return null;
  const lp = wo.liveProgress && typeof wo.liveProgress === 'object' ? wo.liveProgress : null;
  if (lp) {
    const wait = lp.phase === 'queued' ? queueWaitLabel(lp.queueReason) : undefined;
    const phaseLabel = wait || LIVE_PHASE_LABELS[lp.phase] || String(lp.phase || '执行中');
    const elapsed = formatElapsedSec(lp.elapsedSec, lp.startedAt);
    const slot = formatSlotHash(lp.accountSlot !== undefined && lp.accountSlot !== null ? lp.accountSlot : wo.accountSlot);
    const model = typeof lp.model === 'string' && lp.model.trim() ? lp.model.trim() : '';
    const activity = typeof lp.lastActivity === 'string' && lp.lastActivity.trim() ? truncateOneLine(lp.lastActivity, 96) : '';
    return { phase: lp.phase, phaseLabel, elapsed, slot, model, activity, isSpinning: lp.phase !== 'queued' };
  }
  if (wo.manualControl) return null;
  if (wo.status === 'in_progress' || wo.status === 'queued') {
    const phase = wo.status === 'queued' ? 'queued' : 'running';
    const phaseLabel = isRexOwned(wo) ? 'Rex 会话进行中' : LIVE_PHASE_LABELS[phase];
    const elapsed = formatElapsedSec(null, wo.updatedAt);
    const slot = formatSlotHash(wo.accountSlot);
    return { phase, phaseLabel, elapsed, slot, model: '', activity: '', isSpinning: wo.status === 'in_progress' };
  }
  return null;
}

export function isDetailDataFreshFor(
  woId: string,
  data: WorkOrderDetailResponse | null | undefined,
  summary: WorkOrderSummary | null | undefined,
): boolean {
  if (!data || typeof data !== 'object') return false;
  const dWo = data.workOrder;
  if (!dWo || typeof dWo !== 'object') return true;
  const dId = String(dWo.id || dWo.workOrderId || '');
  if (dId && dId !== String(woId)) return false;
  if (summary && parseIsoMs(summary.updatedAt) > parseIsoMs(dWo.updatedAt)) return false;
  return true;
}

export function resolveLiveProgress(
  summary: WorkOrderSummary | null | undefined,
  entry: DetailCacheEntry | null | undefined,
  summaryWins: boolean,
): WorkerLiveProgress | null {
  const sProg = summary && Object.prototype.hasOwnProperty.call(summary, 'liveProgress') ? summary.liveProgress : undefined;
  const dData = entry?.data;
  const dProg = dData
    ? Object.prototype.hasOwnProperty.call(dData, 'liveProgress')
      ? dData.liveProgress
      : dData.workOrder && Object.prototype.hasOwnProperty.call(dData.workOrder, 'liveProgress')
        ? dData.workOrder.liveProgress
        : undefined
    : undefined;
  if (summaryWins) return sProg !== undefined ? sProg : (dProg ?? null);
  if (sProg && dProg) {
    const sTs = parseIsoMs(sProg.updatedAt);
    const dTs = parseIsoMs(dProg.updatedAt);
    if (sTs !== dTs) return sTs > dTs ? sProg : dProg;
    return (Number(sProg.elapsedSec) || 0) >= (Number(dProg.elapsedSec) || 0) ? sProg : dProg;
  }
  if (dProg !== undefined) return dProg;
  return sProg ?? null;
}

function resolveMetrics(
  summary: WorkOrderSummary | null | undefined,
  entry: DetailCacheEntry | null | undefined,
  summaryWins: boolean,
): WorkOrderMetrics | null {
  const dMetrics = entry?.data?.metrics ?? entry?.data?.workOrder?.metrics ?? null;
  const sMetrics = summary?.metrics ?? null;
  return summaryWins ? (sMetrics ?? dMetrics) : (dMetrics ?? sMetrics);
}

export function resolveDetailWorkOrder(
  woId: string,
  summary: WorkOrderSummary | null | undefined,
  entry: DetailCacheEntry | null | undefined,
  storeLoadedAt: number,
): WorkOrderFields {
  const dData = entry?.data;
  const rawDetail = dData?.workOrder && typeof dData.workOrder === 'object' ? dData.workOrder : null;
  const dId = rawDetail ? String(rawDetail.id || rawDetail.workOrderId || '') : '';
  const validDetail = rawDetail && (!dId || dId === String(woId)) ? rawDetail : null;
  if (!summary) {
    if (!validDetail) return {};
    return { ...validDetail, liveProgress: resolveLiveProgress(null, entry, false), metrics: resolveMetrics(null, entry, false) };
  }
  if (!validDetail) return { ...summary, id: summary.workOrderId || woId };
  const sumTs = Math.max(parseIsoMs(summary.updatedAt), parseIsoMs(summary.digestUpdatedAt));
  const detTs = Math.max(parseIsoMs(validDetail.updatedAt), parseIsoMs(validDetail.digestUpdatedAt));
  const fetchedAt = Number(entry?.fetchedAt) || 0;
  const summaryWins = sumTs > detTs || (sumTs === detTs && (Boolean(entry?.error) || storeLoadedAt > fetchedAt));
  if (summaryWins) {
    return {
      ...validDetail,
      ...summary,
      id: summary.workOrderId || validDetail.id || woId,
      liveProgress: resolveLiveProgress(summary, entry, true),
      metrics: resolveMetrics(summary, entry, true),
    };
  }
  return {
    ...summary,
    ...validDetail,
    id: validDetail.id || summary.workOrderId || woId,
    liveProgress: resolveLiveProgress(summary, entry, false),
    metrics: resolveMetrics(summary, entry, false),
  };
}

export function getCloudStatusLabel(
  cloudStatus: string | null | undefined,
  kind?: string | null,
): string {
  const cs = String(cloudStatus || '').trim();
  if (!cs) return '';
  if (kind === 'requirement') return REQUIREMENT_CLOUD_STATUS_LABELS[cs] || CLOUD_STATUS_LABELS[cs] || '';
  return CLOUD_STATUS_LABELS[cs] || '';
}

export function formatCloudStatusNote(
  localStatus: string | undefined,
  cloudStatus: string | null | undefined,
  kind?: string | null,
): string {
  const cs = String(cloudStatus || '').trim();
  const label = getCloudStatusLabel(cs, kind);
  if (!label) return '';
  if (localStatus === 'collected' && kind === 'requirement' && (cs === 'open' || cs === 'in_progress' || cs === 'needs_info')) {
    return '';
  }
  if (localStatus && EXPECTED_CLOUD_BY_LOCAL[localStatus] === cs) return '';
  return label;
}

export function describeState(wo: WorkOrderFields | null | undefined, cloudStatus?: string | null): StateDescriptor {
  if (!wo) return { label: '未知', short: '未知', dot: 'textMuted' };
  if (wo.manualControl && wo.status === 'needs_human' && isRexClosed(wo)) {
    return { label: '接管已停 · 待恢复或交还', short: '接管已停', dot: 'warning' };
  }
  if (wo.manualControl && (wo.status === 'in_progress' || wo.status === 'queued' || wo.status === 'needs_human')) {
    return { label: '人工接管中', short: '人工接管', dot: 'accent' };
  }
  if (!wo.manualControl && isRexOwned(wo)) {
    return isRequirementOrder(wo)
      ? { label: 'Rex 跟进中', short: 'Rex 跟进', dot: 'success' }
      : { label: '已转交 Rex 对话', short: 'Rex 对话', dot: 'success' };
  }
  if (hasSplitPending(wo)) return { label: '拆分方案待确认 · 需人工', short: '待拆分', dot: 'warning' };
  if (wo.status === 'in_progress' && wo.acpSessionId) return { label: '后台无头修复中', short: '修复中', dot: 'accent' };
  if (wo.nextStep && ['collected', 'needs_human', 'needs_info'].includes(wo.status || '')) {
    const step = wo.nextStep;
    if (step.kind === 'retry') return { label: step.attempt ? '处理异常 · 恢复失败' : '处理异常 · 待恢复', short: '处理异常', dot: 'danger' };
    if (step.kind === 'owner') return { label: '待业务决定', short: '待决定', dot: 'warning' };
    if (step.kind === 'verify') return { label: step.claimedAt ? '核查中' : '等待核查', short: '核查中', dot: 'accent' };
    if (step.kind === 'review') return { label: '待复核', short: '待复核', dot: 'warning' };
    if (!step.receipt) return { label: '等待送达', short: '待送达', dot: 'accent' };
    if (step.kind === 'answer') return { label: '等提交人确认结果', short: '等确认', dot: 'accent' };
    return { label: '等提交人补充', short: '等补充', dot: 'accent' };
  }
  const interrupted = interruptedRequest(wo);
  if (interrupted) return { label: `开发中断 · 模型服务返回 ${interrupted}`, short: '开发中断', dot: 'warning' };
  if (wo.status === 'ready_review') {
    if (hasQuotaSummaryWarning(wo)) return { label: '待验收 · 检测到额度提示', short: '待重跑', dot: 'warning' };
    if (providerSummaryFailure(wo)) return { label: '待重跑 · 模型账号异常', short: '待重跑', dot: 'warning' };
    if (hasMergeConflictBlocker(wo)) return { label: '合入冲突 · 自动已暂停（需人工）', short: '合并冲突', dot: 'warning' };
    if (hasDeployFailureBlocker(wo)) return { label: '部署失败 · 自动已暂停（需人工）', short: '部署失败', dot: 'danger' };
    const errInfo = formatWorkerError(wo.workerError);
    if (errInfo) return { label: `合入受阻 · ${errInfo.short}`, short: errInfo.short, dot: errInfo.tone };
    if (!wo.worktreePath) return { label: '无代码改动 · 待回复结单', short: '待回复', dot: 'accent' };
    return { label: '待验收', short: '待验收', dot: 'accent' };
  }
  if (wo.status === 'deferred') {
    return { label: '已搁置', short: '已搁置', dot: 'textMuted' };
  }
  if (wo.status === 'collected') {
    const cs = String(cloudStatus ?? wo.cloudStatus ?? '').trim();
    if (cs === 'in_progress') return { label: '需求推进中', short: '推进中', dot: 'accent' };
    if (cs === 'needs_info') return { label: '需求待补充', short: '待补充', dot: 'warning' };
    return { label: '需求资料收录中', short: '已收录', dot: 'accent' };
  }
  if (wo.status === 'queued') {
    const phase = wo.liveProgress?.phase;
    if (phase && phase !== 'queued') return { label: '执行中', short: '执行中', dot: 'accent' };
    const wait = queueWaitLabel(wo.liveProgress?.queueReason);
    return { label: wait ? `排队中 · ${wait}` : '排队中', short: '排队中', dot: 'textMuted' };
  }
  if (wo.status === 'coordinating') return { label: '协调子工单中', short: '协调中', dot: 'accent' };
  if (wo.status === 'in_progress') return { label: '执行中', short: '执行中', dot: 'accent' };
  if (wo.status === 'verifying') return { label: '验证中', short: '验证中', dot: 'accent' };
  if (wo.status === 'triaging') return { label: '分诊中', short: '分诊中', dot: 'accent' };
  if (wo.status === 'needs_info') return { label: '等用户补充', short: '等补充', dot: 'accent' };
  if (wo.status === 'needs_human') {
    const errInfo = formatWorkerError(wo.workerError);
    if (errInfo) return { label: `处理异常 · ${errInfo.short}`, short: '处理异常', dot: errInfo.tone };
    if (wo.triageRoute === 'auto_acp') return { label: '需人工处理 · 推荐自动修', short: '推荐自动修', dot: 'warning' };
    if (wo.triageRoute === 'append_rex') return { label: '需人工处理 · 可追加会话', short: '追加会话', dot: 'warning' };
    return { label: '待复核', short: '待复核', dot: 'warning' };
  }
  if (wo.status === 'shipped') {
    const label = resolutionLabel(wo.resolutionKind);
    const dot = wo.resolutionKind === 'deployed' ? 'success' : wo.resolutionKind === 'merged_only' ? 'warning' : 'textMuted';
    return { label, short: label, dot };
  }
  if (wo.status === 'dropped') {
    return wo.kind === 'requirement'
      ? { label: '已暂缓', short: '已暂缓', dot: 'textMuted' }
      : { label: '已忽略', short: '已忽略', dot: 'textMuted' };
  }
  return { label: wo.status || '未知', short: wo.status || '未知', dot: 'textMuted' };
}

export function dotToTone(dot: string): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  if (dot === 'accent' || dot === 'success' || dot === 'warning' || dot === 'danger') return dot;
  return 'neutral';
}

export function ago(iso: string | number | null | undefined): string {
  const ms = typeof iso === 'number' ? iso : Date.parse(iso || '');
  if (!Number.isFinite(ms)) return '';
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return '刚刚';
  if (sec < 3600) return `${Math.floor(sec / 60)}m前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h前`;
  if (sec < 30 * 86400) return `${Math.floor(sec / 86400)}d前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatClock(iso: string | null | undefined): string {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatTimeOnly(iso: string | null | undefined): string {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatTimeRange(startIso: string | null | undefined, endIso: string | null | undefined): string {
  const s = new Date(startIso || '');
  if (Number.isNaN(s.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const sDay = `${pad(s.getMonth() + 1)}-${pad(s.getDate())}`;
  const sHm = `${pad(s.getHours())}:${pad(s.getMinutes())}`;
  if (!endIso) return `${sDay} ${sHm} 发出`;
  const e = new Date(endIso);
  if (Number.isNaN(e.getTime())) return `${sDay} ${sHm}`;
  const eDay = `${pad(e.getMonth() + 1)}-${pad(e.getDate())}`;
  const eHm = `${pad(e.getHours())}:${pad(e.getMinutes())}`;
  return sDay === eDay ? `${sDay} ${sHm} → ${eHm}` : `${sDay} ${sHm} → ${eDay} ${eHm}`;
}

export function formatDiagEntry(entry: DiagnosticEntry | null | undefined): string {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return String(entry || '');
  const target = entry.path || entry.url || '';
  if (target || entry.method) return `${entry.method || 'GET'} ${entry.status || 'ERR'} ${target}`.trim();
  return [entry.level || entry.type, entry.message || entry.text || JSON.stringify(entry)].filter(Boolean).join(': ');
}
