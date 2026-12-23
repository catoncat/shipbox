// 把守护进程的事实换成页面要显示的话。只改这里的措辞，不在这里决定能不能做什么。
import {
  extractConciseResolution, resolutionLabel, type CloudFeedbackDetailLite, type ErrorFamily, type InboxItem, type OperatorNote, type PipelineFault,
  type WorkerLivePhase, type WorkOrderActionInfo, type WorkOrderActivityTimeline, type WorkOrderIssueCode, type WorkOrderRecoveryStop,
  type WorkOrderRound, type WorkOrderStage,
} from '@shipbox/daemon/client';
import type { Child, Delivery, Detail, Entry, Fault, Gate, Lead, Live, Need, NeedDetail, Order, Shot, Source, Stage, State, Tone } from './types';

/** GET /api/work-orders/:id 里用到的部分。 */
export interface OrderResponse {
  readonly workOrder: InboxItem;
  readonly actions: readonly WorkOrderActionInfo[];
  readonly metrics: InboxItem['metrics'];
  readonly rounds: readonly WorkOrderRound[];
  readonly notes: readonly OperatorNote[];
  readonly primaryThread: CloudFeedbackDetailLite | null;
  readonly linkedThreads: readonly CloudFeedbackDetailLite[];
  readonly splitChildren: readonly (Pick<InboxItem, 'title' | 'status' | 'childSeq' | 'scopePaths' | 'resolutionKind'> & { readonly id: string })[];
  readonly screenshotUrls: readonly { readonly url: string; readonly label: string; readonly note?: string | null; readonly kind?: string }[];
}

const stageAt: Record<WorkOrderStage, number> = { intake: 0, verify: 1, triage: 2, work: 3, check: 4, merge: 5, deploy: 6 };
const phases: Record<Exclude<WorkerLivePhase, 'queued'>, string> = {
  worktree: '准备代码', resolving_account: '准备代码', starting_acp: '启动 Agent', running: '修改中', resolving_conflict: '解冲突', shipping: '检查中',
};
const causes: Record<WorkOrderIssueCode, [title: string, short: string]> = {
  quota: ['模型额度用完了', '等额度'], provider: ['模型服务出错', '模型出错'], interrupted: ['模型答到一半断了', '断了'], network: ['网络不通', '网络不通'],
  timeout: ['一轮做得太久，超时了', '超时'], daemon_restarted: ['Shipbox 停过，做到一半断了', '断了'], takeover_closed: ['接手窗口关掉了', '窗口关了'],
  install_failed: ['装不上依赖', '缺依赖'], merge_conflict: ['和别人的改动冲突', '有冲突'], main_broken: ['主线自己坏了', '等主线'],
  review_blocked: ['复查发现问题', '复查没过'], review_incomplete: ['复查没跑完', '复查没完'], deploy_failed: ['发布命令报错', '发布失败'],
  deploy_unknown: ['说不清有没有上线', '待核对'], reverted: ['改动已被撤回', '已撤回'], failed: ['没有做成', '没做成'],
};
const gaveUp: Record<WorkOrderRecoveryStop, string> = {
  attempts: '自己试过几次还不行，停下来等你。', budget: '自动恢复的花费到上限了。', stale: '停得太久，没有自动去动它。',
  environment: '这台电脑上缺权限、空间或者命令，要先处理好。', unverifiable: '没有查线上版本的命令，不敢重复发布。',
  edited: '停下以后有人改过代码，没有自动去动它。', reverted: '改动已被撤回，没有自动重新发布。',
};

const ms = (iso: string | null | undefined) => (iso && Date.parse(iso)) || 0;
const text = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() ?? '';
/** 执行器加在前面的外壳不说明原因。 */
const reason = (s: string | null | undefined) => text(s).replace(/^Runner '[^']+' failed \(\d+\): /, '');
const spent = (i: Pick<InboxItem, 'triageCostCny' | 'workerCostCny'>) => (i.triageCostCny ?? 0) + (i.workerCostCny ?? 0);

