// 把守护进程的事实换成页面要显示的内容。用词在 words.ts，能不能做什么由守护进程决定。
import {
  cleanAgentText as clean, ERASED_TITLE, extractConciseResolution, isIdea, isOwnOrder as isOwn, isStoppedByOwner, isUnjudged as unjudged, openSplitPlan as planOf, orderStanding, OWNER_REPLY_AUTHOR,
  readRequirementBrief, stripMarkdown, type CloudFeedbackDetailLite, type ErrorFamily, type ErrorIncident, type InboxItem, type OperatorNote, type PipelineFault,
  type WorkOrderActionInfo, type WorkOrderActivityTimeline, type PendingWorkOrderDiscussion, type WorkOrderDiscussion, type WorkOrderRound,
} from '@shipbox/daemon/client';
import type { Child, Delivery, Detail, Entry, Fault, Gate, Lead, Live, Order, Part, SayFrom, Shot, Source, Stage, Tone } from './types';
import { causes, deliveryOf, gates, gaveUp, outcomes, partKinds, phases, recovering, refusalOf, resolutionOf, reviewText, stageAt, states, triggers, uncheckedBy } from './words';
import { authorName, fromDaemon, lang, tr } from './lang';

/** GET /api/work-orders/:id 里用到的部分。 */
export interface OrderResponse {
  readonly workOrder: InboxItem;
  readonly actions: readonly WorkOrderActionInfo[];
  readonly metrics: InboxItem['metrics'];
  readonly rounds: readonly WorkOrderRound[];
  readonly notes: readonly OperatorNote[];
  /** AI 停下来问你的每一句，问过的都在。 */
  readonly questions?: readonly { readonly body: string; readonly createdAt: string }[];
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
/** AI 写的原文，只放在详情里，不放进列表和标题。 */
const original = (s: string | null | undefined) => fromDaemon(clean(s));
/** 守护进程用固定的几个词隔开背景和要回答的问题，先分开再翻译。首页只放要回答的那一段。 */
export const focusOf = (question: string) => fromDaemon(readRequirementBrief(question).question ?? question);
export const wholeOf = (question: string) => { const { goal, question: focus } = readRequirementBrief(question); return fromDaemon([goal, focus].filter(Boolean).join('\n\n')); };
/** 只有写给提交人看的那段才算处理结果，其余是工作记录。 */
const resultOf = (s: string | null | undefined) => /USER_SUMMARY|更新说明|用户说明/.test(s ?? '') ? text(extractConciseResolution(s)) : '';
const spent = (i: Pick<InboxItem, 'triageCostCny' | 'workerCostCny'>) => i.triageCostCny == null && i.workerCostCny == null ? undefined : (i.triageCostCny ?? 0) + (i.workerCostCny ?? 0);
/** 手动部署不用 AI，还在处理的轮次可能稍后才有费用。 */
const unknownCost = (x: WorkOrderRound) => !!x.endedAt && x.costCny == null && !!x.ownerKind && x.ownerKind !== 'manual';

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
  if (i.kind === 'requirement') return '想法';
  if (i.source === 'error') return '报错';
  return i.source === 'agent' || i.source === 'external' || i.source === 'audit' ? '线索' : '反馈';
}

type Standing = Pick<Order, 'state' | 'now'> & Partial<Pick<Order, 'label' | 'question' | 'gate' | 'stop' | 'trouble' | 'hand' | 'review'>>;
/** 长问题最后一段才是要回答的，列表里只放那一段。 */
const asked = (question: string) => stripMarkdown(text(focusOf(question)));

function finished(i: InboxItem): Standing {
  if (i.resolutionKind === 'undone') return { state: 'done', label: resolutionOf('undone'), now: '' };
  if (i.undo) return { state: 'done', label: tr`撤回失败`, now: causes[i.undo.code!], trouble: true };
  if (i.status === 'dropped') {
    const into = /^已合并至工单 \S+?「(.+)」$/.exec(i.workerSummary?.trim() ?? '')?.[1];
    return into ? { state: 'done', label: tr`已并入`, now: into } : { state: 'done', label: tr`已关闭`, now: unjudged(i.triageReason) ? '' : text(original(i.triageReason)) };
  }
  const told = resultOf(i.workerSummary) || text(original(i.cloudResolutionNote));
  return { state: 'done', label: resolutionOf(i.resolutionKind), now: i.resolutionKind === 'merged_only' ? tr`未确认上线` : told.replace(/^已(?:上线|回复|解决)[。：:，,]\s*/, '') };
}

