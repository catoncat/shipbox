import type {
  CloudFeedbackDetailLite, DataStatus, ErrorDeskStatus, ErrorFamily, ErrorIncident, ErrorMuteMode, InboxItem, InboxOverviewStats, MutedErrorItem, PersonData, PipelineFault, PipelineFaultResumed, ResolutionKind, SetupAgent, SetupState, TelegramStatus, WorkOrderAction, WorkOrderActivityTimeline,
} from '@shipbox/daemon/client';
import { compressImageFileForUpload } from '../../../packages/widget/src/image-compress';
import { MAX_UPLOAD_BYTES } from '../../../packages/widget/src/types-local';
import { toDetail, toFault, toLeads, toLive, toOrder, type OrderResponse } from './adapt';
import type { MergePlan } from './merge-logic';
import { readRules, writeRules, type PolicyResponse } from './rules';
import { refusalOf, resolutionOf, states, verbs } from './words';
import type { Detail, Fault, Lead, LeadsState, Live, ModelChoice, Order, Patch, Rules, Snapshot, Stats } from './types';
import { lang, tr, setRate } from './lang';

/** 连不上 Shipbox，和它拒绝了某个操作是两回事。 */
export class Unreachable extends Error {}

/** 只在当前页面内存里保存上次轮询结果和 ETag，不落盘，关闭页面即清空。 */
const cached = new Map<string, { etag: string; data: unknown }>();

async function conditional<T>(path: string): Promise<T> {
  const prev = cached.get(path);
  const res = await fetch(path, { cache: 'no-store', headers: prev ? { 'If-None-Match': prev.etag } : undefined })
    .catch(() => { throw new Unreachable(tr`Shipbox 未运行`); });
  if (res.status === 304 && prev) return prev.data as T;
  const data = await res.json().catch(() => null) as (T & { error?: string; code?: string }) | null;
  if (!data) throw new Unreachable(tr`Shipbox 无响应`);
  if (!res.ok) throw new Error(refusalOf({ code: data.code, message: data.error ?? tr`操作失败（${res.status}）` }));
  const etag = res.headers.get('etag');
  if (etag) cached.set(path, { etag, data });
  else cached.delete(path);
  return data;
}

async function call<T>(path: string, init?: { method: string; body: object; headers?: Record<string, string> }): Promise<T> {
  const res = await fetch(path, init && { method: init.method, headers: { 'Content-Type': 'application/json', ...init.headers }, body: JSON.stringify(init.body) })
    .catch(() => { throw new Unreachable(tr`Shipbox 未运行`); });
  const data = await res.json().catch(() => null) as (T & { ok?: boolean; error?: string; message?: string; code?: string }) | null;
  if (!data) throw new Unreachable(tr`Shipbox 无响应`);
  if (!res.ok || data.ok === false) throw new Error(refusalOf({ code: data.code, message: data.error ?? data.message ?? tr`操作失败（${res.status}）` }));
  return data;
}
const post = <T>(path: string, body: object = {}, headers?: Record<string, string>) => call<T>(path, { method: 'POST', body, headers });
const order = (id: string) => `/api/work-orders/${encodeURIComponent(id)}`;
const inApp = (path: string, app: string) => app ? `${path}?app=${encodeURIComponent(app)}` : path;

interface InboxResponse { items: InboxItem[]; apps: string[]; configuredApps?: string[]; batchApps?: string[]; overview: InboxOverviewStats }
interface HealthResponse { needsInbox?: boolean; version: string; sseConnected: boolean; draining: boolean; remoteUrl?: string; usdToCny?: number; telegram?: { chat: string | null; problem?: string }; selfHeal?: { activeSession: { alive: boolean } | null } }

let lastBoard: { inbox: InboxResponse; faults: readonly PipelineFault[]; orders: Order[]; stopped: Fault[] } | undefined;
const statsCache = new Map<string, Stats>();
type PolicySettings = Pick<PolicyResponse, 'config' | 'resolved'>;
const rulesCache = new Map<string, { item: Rules; catalog: Omit<PolicyResponse, keyof PolicySettings> }>();
const ruleReads = new Map<string, Promise<Rules>>();
export const cachedStats = (app: string): Stats | undefined => statsCache.get(app);
export const cachedRules = (app: string): Rules | undefined => rulesCache.get(app)?.item;

