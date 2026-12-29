import { isClosedFeedbackStatus, isUnconfirmedObservation, sourceLabels } from '@shipbox/core';
import { errMsg } from './env';
import type { ErrorIncidentLane } from './error-desk-types';
import { listErrorFamilies, resolveErrorFamily, type ErrorFamily } from './error-families';
import type { CloudFeedbackFilter } from './http-api';
import type { InboxAdminClient } from './inbox-client';
import { DAY, ERROR_ORDER_PREFIX, MAX_AGE_MS } from './intake-check-plan';
import { cleanOneLine } from './triage-prompt';
import type { DaemonLogger, DaemonStoreApi, WorkOrderRecord } from './types';
import { isTerminalWorkOrderStatus, transitionWorkOrder } from './work-order-transitions';

/** One occurrence can be a dropped connection or a browser extension. */
const MIN_OCCURRENCES = 3;
const PAGE_SIZE = 100;

interface Observation {
  readonly id: string; readonly appId: string; readonly title?: string | null; readonly messagePreview?: string;
  readonly status: string; readonly source?: string | null; readonly confirmedAt?: string; readonly createdAt: string;
}

export interface ErrorDeskClassifier {
  classifyFamily(appId: string, familyId: string): ErrorIncidentLane | null;
  isPendingForApp(appId: string): boolean;
}

export interface IntakeSourcesOptions {
  readonly store: DaemonStoreApi;
  readonly inbox: InboxAdminClient;
  readonly listCloudFeedback: (filter: CloudFeedbackFilter) => Promise<readonly Observation[]>;
  readonly errorDesk?: ErrorDeskClassifier | null;
  readonly logger: DaemonLogger;
}

/** A finding or an error that no order covers yet. */
export type NewInput =
  | { readonly kind: 'finding'; readonly appId: string; readonly at: number; readonly observation: Observation }
  | { readonly kind: 'error'; readonly appId: string; readonly at: number; readonly family: ErrorFamily; readonly orderId: string };

export const isErrorOrder = (wo: Pick<WorkOrderRecord, 'id'>) => wo.id.startsWith(ERROR_ORDER_PREFIX);
export const errorFamilyId = (wo: Pick<WorkOrderRecord, 'id'>) => wo.id.slice(ERROR_ORDER_PREFIX.length).split('_')[0]!;
const errorOrderId = (familyId: string, episode: number) => ERROR_ORDER_PREFIX + familyId + (episode > 1 ? '_' + episode : '');

/** The id is the claim, so a second scan or a restart finds the same order. */
function ownOrders(store: DaemonStoreApi, familyId: string): WorkOrderRecord[] {
  const orders: WorkOrderRecord[] = [];
  for (;;) {
    const order = store.getWorkOrder(errorOrderId(familyId, orders.length + 1));
    if (!order) return orders;
    orders.push(order);
  }
}