/** 有人或 AI 在处理就写在做什么，停着就写在等谁、等什么。等谁由守护进程判断，通知用的是同一份。 */
function standing(i: InboxItem, fault: Fault | undefined): Standing {
  const at = orderStanding(i, fault), live = i.liveProgress, next = i.recovery;
  const ai = (now: string, more: Partial<Standing> = {}): Standing => ({ state: 'ai', now, ...more });
  const you = (now: string, more: Partial<Standing> = {}): Standing => ({ state: 'you', now, ...more });
  const held = (gate: Gate): Standing => you(gates[gate], { gate });
  // 知道什么时候再试，就由时间来说。
  const why = fault ? [fault.title, fault.due ? '' : fault.text].filter(Boolean).join(tr`，`) : '';
  if (at.state === 'idea') return { state: 'done', label: tr`想法`, now: ideaNow(i) };
  if (at.state === 'done') return finished(i);
  if (at.state === 'customer') return { state: 'customer', now: asked(at.question) || tr`等待客户回复`, question: at.question || undefined };
  const waiting = next?.action && next.action !== 'ship' ? recovering.waiting
    : i.issue?.deliveryAction === 'verify' ? tr`等待核实上线`
    : i.issue?.deliveryAction === 'retry' ? tr`等待上线` : recovering.waiting;
  if (at.state === 'ai') {
    switch (at.doing) {
      case 'restart': return ai(tr`等待 Shipbox 重启后开始`);
      case 'undoing': return ai(tr`正在撤回`);
      case 'live': {
        const phase = live!.phase as Exclude<NonNullable<typeof live>['phase'], 'queued'>;
        return ai(phase === 'shipping' && i.stage !== 'check' ? tr`正在上线` : phases[phase]);
      }
      case 'children': return ai(tr`子工单处理中`);
      case 'triaging': return ai(tr`正在分诊`);
      case 'working': return ai(tr`正在开发`);
      case 'queued': return ai(live?.queueReason === 'project_limit' ? tr`排队中，项目并行数已满` : tr`排队中`);
      case 'fault': return ai(i.issue?.deliveryAction && fault?.state === 'waiting' ? waiting : why);
      case 'retry': return ai(waiting);
      case 'checking': return ai(i.review?.kind === 'verify' ? tr`正在核实上线` : tr`正在核实`);
      case 'check_later': return ai(i.review?.kind === 'verify' ? reviewText.verify : next!.cause !== 'unchecked' && next!.cause in causes ? tr`${causes[next!.cause as keyof typeof causes]}，稍后重新核实` : tr`等待核实`);
      case 'starting': return ai(tr`排队中`);
      case 'splitting': return ai(tr`正在拆分`);
      case 'new_message': return ai(tr`收到新消息，继续处理`);
    }
  }
  switch (at.why) {
    case 'hand': {
      const ended = i.takeover === 'closed';
      return you(i.terminal && !i.terminal.started ? tr`在终端运行命令后开始` : ended ? tr`人工处理中，窗口已关闭` : tr`人工处理中`, { hand: { terminal: i.terminal ?? undefined, ended } });
    }
    case 'reply': return you(asked(at.question) || tr`等待客户回复`, { question: at.question || undefined });
    case 'question': return you(asked(at.question) || gates.owner, { gate: 'owner', question: at.question || undefined });
    case 'resume': return you(tr`已停止，发送消息后继续`);
    case 'fault':
    case 'issue': {
      const delivery = i.issue?.deliveryAction;
      if (delivery && next && next.state !== 'stopped') return ai(waiting);
      const reason = at.why === 'fault' && !delivery ? why : i.stage === 'work' && i.issue?.code === 'failed' ? tr`开发失败` : causes[i.issue!.code];
      return you(delivery === 'batch' ? tr`${reason}，请选中原来的工单一起上线` : reason, { trouble: true });
    }
    case 'ship':
    case 'look': {
      const { review } = i;
      switch (review?.kind) {
        case 'preview': return you(review.url ? reviewText.preview : reviewText.previewUnavailable, { review });
        case 'local': return you(reviewText.local, { review });
        case 'verify': return you(next?.reason === 'daily' ? gaveUp.daily : tr`尚未确认改动已上线`, { review });
        case 'automatic':
        case undefined:
          if (at.why === 'look') return you(reviewText.blocked, { review });
          return you(review ? reviewText.automatic : gates.merge, { review, gate: 'merge' });
      }
    }
    case 'plan': return you(tr`拆分方案待确认`, { gate: 'owner' });
    case 'unchecked': return you(uncheckedBy(next!.reason!), { gate: 'check', stop: next!.reason });
    case 'check': return held('check');
    case 'judge': return held('judge');
    case 'fix': return held('fix');
  }
}

