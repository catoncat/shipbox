// 把守护进程的事实换成页面要显示的内容。用词在 words.ts，能不能做什么由守护进程决定。
import {
  extractConciseResolution, readRequirementBrief, type CloudFeedbackDetailLite, type ErrorFamily, type InboxItem, type OperatorNote, type PipelineFault,
  type WorkOrderActionInfo, type WorkOrderActivityTimeline, type PendingWorkOrderDiscussion, type WorkOrderDiscussion, type WorkOrderRound,
} from '@shipbox/daemon/client';
import type { Child, Delivery, Detail, Entry, Fault, Gate, Lead, Live, Need, NeedDetail, Order, Part, Shot, Source, Stage, State, Tone } from './types';
import { causes, deliveryOf, gates, gaveUp, outcomes, partKinds, phases, recovering, refusalOf, resolutionOf, stageAt, triggers } from './words';
import { authorName, fromDaemon, tr } from './lang';

/** GET /api/work-orders/:id 里用到的部分。 */
export interface OrderResponse {
  readonly workOrder: InboxItem;
  readonly actions: readonly WorkOrderActionInfo[];
  readonly metrics: InboxItem['metrics'];
  readonly rounds: readonly WorkOrderRound[];
  readonly notes: readonly OperatorNote[];
  readonly discussions?: readonly WorkOrderDiscussion[];
  readonly pendingDiscussion?: PendingWorkOrderDiscussion | null;
  readonly primaryThread: CloudFeedbackDetailLite | null;
  readonly linkedThreads: readonly CloudFeedbackDetailLite[];
  readonly splitChildren: readonly (Pick<InboxItem, 'title' | 'status' | 'childSeq' | 'scopePaths' | 'resolutionKind'> & { readonly id: string })[];
  readonly screenshotUrls: readonly { readonly url: string; readonly label: string; readonly note?: string | null; readonly kind?: string }[];
}

const ms = (iso: string | null | undefined) => (iso && Date.parse(iso)) || 0;
const text = (s: string | null | undefined) => fromDaemon(s?.replace(/\s+/g, ' ').trim() ?? '');
/** 执行器加在前面的外壳不说明原因。 */
const reason = (s: string | null | undefined) => text(s).replace(/^Runner '[^']+' failed \(\d+\): /, '');
/** AI 写的原文：去掉来源前缀、证据编号和本机文件链接。只放在详情里，不放进列表和标题。 */
const original = (s: string | null | undefined) => fromDaemon((s ?? '').replace(/^\s*\[[^\]\n]{2,8}\]\s*/, '').replace(/(?:\[\d+\])+/g, '').replace(/\[([^\]]+)\]\(file:[^)]*\)/g, '$1').trim());
/** 只有写给提交人看的那段才算处理结果，其余是工作记录。 */
const resultOf = (s: string | null | undefined) => /USER_SUMMARY|更新说明|用户说明/.test(s ?? '') ? text(extractConciseResolution(s)) : '';
const spent = (i: Pick<InboxItem, 'triageCostCny' | 'workerCostCny'>) => i.triageCostCny == null && i.workerCostCny == null ? undefined : (i.triageCostCny ?? 0) + (i.workerCostCny ?? 0);
/** 手动部署不用 AI，还在处理的轮次可能稍后才有费用。 */
const unknownCost = (x: WorkOrderRound) => !!x.endedAt && x.costCny == null && !!x.ownerKind && x.ownerKind !== 'manual';

/** 还在需求池里等确认。开始开发后就是工单，和其他工单一起显示。 */
export const isNeed = (i: InboxItem) => i.status === 'collected';
/** 自动分诊没有打开时，守护进程用这两句话记下来，不是分诊的结论。 */
const unjudged = (s: string | null | undefined) => /^(Notify-only mode|Triage disabled)/.test(s ?? '');

const HTTP_ERROR_RE = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(.+?)\s+failed with HTTP\s+(\d+|…)(?=$|\s|[,.)])/i;
const NETWORK_ERROR_RE = /^(?:TypeError:\s*)?(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.?)$/i;
const MODULE_ERROR_RE = /^(?:Failed to fetch(?: dynamically imported)? module|Importing a module script failed|Loading (?:CSS )?chunk\b|ChunkLoadError\b)/i;
const REJECTION_ERROR_RE = /^Unhandled(?:\s+promise)?\s+rejection(?::\s*(.*))?$/i;
const JS_ERROR_RE = /^(TypeError|ReferenceError|SyntaxError|RangeError|URIError):\s*(.+)$/i;
const UPSTREAM_JOB_RE = /^([a-z0-9._-]+?)(?:-…)?\s+…:\s*(.+)$/i;