/** Every order that handled this error, oldest first, including one that another error with the same cause opened. */
export function errorOrders(store: DaemonStoreApi, familyId: string): WorkOrderRecord[] {
  const own = ownOrders(store, familyId);
  const covering = store.getWorkOrder(store.errorCoveredBy(familyId) ?? '');
  if (!covering) return own;
  return [...own.filter(order => order.triageRoute !== 'merge'), covering].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * True when an error family is already covered by an open work order OR by a recently finished
 * terminal order whose post-closure quiet window (`24h * 2^(n-1)`) still covers `lastSeenAt`.
 * Prevents shipped / answered_no_code / rejected errors from resurrecting into "未创建工单".
 */
export function isCoveredByErrorOrder(
  store: DaemonStoreApi,
  family: Pick<ErrorFamily, 'id' | 'lastSeenAt'>,
): { readonly covered: boolean; readonly settleOrder: WorkOrderRecord | null } {
  const orders = errorOrders(store, family.id);
  const last = orders.at(-1);
  if (!last) return { covered: false, settleOrder: null };
  if (!isTerminalWorkOrderStatus(last.status)) return { covered: true, settleOrder: null };
  const seenAt = Date.parse(family.lastSeenAt);
  const endedAt = Date.parse(last.updatedAt);
  const quietUntil = endedAt + DAY * 2 ** (orders.length - 1);
  if (!Number.isFinite(seenAt) || !Number.isFinite(endedAt) || seenAt <= quietUntil) {
    return { covered: true, settleOrder: seenAt <= endedAt ? last : null };
  }
  return { covered: false, settleOrder: null };
}

async function findings({ store, inbox, listCloudFeedback }: IntakeSourcesOptions, appId: string, now: number): Promise<NewInput[]> {
  const found: NewInput[] = [];
  for (const observation of await listCloudFeedback({ appId, source: 'observations', status: 'open', limit: PAGE_SIZE })) {
    if (observation.appId !== appId || !isUnconfirmedObservation(observation) || isClosedFeedbackStatus(observation.status)) continue;
    const order = store.findWorkOrderForThread(appId, observation.id);
    if (!order) {
      const at = Date.parse(observation.createdAt);
      if (now - at <= MAX_AGE_MS) found.push({ kind: 'finding', appId, at, observation });
      continue;
    }
    // The order went on, but the inbox did not hear about it. A linked order counts too.
    const accepted = order.status !== 'dropped' && (order.id !== 'wo_' + observation.id
      || store.listWorkOrderEvents(order.id).some(event => event.kind === 'check_completed'));
    if (accepted) await inbox.reviewObservation?.(observation.id, 'confirm');
  }
  return found;
}

async function errors({ store, inbox, errorDesk, logger }: IntakeSourcesOptions, appId: string, now: number): Promise<NewInput[]> {
  if (!inbox.errors) return [];
  const found: NewInput[] = [];
  const families = (await listErrorFamilies(inbox.errors, [appId])).items;
  // Prioritize higher real-time impact errors first when Layer 2 claims its next check.
  const ordered = [...families].sort((a, b) =>
    (b.count15m ?? 0) - (a.count15m ?? 0)
    || (b.uniqueSessions15m ?? 0) - (a.uniqueSessions15m ?? 0)
    || b.count - a.count
    || b.lastSeenAt.localeCompare(a.lastSeenAt),
  );
  const deskPending = errorDesk?.isPendingForApp(appId) ?? false;
  for (const family of ordered) {
    const orders = errorOrders(store, family.id);
    const last = orders.at(-1);
    const seenAt = Date.parse(family.lastSeenAt);
    if (last && !isTerminalWorkOrderStatus(last.status)) continue;
    if (last) {
      // Pages that were open before the delivery keep reporting for a while.
      const quietUntil = Date.parse(last.updatedAt) + DAY * 2 ** (orders.length - 1);
      if (seenAt <= quietUntil) {
        if (seenAt > Date.parse(last.updatedAt) && now < quietUntil) continue;
        const rejected = last.status === 'dropped' && last.triageRoute === 'ignore';
        await resolveErrorFamily(inbox.errors, family.fingerprint, { keepForRelease: rejected })
          .catch(error => logger.warn('Could not resolve an error whose order ended', { workOrderId: last.id, error: errMsg(error) }));
        continue;
      }
    }
    if (store.errorDesk.isMuted(family, now)) continue;
    // Layer 2 code checks only handle actionable defects; upstream fluctuations, noise, and linked duplicates stay out of the daily check quota.
    const lane = errorDesk?.classifyFamily(appId, family.id) ?? null;
    if (lane && lane !== 'fix') continue;
    if (!lane && deskPending) continue;
    if (family.count < MIN_OCCURRENCES || now - seenAt > MAX_AGE_MS) continue;
    found.push({ kind: 'error', appId, at: seenAt, family, orderId: errorOrderId(family.id, ownOrders(store, family.id).length + 1) });
  }
  return found;
}

/** New inputs of one app, findings before errors. Also tells the inbox about orders that moved on without it. */
export async function scanInputs(opts: IntakeSourcesOptions, appId: string, now: number): Promise<NewInput[]> {
  const parts = await Promise.all([findings, errors].map(scan => scan(opts, appId, now).catch(error => {
    opts.logger.warn('Could not look for new inputs', { appId, error: errMsg(error) });
    return [];
  })));
  return parts.flat();
}

const ERROR_ORDER_BASE = { kind: 'feedback', status: 'needs_human', track: 'B', triageRoute: 'needs_human' } as const;

function createErrorOrder(
  store: DaemonStoreApi,
  orderId: string,
  family: ErrorFamily,
  meta?: { readonly title?: string; readonly cause?: string },
): WorkOrderRecord {
  const title = cleanOneLine(meta?.title || family.title, 140) || '系统异常';
  const reasonParts = [
    `[${sourceLabels.error}] 已出现 ${family.count} 次`,
    meta?.cause ? cleanOneLine(meta.cause, 240) : null,
    '等待核查',
  ].filter(Boolean);
  return transitionWorkOrder(store, {
    ...ERROR_ORDER_BASE, appId: family.appId, id: orderId,
    title,
    triageReason: reasonParts.join('，'),
  });
}

/** Open (or reuse an already-open) work order for an error family (and optional clustered siblings) on demand. */
export function promoteErrorFamily(
  store: DaemonStoreApi,
  family: ErrorFamily,
  opts?: { readonly siblingFamilyIds?: readonly string[]; readonly title?: string; readonly cause?: string },
): { readonly workOrder: WorkOrderRecord; readonly existing: boolean } {
  const coverSiblings = (workOrderId: string) => {
    for (const sid of opts?.siblingFamilyIds ?? []) {
      const clean = sid.trim();
      if (clean && clean !== family.id) store.coverError(clean, workOrderId);
    }
  };
  const last = errorOrders(store, family.id).at(-1);
  if (last && !isTerminalWorkOrderStatus(last.status)) {
    coverSiblings(last.id);
    return { workOrder: last, existing: true };
  }
  const orderId = errorOrderId(family.id, ownOrders(store, family.id).length + 1);
  const existing = store.getWorkOrder(orderId);
  if (existing) {
    coverSiblings(existing.id);
    return { workOrder: existing, existing: true };
  }
  const workOrder = store.atomic(() => {
    const created = createErrorOrder(store, orderId, family, opts);
    coverSiblings(created.id);
    return created;
  });
  return { workOrder, existing: false };
}

/** Create the parked order just before its check starts. Null if the input is gone or already has an order. */
export async function claimInput({ store, inbox }: IntakeSourcesOptions, input: NewInput): Promise<WorkOrderRecord | null> {
  const { appId } = input;
  const base = { appId, ...ERROR_ORDER_BASE } as const;
  if (input.kind === 'error') {
    return store.getWorkOrder(input.orderId) ? null : createErrorOrder(store, input.orderId, input.family);
  }
  const { id } = input.observation;
  // The list can be minutes old. A person may have confirmed or dismissed it since.
  const feedback = await inbox.getFeedback(id);
  if (!feedback || !isUnconfirmedObservation(feedback) || isClosedFeedbackStatus(feedback.status)) return null;
  return store.atomic(() => {
    if (store.findWorkOrderForThread(appId, id)) return null;
    const order = transitionWorkOrder(store, {
      ...base, id: 'wo_' + id, title: cleanOneLine(feedback.title || feedback.message, 140) || 'Finding ' + id,
      primaryThreadId: id, threadIds: [id], createdAt: feedback.createdAt,
      triageReason: `[${sourceLabels[feedback.source ?? ''] ?? '线索'}] 等待核查`,
    });
    const last = feedback.messages?.findLast(message => message.role !== 'system');
    if (last) store.recordThreadMessage(order.id, id, last.id);
    return order;
  });
}