/** 分诊把验收标准接在说明后面，它另有一处单独列出。 */
const summaryOf = (s: string | null | undefined) => original(s?.replace(/\n验收：[\s\S]*$/, ''));
/** AI 整理过的说明，没整理过就空着。 */
const briefOf = (i: Pick<InboxItem, 'triageSummary' | 'triageReason'> & { aiSummary?: string | null }) => summaryOf(i.aiSummary ?? i.triageSummary ?? (unjudged(i.triageReason) ? '' : i.triageReason));
/** 想法里 AI 问的事不催，只是说在前面。 */
function ideaNow(i: InboxItem): string {
  const open = i.nextStep && ['owner', 'review', 'question'].includes(i.nextStep.kind) ? clean(i.nextStep.issue) : '';
  return asked(open || briefOf(i)) || tr`暂无讨论`;
}

const stampOf = (i: InboxItem) => [i.updatedAt, i.status, i.stage, i.verified ? 1 : 0, i.issue?.code, i.issue?.deliveryAction, i.review?.kind, i.review?.kind === 'preview' ? i.review.url : '', i.metrics.roundCount, i.messageCount, i.pendingNotes, i.startsAfterRestart ? 1 : 0, i.recovery?.state, i.recovery?.action, i.undo?.at, i.undo?.state].join('|');

export function toOrder(i: InboxItem, fault?: Fault): Order {
  const { state, label = states[state].name, trouble = false, ...where } = standing(i, fault);
  const live = !!i.liveProgress && i.liveProgress.phase !== 'queued';
  const source = sourceOf(i);
  const title = source === '报错' ? formatErrorTitle(i.title) : i.title === ERASED_TITLE ? tr`已删除的反馈` : i.title;
  const quickReplies = (i.status === 'needs_info' || i.nextStep?.kind === 'owner') && i.pendingQuestion?.quickReplies?.length ? [...i.pendingQuestion.quickReplies] : undefined;
  return {
    id: i.workOrderId, title, ...(title !== i.title && source === '报错' ? { rawTitle: i.title } : {}), app: i.appId, source, person: isOwn(i) ? undefined : i.author ?? i.contributors[0], idea: isIdea(i),
    state, label, trouble, deliveryAction: i.issue?.deliveryAction, ...where, advised: where.gate === 'owner' && i.nextStep?.kind === 'owner', quickReplies, resolution: i.resolutionKind ?? null,
    undoFailed: i.undo?.state === 'failed' ? { error: fromDaemon(i.undo.error ?? ''), conflict: i.undo.code === 'merge_conflict' } : undefined,
    stage: stageAt[i.stage], at: ms(live ? i.liveProgress!.startedAt : i.updatedAt), updatedAt: ms(i.updatedAt),
    lastRunner: i.workerRunner ?? undefined,
    readyToShip: i.status === 'ready_review' && !i.takeover && !i.pendingNotes && i.availableActions.includes('ship')
      && (where.gate === 'merge' || (trouble && i.issue?.deliveryAction === 'batch')),
    round: i.metrics.firstDispatchedAt ? i.metrics.roundCount : 0, cost: spent(i), live,
    fault: isStoppedByOwner(i) ? undefined : fault?.id, parent: i.parentId ?? undefined, seq: i.childSeq ?? 0, split: i.status === 'coordinating', can: [...i.availableActions], stamp: stampOf(i),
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
    title: checks ? tr`检查未通过` : f.cause === 'failed' && members[0]?.stage === 'work' ? tr`开发失败` : causes[f.cause],
    text: f.state !== 'stopped' ? recovering[f.state] : stop ? gaveUp[stop] : noRepo ? tr`未绑定代码仓库` : manual ? tr`自动恢复未开启` : '',
    error: reason(f.message), due: ms(f.nextAt) || undefined, orders: f.orders.map(o => o.id), apart,
    fix: !stopped ? undefined : uncertain ? { node: 'ship', name: tr`设置查询命令` } : stop === 'budget' || stop === 'daily' ? { node: 'heal', name: tr`调整费用上限` } : manual ? { node: 'heal', name: tr`自动恢复设置` } : undefined,
  };
}