/** 还在需求池里等着定。开工以后就是一张单，和别的单放在一起看。 */
export const isNeed = (i: InboxItem) => i.status === 'collected';
/** 判断没有打开时，守护进程用这两句话记下来，不是判断的结论。 */
const unjudged = (s: string | null | undefined) => /^(Notify-only mode|Triage disabled)/.test(s ?? '');

function sourceOf(i: InboxItem): Source {
  if (i.parentId) return '拆分';
  if (i.kind === 'requirement') return '需求';
  if (i.source === 'error') return '报错';
  return i.source === 'agent' || i.source === 'external' || i.source === 'audit' ? '线索' : '反馈';
}

/** 状态、短标签和一句话。先看有没有人或 Agent 在动它，再看为什么停。 */
function standing(i: InboxItem, fault: Fault | undefined): [State, string, string, Gate?] {
  const live = i.liveProgress;
  if (i.status === 'shipped') return ['done', resolutionLabel(i.resolutionKind), text(extractConciseResolution(i.workerSummary) ?? i.triageReason)];
  if (i.status === 'dropped') return ['done', '不处理', text(i.triageReason)];
  if (i.manualControl || i.takeover === 'open') return ['hand', '你在处理', i.takeover === 'open' ? '接手窗口开着' : '改完以后交还给 AI'];
  if (live && live.phase !== 'queued') return ['run', live.phase === 'shipping' && i.stage !== 'check' ? '上线中' : phases[live.phase], text(live.lastActivity)];
  if (i.status === 'coordinating') return ['run', '子单在做', text(i.coordinationReason)];
  if (i.status === 'triaging') return ['run', '判断中', '正在看懂这件事'];
  if (i.status === 'in_progress' || i.status === 'verifying') return ['run', '修改中', ''];
  if (i.status === 'queued') return ['queue', '排队', live?.queueReason === 'project_limit' ? '这个项目同时做的单满了' : '等位置'];
  if (i.status === 'needs_info') return ['reply', '等回复', text(i.pendingQuestion?.body ?? i.nextStep?.issue ?? i.cloudProgressNote)];
  if (i.status === 'deferred') return ['later', '已搁置', text(i.deferReason) || '先放着'];
  if (fault) return [fault.state === 'stopped' ? 'stuck' : 'heal', causes[i.issue?.code ?? 'failed'][1], i.issue?.code === 'failed' ? reason(i.issue.message) : fault.title];
  if (i.nextStep?.kind === 'retry') return ['heal', '等重试', text(i.nextStep.issue)];
  if (i.issue) return ['stuck', causes[i.issue.code][1], reason(i.issue.message)];
  if (i.status === 'ready_review') return ['held', i.availableActions.includes('ship') ? '等你上线' : '等你看', text(extractConciseResolution(i.workerSummary)) || '改好了', 'merge'];
  const next = i.recovery;
  if (next?.state === 'checking') return ['run', '核实中', '正在对照代码，看是不是真的'];
  if (next?.action === 'check') return ['queue', '等核实', '有空位就自己核实'];
  if (next?.action === 'start') return ['queue', '排队', '核实过了，有空位就开始改'];
  if (i.nextStep) return i.nextStep.kind === 'verify' ? ['held', '等核实', text(i.nextStep.issue), 'check'] : ['held', '等你看', text(i.nextStep.issue), 'owner'];
  if (i.stage === 'intake' || unjudged(i.triageReason)) return ['held', '刚收到', '还没有判断', 'judge'];
  // 判断的结论就是要人看，打开自动修改也不会开始。
  return i.triageRoute === 'needs_human' ? ['held', '等你看', text(i.triageReason), 'owner'] : ['held', '等你开始', text(i.triageReason), 'fix'];
}

const stampOf = (i: InboxItem) => [i.updatedAt, i.status, i.stage, i.issue?.code, i.metrics.roundCount, i.messageCount, i.pendingNotes, i.recovery?.state, i.recovery?.action].join('|');