/** 自动收集的报错原文常是 `GET /api/... failed with HTTP 500` 这类技术字符串，列表里换成易读摘要，原文留给详情。 */
export function formatErrorTitle(raw: string): string {
  const s = raw.replace(/\s+/g, ' ').trim();
  if (!s) return raw;
  const http = HTTP_ERROR_RE.exec(s);
  if (http) {
    const path = http[1]!.replace(/\s*-\s*/g, '-').split(/[?#]/)[0]!.trim();
    const status = http[2]!;
    return /^\d+$/.test(status) ? tr`接口报错 ${status} · ${path}` : tr`接口报错 · ${path}`;
  }
  if (NETWORK_ERROR_RE.test(s)) return tr`网络请求失败`;
  if (MODULE_ERROR_RE.test(s)) return tr`页面资源加载失败`;
  if (REJECTION_ERROR_RE.test(s)) return tr`页面未处理报错`;
  const js = JS_ERROR_RE.exec(s);
  if (js) return tr`页面脚本报错 · ${js[1]!}`;
  const job = UPSTREAM_JOB_RE.exec(s);
  if (job) {
    const clean = job[2]!.replace(/\s*\(request[\s_-]?id\s*[:=]\s*…\)\s*$/i, '').trim();
    if (clean) return `${job[1]!} · ${clean}`;
  }
  return raw;
}

function sourceOf(i: InboxItem): Source {
  if (i.parentId) return '拆分';
  if (i.kind === 'requirement') return '需求';
  if (i.source === 'error') return '报错';
  return i.source === 'agent' || i.source === 'external' || i.source === 'audit' ? '线索' : '反馈';
}

/** 还没有执行的拆分方案。 */
const planOf = (i: InboxItem) => i.splitPlan && !i.splitPlan.appliedKey ? i.splitPlan.items : [];

/** note 是 AI 或系统留下的原文，只在详情里显示。 */
interface Standing { state: State; label: string; now?: string; gate?: Gate; note?: string }
/** 先看有没有人或 Agent 在处理，再看为什么停。 */
function standing(i: InboxItem, fault: Fault | undefined, draining = false): Standing {
  const live = i.liveProgress;
  const judged = unjudged(i.triageReason) ? '' : original(i.triageReason);
  const held = (gate: Gate, note = judged): Standing => ({ state: 'held', label: gates[gate].label, now: gate === 'owner' ? '' : gates[gate].note, gate, note });
  if (draining && i.pendingNotes > 0 && !i.manualControl && !live && !['in_progress', 'verifying', 'queued', 'coordinating'].includes(i.status)) {
    return { state: 'queue', label: tr`排队中`, now: tr`等待 Shipbox 重启后开始` };
  }
  if (i.status === 'shipped') {
    const summary = resultOf(i.workerSummary);
    const cloudNote = original(i.cloudResolutionNote?.replace(/^已上线[:：]\s*/, ''));
    const fallbackNow = i.resolutionKind === 'deployed'
      ? (!i.metrics.firstDispatchedAt ? tr`外部上线，已确认版本` : '')
      : i.resolutionKind === 'merged_only' ? tr`已合并，未确认上线`
      : i.resolutionKind === 'answered_no_code' ? tr`无需改代码`
      : i.resolutionKind === 'cloud_resolved' ? tr`外部已结单，未确认上线`
      : i.resolutionKind === 'manual_closed' ? tr`人工已结单，未确认上线`
      : tr`早期记录，无上线核验`;
    return {
      state: 'done', label: resolutionOf(i.resolutionKind),
      now: summary || fallbackNow,
      note: !summary && cloudNote ? cloudNote : undefined,
    };
  }
  if (i.status === 'dropped') return { state: 'done', label: tr`已关闭`, note: judged };
  if (i.manualControl || i.takeover === 'open') return { state: 'hand', label: tr`人工处理中`, now: i.terminal ? i.terminal.started ? tr`正在终端中处理` : tr`在终端运行命令后开始` : i.takeover === 'open' ? tr`接管窗口已打开` : i.takeover === 'closed' ? tr`接管窗口已关闭` : '' };
  if (live && live.phase !== 'queued') return { state: 'run', label: live.phase === 'shipping' && i.stage !== 'check' ? tr`上线中` : phases[live.phase], note: text(live.lastActivity) };
  if (i.status === 'coordinating') return { state: 'run', label: tr`子工单处理中`, note: original(i.coordinationReason) };
  if (i.status === 'triaging') return { state: 'run', label: tr`分诊中` };
  if (i.status === 'in_progress' || i.status === 'verifying') return { state: 'run', label: tr`开发中` };
  if (i.status === 'queued') return { state: 'queue', label: tr`排队中`, now: live?.queueReason === 'project_limit' ? tr`项目并行数已满` : '' };
  if (i.status === 'needs_info') {
    const questionBody = original(i.pendingQuestion?.body) || (i.nextStep?.kind === 'question' ? original(i.nextStep.issue) : '');
    return { state: 'reply', label: tr`待补充`, now: text(questionBody), note: questionBody || original(i.nextStep?.issue ?? i.cloudProgressNote) };
  }
  if (i.status === 'deferred') return { state: 'later', label: tr`已搁置`, now: text(i.deferReason) };
  if (fault) return { state: fault.state === 'stopped' ? 'stuck' : 'heal', label: causes[i.issue?.code ?? 'failed'][1], now: fault.text };
  if (i.nextStep?.kind === 'retry') return { state: 'heal', label: tr`待重试`, now: recovering.waiting, note: original(i.nextStep.issue) };
  if (i.issue) return { state: 'stuck', label: causes[i.issue.code][1], note: reason(i.issue.message) };
  if (i.status === 'ready_review') return { ...held('merge', ''), ...(i.availableActions.includes('ship') ? {} : { label: tr`待审核`, now: '' }), note: resultOf(i.workerSummary) };
  const next = i.recovery;
  if (next?.state === 'checking') return { state: 'run', label: tr`核实中` };
  if (next?.action === 'check') {
    const retryWhy = next.cause !== 'unchecked' && next.cause in causes
      ? tr`${causes[next.cause as keyof typeof causes][1]}，将重试核实`
      : '';
    return { state: 'queue', label: tr`等待核实`, now: retryWhy };
  }
  if (next?.action === 'start') return { state: 'queue', label: tr`排队中`, now: tr`核实通过` };
  if (next?.action === 'split') return { state: 'queue', label: tr`等待拆分` };
  if (planOf(i).length) return { state: 'held', label: tr`待拆分`, now: tr`确认后创建子工单`, gate: 'owner' };
  if (i.nextStep) return held(i.nextStep.kind === 'verify' ? 'check' : 'owner', original(i.nextStep.issue));
  if (i.stage === 'intake' || unjudged(i.triageReason)) return held('judge', '');
  // 分诊的结论就是要人看，打开自动开发也不会开始。
  return held(i.triageRoute === 'needs_human' ? 'owner' : 'fix');
}

const stampOf = (i: InboxItem) => [i.updatedAt, i.status, i.stage, i.verified ? 1 : 0, i.issue?.code, i.metrics.roundCount, i.messageCount, i.pendingNotes, i.recovery?.state, i.recovery?.action].join('|');

export function toOrder(i: InboxItem, fault?: Fault, draining = false): Order {
  const { state, label, now = '', gate, note } = standing(i, fault, draining);
  const live = !!i.liveProgress && i.liveProgress.phase !== 'queued';
  const source = sourceOf(i);
  const title = source === '报错' ? formatErrorTitle(i.title) : i.title;
  const updatedAt = ms(i.updatedAt);
  const reportedAt = ms(i.metrics?.reportedAt) || ms(i.createdAt) || updatedAt;
  const workSec = i.metrics?.firstDispatchedAt && i.metrics.activeWorkSec != null ? i.metrics.activeWorkSec : undefined;
  const leadSec = i.metrics?.totalLeadSec ?? undefined;
  const quickReplies = i.pendingQuestion?.quickReplies?.length ? [...i.pendingQuestion.quickReplies] : undefined;
  return {
    id: i.workOrderId, title, ...(title !== i.title ? { rawTitle: i.title } : {}), app: i.appId, source, person: i.author ?? i.contributors[0], stage: stageAt[i.stage], verified: i.verified,
    state, label, resolution: i.resolutionKind ?? null, commit: i.resolvedCommit ?? undefined, now, gate, advised: gate === 'owner' && i.nextStep?.kind === 'owner', note: note || undefined, quickReplies,
    at: ms(live ? i.liveProgress!.startedAt : i.updatedAt), updatedAt, reportedAt, workSec, leadSec,
    round: i.metrics.firstDispatchedAt ? i.metrics.roundCount : 0, cost: spent(i), live,
    fault: fault?.id, parent: i.parentId ?? undefined, seq: i.childSeq ?? 0, split: i.status === 'coordinating', terminal: i.terminal ?? undefined, ended: i.takeover === 'closed', can: [...i.availableActions], stamp: stampOf(i),
  };
}

/** 停止的工单已按原因归类，这里补上它在哪个阶段、为什么没有自动恢复。 */
export function toFault(f: PipelineFault, items: ReadonlyMap<string, InboxItem>): Fault {
  const members = f.orders.map(o => items.get(o.id)).filter(i => i !== undefined);
  const stop = members.find(i => i.recovery?.state === 'stopped')?.recovery?.reason;
  const apart = f.orders.flatMap(o => o.blocked ? [{ id: o.id, why: refusalOf(o.blocked) }] : []);
  const uncertain = stop === 'unverifiable' || f.orders.some(o => o.blocked?.code === 'unverifiable');
  const noRepo = !stop && f.orders.length > 0 && f.orders.every(o => o.blocked?.code === 'no_repository');
  const manual = !noRepo && members.length > 0 && members.every(i => !i.recovery);
  const stopped = f.state === 'stopped';
  const checks = f.cause === 'failed' && members[0]?.stage === 'check';
  return {
    id: f.id, app: f.appId ?? '', apps: [...new Set(f.orders.map(o => o.appId))], stage: stageAt[members[0]?.stage ?? 'work'], state: f.state,
    title: checks ? tr`检查未通过` : causes[f.cause][0],
    text: f.state !== 'stopped' ? recovering[f.state] : stop ? gaveUp[stop] : noRepo ? tr`未绑定代码仓库` : manual ? tr`自动恢复未开启` : '',
    error: reason(f.message), due: ms(f.nextAt) || undefined, orders: f.orders.map(o => o.id), apart,
    fix: !stopped ? undefined : uncertain ? { node: 'ship', name: tr`设置查询命令` } : stop === 'budget' ? { node: 'heal', name: tr`调整费用上限` } : manual ? { node: 'heal', name: tr`自动恢复设置` } : undefined,
  };
}

export function toNeed(i: InboxItem): Need {
  const brief = (i.aiSummary ?? i.triageSummary ?? (unjudged(i.triageReason) || /^已收录至需求池/.test(i.triageReason ?? '') ? '' : i.triageReason) ?? '').trim();
  const step = i.nextStep && ['owner', 'review', 'question'].includes(i.nextStep.kind) ? original(i.nextStep.issue) : undefined;
  const read = readRequirementBrief(brief);
  const question = step ?? (read.question ? original(read.question) : undefined);
  const asking = !!question && !i.pendingNotes;
  const people = i.contributors.length > 1 ? tr`${i.contributors[0]} 等 ${i.contributors.length} 人` : i.contributors[0] ?? i.author ?? tr`自动创建`;
  return {
    id: i.workOrderId, title: i.title, app: i.appId, state: asking ? 'ask' : brief ? 'ready' : 'raw', from: people,
    at: ms(i.updatedAt), cost: spent(i), goal: original(asking && !step ? read.goal : brief), topic: i.topic ?? undefined, urgent: i.priority === 'high',
    question, terminal: i.terminal ?? undefined, can: [...i.availableActions], stamp: stampOf(i),
  };
}

/** 图片走当前页面的地址，换一台设备打开也能看到。 */
const here = (url: string) => { const u = new URL(url, location.href); return u.pathname + u.search; };
const shotsOf = (r: OrderResponse): Shot[] => r.screenshotUrls.map(s => ({
  url: here(s.url), label: s.kind === 'proof' ? tr`完成后 ${fromDaemon(s.label)}` : s.label === 'Primary screenshot' ? tr`反馈截图` : fromDaemon(s.label), note: s.note ?? undefined,
}));

const outcomeTone: Partial<Record<WorkOrderRound['outcome'], Tone>> = { running: 'run', shipped: 'done', failed: 'fail', ready_review: 'wait' };
type RoundDelivery = NonNullable<WorkOrderRound['deliveries']>[number];
function toDelivery(d: RoundDelivery): Delivery {
  const bad = d.status === 'blocked' || d.status === 'failed' || d.status === 'deployment_unknown' || d.status === 'cancelled';
  const passed = [d.merged || d.status === 'merging' || d.status === 'deploying', d.merged, d.deployed];
  const at = passed.findIndex(ok => !ok);
  const mark = (i: number): Stage => i < at || at < 0 ? 'done' : i > at ? 'todo' : bad ? 'fail' : d.status === 'succeeded' ? 'skip' : 'now';
  return {
    sha: d.candidateSha.slice(0, 7), label: deliveryOf(d), tone: d.deployed ? 'done' : bad ? 'fail' : d.status === 'succeeded' ? 'quiet' : 'run',
    stages: [tr`检查`, tr`合并`, tr`上线`].map((name, i) => [name, mark(i)]),
  };
}

/** 负责人从看板新建工单或回复提交人时，守护进程写进 thread 的作者名。 */
export const OWNER_AUTHOR = '负责人';

function messagesOf(thread: CloudFeedbackDetailLite | null): Entry[] {
  if (!thread) return [];
  if (!thread.messages?.length) return thread.message ? [{ at: ms(thread.createdAt), kind: 'say', from: 'reporter', channel: 'thread', name: thread.author ?? tr`提交人`, text: thread.message, files: [] }] : [];
  return thread.messages.map((m): Entry => {
    if (m.role === 'system') return { at: ms(m.createdAt), kind: 'gap', text: fromDaemon(m.body) };
    const reporter = m.role === 'reporter' || m.role === 'user';
    const owner = m.author === OWNER_AUTHOR;
    return {
      at: ms(m.createdAt), kind: 'say', from: owner ? 'owner' : reporter ? 'reporter' : 'shipbox', channel: owner && reporter ? 'report' : 'thread',
      name: reporter ? m.author ?? tr`提交人` : owner ? tr`负责人` : !m.author || m.author === 'shipboxd' ? 'Shipbox' : authorName(m.author), text: m.body,
      files: (m.evidences ?? []).flatMap(e => e.kind === 'file' && e.originalName ? [e.originalName] : []),
    };
  });
}

const noteFiles = (n: Pick<OperatorNote, 'files'>) => (n.files ?? []).map(file => file.split('/').at(-1)!);

function storyOf(r: OrderResponse): Entry[] {
  const { workOrder: wo } = r;
  const said = messagesOf(r.primaryThread);
  // 刚收到、还没派出去的那一轮不算处理过。
  const done = r.rounds.filter(x => x.dispatchedAt);
  const finishedEnds = done.map(x => ms(x.endedAt)).filter(Boolean);
  const lastFinishedEnd = finishedEnds.length ? Math.max(...finishedEnds) : 0;
  const judged = original(wo.triageSummary) || (unjudged(wo.triageReason) ? '' : original(wo.triageReason));
  const items: { entry: Entry; sortAt: number }[] = [
    ...said.map((entry) => ({ entry, sortAt: entry.at })),
    ...r.notes.map((n) => {
      const createdAt = ms(n.createdAt);
      const deliveredAt = ms(n.deliveredAt);
      // 尚未投递给任何一轮的补充，或是在上一轮结束后才投递给下一轮的补充，排在未处理它的轮次之后。
      let sortAt = createdAt;
      if (!deliveredAt) {
        if (lastFinishedEnd) sortAt = Math.max(sortAt, lastFinishedEnd + 1);
      } else {
        for (const end of finishedEnds) {
          if (end >= createdAt && end < deliveredAt) sortAt = Math.max(sortAt, end + 1);
        }
      }
      const entry: Entry = { at: createdAt, kind: 'say', from: 'owner', channel: 'note', name: tr`负责人`, text: n.body, files: noteFiles(n) };
      return { entry, sortAt };
    }),
    ...(r.discussions ?? []).map((d) => {
      const at = ms(d.createdAt);
      const entry: Entry = {
        at, kind: 'discuss', question: d.question, files: noteFiles(d), answer: d.answer,
        model: d.model ?? '', cost: d.costCny ?? undefined, sha: d.headSha ?? undefined,
      };
      return { entry, sortAt: at };
    }),
    ...done.map((x) => {
      const startedAt = ms(x.startedAt);
      const endedAt = ms(x.endedAt);
      const entry: Entry = {
        at: startedAt, kind: 'round', n: x.round, trigger: triggers[x.trigger], model: x.model ?? '', sec: x.durationSec ?? undefined, cost: x.costCny ?? undefined, billed: x.billedUsd ?? undefined, unknownCost: unknownCost(x),
        outcome: x.outcome === 'shipped' ? resolutionOf(x.resolutionKind) : outcomes[x.outcome], tone: outcomeTone[x.outcome] ?? 'quiet', note: original(x.resultNote) || undefined, error: reason(x.error) || undefined, deliveries: (x.deliveries ?? []).map(toDelivery),
      };
      // 一轮卡片展示的是本轮最终结果，按结束时刻排序，避免进行中追加的说明落到本轮结果下方。
      return { entry, sortAt: endedAt ? Math.max(startedAt, endedAt) : Number.MAX_SAFE_INTEGER };
    }),
  ];
  if (judged) {
    // 分诊在第一轮处理之前，记录里没有单独的时刻。
    const at = Math.min(ms(done[0]?.startedAt) || Infinity, Math.max(ms(wo.createdAt), said[0]?.at ?? 0) + 1) - (done.length ? 1 : 0);
    items.push({
      entry: {
        at, kind: 'judge', text: judged, accept: (wo.acceptance ?? '').split(/\r?\n/).map(l => l.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim()).filter(Boolean),
        model: wo.triageModel ?? '', cost: wo.triageCostCny ?? 0,
      },
      sortAt: at,
    });
  }
  return items.sort((a, b) => a.sortAt - b.sortAt).map((x) => x.entry);
}

const childState = (c: OrderResponse['splitChildren'][number]): [Stage, string] =>
  c.status === 'shipped' ? ['done', resolutionOf(c.resolutionKind)] : c.status === 'dropped' ? ['skip', tr`已关闭`]
    : c.status === 'in_progress' || c.status === 'verifying' ? ['now', tr`开发中`] : c.status === 'ready_review' ? ['fail', tr`待上线`] : ['todo', tr`未开始`];

function partsOf(i: InboxItem): Part[] {
  const items = planOf(i), titles = new Map(items.map(p => [p.localKey, p.title]));
  return items.map(p => ({
    title: p.title, kind: partKinds[p.action], accept: text(p.acceptance ?? p.brief), paths: [...p.scopePaths ?? []], after: (p.dependsOn ?? []).map(k => titles.get(k) ?? k),
  }));
}

export function toDetail(r: OrderResponse): Detail {
  const { workOrder: wo, metrics: m, primaryThread: thread } = r;
  const model = [...new Set([wo.workerRunner, wo.workerModel])].filter(Boolean).join(' · ');
  const id = 'id' in wo ? String(wo.id) : wo.workOrderId;
  return {
    id, shots: shotsOf(r), triage: wo.triageCostCny ?? 0, unknownCosts: r.rounds.filter(unknownCost).length,
    billed: r.rounds.some(x => x.billedUsd != null) ? r.rounds.reduce((sum, x) => sum + (x.billedUsd ?? 0), 0) : undefined, rework: m.reworkCount, retry: m.retryCount,
    spent: { total: m.totalLeadSec ?? (ms(m.reportedAt) ? (Date.now() - ms(m.reportedAt)) / 1000 : undefined), work: m.firstDispatchedAt ? m.activeWorkSec ?? undefined : undefined, wait: m.userWaitSec || undefined },
    story: storyOf(r),
    pendingDiscussion: r.pendingDiscussion ? { question: r.pendingDiscussion.question, files: noteFiles(r.pendingDiscussion), at: ms(r.pendingDiscussion.startedAt) || Date.now() } : undefined,
    blocked: r.actions.flatMap(a => a.blocked && a.blocked.code !== 'not_applicable' ? [{ name: a.action, why: refusalOf(a.blocked), busy: a.blocked.code === 'discussion_active' }] : []),
    decided: r.rounds.findLast(x => x.decided)?.decided ?? undefined,
    children: r.splitChildren.map((c): Child => { const [state, label] = childState(c); return { id: c.id, seq: c.childSeq ?? 0, title: c.title, state, label, paths: [...c.scopePaths ?? []] }; }).sort((a, b) => a.seq - b.seq),
    parallel: wo.splitMode === 'parallel', plan: partsOf(wo),
    facts: [
      ...(thread?.route ? [{ name: tr`页面`, value: thread.route }] : []), ...(model ? [{ name: 'Agent', value: model }] : []),
      ...((thread?.resolvedCommit ?? wo.resolvedCommit) ? (() => { const sha = (thread?.resolvedCommit ?? wo.resolvedCommit)!; return [{ name: tr`对应提交`, value: sha, short: sha.slice(0, 8), copy: true }]; })() : []),
      { name: tr`工单编号`, value: id, copy: true },
      ...(wo.worktreePath ? [{ name: tr`代码目录`, value: wo.worktreePath, short: '…/' + wo.worktreePath.split('/').slice(-2).join('/'), copy: true }] : []), ...(wo.acpSessionId ? [{ name: tr`会话编号`, value: wo.acpSessionId, copy: true }] : []),
    ],
    logs: [...(thread?.diagnostics?.consoleErrors ?? []).map(e => e.message), ...(thread?.diagnostics?.failedRequests ?? []).map(q => `${q.method} ${q.path} ${q.status}`)],
    linked: r.linkedThreads.map(t => ({ name: t.author ?? tr`提交人`, at: ms(t.createdAt), text: t.message || t.title })),
  };
}

const stepState = { pending: 'todo', in_progress: 'now', done: 'done', skipped: 'skip', failed: 'fail' } as const;
export const toLive = (t: WorkOrderActivityTimeline): Live => ({
  id: t.workOrderId, steps: t.steps.map(s => ({ title: s.title, state: stepState[s.status] })),
  helpers: t.subagents.map(s => ({ id: s.sessionId, active: s.active, steps: s.steps, sec: s.durationSec ?? 0, last: s.lastAction })),
  files: t.changedFiles.map(line => { const [, mark = '', path = line] = /^(\S+)\s+(.*)$/.exec(line) ?? []; return { mark, path }; }), said: t.milestones.at(-1)?.summary,
});

export const toNeedDetail = (r: OrderResponse, title: (id: string) => string | undefined): NeedDetail => ({
  id: 'id' in r.workOrder ? String(r.workOrder.id) : r.workOrder.workOrderId, shots: shotsOf(r),
  notes: r.notes.filter(n => !n.deliveredAt).map(n => ({ id: n.id, text: n.body, at: ms(n.createdAt), files: noteFiles(n) })),
  discussions: (r.discussions ?? []).map(d => ({ id: d.id, question: d.question, files: noteFiles(d), answer: d.answer, model: d.model ?? '', cost: d.costCny ?? undefined, at: ms(d.createdAt) })),
  pendingDiscussion: r.pendingDiscussion ? { question: r.pendingDiscussion.question, files: noteFiles(r.pendingDiscussion), at: ms(r.pendingDiscussion.startedAt) || Date.now() } : undefined,
  quotes: [r.primaryThread, ...r.linkedThreads].flatMap(messagesOf).flatMap(e => e.kind === 'say' ? [{ name: e.name, at: e.at, text: e.text, files: e.files }] : []),
  related: r.workOrder.relatedIds.flatMap(id => { const name = title(id); return name ? [{ id, title: name }] : []; }),
  research: original(r.rounds.findLast(x => x.trigger === 'research')?.resultNote) || undefined,
});

type Observation = Pick<CloudFeedbackDetailLite, 'id' | 'title' | 'appId' | 'createdAt'>;
export const toLeads = (findings: readonly Observation[], errors: readonly ErrorFamily[]): Lead[] => [
  ...findings.map((f): Lead => ({ id: f.id, kind: '线索', title: f.title, app: f.appId, at: ms(f.createdAt), count: 1 })),
  ...errors.map((e): Lead => {
    const title = formatErrorTitle(e.title);
    return { id: e.fingerprint, kind: '报错', title, ...(title !== e.title ? { rawTitle: e.title } : {}), app: e.appId, at: ms(e.lastSeenAt), count: e.count };
  }),
].sort((a, b) => b.at - a.at);