/** 图片走当前页面的地址，换一台设备打开也能看到。 */
const here = (url: string) => { const u = new URL(url, location.href); return u.pathname + u.search; };
const squeeze = (s: string) => s.replace(/\s+/g, '');
function shotsOf(r: OrderResponse): Shot[] {
  // 截图的说明常常就是客户那句话，对话里已经有了，不再写一遍。
  const said = squeeze((r.primaryThread?.messages ?? []).map(m => m.body).join(''));
  return r.screenshotUrls.map(s => ({
    url: here(s.url), proof: s.kind === 'proof', label: s.kind === 'proof' ? tr`完成后 ${fromDaemon(s.label)}` : s.label === 'Primary screenshot' ? tr`反馈截图` : fromDaemon(s.label),
    note: s.note && !said.includes(squeeze(s.note)) ? s.note : undefined,
  }));
}

function roundOutcome(x: WorkOrderRound) {
  if (x.outcome === 'shipped') return resolutionOf(x.resolutionKind);
  const last = x.deliveries?.at(-1);
  if ((x.outcome === 'failed' || x.outcome === 'ready_review') && last?.issueCode) return deliveryOf(last);
  return outcomes[x.outcome];
}

const outcomeTone: Partial<Record<WorkOrderRound['outcome'], Tone>> = { running: 'run', shipped: 'done', failed: 'fail', ready_review: 'wait' };
type RoundDelivery = NonNullable<WorkOrderRound['deliveries']>[number];
function toDelivery(d: RoundDelivery): Delivery {
  const bad = d.status === 'blocked' || d.status === 'failed' || d.status === 'deployment_unknown' || d.status === 'cancelled';
  const passed = [!!d.issueCode || d.merged || d.status === 'merging' || d.status === 'deploying', d.merged || d.pushed, d.deployed];
  const at = passed.findIndex(ok => !ok);
  const mark = (i: number): Stage => i < at || at < 0 ? 'done' : i > at ? 'todo' : bad ? 'fail' : d.status === 'succeeded' ? 'skip' : 'now';
  return {
    sha: d.candidateSha.slice(0, 7), label: deliveryOf(d), tone: d.deployed ? 'done' : bad ? 'fail' : d.status === 'succeeded' ? 'quiet' : 'run',
    stages: [tr`检查`, tr`合并`, tr`上线`].map((name, i) => [name, mark(i)]),
  };
}

/** 收件箱里记下的换类型，客户也看得到，这里换成你按过的按钮名。 */
const movedText = (body: string) => /^(?:已转为需求资料收录|Converted to requirement)/.test(body) ? tr`已转为想法` : /^(?:已转为问题|Converted to feedback)/.test(body) ? tr`想法开始处理` : fromDaemon(body);

function messagesOf(thread: CloudFeedbackDetailLite | null, own: boolean): Entry[] {
  if (!thread) return [];
  const say = (at: string, text: string, from: SayFrom, name: string, files: string[] = []): Entry =>
    ({ at: ms(at), kind: 'say', from, channel: own ? 'private' : 'thread', name, text, files });
  if (!thread.messages?.length) return thread.message ? [say(thread.createdAt, thread.message, own ? 'owner' : 'reporter', own ? tr`你` : thread.author ?? tr`客户`)] : [];
  return thread.messages.map((m): Entry => {
    if (m.role === 'system') return { at: ms(m.createdAt), kind: 'gap', text: movedText(m.body) };
    const files = (m.evidences ?? []).flatMap(e => e.kind === 'file' && e.originalName ? [e.originalName] : []);
    const asked = m.role === 'reporter' || m.role === 'user';
    // 你在这里新建的工单，守护进程用同一个作者名写进收件箱。
    if (m.author === OWNER_REPLY_AUTHOR || (asked && own)) return say(m.createdAt, m.body, 'owner', tr`你`, files);
    if (asked) return say(m.createdAt, m.body, 'reporter', m.author ?? tr`客户`, files);
    return say(m.createdAt, m.body, 'ai', !m.author || m.author === 'shipboxd' ? 'AI' : authorName(m.author), files);
  });
}