export function toOrder(i: InboxItem, fault?: Fault): Order {
  const [state, label, now, gate] = standing(i, fault);
  const live = !!i.liveProgress && i.liveProgress.phase !== 'queued';
  return {
    id: i.workOrderId, title: i.title, app: i.appId, source: sourceOf(i), person: i.author ?? i.contributors[0], stage: stageAt[i.stage],
    state, label, now, gate, at: ms(live ? i.liveProgress!.startedAt : i.updatedAt), round: i.metrics.firstDispatchedAt ? i.metrics.roundCount : 0, cost: spent(i), live,
    fault: fault?.id, parent: i.parentId ?? undefined, seq: i.childSeq ?? 0, split: i.status === 'coordinating', can: [...i.availableActions], stamp: stampOf(i),
  };
}

const progress = (state: Fault['state'], many: boolean) => ({
  trying: many ? '正在用一单去试，通了就放其余的。' : '正在再试一次。',
  resuming: many ? '有空位就先放一单去试，通了再放其余的。' : '有空位就接着做。',
  waiting: many ? '到点先放一单去试，通了再放其余的。' : '到点会自己接着做。',
  stopped: '',
})[state];

/** 停下的单按原因归好了，这里补上它卡在哪一环、为什么没有自己恢复。 */
export function toFault(f: PipelineFault, items: ReadonlyMap<string, InboxItem>): Fault {
  const members = f.orders.map(o => items.get(o.id)).filter(i => i !== undefined);
  const stop = members.find(i => i.recovery?.state === 'stopped')?.recovery?.reason;
  const apart = f.orders.flatMap(o => o.blocked ? [{ id: o.id, why: o.blocked.message }] : []);
  const uncertain = stop === 'unverifiable' || f.orders.some(o => o.blocked?.code === 'unverifiable');
  const manual = members.length > 0 && members.every(i => !i.recovery);
  const stopped = f.state === 'stopped';
  const checks = f.cause === 'failed' && members[0]?.stage === 'check';
  return {
    id: f.id, app: f.appId ?? '', apps: [...new Set(f.orders.map(o => o.appId))], stage: stageAt[members[0]?.stage ?? 'work'], state: f.state,
    title: checks ? '检查没有通过' : causes[f.cause][0],
    text: stopped ? (stop ? gaveUp[stop] : manual ? '「出错时自己恢复」没有打开，停下来等你。' : '停下来等你。') : progress(f.state, f.orders.length > 1),
    error: reason(f.message), due: ms(f.nextAt) || undefined, orders: f.orders.map(o => o.id), apart,
    fix: !stopped ? undefined : uncertain ? { node: 'ship', name: '填核对命令' } : stop === 'budget' ? { node: 'heal', name: '调高上限' } : manual ? { node: 'heal', name: '打开自动恢复' } : undefined,
  };
}

/** 流水线自己转来的问题，前面带着这几个字。 */
const ASKED = /^需要(?:先确认|决定)：/;
export function toNeed(i: InboxItem): Need {
  const brief = (i.aiSummary ?? i.triageSummary ?? (unjudged(i.triageReason) ? '' : i.triageReason) ?? '').trim();
  const step = i.nextStep && ['owner', 'review', 'question'].includes(i.nextStep.kind) ? i.nextStep.issue : undefined;
  const question = step ?? (ASKED.test(brief) ? brief.replace(ASKED, '') : undefined);
  const people = i.contributors.length > 1 ? `${i.contributors[0]} 等 ${i.contributors.length} 人` : i.contributors[0] ?? i.author ?? '流水线转来的';
  return {
    id: i.workOrderId, title: i.title, app: i.appId, state: question && !i.pendingNotes ? 'ask' : brief ? 'ready' : 'raw', from: people,
    at: ms(i.updatedAt), cost: spent(i), goal: question && ASKED.test(brief) ? '' : brief, topic: i.topic ?? undefined, urgent: i.priority === 'high',
    question, can: [...i.availableActions], stamp: stampOf(i),
  };
}

