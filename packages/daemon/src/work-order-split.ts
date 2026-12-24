import { createHash } from 'node:crypto';
import {
  TRIAGE_ROUTES, type DaemonStoreApi, type SplitAction, type SplitMode, type SplitProposal,
  type SplitProposalItem, type WorkOrderRecord, type WorkOrderTrack,
} from './types';
import { isTerminalWorkOrderStatus, transitionWorkOrder } from './work-order-transitions';
import { isSplitParent } from './work-order-split-schedule';

export class SplitError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'SplitError';
  }
}

export interface SplitLimits {
  readonly maxTotalItems: number;
  readonly maxSpawnTickets: number;
  readonly maxNewBacklogItems: number;
  readonly maxScopePathsPerTicket: number;
  readonly maxSummaryLength: number;
}

export const HARD_SPLIT_LIMITS = {
  maxTotalItems: 20,
  maxSpawnTickets: 5,
  maxNewBacklogItems: 3,
  maxScopePathsPerTicket: 50,
  maxSummaryLength: 10000,
} as const;

export const DEFAULT_SPLIT_LIMITS: SplitLimits = {
  maxTotalItems: 12,
  maxSpawnTickets: 3,
  maxNewBacklogItems: 2,
  maxScopePathsPerTicket: 10,
  maxSummaryLength: 2000,
};

let activeSplitLimits: SplitLimits = DEFAULT_SPLIT_LIMITS;

export function configureSplitLimits(patch?: Partial<SplitLimits> | null): SplitLimits {
  const clamp = (value: number | undefined, fallback: number, max: number) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(Math.floor(value), max)) : fallback;
  activeSplitLimits = {
    maxTotalItems: Math.max(1, clamp(patch?.maxTotalItems, DEFAULT_SPLIT_LIMITS.maxTotalItems, HARD_SPLIT_LIMITS.maxTotalItems)),
    maxSpawnTickets: clamp(patch?.maxSpawnTickets, DEFAULT_SPLIT_LIMITS.maxSpawnTickets, HARD_SPLIT_LIMITS.maxSpawnTickets),
    maxNewBacklogItems: clamp(patch?.maxNewBacklogItems, DEFAULT_SPLIT_LIMITS.maxNewBacklogItems, HARD_SPLIT_LIMITS.maxNewBacklogItems),
    maxScopePathsPerTicket: Math.max(1, clamp(patch?.maxScopePathsPerTicket, DEFAULT_SPLIT_LIMITS.maxScopePathsPerTicket, HARD_SPLIT_LIMITS.maxScopePathsPerTicket)),
    maxSummaryLength: Math.max(200, clamp(patch?.maxSummaryLength, DEFAULT_SPLIT_LIMITS.maxSummaryLength, HARD_SPLIT_LIMITS.maxSummaryLength)),
  };
  return activeSplitLimits;
}

const actions = new Set<SplitAction>(['spawn_ticket', 'route_to_backlog', 'link_existing', 'drop']);
const tracks = new Set<WorkOrderTrack>(['A', 'B', 'C']);
const routes = new Set<string>(TRIAGE_ROUTES);