/** 拆开以后 AI 说一声，每件事去了哪里。 */
function splitNote(i: InboxItem): Entry[] {
  const plan = i.splitPlan;
  if (!plan?.appliedKey) return [];
  const lines = plan.items.map(p => `- ${tr`${p.title}：${partKinds[p.action]}`}`);
  return [{ at: ms(plan.appliedAt), kind: 'say', from: 'ai', channel: 'private', name: 'AI', text: [tr`包含 ${plan.items.length} 项独立内容，已拆分处理`, lines.join('\n'), tr`如需调整拆分，请发送消息`].join('\n\n'), files: [] }];
}

/** 合起来的时候，守护进程把其余几条抄成一条说明。 */
const MERGED_NOTE = /^(?:已合并以下工单到本工单统一处理|相关的已结束工单，结果保持不变)/;
const noteFiles = (n: Pick<OperatorNote, 'files'>) => (n.files ?? []).map(file => file.split('/').at(-1)!);

function storyOf(r: OrderResponse): Entry[] {
  const { workOrder: wo } = r;
  const said = messagesOf(r.primaryThread, isOwn(wo));
  // 刚收到、还没派出去的那一轮不算处理过。
  const done = r.rounds.filter(x => x.dispatchedAt);
  const idea = isIdea(wo);
  // AI 停下来问你时，守护进程把问题写进同一处说明，那不是分诊的结论。
  const summary = readRequirementBrief(wo.triageSummary ?? '').question ? '' : summaryOf(wo.triageSummary);
  const judged = idea ? briefOf(wo) : summary || (unjudged(wo.triageReason) ? '' : original(wo.triageReason));
  const start = (s: string) => s.replace(/\s+/g, '').slice(0, 60);
  /** 还没回答的问题显示在最下面，不写两遍。 */
  const waiting = start(original(wo.nextStep?.issue));
  /** 结果已经原样回复给提交人时，不再写第二遍。 */
  const told = (note: string | null) => !!note && (said.some(m => m.kind === 'say' && m.from === 'ai' && start(original(m.text)) === start(original(note)))
    // 关闭时没有结果，守护进程放的是分诊的理由。
    || (wo.status === 'dropped' && start(original(note)) === start(original(wo.triageReason))));
  const items: Entry[] = [
    ...said,
    ...r.notes.map((n): Entry => {
      if (MERGED_NOTE.test(n.body)) return { at: ms(n.createdAt), kind: 'merged', text: n.body, count: n.body.match(/^- .+（wo_[^）]+）$/gm)?.length ?? 0 };
      const reader = n.deliveredAt ? done.findLast(x => x.ownerKind !== 'manual' && x.startedAt <= n.deliveredAt!) : undefined;
      // 开始时就带上了，有的 Agent 要等做完才说读过。
      const holder = n.deliveredAt ? undefined : done.find(x => x.ownerKind !== 'manual' && !x.endedAt && x.startedAt >= n.createdAt);
      return {
        at: ms(n.createdAt), kind: 'say', from: 'owner', channel: 'private', name: tr`你`, text: n.body, files: noteFiles(n),
        seen: n.unconfirmed ? tr`送达未确认` : reader ? tr`AI 已读 · 第 ${reader.round} 轮` : n.deliveredAt ? tr`AI 已读` : holder ? tr`已发送给 AI · 第 ${holder.round} 轮` : idea ? tr`开始处理时发送给 AI` : tr`AI 未读`,
      };
    }),
    ...splitNote(wo),
    // 正在回答的那一句由 pendingDiscussion 显示，不写两遍。
    ...(r.discussions ?? []).filter(d => d.answer || d.createdAt !== r.pendingDiscussion?.startedAt).map((d): Entry => ({
      at: ms(d.createdAt), kind: 'discuss', question: d.question, files: noteFiles(d), answer: d.answer,
      model: d.model ?? '', cost: d.costCny ?? undefined, sha: d.headSha ?? undefined,
    })),
    // 一轮有开始和结束两个时刻，中间可以插话，所以分成两条。手动上线几秒就结束，只写结果。
    // 上一轮结束和下一轮开始可能记在同一刻，先写结束。
    ...done.flatMap((x, i): Entry[] => {
      const at = Math.max(ms(x.startedAt), ms(done[i - 1]?.endedAt) + 1);
      return x.ownerKind === 'manual' ? [] : x.ownerKind === 'rex' ? [{ at, kind: 'gap', text: tr`已转为人工处理` }] : [{ at, kind: 'start', n: x.round }];
    }),
    ...done.filter(x => x.endedAt || (x.outcome !== 'running' && x.outcome !== 'queued')).map((x): Entry => ({
      at: ms(x.endedAt) || ms(x.startedAt), kind: 'round', n: x.round, trigger: triggers[x.trigger], model: x.model ?? '', sec: x.durationSec ?? undefined, cost: x.costCny ?? undefined, billed: x.billedUsd ?? undefined, unknownCost: unknownCost(x),
      outcome: roundOutcome(x), tone: outcomeTone[x.outcome] ?? 'quiet', note: told(x.resultNote) ? undefined : original(x.resultNote) || undefined, decided: x.decided ?? undefined, error: reason(x.error) || undefined, deliveries: (x.deliveries ?? []).map(toDelivery),
    })),
    // 问题和那一轮的结束几乎同时记下，排在结束的后面。
    ...(r.questions ?? []).filter(q => start(original(q.body)) !== waiting).map((q): Entry => {
      const asked = ms(q.createdAt), end = done.map(x => ms(x.endedAt)).find(at => Math.abs(at - asked) < 5000) ?? 0;
      return { at: Math.max(asked, end), kind: 'say', from: 'ai', channel: 'private', name: 'AI', text: wholeOf(clean(q.body)), files: [] };
    }),
  ];
  if (judged) {
    // 分诊在第一轮处理之前，记录里没有单独的时刻。
    const at = Math.min(ms(done[0]?.startedAt) || Infinity, Math.max(ms(wo.createdAt), said[0]?.at ?? 0) + 1) - (done.length ? 1 : 0);
    // 想法里它就是 AI 的第一句话，工单里它是写给 AI 的记录。
    items.push(idea ? { at, kind: 'say', from: 'ai', channel: 'private', name: 'AI', text: judged, files: [] } : {
      at, kind: 'judge', text: judged, accept: (wo.acceptance ?? '').split(/\r?\n/).map(l => l.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim()).filter(Boolean),
      model: wo.triageModel ?? '', cost: wo.triageCostCny ?? 0,
    });
  }
  return items.sort((a, b) => a.at - b.at);
}