/** 图片走当前页面的地址，换一台设备打开也能看到。 */
const here = (url: string) => { const u = new URL(url, location.href); return u.pathname + u.search; };
const shotsOf = (r: OrderResponse): Shot[] => r.screenshotUrls.map(s => ({
  url: here(s.url), label: s.kind === 'proof' ? `改好后 ${s.label}` : s.label === 'Primary screenshot' ? '反馈截图' : s.label, note: s.note ?? undefined,
}));

const outcomeTone: Partial<Record<WorkOrderRound['outcome'], Tone>> = { running: 'run', shipped: 'done', failed: 'fail', ready_review: 'wait' };
type RoundDelivery = NonNullable<WorkOrderRound['deliveries']>[number];
function toDelivery(d: RoundDelivery): Delivery {
  const bad = d.status === 'blocked' || d.status === 'failed' || d.status === 'deployment_unknown' || d.status === 'cancelled';
  const passed = [d.merged || d.status === 'merging' || d.status === 'deploying', d.merged, d.deployed];
  const at = passed.findIndex(ok => !ok);
  const mark = (i: number): Stage => i < at || at < 0 ? 'done' : i > at ? 'todo' : bad ? 'fail' : d.status === 'succeeded' ? 'skip' : 'now';
  return {
    sha: d.candidateSha.slice(0, 7), label: d.label, tone: d.deployed ? 'done' : bad ? 'fail' : d.status === 'succeeded' ? 'quiet' : 'run',
    stages: ['检查', '并入', '上线'].map((name, i) => [name, mark(i)]),
  };
}

function messagesOf(thread: CloudFeedbackDetailLite | null): Entry[] {
  if (!thread) return [];
  if (!thread.messages?.length) return thread.message ? [{ at: ms(thread.createdAt), kind: 'say', from: 'person', name: thread.author ?? '提交人', text: thread.message, files: [] }] : [];
  return thread.messages.map((m): Entry => m.role === 'system'
    ? { at: ms(m.createdAt), kind: 'gap', text: m.body }
    : {
      at: ms(m.createdAt), kind: 'say', from: m.role === 'reporter' || m.role === 'user' ? 'person' : 'us',
      name: m.role === 'reporter' || m.role === 'user' ? m.author ?? '提交人' : m.author ?? 'Shipbox', text: m.body,
      files: (m.evidences ?? []).flatMap(e => e.kind === 'file' && e.originalName ? [e.originalName] : []),
    });
}

function storyOf(r: OrderResponse): Entry[] {
  const { workOrder: wo } = r;
  const said = messagesOf(r.primaryThread);
  // 刚收到、还没派出去的那一轮不算动过手。
  const done = r.rounds.filter(x => x.dispatchedAt);
  const judged = text(wo.triageSummary) || (unjudged(wo.triageReason) ? '' : text(wo.triageReason));
  const entries: Entry[] = [
    ...said,
    ...r.notes.map((n): Entry => ({ at: ms(n.createdAt), kind: 'say', from: 'ai', name: '你告诉 AI', text: n.body, files: [] })),
    ...done.map((x): Entry => ({
      at: ms(x.startedAt), kind: 'round', n: x.round, trigger: x.triggerLabel, model: x.model ?? '', sec: x.durationSec ?? undefined, cost: x.costCny ?? undefined,
      outcome: x.outcomeLabel, tone: outcomeTone[x.outcome] ?? 'quiet', note: x.resultNote ?? undefined, error: reason(x.error) || undefined, deliveries: (x.deliveries ?? []).map(toDelivery),
    })),
  ];
  if (judged) entries.push({
    // 判断在第一轮动手之前，记录里没有单独的时刻。
    at: Math.min(ms(done[0]?.startedAt) || Infinity, Math.max(ms(wo.createdAt), said[0]?.at ?? 0) + 1) - (done.length ? 1 : 0),
    kind: 'judge', text: judged, accept: (wo.acceptance ?? '').split(/\r?\n/).map(l => l.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim()).filter(Boolean),
    model: wo.triageModel ?? '', cost: wo.triageCostCny ?? 0,
  });
  return entries.sort((a, b) => a.at - b.at);
}