const clean = (value: unknown, field: string, max: number, required = true): string | undefined => {
  if (value == null) {
    if (required) throw new SplitError('invalid_split', `${field} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw new SplitError('invalid_split', `${field} must be a string`);
  const text = value.trim();
  if (!text || text.length > max) throw new SplitError('invalid_split', `${field} must be 1..${max} chars`);
  return text;
};

const stringList = (value: unknown, field: string, maxItems: number, maxLength = 200): string[] | undefined => {
  if (value == null) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new SplitError('invalid_split', `${field} must be an array of at most ${maxItems} strings`);
  }
  return [...new Set(value.map((entry, index) => clean(entry, `${field}[${index}]`, maxLength)!))];
};

export function normalizeScopePath(value: string): string {
  const raw = value.trim().replace(/\\/g, '/');
  if (!raw || raw.startsWith('/')) throw new SplitError('invalid_split', `scopePaths entry must be a relative path: ${value}`);
  const segments = raw.split('/').map(s => s.trim()).filter(segment => segment && segment !== '.');
  if (segments.includes('..')) throw new SplitError('invalid_split', `scopePaths entry must not contain '..': ${value}`);
  return segments.join('/') || '.';
}

function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
  for (const left of a) for (const right of b) {
    if (left === '.' || right === '.' || left === right || left.startsWith(right + '/') || right.startsWith(left + '/')) {
      return true;
    }
  }
  return false;
}

function dependsTransitively(byKey: ReadonlyMap<string, SplitProposalItem>, from: string, target: string): boolean {
  const seen = new Set<string>();
  const stack = [...(byKey.get(from)?.dependsOn ?? [])];
  while (stack.length) {
    const key = stack.pop()!;
    if (key === target) return true;
    if (seen.has(key)) continue;
    seen.add(key);
    stack.push(...(byKey.get(key)?.dependsOn ?? []));
  }
  return false;
}

/** Parse external split plans at the API/CLI boundary and enforce structural split limits. */
export function parseSplitProposal(raw: unknown, existing?: SplitProposal | null): SplitProposal {
  const source = Array.isArray(raw) ? { items: raw } : raw;
  if (!source || typeof source !== 'object') throw new SplitError('invalid_split', 'Split plan must be an object');
  const record = source as Record<string, unknown>;
  if (record.version !== undefined && record.version !== 1) throw new SplitError('invalid_split', 'Unsupported split plan version');
  const rawItems = record.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > activeSplitLimits.maxTotalItems) {
    throw new SplitError('invalid_split', `items must contain 1..${activeSplitLimits.maxTotalItems} entries`);
  }
  const seenKeys = new Set<string>();
  const seenDedupe = new Set<string>();
  const items: SplitProposalItem[] = rawItems.map((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new SplitError('invalid_split', `items[${index}] must be an object`);
    }
    const entry = value as Record<string, unknown>;
    const localKey = clean(entry.localKey, `items[${index}].localKey`, 80)!;
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(localKey)) throw new SplitError('invalid_split', 'localKey must be a simple identifier');
    if (seenKeys.has(localKey)) throw new SplitError('invalid_split', `Duplicate localKey ${localKey}`);
    seenKeys.add(localKey);
    const action = entry.action as SplitAction;
    if (!actions.has(action)) throw new SplitError('invalid_split', `items[${index}].action is invalid`);
    const title = clean(entry.title, `items[${index}].title`, 200)!;
    const dedupeKey = clean(entry.dedupeKey, `items[${index}].dedupeKey`, 160, false);
    if (dedupeKey) {
      if (seenDedupe.has(dedupeKey)) throw new SplitError('invalid_split', `Duplicate dedupeKey ${dedupeKey}`);
      seenDedupe.add(dedupeKey);
    }
    const track = entry.track === undefined ? undefined : clean(entry.track, `items[${index}].track`, 2) as WorkOrderTrack;
    if (track && !tracks.has(track)) throw new SplitError('invalid_split', `items[${index}].track is invalid`);
    const route = entry.route === undefined ? undefined : clean(entry.route, `items[${index}].route`, 30);
    if (route && !routes.has(route)) throw new SplitError('invalid_split', `items[${index}].route is invalid`);
    const acceptance = clean(entry.acceptance, `items[${index}].acceptance`, 2000, false);
    const scopePaths = stringList(entry.scopePaths, `items[${index}].scopePaths`, activeSplitLimits.maxScopePathsPerTicket)
      ?.map(normalizeScopePath);
    const dependsOn = stringList(entry.dependsOn, `items[${index}].dependsOn`, activeSplitLimits.maxSpawnTickets);
    const targetWorkOrderId = clean(entry.targetWorkOrderId, `items[${index}].targetWorkOrderId`, 160, false);
    const mergeRejectionReason = clean(entry.mergeRejectionReason, `items[${index}].mergeRejectionReason`, 400, false);
    if (action === 'spawn_ticket') {
      if (!acceptance) throw new SplitError('invalid_split', `items[${index}] needs acceptance for spawn_ticket`);
      if (!scopePaths?.length) throw new SplitError('invalid_split', `items[${index}] needs scopePaths for spawn_ticket`);
      if (!mergeRejectionReason) throw new SplitError('invalid_split', `items[${index}] needs mergeRejectionReason for spawn_ticket`);
    }
    if (action === 'link_existing' && !targetWorkOrderId) {
      throw new SplitError('invalid_split', `items[${index}] needs targetWorkOrderId for link_existing`);
    }
    if (action === 'route_to_backlog' && !entry.brief && !acceptance) {
      throw new SplitError('invalid_split', `items[${index}] needs brief or acceptance for route_to_backlog`);
    }
    return {
      localKey, action, title,
      ...(dedupeKey ? { dedupeKey } : {}),
      ...(acceptance ? { acceptance } : {}),
      ...(entry.acceptanceSource !== undefined ? { acceptanceSource: clean(entry.acceptanceSource, `items[${index}].acceptanceSource`, 200, false) } : {}),
      ...(track ? { track } : {}),
      ...(route ? { route: route as SplitProposalItem['route'] } : {}),
      ...(entry.brief !== undefined ? { brief: clean(entry.brief, `items[${index}].brief`, 1600, false) } : {}),
      ...(scopePaths ? { scopePaths } : {}),
      ...(dependsOn ? { dependsOn } : {}),
      ...(targetWorkOrderId ? { targetWorkOrderId } : {}),
      ...(mergeRejectionReason ? { mergeRejectionReason } : {}),
    };
  });
  validateSplitStructure(items);
  return {
    version: 1,
    items,
    planHash: planFingerprint(items),
    ...(existing?.appliedKey ? { appliedKey: existing.appliedKey } : {}),
    ...(existing?.appliedAt ? { appliedAt: existing.appliedAt } : {}),
    ...(existing?.applied ? { applied: existing.applied } : {}),
  };
}

function validateSplitStructure(items: readonly SplitProposalItem[]): void {
  const byKey = new Map(items.map(item => [item.localKey, item]));
  const spawn = items.filter(item => item.action === 'spawn_ticket');
  const backlog = items.filter(item => item.action === 'route_to_backlog');
  const linked = items.filter(item => item.action === 'link_existing');
  if (spawn.length > activeSplitLimits.maxSpawnTickets) {
    throw new SplitError('max_spawn_exceeded', `spawn_ticket 最多 ${activeSplitLimits.maxSpawnTickets} 项，当前 ${spawn.length} 项`);
  }
  if (backlog.length > activeSplitLimits.maxNewBacklogItems) {
    throw new SplitError('max_backlog_exceeded', `route_to_backlog 最多 ${activeSplitLimits.maxNewBacklogItems} 项聚合需求，当前 ${backlog.length} 项`);
  }
  if (spawn.length === 1 && backlog.length === 0 && linked.length === 0) {
    throw new SplitError('trivial_split', '单张子单且无其他分流项属于伪拆分，请直接在母单内执行');
  }
  const titles = new Set<string>();
  for (const item of items) {
    if (item.action === 'drop') continue;
    const normalized = item.title.trim().toLowerCase();
    if (titles.has(normalized)) throw new SplitError('duplicate_title', `拆分方案中存在同名项：${item.title}`);
    titles.add(normalized);
  }
  for (const item of spawn) {
    const deps = item.dependsOn ?? [];
    for (const dep of deps) {
      if (dep === item.localKey) throw new SplitError('invalid_dependency', `子单 ${item.localKey} 不能依赖自身`);
      const target = byKey.get(dep);
      if (!target || target.action !== 'spawn_ticket') {
        throw new SplitError('invalid_dependency', `子单 ${item.localKey} 的依赖 ${dep} 不是本批子单`);
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (key: string) => {
    if (visited.has(key)) return;
    if (visiting.has(key)) throw new SplitError('dependency_cycle', `子单依赖存在循环：${key}`);
    visiting.add(key);
    for (const dep of byKey.get(key)?.dependsOn ?? []) visit(dep);
    visiting.delete(key);
    visited.add(key);
  };
  for (const item of spawn) visit(item.localKey);
  for (let i = 0; i < spawn.length; i++) for (let j = i + 1; j < spawn.length; j++) {
    const a = spawn[i]!, b = spawn[j]!;
    if (!scopesOverlap(a.scopePaths ?? [], b.scopePaths ?? [])) continue;
    if (dependsTransitively(byKey, a.localKey, b.localKey) || dependsTransitively(byKey, b.localKey, a.localKey)) continue;
    throw new SplitError('scope_overlap', `子单 ${a.localKey} 与 ${b.localKey} 的 scopePaths 重叠，请合并或在 dependsOn 中声明顺序`);
  }
}

export function planFingerprint(items: readonly SplitProposalItem[]): string {
  return createHash('sha256').update(JSON.stringify(items)).digest('hex').slice(0, 16);
}

function effectiveDedupeKey(parentId: string, item: SplitProposalItem): string {
  return item.dedupeKey ?? `${parentId}:${item.localKey}`;
}

export function validateSplitPlanForStore(store: DaemonStoreApi, parent: WorkOrderRecord, plan: SplitProposal): void {
  const linkedTargets = new Set<string>();
  const effectiveKeys = new Set<string>();
  for (const item of plan.items) {
    if (item.action === 'drop') continue;
    if (item.action !== 'link_existing') {
      const effective = effectiveDedupeKey(parent.id, item);
      if (effectiveKeys.has(effective)) {
        throw new SplitError('duplicate_split_item', `拆分项 ${item.localKey} 的有效去重键 ${effective} 与同方案其他项冲突`);
      }
      effectiveKeys.add(effective);
      const duplicate = store.findActiveByDedupeKey(effective, parent.id)
        ?? (item.dedupeKey ? store.findActiveByDedupeKey(item.dedupeKey, parent.id) : null);
      if (duplicate) {
        throw new SplitError('duplicate_split_item', `拆分项 ${item.localKey} 命中了已有工单 ${duplicate.id}，请改用 link_existing 或合并`);
      }
    }
    if (item.action === 'link_existing') {
      const target = store.getWorkOrder(item.targetWorkOrderId!);
      if (!target || target.id === parent.id || target.parentId || target.appId !== parent.appId || isTerminalWorkOrderStatus(target.status)) {
        throw new SplitError('invalid_link_target', `link_existing ${item.localKey} 的目标工单不可关联`);
      }
      if (linkedTargets.has(target.id)) throw new SplitError('invalid_link_target', `多个拆分项指向同一目标工单 ${target.id}`);
      linkedTargets.add(target.id);
      continue;
    }
    if (item.action === 'spawn_ticket' || item.action === 'route_to_backlog') {
      const sameTitle = store.findActiveByTitle(parent.appId, item.title, parent.id);
      if (sameTitle) {
        throw new SplitError('duplicate_split_title', `拆分项 ${item.localKey} 与已有工单 ${sameTitle.id} 标题重复，请改用 link_existing 或合并`);
      }
    }
  }
}

function stripSplitSections(summary: string | null | undefined): string {
  if (!summary) return '';
  return summary
    .replace(/\n\n(?:拆分已落单：[\s\S]*|\[拆分方案待确认：[\s\S]*)$/, '')
    .trim();
}

function withSummaryLimit(text: string): string {
  return text.length > activeSplitLimits.maxSummaryLength
    ? text.slice(0, activeSplitLimits.maxSummaryLength - 1) + '…'
    : text;
}

export function proposeSplit(store: DaemonStoreApi, opts: { workOrderId: string; plan: SplitProposal }): WorkOrderRecord {
  const wo = store.getWorkOrder(opts.workOrderId);
  if (!wo) throw new SplitError('not_found', `WorkOrder '${opts.workOrderId}' not found`);
  if (wo.parentId) throw new SplitError('child_order', '子工单不能再次拆分');
  if (wo.kind === 'requirement' || isTerminalWorkOrderStatus(wo.status)) throw new SplitError('invalid_state', '该工单当前状态不能拆分');
  if (wo.activeRunId) throw new SplitError('active_run', '工单正在执行，请先停止后再拆分');
  if (isSplitParent(store, wo)) {
    throw new SplitError('already_split', '工单已经拆分');
  }
  validateSplitPlanForStore(store, wo, opts.plan);
  const summary = withSummaryLimit([stripSplitSections(wo.workerSummary), `[拆分方案待确认：${opts.plan.items.length} 项]`].filter(Boolean).join('\n\n'));
  return transitionWorkOrder(store, {
    id: wo.id, appId: wo.appId, title: wo.title, track: wo.track, status: 'needs_human',
    workerError: null,
    splitPlan: {
      ...opts.plan, planHash: planFingerprint(opts.plan.items),
      appliedKey: undefined, appliedAt: undefined, applied: undefined,
    },
    workerSummary: summary,
  }, { expectedEpoch: wo.executionEpoch });
}

export interface ApplySplitResult {
  readonly parent: WorkOrderRecord;
  readonly children: readonly WorkOrderRecord[];
  readonly requirements: readonly WorkOrderRecord[];
  readonly linked: readonly WorkOrderRecord[];
  readonly dropped: readonly string[];
  readonly alreadyApplied: boolean;
}

export interface ApplySplitOptions {
  readonly workOrderId: string;
  readonly items?: SplitProposal;
  readonly idempotencyKey?: string;
  readonly expectedPlanHash?: string;
  readonly mode?: SplitMode;
  readonly autoDispatch?: boolean;
}

interface PreparedSplitApply {
  readonly parent: WorkOrderRecord;
  readonly replay: ApplySplitResult | null;
  readonly parsed: SplitProposal | null;
  readonly fingerprint: string;
  readonly key: string;
  readonly mode: SplitMode;
}

function replaySplitApply(
  store: DaemonStoreApi, parent: WorkOrderRecord, storedPlan: SplitProposal, storedItems: readonly SplitProposalItem[],
  opts: ApplySplitOptions,
): ApplySplitResult | null {
  if (!storedPlan.appliedKey) return null;
  const key = opts.idempotencyKey?.trim() || storedPlan.appliedKey;
  if (storedPlan.appliedKey !== key) throw new SplitError('already_applied', '工单已用另一份方案拆分');
  const appliedHash = storedPlan.planHash ?? planFingerprint(storedItems);
  if (opts.expectedPlanHash && opts.expectedPlanHash !== appliedHash) {
    throw new SplitError('plan_hash_mismatch', '拆分方案已变化，请刷新确认后再落单');
  }
  if (opts.items) {
    const requestHash = planFingerprint(parseSplitProposal(opts.items).items);
    if (requestHash !== appliedHash) throw new SplitError('already_applied', '幂等键对应另一份拆分方案');
  }
  if (opts.mode && parent.splitMode && opts.mode !== parent.splitMode) {
    throw new SplitError('already_applied', '工单已按其他执行模式拆分');
  }
  if (opts.autoDispatch !== undefined && storedPlan.autoDispatch !== undefined && opts.autoDispatch !== storedPlan.autoDispatch) {
    throw new SplitError('already_applied', '工单已按其他派发设置拆分');
  }
  const appliedMap = new Map((storedPlan.applied ?? []).map(a => [a.localKey, a.workOrderId]));
  const byId = new Map([...appliedMap.values()].map(id => [id, store.getWorkOrder(id)])
    .filter((entry): entry is [string, WorkOrderRecord] => Boolean(entry[1])));
  const pick = (action: string) => storedItems
    .filter(item => item.action === action && appliedMap.has(item.localKey))
    .map(item => byId.get(appliedMap.get(item.localKey)!))
    .filter((o): o is WorkOrderRecord => Boolean(o));
  return {
    parent, alreadyApplied: true,
    children: pick('spawn_ticket'), requirements: pick('route_to_backlog'), linked: pick('link_existing'),
    dropped: storedItems.filter(i => i.action === 'drop').map(i => i.localKey),
  };
}

/** Side-effect-free application validation shared by action preflight and the transactional apply path. */
export function validateSplitApply(
  store: DaemonStoreApi, opts: ApplySplitOptions, allowActiveRun = false,
): PreparedSplitApply {
  const parent = store.getWorkOrder(opts.workOrderId);
  if (!parent) throw new SplitError('not_found', `WorkOrder '${opts.workOrderId}' not found`);
  if (parent.parentId) throw new SplitError('child_order', '子工单不能再拆分');
  const storedPlan = parent.splitPlan;
  const storedItems = (Array.isArray(storedPlan?.items) ? storedPlan.items : []) as SplitProposalItem[];
  if (storedPlan) {
    const replay = replaySplitApply(store, parent, storedPlan, storedItems, opts);
    if (replay) {
      const appliedHash = storedPlan.planHash ?? planFingerprint(storedItems);
      return { parent, replay, parsed: null, fingerprint: appliedHash, key: storedPlan.appliedKey!, mode: parent.splitMode ?? 'sequential' };
    }
  }
  if (parent.kind === 'requirement' || isTerminalWorkOrderStatus(parent.status)) throw new SplitError('invalid_state', '该工单当前状态不能拆分');
  if (parent.manualControl) throw new SplitError('manual_control', '工单已由人工接管，请先交还自动开发');
  if (parent.activeRunId && !allowActiveRun) throw new SplitError('active_run', '工单仍有运行中的任务，请先停止后再拆分');
  const plan = opts.items ?? storedPlan;
  if (!plan || !plan.items?.length) throw new SplitError('no_plan', '缺少拆分方案，请先提交 propose');
  const parsed = parseSplitProposal(plan);
  const fingerprint = planFingerprint(parsed.items);
  if (storedPlan) {
    const storedFingerprint = planFingerprint(storedItems);
    if ((storedPlan.planHash && storedPlan.planHash !== storedFingerprint) || storedFingerprint !== fingerprint) {
      throw new SplitError('plan_changed', '拆分方案已发生变化，请刷新确认后再落单');
    }
    if (!opts.expectedPlanHash) throw new SplitError('plan_hash_required', '应用已保存的拆分方案必须提供 expectedPlanHash');
  }
  if (opts.expectedPlanHash && opts.expectedPlanHash !== fingerprint) {
    throw new SplitError('plan_hash_mismatch', '拆分方案已变化，请刷新确认后再落单');
  }
  const mode: SplitMode = opts.mode ?? parent.splitMode ?? 'sequential';
  if (mode === 'parallel' && parsed.items.some(item => item.action === 'spawn_ticket' && (item.dependsOn?.length ?? 0) > 0)) {
    throw new SplitError('invalid_mode', '存在依赖顺序的子单只能顺序执行');
  }
  if (store.listChildWorkOrders(parent.id).length > 0) throw new SplitError('already_split', '工单已经有子单');
  validateSplitPlanForStore(store, parent, parsed);
  return { parent, replay: null, parsed, fingerprint, key: opts.idempotencyKey?.trim() || fingerprint, mode };
}

export function applySplit(store: DaemonStoreApi, opts: ApplySplitOptions): ApplySplitResult {
  return store.atomic(() => {
    const prepared = validateSplitApply(store, opts, false);
    if (prepared.replay) return prepared.replay;
    const parent = prepared.parent;
    const parsed = prepared.parsed!;
    const fingerprint = prepared.fingerprint;
    const key = prepared.key;
    const mode = prepared.mode;
    const now = new Date().toISOString();
    const parentSlug = parent.id.replace(/^wo_/, '');
    const createdChildren: WorkOrderRecord[] = [];
    const createdRequirements: WorkOrderRecord[] = [];
    const linked: WorkOrderRecord[] = [];
    const applied: Array<{ localKey: string; workOrderId: string }> = [];
    const dropped: string[] = [];
    let childSeq = 0;
    let backlogSeq = 0;
    for (const item of parsed.items) {
      if (item.action === 'drop') {
        dropped.push(item.localKey);
        continue;
      }
      if (item.action === 'link_existing') {
        const target = store.getWorkOrder(item.targetWorkOrderId!)!;
        linked.push(target);
        applied.push({ localKey: item.localKey, workOrderId: target.id });
        continue;
      }
      if (item.action === 'route_to_backlog') {
        backlogSeq++;
        const id = `wo_${parentSlug}_b${backlogSeq}`;
        if (store.getWorkOrder(id)) throw new SplitError('duplicate_split_item', `拆分目标工单 ${id} 已存在`);
        const requirement = transitionWorkOrder(store, {
          id, appId: parent.appId, title: item.title, track: 'C', kind: 'requirement', status: 'collected',
          triageRoute: 'needs_human', triageReason: `由 ${parent.id} 拆出转入需求池`,
          triageSummary: item.brief || item.acceptance || item.title,
          acceptance: item.acceptance ?? null, injectedSkills: parent.injectedSkills,
          splitDedupeKey: effectiveDedupeKey(parent.id, item),
        }, { skipParentSync: true });
        createdRequirements.push(requirement);
        applied.push({ localKey: item.localKey, workOrderId: id });
        continue;
      }
      childSeq++;
      const dedupeKey = effectiveDedupeKey(parent.id, item);
      const existing = store.findChildByDedupeKey(parent.id, dedupeKey);
      if (existing && existing.splitDedupeKey === dedupeKey) throw new SplitError('duplicate_split_item', `拆分项 ${item.localKey} 与已存在子单 ${existing.id} 冲突`);
      const id = `wo_${parentSlug}_c${childSeq}`;
      if (store.getWorkOrder(id)) throw new SplitError('duplicate_split_item', `拆分目标工单 ${id} 已存在`);
      const child = transitionWorkOrder(store, {
        id, appId: parent.appId, title: item.title, track: item.track ?? (parent.track === 'C' ? 'B' : parent.track),
        kind: 'feedback', status: 'queued', parentId: parent.id, childSeq, splitDedupeKey: dedupeKey,
        scopePaths: item.scopePaths ?? null,
        primaryThreadId: null, threadIds: [], triageRoute: item.route ?? parent.triageRoute ?? 'auto_acp',
        triageReason: `由 ${parent.id} 拆分：${item.localKey}${item.mergeRejectionReason ? `；${item.mergeRejectionReason}` : ''}`,
        triageSummary: [item.brief, item.acceptanceSource ? `来源：${item.acceptanceSource}` : ''].filter(Boolean).join('\n') || null,
        acceptance: item.acceptance ?? parent.acceptance ?? null,
        injectedSkills: parent.injectedSkills, workerError: null,
        workerSummary: null,
      }, { skipParentSync: true });
      createdChildren.push(child);
      applied.push({ localKey: item.localKey, workOrderId: id });
    }
    const nextPlan: SplitProposal = {
      ...parsed, planHash: fingerprint, autoDispatch: opts.autoDispatch ?? parent.splitPlan?.autoDispatch ?? false,
      appliedKey: key, appliedAt: now, applied,
    };
    const updatedParent = transitionWorkOrder(store, {
      id: parent.id, appId: parent.appId, title: parent.title, track: parent.track,
      status: createdChildren.length > 0 ? 'coordinating' : 'ready_review', splitMode: mode, splitPlan: nextPlan,
      workerError: null, workerSummary: summaryFor(parent, createdChildren, createdRequirements, linked, dropped),
    }, { expectedEpoch: parent.executionEpoch });
    return {
      parent: updatedParent, children: createdChildren, requirements: createdRequirements,
      linked, dropped, alreadyApplied: false,
    };
  });
}

/** Everything that undoing this split would remove. Throws when work on any of it has started. */
export function validateSplitRollback(store: DaemonStoreApi, workOrderId: string) {
  const parent = store.getWorkOrder(workOrderId);
  if (!parent) throw new SplitError('not_found', `WorkOrder '${workOrderId}' not found`);
  if (parent.parentId) throw new SplitError('child_order', '子工单不能回滚拆分');
  if (isTerminalWorkOrderStatus(parent.status)) throw new SplitError('invalid_state', '已结单工单不能回滚拆分');
  const children = store.listChildWorkOrders(parent.id);
  const storedPlan = parent.splitPlan;
  const rawItems = (Array.isArray(storedPlan?.items) ? storedPlan.items : []) as SplitProposalItem[];
  if (!children.length && !storedPlan?.appliedKey) throw new SplitError('not_split', '工单尚未拆分');
  for (const child of children) {
    const deliveries = store.deliveries.list(child.id);
    const events = store.listWorkOrderEvents(child.id);
    const irreversible = child.status === 'shipped' || child.status === 'dropped' || child.activeRunId || child.worktreePath
      || child.status === 'in_progress' || child.status === 'verifying'
      || store.runs.list(child.id).length > 0 || store.operatorNotes.hasAny(child.id)
      || events.some(e => e.kind === 'shipped' || e.kind === 'dropped' || e.kind === 'reopened' || e.resolutionKind)
      || deliveries.some(d => d.pushed || d.deployed || d.merged || d.status === 'deploying'
        || d.status === 'deployment_unknown' || d.status === 'succeeded');
    if (irreversible) throw new SplitError('rollback_blocked', `子单 ${child.id} 已有执行、备注或交付记录，不能回滚；请改用人工忽略子单`);
  }
  const removeIds = new Set(children.map(child => child.id));
  for (const entry of storedPlan?.applied ?? []) {
    const item = rawItems.find(i => i.localKey === entry.localKey);
    if (item?.action !== 'route_to_backlog') continue;
    const requirement = store.getWorkOrder(entry.workOrderId);
    if (!requirement) continue;
    const events = store.listWorkOrderEvents(requirement.id);
    if (requirement.status !== 'collected' || requirement.manualControl || requirement.activeRunId
      || requirement.worktreePath || store.runs.list(requirement.id).length > 0
      || store.deliveries.list(requirement.id).length > 0 || store.operatorNotes.hasAny(requirement.id)
      || Boolean(requirement.triageModel) || requirement.triageCostCny != null
      || events.some(e => e.kind !== 'created')) {
      throw new SplitError('rollback_blocked', `拆分生成的需求单 ${requirement.id} 已开始处理，不能回滚`);
    }
    const referenced = store.listWorkOrders({ appId: parent.appId }).some(order => order.id !== parent.id && order.splitPlan
      && (order.splitPlan.applied ?? []).some(entry => entry.workOrderId === requirement.id)
      || order.id !== parent.id && order.splitPlan?.items?.some(item => item.targetWorkOrderId === requirement.id));
    if (referenced) throw new SplitError('rollback_blocked', `拆分生成的需求单 ${requirement.id} 已被其他工单引用，不能回滚`);
    removeIds.add(requirement.id);
  }
  return { parent, removeIds };
}

export function rollbackSplit(store: DaemonStoreApi, opts: { workOrderId: string }): {
  parent: WorkOrderRecord; removed: readonly string[];
} {
  return store.atomic(() => {
    const { parent, removeIds } = validateSplitRollback(store, opts.workOrderId);
    for (const id of removeIds) store.deleteWorkOrder(id);
    const updatedParent = transitionWorkOrder(store, {
      id: parent.id, appId: parent.appId, title: parent.title, track: parent.track,
      status: 'ready_review', splitPlan: null, splitMode: null, workerError: null,
      workerSummary: stripSplitSections(parent.workerSummary) || null,
    }, { expectedEpoch: parent.executionEpoch });
    return { parent: updatedParent, removed: [...removeIds] };
  });
}

function summaryFor(
  parent: WorkOrderRecord, children: readonly WorkOrderRecord[], requirements: readonly WorkOrderRecord[],
  linked: readonly WorkOrderRecord[], dropped: readonly string[],
): string {
  const lines = [
    `拆分已落单：子工单 ${children.length} 项，需求池 ${requirements.length} 项，关联已有 ${linked.length} 项，忽略 ${dropped.length} 项。`,
    ...children.map((c, i) => `- 子单 ${i + 1} ${c.id} [${c.status}] ${c.title}`),
    ...requirements.map(r => `- 需求 ${r.id} ${r.title}`),
    ...linked.map(o => `- 关联 ${o.id} ${o.title}`),
  ];
  return withSummaryLimit([stripSplitSections(parent.workerSummary), lines.join('\n')].filter(Boolean).join('\n\n'));
}