export async function snapshot(): Promise<Snapshot> {
  const reading = Promise.all([conditional<InboxResponse>('/api/inbox'), conditional<{ items: PipelineFault[] }>('/api/faults')]);
  reading.catch(() => {});
  const health = await call<HealthResponse>('/api/health');
  // 没有收件箱时没有工单可读，只有接入页能用。
  if (health.needsInbox) return { orders: [], faults: [], apps: [], configuredApps: [], batchApps: [], health: { version: health.version, connected: false, draining: false, healing: false, needsInbox: true } };
  const [inbox, faults] = await reading;
  setRate(health.usdToCny);
  statsCache.set('', inbox.overview);
  if (!lastBoard || lastBoard.inbox !== inbox || lastBoard.faults !== faults.items) {
    const items = new Map(inbox.items.map(i => [i.workOrderId, i]));
    const stopped = faults.items.map(f => toFault(f, items));
    const faultOf = new Map(stopped.flatMap(f => f.orders.map(id => [id, f] as const)));
    lastBoard = {
      inbox, faults: faults.items, stopped,
      orders: inbox.items.map(i => toOrder(i, faultOf.get(i.workOrderId))),
    };
  }
  return {
    orders: lastBoard.orders, faults: lastBoard.stopped, apps: inbox.apps, configuredApps: inbox.configuredApps ?? inbox.apps, batchApps: inbox.batchApps ?? [],
    health: { version: health.version, connected: health.sseConnected, draining: health.draining, healing: !!health.selfHeal?.activeSession?.alive, remoteUrl: health.remoteUrl, telegram: health.telegram },
  };
}
/** 只要统计，不要工单，所以选一个最小的列表。 */
export const stats = async (app: string): Promise<Stats> => {
  const overview = (await conditional<InboxResponse>(`${inApp('/api/inbox', app)}${app ? '&' : '?'}bucket=waiting`)).overview;
  statsCache.set(app, overview);
  return overview;
};
export const detail = async (id: string): Promise<Detail> => toDetail(await call<OrderResponse>(order(id)));
export const live = async (id: string): Promise<Live> => toLive(await call<WorkOrderActivityTimeline>(`${order(id)}/activity`));

interface ErrorsBoardResponse {
  items: ErrorFamily[];
  incidents?: ErrorIncident[];
  muted?: MutedErrorItem[];
  deskStatus?: ErrorDeskStatus;
}

const EMPTY_DESK: ErrorDeskStatus = { enabled: false, organizing: false, lastOrganizedAt: null, model: null };

/** 收件箱没连上时，线索和报错都读不到，当作没有。 */
export async function leads(): Promise<LeadsState> {
  const [findings, errors] = await Promise.all([
    call<{ items: CloudFeedbackDetailLite[] }>('/api/observations').catch(() => ({ items: [] })),
    conditional<ErrorsBoardResponse>('/api/errors').catch(() => ({ items: [] }) as ErrorsBoardResponse),
  ]);
  return {
    list: toLeads(findings.items, errors.items, errors.incidents),
    muted: errors.muted ?? [],
    desk: errors.deskStatus ?? EMPTY_DESK,
  };
}
export const review = (
  lead: Lead,
  decision: 'confirm' | 'dismiss',
  mode?: ErrorMuteMode | 'once',
): Promise<{ workOrderId?: string }> => lead.kind === '线索'
  ? post(`/api/observations/${encodeURIComponent(lead.id)}/review`, { decision })
  : decision === 'confirm'
    ? post(`/api/errors/${encodeURIComponent(lead.id)}/promote`, {
        ...(lead.familyIds?.length ? { familyIds: lead.familyIds } : {}),
        ...(lead.aiOrganized ? { title: lead.title, cause: lead.cause } : {}),
      })
    : post(`/api/errors/${encodeURIComponent(lead.id)}/resolve`, {
        ...(mode ? { mode } : {}),
        ...(lead.familyIds?.length ? { familyIds: lead.familyIds } : {}),
        title: lead.title,
      });

export const unmuteError = (familyId: string) => post<{ unmuted: boolean }>(`/api/errors/${encodeURIComponent(familyId)}/unmute`);
export const organizeErrors = (app?: string) => post<{ apps: string[] }>('/api/errors/organize', app ? { appId: app } : {});

/** 操作之后工单会变成什么样。界面先按它显示，再用守护进程的结果对齐。 */
export function effect(name: WorkOrderAction): Partial<Order> | undefined {
  const at = Date.now(), idle = { fault: undefined, live: false, trouble: false, gate: undefined, stop: undefined, hand: undefined, question: undefined, quickReplies: undefined, advised: false };
  const ai = (now: string) => ({ ...idle, idea: false, state: 'ai' as const, label: states.ai.name, now, at });
  const done = (label: string) => ({ ...idle, state: 'done' as const, label, now: '', at });
  switch (name) {
    case 'run':
    case 'handback':
    case 'develop': return ai(tr`排队中`);
    case 'undo': return { ...ai(tr`正在撤回`), undoFailed: undefined };
    case 'split': return ai(tr`正在拆分`);
    case 'takeover': return { ...idle, state: 'you', label: states.you.name, now: tr`人工处理中`, hand: { ended: false }, at };
    case 'to_requirement': return { ...done(tr`想法`), idea: true };
    case 'close': return done(tr`已解决`);
    case 'drop': return done(tr`已关闭`);
  }
}