const childState = (c: OrderResponse['splitChildren'][number]): [Stage, string] =>
  c.status === 'shipped' ? ['done', resolutionOf(c.resolutionKind)] : c.status === 'dropped' ? ['skip', tr`已关闭`]
    : c.status === 'in_progress' || c.status === 'verifying' ? ['now', phases.running] : c.status === 'ready_review' ? ['fail', gates.merge] : ['todo', tr`未开始`];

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
    children: r.splitChildren.map((c): Child => { const [state, label] = childState(c); return { id: c.id, seq: c.childSeq ?? 0, title: c.title, state, label, paths: [...c.scopePaths ?? []] }; }).sort((a, b) => a.seq - b.seq),
    parallel: wo.splitMode === 'parallel', plan: partsOf(wo),
    facts: [
      ...(thread?.route ? [{ name: tr`页面`, value: thread.route }] : []), ...(model ? [{ name: 'Agent', value: model }] : []),
      ...((thread?.resolvedCommit ?? wo.resolvedCommit) ? (() => { const sha = (thread?.resolvedCommit ?? wo.resolvedCommit)!; return [{ name: tr`对应提交`, value: sha, short: sha.slice(0, 8), copy: true }]; })() : []),
      { name: tr`工单编号`, value: id, copy: true },
      ...(wo.worktreePath ? [{ name: tr`代码目录`, value: wo.worktreePath, short: '…/' + wo.worktreePath.split('/').slice(-2).join('/'), copy: true }] : []), ...(wo.acpSessionId ? [{ name: tr`会话编号`, value: wo.acpSessionId, copy: true }] : []),
    ],
    logs: [...(thread?.diagnostics?.consoleErrors ?? []).map(e => e.message), ...(thread?.diagnostics?.failedRequests ?? []).map(q => `${q.method} ${q.path} ${q.status}`)],
    feedback: isOwn(wo) ? undefined : thread?.id,
    linked: r.linkedThreads.map(t => ({ name: t.author ?? tr`客户`, at: ms(t.createdAt), text: t.message || t.title })),
    related: [...wo.relatedIds, ...(wo.splitPlan?.applied ?? []).map(a => a.workOrderId).filter(to => !r.splitChildren.some(c => c.id === to))],
  };
}

