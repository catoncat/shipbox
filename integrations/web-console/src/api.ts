import type {
  CloudFeedbackDetailLite, DaemonLocalConfig, ErrorFamily, InboxItem, InboxOverviewStats, PipelineFault, PipelineFaultResumed, WorkOrderAction, WorkOrderActivityTimeline,
} from '@shipbox/daemon/client';
import { isNeed, toDetail, toFault, toLeads, toLive, toNeed, toNeedDetail, toOrder, type OrderResponse } from './adapt';
import { readRules, writeRules, type PolicyResponse } from './rules';
import type { Detail, Lead, Live, NeedDetail, Order, Patch, Rules, Snapshot, Stats } from './types';

/** 连不上 Shipbox，和它拒绝了某个操作是两回事。 */
export class Unreachable extends Error {}

async function call<T>(path: string, init?: { method: string; body: object; headers?: Record<string, string> }): Promise<T> {
  const res = await fetch(path, init && { method: init.method, headers: { 'Content-Type': 'application/json', ...init.headers }, body: JSON.stringify(init.body) })
    .catch(() => { throw new Unreachable('Shipbox 没在运行'); });
  const data = await res.json().catch(() => null) as (T & { error?: string }) | null;
  if (!data) throw new Unreachable('Shipbox 没有回应');
  if (!res.ok) throw new Error(data.error ?? `没有完成（${res.status}）`);
  return data;
}
const post = <T>(path: string, body: object = {}, headers?: Record<string, string>) => call<T>(path, { method: 'POST', body, headers });
const order = (id: string) => `/api/work-orders/${encodeURIComponent(id)}`;
const inApp = (path: string, app: string) => app ? `${path}?app=${encodeURIComponent(app)}` : path;

interface InboxResponse { items: InboxItem[]; apps: string[]; overview: InboxOverviewStats }
interface HealthResponse { version: string; sseConnected: boolean; draining: boolean; selfHeal?: { activeSession: { alive: boolean } | null } }

export async function snapshot(): Promise<Snapshot> {
  const [inbox, faults, health] = await Promise.all([
    call<InboxResponse>('/api/inbox'), call<{ items: PipelineFault[] }>('/api/faults'), call<HealthResponse>('/api/health'),
  ]);
  const items = new Map(inbox.items.map(i => [i.workOrderId, i]));
  const stopped = faults.items.map(f => toFault(f, items));
  const faultOf = new Map(stopped.flatMap(f => f.orders.map(id => [id, f] as const)));
  return {
    orders: inbox.items.filter(i => !isNeed(i)).map(i => toOrder(i, faultOf.get(i.workOrderId))), needs: inbox.items.filter(isNeed).map(toNeed), faults: stopped, apps: inbox.apps,
    health: { version: health.version, connected: health.sseConnected, draining: health.draining, healing: !!health.selfHeal?.activeSession?.alive },
  };
}
/** 只要统计，不要工单，所以选一个最小的列表。 */
export const stats = async (app: string): Promise<Stats> => (await call<InboxResponse>(`${inApp('/api/inbox', app)}${app ? '&' : '?'}bucket=waiting`)).overview;
export const detail = async (id: string): Promise<Detail> => toDetail(await call<OrderResponse>(order(id)));
export const need = async (id: string, title: (id: string) => string | undefined): Promise<NeedDetail> => toNeedDetail(await call<OrderResponse>(order(id)), title);
export const live = async (id: string): Promise<Live> => toLive(await call<WorkOrderActivityTimeline>(`${order(id)}/activity`));

/** 收件箱没连上时，线索和报错都读不到，当作没有。 */
export async function leads(): Promise<Lead[]> {
  const [findings, errors] = await Promise.all([
    call<{ items: CloudFeedbackDetailLite[] }>('/api/observations').catch(() => ({ items: [] })), call<{ items: ErrorFamily[] }>('/api/errors').catch(() => ({ items: [] })),
  ]);
  return toLeads(findings.items, errors.items);
}
export const review = (lead: Lead, decision: 'confirm' | 'dismiss') => lead.kind === '线索'
  ? post(`/api/observations/${encodeURIComponent(lead.id)}/review`, { decision }) : post(`/api/errors/${encodeURIComponent(lead.id)}/resolve`);

/** 操作之后工单会变成什么样。界面先按它显示，再用守护进程的结果对齐。 */
export function effect(name: WorkOrderAction): Partial<Order> | undefined {
  const at = Date.now(), idle = { fault: undefined, live: false };
  switch (name) {
    case 'run':
    case 'handback':
    case 'develop': return { ...idle, state: 'queue', label: '排队', now: '等位置', at };
    case 'ship': return { ...idle, state: 'run', label: '上线中', now: '正在并入和发布', at };
    case 'takeover': return { ...idle, state: 'hand', label: '你在处理', now: '正在打开接手窗口', at };
    case 'defer': return { ...idle, state: 'later', label: '已搁置', now: '你先放着', at };
    case 'close': return { ...idle, state: 'done', label: '人工已结单', now: '你标为已解决', at };
    case 'drop': return { ...idle, state: 'done', label: '不处理', now: '你关掉了', at };
  }
}

/** 同一条回复失败后再发，用同一个编号，提交人不会收到两遍。 */
const sending = new Map<string, string>();
/** 能不能做、发到哪里，都以守护进程当时给的为准。返回它想说的话。 */
export async function act(id: string, name: WorkOrderAction, text = ''): Promise<string | undefined> {
  const info = (await call<OrderResponse>(order(id))).actions.find(a => a.action === name);
  if (!info) throw new Error('这个版本的 Shipbox 还不支持');
  if (info.blocked) throw new Error(info.blocked.message);
  const reply = name === 'reply' ? `${id}\n${text}` : '';
  if (reply && !sending.has(reply)) sending.set(reply, crypto.randomUUID());
  const input = Object.fromEntries((info.input ?? []).map(field => [field, text]));
  const result = await post<{ message?: string }>(info.path, { ...info.body, ...input }, reply ? { 'Idempotency-Key': sending.get(reply)! } : undefined);
  sending.delete(reply);
  return result.message;
}

export async function resume(fault: string): Promise<string> {
  const { resumed, blocked } = await post<PipelineFaultResumed>(`/api/faults/${encodeURIComponent(fault)}/resume`);
  const left = blocked.length ? `，另有 ${blocked.length} 单要单独处理` : '';
  return (resumed.length > 1 ? `先放一单去试，通了就放其余 ${resumed.length - 1} 单` : '有空位就接着做') + left;
}

export const rules = async (app: string): Promise<Rules> => readRules(await call<PolicyResponse>(inApp('/api/policy', app)), app);
export const save = (app: string, patch: Patch, now: Rules) => call<{ config: DaemonLocalConfig }>(inApp('/api/policy', app), { method: 'PATCH', body: writeRules(patch, now, app) });
export const restart = async () => (await post<{ message: string }>('/api/daemon/restart', { drain: true })).message;
export const watchHealing = () => post('/api/self-heal/focus');