const base64 = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
  reader.onerror = () => reject(new Error(tr`附件读取失败`));
  reader.readAsDataURL(file);
});

const identity = (f: File) => `${f.name} ${f.size} ${f.lastModified}`;
async function upload(files: File[], path: string, appId: string): Promise<string[]> {
  const ids: string[] = [];
  for (const picked of files) {
    const { file } = await compressImageFileForUpload(picked);
    if (file.size > MAX_UPLOAD_BYTES) throw new Error(refusalOf({ code: 'asset_size_invalid', message: '' }));
    ids.push((await post<{ assetId: string }>(path, { appId, name: file.name, data: await base64(file) })).assetId);
  }
  return ids;
}

/** 同一条回复失败后再发，用同一个编号，提交人不会收到两遍。 */
const sending = new Map<string, string>();
/** 能不能做、发到哪里，都以守护进程当时给的为准。返回值代替默认提示。 */
export async function act(id: string, name: WorkOrderAction, text = '', files: File[] = [], more: { mayStart?: boolean; verifyOnly?: boolean } | ModelChoice = {}): Promise<string | undefined> {
  const { workOrder, actions } = await call<OrderResponse>(order(id));
  const info = actions.find(a => a.action === name);
  if (!info) throw new Error(tr`当前版本不支持此操作`);
  if (info.blocked) throw new Error(refusalOf(info.blocked));
  if (name === 'run' && workOrder.issue?.deliveryAction) throw new Error(tr`工单已更新，请重试`);
  if (name === 'ship') {
    const action = workOrder.issue?.deliveryAction;
    if (action === 'batch' || (action === 'verify') !== ('verifyOnly' in more && more.verifyOnly === true)) throw new Error(tr`工单已更新，请重试`);
  }
  const reply = name === 'reply' ? [id, text, ...files.map(identity)].join('\n') : '';
  if (reply && !sending.has(reply)) sending.set(reply, crypto.randomUUID());
  const input = Object.fromEntries((info.input ?? []).map(field => [field, text]));
  // 补充说明和问 AI 只有负责人能看，附件留在运行 Shipbox 的电脑上，不进收件箱。
  const assetIds = await upload(files, name === 'note' || name === 'discuss' ? `${order(id)}/note-assets` : '/api/assets', workOrder.appId);
  const result = await post<{ message?: string; started?: boolean; dispatched?: boolean; startsAfterRestart?: boolean; workOrder?: { resolutionKind?: ResolutionKind | null } }>(info.path, { ...info.body, ...input, ...more, ...(assetIds.length ? { assetIds } : {}) }, reply ? { 'Idempotency-Key': sending.get(reply)! } : undefined);
  sending.delete(reply);
  if ((name === 'run' || name === 'handback') && result.started === false) throw new Error(tr`工单暂未开始，请刷新后重试`);
  if (name === 'ship') {
    const kind = result.workOrder?.resolutionKind;
    return kind === 'deployed' && workOrder.issue?.deliveryAction === 'verify' ? tr`已核实上线` : resolutionOf(kind);
  }
  if (name !== 'note' && name !== 'discuss') return;
  // 守护进程只在说明已保存、但工单暂时不能开始时才附带说明。
  return result.startsAfterRestart ? tr`已保存，重启后开始` : result.message ? tr`已保存，工单暂未开始` : result.dispatched ? verbs.run.said : undefined;
}

/** 返回工单编号。守护进程会立刻建单，随后异步分诊。 */
export async function create(app: string, kind: 'feedback' | 'requirement', text: string, files: File[]): Promise<string> {
  const draft = [app, kind, text, ...files.map(identity)].join('\n');
  if (!sending.has(draft)) sending.set(draft, crypto.randomUUID());
  const assetIds = await upload(files, '/api/assets', app);
  const { workOrderId } = await post<{ workOrderId: string }>('/api/feedback', { appId: app, kind, body: text, assetIds }, { 'Idempotency-Key': sending.get(draft)! });
  sending.delete(draft);
  return workOrderId;
}

export async function resume(fault: string): Promise<string> {
  const { resumed, blocked } = await post<PipelineFaultResumed>(`/api/faults/${encodeURIComponent(fault)}/resume`);
  const left = blocked.length ? tr`，${blocked.length} 个需单独处理` : '';
  return tr`${resumed.length} 个工单已开始恢复${left}`;
}