/** 进展是一句短话。最后那份给 AI 自己看的长报告会被截断，不在这里显示。 */
const readable = (note: string) => !note.endsWith('…') && (lang === 'en' || /\p{Script=Han}/u.test(note));
const stepState = { pending: 'todo', in_progress: 'now', done: 'done', skipped: 'skip', failed: 'fail' } as const;
export const toLive = (t: WorkOrderActivityTimeline): Live => ({
  id: t.workOrderId, steps: t.steps.map(s => ({ title: s.title, state: stepState[s.status] })),
  files: t.changedFiles.map(line => { const [, mark = '', path = line] = /^(\S+)\s+(.*)$/.exec(line) ?? []; return { mark, path }; }), said: t.milestones.findLast(m => readable(m.summary))?.summary,
});

type Observation = Pick<CloudFeedbackDetailLite, 'id' | 'title' | 'appId' | 'createdAt'>;
export const toLeads = (
  findings: readonly Observation[],
  errors: readonly ErrorFamily[],
  incidents?: readonly ErrorIncident[],
): Lead[] => {
  const findingLeads: Lead[] = findings.map((f): Lead => ({
    id: f.id, kind: '线索', title: f.title, app: f.appId, at: ms(f.createdAt), count: 1,
  }));
  if (incidents) {
    const errorLeads: Lead[] = incidents.map((inc): Lead => {
      const title = inc.aiOrganized ? inc.title : formatErrorTitle(inc.title);
      const rawTitle = inc.aiOrganized
        ? (inc.members[0]?.title && inc.members[0].title !== title ? inc.members[0].title : undefined)
        : (title !== inc.title ? inc.title : undefined);
      return {
        id: inc.primaryFingerprint,
        kind: '报错',
        title,
        ...(rawTitle ? { rawTitle } : {}),
        app: inc.appId,
        at: ms(inc.lastSeenAt),
        count: inc.count,
        lane: inc.lane,
        cause: inc.cause || undefined,
        recommendation: inc.recommendation || undefined,
        ongoing: inc.ongoing,
        aiOrganized: inc.aiOrganized,
        count15m: inc.count15m,
        sessions15m: inc.uniqueSessions15m,
        release: inc.lastRelease && inc.lastRelease !== 'unknown' ? inc.lastRelease : undefined,
        routes: [...inc.routes],
        familyIds: [...inc.familyIds],
        linkedWorkOrderId: inc.linkedWorkOrderId ?? undefined,
        linkedWorkOrderTitle: inc.linkedWorkOrderTitle ?? undefined,
        priorWorkOrderId: inc.priorWorkOrderId ?? undefined,
        priorWorkOrderTitle: inc.priorWorkOrderTitle ?? undefined,
        members: inc.members.map(m => {
          const pretty = formatErrorTitle(m.title);
          return {
            id: m.id,
            fingerprint: m.fingerprint,
            title: pretty,
            ...(pretty !== m.title ? { rawTitle: m.title } : {}),
            count: m.count,
            count15m: m.count15m,
            routes: [...m.routes],
          };
        }),
      };
    });
    return [...errorLeads, ...findingLeads];
  }
  return [
    ...findingLeads,
    ...errors.map((e): Lead => {
      const title = formatErrorTitle(e.title);
      return {
        id: e.fingerprint, kind: '报错', title, ...(title !== e.title ? { rawTitle: e.title } : {}),
        app: e.appId, at: ms(e.lastSeenAt), count: e.count, lane: 'fix',
        count15m: e.count15m ?? 0, sessions15m: e.uniqueSessions15m ?? 0,
        ongoing: (e.count15m ?? 0) > 0, familyIds: [e.id], routes: [...e.routes],
      };
    }),
  ].sort((a, b) => b.at - a.at);
};

/** 首页角标只计入需要关注的线索、建议修复与持续波动，不含已收纳与关联工单。 */
export const isActionableLead = (lead: Lead): boolean =>
  lead.kind === '线索' || !lead.lane || lead.lane === 'fix' || (lead.lane === 'upstream' && Boolean(lead.ongoing));