const childState = (c: OrderResponse['splitChildren'][number]): [Stage, string] =>
  c.status === 'shipped' ? ['done', resolutionLabel(c.resolutionKind)] : c.status === 'dropped' ? ['skip', '不处理']
    : c.status === 'in_progress' || c.status === 'verifying' ? ['now', '在做'] : c.status === 'ready_review' ? ['fail', '停下了'] : ['todo', '还没开始'];

export function toDetail(r: OrderResponse): Detail {
  const { workOrder: wo, metrics: m, primaryThread: thread } = r;
  const model = [...new Set([wo.workerRunner, wo.workerModel])].filter(Boolean).join(' · ');
  const id = 'id' in wo ? String(wo.id) : wo.workOrderId;
  return {
    id, shots: shotsOf(r), triage: wo.triageCostCny ?? 0, rework: m.reworkCount, retry: m.retryCount,
    spent: { total: m.totalLeadSec ?? (ms(m.reportedAt) ? (Date.now() - ms(m.reportedAt)) / 1000 : undefined), work: m.firstDispatchedAt ? m.activeWorkSec ?? undefined : undefined, wait: m.userWaitSec || undefined },
    story: storyOf(r),
    blocked: r.actions.flatMap(a => a.blocked && a.blocked.code !== 'not_applicable' ? [{ name: a.action, why: a.blocked.message }] : []),
    children: r.splitChildren.map((c): Child => { const [state, label] = childState(c); return { id: c.id, seq: c.childSeq ?? 0, title: c.title, state, label, paths: [...c.scopePaths ?? []] }; }).sort((a, b) => a.seq - b.seq),
    facts: [
      ...(thread?.route ? [{ name: '页面', value: thread.route }] : []), ...(model ? [{ name: 'Agent', value: model }] : []), { name: '工单', value: id, copy: true },
      ...(wo.worktreePath ? [{ name: '代码目录', value: wo.worktreePath, short: '…/' + wo.worktreePath.split('/').slice(-2).join('/'), copy: true }] : []), ...(wo.acpSessionId ? [{ name: '会话', value: wo.acpSessionId, copy: true }] : []),
    ],
    logs: [...(thread?.diagnostics?.consoleErrors ?? []).map(e => e.message), ...(thread?.diagnostics?.failedRequests ?? []).map(q => `${q.method} ${q.path} ${q.status}`)],
    linked: r.linkedThreads.map(t => ({ name: t.author ?? '提交人', at: ms(t.createdAt), text: t.message || t.title })),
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
  notes: r.notes.filter(n => !n.deliveredAt).map(n => ({ id: n.id, text: n.body, at: ms(n.createdAt) })),
  quotes: [r.primaryThread, ...r.linkedThreads].flatMap(messagesOf).flatMap(e => e.kind === 'say' ? [{ name: e.name, at: e.at, text: e.text }] : []),
  related: r.workOrder.relatedIds.flatMap(id => { const name = title(id); return name ? [{ id, title: name }] : []; }),
  research: r.rounds.findLast(x => x.trigger === 'research')?.resultNote ?? undefined,
});

type Observation = Pick<CloudFeedbackDetailLite, 'id' | 'title' | 'appId' | 'createdAt'>;
export const toLeads = (findings: readonly Observation[], errors: readonly ErrorFamily[]): Lead[] => [
  ...findings.map((f): Lead => ({ id: f.id, kind: '线索', title: f.title, app: f.appId, at: ms(f.createdAt), count: 1 })),
  ...errors.map((e): Lead => ({ id: e.fingerprint, kind: '报错', title: e.title, app: e.appId, at: ms(e.lastSeenAt), count: e.count })),
].sort((a, b) => b.at - a.at);