export const shipBatch = (ids: string[]) => post<{ ok: true; deployed: boolean; ids: string[]; releaseId: string }>('/api/work-orders/ship-batch', { ids });

/** 返回合成以后的那一条。选的都是已完成的工单时，先新建一条想法接住它们，你写的话就是它的内容。 */
export async function combine(plan: MergePlan, text: string, later: boolean): Promise<string> {
  const id = plan.into?.id ?? await create(plan.app, 'requirement', text || tr`统一处理以上工单`, []);
  await post(`${order(id)}/merge`, { sourceIds: plan.from, ...(plan.into && text ? { body: text } : {}), ...(later ? { later } : { dispatch: true }) });
  return id;
}

export function rules(app: string): Promise<Rules> {
  const pending = ruleReads.get(app);
  if (pending) return pending;
  const request: Promise<Rules> = call<PolicyResponse>(inApp('/api/policy', app)).then(policy => {
    // A PATCH may already have replaced the snapshot this GET observed.
    if (ruleReads.get(app) !== request) return cachedRules(app) ?? rules(app);
    const { selfRepairable, availableModels, modelLabels, modelsByRunner, modelDiscovery } = policy;
    const item = readRules(policy, app);
    rulesCache.set(app, { item, catalog: { selfRepairable, availableModels, modelLabels, modelsByRunner, modelDiscovery } });
    return item;
  }).finally(() => { if (ruleReads.get(app) === request) ruleReads.delete(app); });
  ruleReads.set(app, request);
  return request;
}

function invalidateRules() {
  rulesCache.clear();
  ruleReads.clear();
}

export async function save(app: string, patch: Patch) {
  // A preceding global change can invalidate this project's inherited profile.
  const now = cachedRules(app) ?? await rules(app);
  const body = writeRules(patch, now, app);
  const saved = await call<PolicySettings>(inApp('/api/policy', app), { method: 'PATCH', body });
  const catalog = rulesCache.get(app)!.catalog;
  const item = readRules({ ...catalog, ...saved }, app);
  const shared = !app || !!body.selfHeal;
  if (shared) invalidateRules();
  else ruleReads.delete(app);
  rulesCache.set(app, { item, catalog });
  return shared;
}

export const restart = async () => { await post('/api/daemon/restart', { drain: true }); };
export const watchHealing = () => post('/api/self-heal/focus');

export const telegram = () => call<TelegramStatus>('/api/telegram');
/** 消息用现在的界面语言。 */
export const connectTelegram = (botToken: string) => post<TelegramStatus>('/api/telegram', { botToken, language: lang });
export const testTelegram = () => post('/api/telegram/test');
export const disconnectTelegram = () => call<TelegramStatus>('/api/telegram', { method: 'DELETE', body: {} });

export const dataStatus = (keepDays?: number) => call<DataStatus>(`/api/data${keepDays ? `?keepDays=${keepDays}` : ''}`);
export const keepFeedback = (keepDays: number | null) => call('/api/data', { method: 'PATCH', body: { keepDays } });
export const backUp = async () => { await post('/api/data/backups'); };
export const restoreBackup = async (name: string) => { await post(`/api/data/backups/${encodeURIComponent(name)}/restore`); };
const personOf = (path: string, feedback: string) => `/api/person${path}?${new URLSearchParams({ feedback })}`;
export const person = async (feedback: string) => (await call<{ person: PersonData }>(personOf('', feedback))).person;
export const personExport = (feedback: string) => personOf('/export', feedback);
export const erasePerson = async (feedback: string) => { await call(personOf('', feedback), { method: 'DELETE', body: {} }); };

export const setup = (app: string, fresh = false) => call<SetupState>(`/api/setup?${new URLSearchParams({ ...(app ? { app } : {}), ...(fresh ? { fresh: '1' } : {}) })}`);
export const folders = async (path: string) => (await call<{ folders: string[] }>(`/api/setup/folders?${new URLSearchParams({ path })}`)).folders;
export const addProject = async (input: { path: string; appId: string; site: string }) => (await post<{ project: { appId: string } }>('/api/setup/projects', input)).project.appId;
export const chooseAgent = async (runner: SetupAgent['runner']) => {
  await call('/api/policy', { method: 'PATCH', body: { dispatch: { runner } } });
  invalidateRules();
};
/** 保存后 Shipbox 换成正常服务，要等它重新应答。 */
export async function connectInbox(input: { local: true } | { url: string; adminToken: string }) {
  await post('/api/setup/inbox', input);
  for (let turn = 0; turn < 60; turn++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    const health = await call<HealthResponse>('/api/health').catch(() => undefined);
    if (health && !health.needsInbox) return;
  }
  throw new Unreachable(tr`Shipbox 无响应`);
}
