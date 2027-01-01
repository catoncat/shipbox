import type { DaemonHttpServerDeps } from './http-api';
import { isTerminalWorkOrderStatus, transitionWorkOrder } from './work-order-transitions';
import { MAX_OPERATOR_NOTE_LEN, noteFilePath, noteText, saveNoteFile, type OperatorNote } from './operator-notes';
import { BoundaryValidationError, FEEDBACK_STATUSES, type FeedbackStatus, mimeForAssetExt, normalizeAssetExt, reporterNote } from '@shipbox/core';
import { statSync } from 'node:fs';
import type { Context, Hono } from 'hono';
import { errMsg, resolveHomeDir } from './env';
import { usesCustomer } from './customer-binding';
import { verifyExternalCommitResolution } from './external-resolution';
import {
  assertUnblocked, HttpApiError, optBool, optString, optStringList, readAsset, readJsonObject,
} from './http-helpers';
import { FeedbackChangedError, OWNER_REPLY_AUTHOR, type InboxAdminClient, type InboxStatusUpdateInput } from './inbox-client';
import { isAgentRunnerKind } from './policy';
import { reopenForAnswer } from './requirement-handoff';
import { parseSplitProposal, SplitError } from './work-order-split';
import { actionBlocker, drainBlocker, type ActionContext } from './work-order-eligibility';
import type { WorkOrderAction } from './client';
import { closedParentBlocker, isSplitParent } from './work-order-split-schedule';
import { isHandoffRef } from './handoff-window';
import { enqueueCloudSync, flushCloudOutbox } from './cloud-outbox';
import { ShipFailure } from './ship-command';
import { mergeWorkOrders } from './work-order-merge';
import { applyReportedStatus, collectWorkOrderThreadIds, resolvePrimaryThreadId, sameExecution } from './work-order-state';
import { WORK_ORDER_STATUSES, WORKER_TIERS, type WorkOrderRecord, type WorkOrderStatus } from './types';

const LOCAL_STATUS: Record<FeedbackStatus, WorkOrderStatus> = {
  open: 'needs_human', needs_info: 'needs_info', in_progress: 'in_progress', resolved: 'shipped', wontfix: 'dropped',
};

function replyStatus(raw?: string) {
  const cloud = raw === 'shipped' ? 'resolved' : raw === 'dropped' ? 'wontfix' : FEEDBACK_STATUSES.find(s => s === raw);
  return cloud && { cloud, local: LOCAL_STATUS[cloud] };
}

function requiredBody(raw: unknown, code: string, max: number) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || text.length > max) throw new HttpApiError(400, code, `body must be 1..${max} chars`);
  return text;
}

export function registerWorkOrderActions(
  app: Hono, deps: DaemonHttpServerDeps, requireWorkOrder: (id: string) => WorkOrderRecord,
  actionContext: () => ActionContext,
): void {
  const { store } = deps;
  const homeDir = deps.homeDir ?? resolveHomeDir();
  const request = async (c: Context, allowEmpty = true) => {
    const body = await readJsonObject(c, allowEmpty);
    return { body, wo: requireWorkOrder(c.req.param('id')!) };
  };
  const blocker = (wo: WorkOrderRecord, action: WorkOrderAction) => actionBlocker(actionContext(), wo, action);
  const assertAllowed = (wo: WorkOrderRecord, action: WorkOrderAction) => assertUnblocked(blocker(wo, action));
  const checkDispatch = () => assertUnblocked(drainBlocker(actionContext().draining));
  const patchInbox = deps.updateCloudFeedbackStatus
    ? { updateFeedbackStatus: deps.updateCloudFeedbackStatus } as InboxAdminClient : null;

  const changeAndSync = async (
    change: () => WorkOrderRecord, patch?: InboxStatusUpdateInput, repliedTo?: string,
  ): Promise<WorkOrderRecord> => {
    const { order, rows } = store.atomic(() => {
      const order = change();
      const rows = patch ? collectWorkOrderThreadIds(order).filter(tid => tid !== repliedTo).map(threadId =>
        store.enqueueOutbox({ workOrderId: order.id, threadId, action: 'update_status', payload: patch })) : [];
      return { order, rows };
    });
    await flushCloudOutbox(rows, { store, inbox: patchInbox, logger: deps.logger });
    const current = requireWorkOrder(order.id);
    if (!deps.onWorkOrderClosed || current.executionEpoch !== order.executionEpoch || !isTerminalWorkOrderStatus(current.status)) return current;
    try {
      return await deps.onWorkOrderClosed(current) ?? current;
    } catch (err) {
      deps.logger?.warn('failed to clean worktree after closure', { workOrderId: current.id, error: errMsg(err) });
      return current;
    }
  };

  const changeKind = (wo: WorkOrderRecord, kind: 'feedback' | 'requirement', status: WorkOrderStatus) => changeAndSync(
    () => transitionWorkOrder(store, {
      id: wo.id, appId: wo.appId, title: wo.title, kind, status, workerError: null,
      track: kind === 'requirement' ? 'C' : wo.track === 'C' ? 'B' : wo.track,
    }, { expectedEpoch: wo.executionEpoch, reopen: isTerminalWorkOrderStatus(wo.status) }),
    kind === 'requirement' ? { kind, status: 'open' } : { kind },
  );

  /** Why a saved note cannot start work now. `startAnsweredOrders` picks it up after a restart. */
  const holdNote = (wo: WorkOrderRecord) => {
    const waiting = blocker(wo, 'run');
    if (!waiting) return null;
    const startsAfterRestart = waiting.code === 'daemon_draining';
    if (startsAfterRestart) store.recordWorkOrderEvent({
      workOrderId: wo.id, kind: 'resume_requested', fromStatus: wo.status, toStatus: wo.status,
      model: null, accountSlot: null, costCny: null, acpSessionId: null, summary: 'note', error: null,
    });
    return { startsAfterRestart, message: '已记下，暂未派发：' + waiting.message };
  };

  app.post('/api/work-orders/:id/triage', async c => {
    const { wo, body } = await request(c);
    const model = optString(body.model, 'model'), force = optBool(body.force, 'force');
    const check = optBool(body.check,'check');
    const dispatch = optBool(body.dispatch, 'dispatch');
    if (check && dispatch) throw new HttpApiError(400, 'invalid_dispatch', '核查需求时不能同时派单。');
    assertAllowed(wo, check ? 'check' : 'triage');
    if (dispatch) checkDispatch();
    const res = await deps.onTriageWorkOrder(wo.id, { model, force, dispatch, check });
    let dispatched = false;
    if (dispatch && res.decision?.action === 'dispatch' && res.decision.route === 'auto_acp' && res.workOrder.status === 'queued') {
      dispatched = (await deps.onRunAcpWorker(wo.id)).started;
    }
    return c.json({ ok: true, ...res, workOrder: requireWorkOrder(wo.id), decision: res.decision ?? null, dispatched });
  });

  app.post('/api/work-orders/:id/run-acp', async c => {
    const { wo, body } = await request(c);
    const model = optString(body.model, 'model'), skills = optStringList(body.skills, 'skills');
    const handback = optBool(body.handback, 'handback');
    const prompt = optString(body.prompt, 'prompt'), replyOnShip = optBool(body.replyOnShip, 'replyOnShip');
    const rawRunner = optString(body.runner, 'runner');
    const runner = rawRunner && isAgentRunnerKind(rawRunner) ? rawRunner : undefined;
    if (rawRunner && !runner) throw new HttpApiError(400, 'invalid_runner', `Unknown runner '${rawRunner}'`);
    const rawTier = optString(body.workerTier, 'workerTier');
    const workerTier = rawTier ? WORKER_TIERS.find(t => t === rawTier) : undefined;
    if (rawTier && !workerTier) throw new HttpApiError(400, 'invalid_worker_tier', `Unknown workerTier '${rawTier}'`);
    assertAllowed(wo, handback ? 'handback' : 'run');
    const { started, workOrder } = await deps.onRunAcpWorker(wo.id, { handback, model, runner, workerTier, skills, prompt, replyOnShip });
    return c.json({ ok: true, started, workOrder });
  });

  const storedFile = (workOrderId: string, id: string) => {
    const file = noteFilePath(homeDir, workOrderId, id);
    return /^[0-9a-f]{12}\/[^/]+$/.test(id) && statSync(file, { throwIfNoEntry: false })?.isFile() ? file : null;
  };
  const noteFiles = (workOrderId: string, assetIds: unknown) => (optStringList(assetIds, 'assetIds') ?? []).map(id => {
    const file = storedFile(workOrderId, id);
    if (!file) throw new HttpApiError(400, 'asset_not_found', 'Upload the file to this work order first');
    return file;
  });

  app.post('/api/work-orders/:id/note-assets', async c => {
    const wo = requireWorkOrder(c.req.param('id'));
    const { name, bytes } = await readAsset(c);
    try {
      return c.json({ ok: true, assetId: saveNoteFile(homeDir, wo.id, name, bytes) }, 201);
    } catch (error) {
      throw error instanceof BoundaryValidationError ? new HttpApiError(400, error.code, error.message) : error;
    }
  });

  app.get('/api/work-orders/:id/note-assets/:hash/:name', async c => {
    const { id, hash, name } = c.req.param();
    // A merged order also lists files that its sources keep.
    const file = storedFile(requireWorkOrder(id).id, `${hash}/${name}`)
      ?? [...store.operatorNotes.list(id), ...store.discussions.list(id)].flatMap(note => note.files ?? []).find(file => file.endsWith(`/${hash}/${name}`));
    const ext = file && normalizeAssetExt(file.split('.').at(-1)!);
    if (!ext || !await Bun.file(file).exists()) throw new HttpApiError(404, 'not_found', 'Note file not found');
    return new Response(Bun.file(file), {
      headers: { 'Content-Type': mimeForAssetExt(ext), 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' },
    });
  });

  /** A saved note goes live into a running ACP worker or Rex block, or starts the next round of an idle order. */
  const deliverNote = async (wo: WorkOrderRecord, note: OperatorNote, dispatch = true) => {
    const queued = { ok: true, note, running: false, dispatched: false, delivery: 'queued', workOrder: wo };
    if (actionContext().workerActive(wo.id)) return { ...queued, running: true };
    if (wo.sessionRef?.startsWith('block:') && deps.onForwardOperatorNoteToRex) {
      const forwarded = await deps.onForwardOperatorNoteToRex(wo.id, noteText(note)).catch(err => {
        deps.logger?.warn('Failed forwarding operator note to live Rex block', { workOrderId: wo.id, error: errMsg(err) });
        return { delivered: false as const };
      });
      const current = store.getWorkOrder(wo.id);
      const expected = forwarded.delivered && forwarded.workOrder || wo;
      if (!sameExecution(expected, current)) {
        // The former terminal could have received this before a handback.
        store.operatorNotes.markSending([note], true);
        const saved = store.operatorNotes.list(wo.id).find(n => n.id === note.id) ?? note;
        return { ...queued, note: saved, workOrder: current ?? wo };
      }
      if (forwarded.delivered) {
        store.operatorNotes.markDelivered(note.id, 'live');
        const deliveredNote = store.operatorNotes.list(wo.id).find(n => n.id === note.id) ?? note;
        return {
          ...queued, note: deliveredNote, running: true, delivery: 'rex',
          workOrder: forwarded.workOrder ?? store.getWorkOrder(wo.id) ?? wo,
        };
      }
    }
    if (wo.manualControl || !dispatch) return queued;
    // The note is already saved. An error here would invite a duplicate.
    const waiting = holdNote(wo);
    if (waiting) return { ...queued, ...waiting };
    if (wo.kind === 'requirement' || wo.status === 'collected') {
      if (deps.resolveRepoRoot && !deps.resolveRepoRoot(wo.appId)) {
        return { ...queued, message: '已记下，暂未派发：这个项目还没有绑定代码仓库，不能开工。' };
      }
      wo = await changeKind(wo, 'feedback', 'queued');
    }
    const { started, workOrder } = await deps.onRunAcpWorker(wo.id);
    return { ok: true, note, running: !started, dispatched: started, delivery: started ? 'dispatched' : 'queued', workOrder };
  };

  app.post('/api/work-orders/:id/notes', async c => {
    const { wo, body: payload } = await request(c, false);
    const body = requiredBody(payload.body, 'invalid_note_body', MAX_OPERATOR_NOTE_LEN);
    const dispatch = optBool(payload.dispatch, 'dispatch');
    const files = noteFiles(wo.id, payload.assetIds);
    return c.json(await deliverNote(wo, store.operatorNotes.add(wo.id, body, undefined, undefined, files), dispatch));
  });

  app.post('/api/work-orders/:id/discuss', async c => {
    const { wo, body: payload } = await request(c, false);
    const body = requiredBody(payload.body, 'invalid_discuss_body', MAX_OPERATOR_NOTE_LEN);
    const model = optString(payload.model, 'model'), mayStart = optBool(payload.mayStart, 'mayStart');
    const files = noteFiles(wo.id, payload.assetIds);
    assertAllowed(wo, 'discuss');
    if (!deps.onDiscussWorkOrder) throw new HttpApiError(503, 'discuss_unavailable', 'Read-only discussion is not configured');
    const result = await deps.onDiscussWorkOrder(wo.id, { body, files, model, mayStart });
    return c.json(result.note ? await deliverNote(result.workOrder, result.note) : { ok: true, ...result });
  });

  app.post('/api/work-orders/:id/cancel', async c => {
    if (!deps.onCancelAcpWorker) throw new HttpApiError(503, 'cancel_unavailable', 'WorkOrder worker cancellation is not configured');
    const { wo } = await request(c);
    return c.json({ ok: true, ...await deps.onCancelAcpWorker(wo.id) });
  });

  app.post('/api/work-orders/:id/attach-rex', async c => {
    const { wo, body } = await request(c);
    const forceNew = optBool(body.forceNew, 'forceNew'), prompt = optString(body.prompt, 'prompt'), autoContinue = optBool(body.autoContinue, 'autoContinue');
    assertAllowed(wo, 'takeover');
    return c.json({ ok: true, ...await deps.onAttachRex(wo.id, { forceNew, prompt, autoContinue }) });
  });

  app.post('/api/work-orders/:id/self-heal', async c => {
    if (!deps.onTriggerWorkOrderSelfHeal) throw new HttpApiError(503, 'self_heal_unavailable', 'Self-heal trigger is not configured');
    const { wo } = await request(c);
    const res = await deps.onTriggerWorkOrderSelfHeal(wo.id);
    if (res.outcome !== 'spawned_new' && res.outcome !== 'appended_existing') {
      throw new HttpApiError(422, res.outcome, res.reason || `自愈未启动 (${res.outcome})`);
    }
    return c.json({ ok: true, ...res });
  });

  const splitError = (err: unknown): never => {
    if (err instanceof SplitError) {
      const status = err.code === 'not_found' ? 404 : err.code === 'invalid_split' ? 400 : 409;
      throw new HttpApiError(status, err.code, err.message);
    }
    throw err;
  };

  app.post('/api/work-orders/:id/split/propose', async c => {
    if (!deps.onSplitWorkOrder) throw new HttpApiError(503, 'split_unavailable', 'Split action is not configured');
    const { wo, body } = await request(c, false);
    try {
      const plan = parseSplitProposal(body, wo.splitPlan);
      return c.json({ ok: true, ...await deps.onSplitWorkOrder(wo.id, { action: 'propose', plan }) });
    } catch (err) { return splitError(err); }
  });

  app.post('/api/work-orders/:id/split/apply', async c => {
    if (!deps.onSplitWorkOrder) throw new HttpApiError(503, 'split_unavailable', 'Split action is not configured');
    const { wo, body } = await request(c);
    const rawMode = optString(body.mode, 'mode');
    if (rawMode && rawMode !== 'sequential' && rawMode !== 'parallel') {
      throw new HttpApiError(400, 'invalid_mode', 'mode must be sequential or parallel');
    }
    const dispatch = optBool(body.dispatch, 'dispatch');
    if (dispatch !== false) checkDispatch();
    try {
      const plan = body.items === undefined ? undefined : parseSplitProposal({ items: body.items }, wo.splitPlan);
      const result = await deps.onSplitWorkOrder(wo.id, {
        action: 'apply', plan, idempotencyKey: optString(body.idempotencyKey, 'idempotencyKey'),
        expectedPlanHash: optString(body.expectedPlanHash, 'expectedPlanHash'),
        mode: rawMode as 'sequential' | 'parallel' | undefined, dispatch,
      });
      return c.json({ ok: true, ...result });
    } catch (err) { return splitError(err); }
  });

  app.post('/api/work-orders/:id/split/rollback', async c => {
    if (!deps.onSplitWorkOrder) throw new HttpApiError(503, 'split_unavailable', 'Split action is not configured');
    const { wo } = await request(c);
    try {
      return c.json({ ok: true, ...await deps.onSplitWorkOrder(wo.id, { action: 'rollback' }) });
    } catch (err) { return splitError(err); }
  });

  app.post('/api/work-orders/ship-batch', async c => {
    const body = await readJsonObject(c);
    const ids = optStringList(body.ids, 'ids');
    if (!ids || ids.length < 2 || !Array.isArray(body.ids) || ids.length !== body.ids.length ||
        Object.keys(body).some(key => key !== 'ids')) {
      throw new HttpApiError(400, 'invalid_ids', 'Select two or more different orders');
    }
    if (!deps.onShipBatch) throw new HttpApiError(503, 'ship_unavailable', 'Batch release is not configured');
    checkDispatch();
    for (const id of ids) assertAllowed(requireWorkOrder(id), 'ship');
    (c.env as Partial<Pick<Bun.Server<unknown>, 'timeout'>> | undefined)?.timeout?.(c.req.raw, 0);
    try { return c.json(await deps.onShipBatch(ids)); }
    catch (err) {
      if (err instanceof ShipFailure) return c.json({ ok: false, code: 'batch_' + err.code, error: err.message }, 409);
      throw err;
    }
  });

  app.post('/api/work-orders/:id/ship', async c => {
    const body = await readJsonObject(c);
    if (body.shipCommand !== undefined) {
      throw new HttpApiError(
        400,
        'ship_command_forbidden',
        'shipCommand cannot be passed over HTTP; configure dispatch.shipCommand in local daemon policy or repository package.json',
      );
    }
    if (!deps.onShipWorkOrder) throw new HttpApiError(503, 'ship_unavailable', 'WorkOrder merge & deploy is not configured');
    const wo = requireWorkOrder(c.req.param('id'));
    const commitDirty = optBool(body.commitDirty, 'commitDirty'), dryRun = optBool(body.dryRun, 'dryRun');
    const waitForLock = optBool(body.waitForLock, 'waitForLock'), resolutionNote = optString(body.resolutionNote, 'resolutionNote');
    assertAllowed(wo, 'ship');
    // Check and adoption can outlast the ordinary idle timeout. Keep this validated
    // request open so a slow deployment still returns its actual receipt.
    (c.env as Partial<Pick<Bun.Server<unknown>, 'timeout'>> | undefined)?.timeout?.(c.req.raw, 0);
    const verifyOnly = optBool(body.verifyOnly, 'verifyOnly');
    const res = await deps.onShipWorkOrder(wo.id, { commitDirty, dryRun, waitForLock, resolutionNote, verifyOnly });
    if (res.ok) return c.json(res);
    const { message, code, workOrder, deployCommand, outputTail } = res;
    return c.json({ ok: false, error: message, code, workOrder, deployCommand, outputTail }, code === 'deploy_failed' ? 502 : 409);
  });

  app.post('/api/work-orders/:id/undo', async c => {
    if (!deps.onUndoWorkOrder) throw new HttpApiError(503, 'undo_unavailable', 'Undo is not configured');
    const { wo } = await request(c);
    assertAllowed(wo, 'undo');
    // Checks and the deployment take minutes, longer than a phone keeps the page open.
    deps.onUndoWorkOrder(wo.id);
    return c.json({ ok: true, workOrder: wo });
  });

  app.post('/api/work-orders/:id/reply', async c => {
    const { wo, body: payload } = await request(c, false);
    assertAllowed(wo, 'reply');
    const replyBody = requiredBody(payload.body, 'invalid_reply_body', 4000);
    const threadId = resolvePrimaryThreadId(wo)!;
    const rawStatus = optString(payload.status, 'status'), mapped = replyStatus(rawStatus);
    if (rawStatus && !mapped) throw new HttpApiError(400, 'invalid_status', `Unsupported reply status '${rawStatus}'`);
    const quickReplies = optStringList(payload.quickReplies, 'quickReplies');
    if (!deps.replyCloudFeedback) throw new HttpApiError(503, 'cloud_unavailable', 'Cloud feedback reply is not configured');
    if (mapped && isTerminalWorkOrderStatus(mapped.local)) assertAllowed(wo, 'close');
    const reopen = mapped && isTerminalWorkOrderStatus(wo.status) && mapped.local !== wo.status || undefined;
    const resolutionNote = mapped && isTerminalWorkOrderStatus(mapped.local) ? replyBody.slice(0, 2000) : undefined;
    const idempotencyKey = c.req.header('Idempotency-Key');
    const expectedMessageId = optString(payload.expectedMessageId, 'expectedMessageId');
    let receipt: { messageId?: string; replayed: boolean } = { replayed: false };
    const ok = await deps.replyCloudFeedback(threadId, {
      body: replyBody, author: OWNER_REPLY_AUTHOR, status: mapped?.cloud, quickReplies, resolutionNote, reopen, expectedMessageId, idempotencyKey,
      assetIds: optStringList(payload.assetIds, 'assetIds'),
      onReceipt: idempotencyKey ? (messageId, replayed) => { receipt = { messageId, replayed }; } : undefined,
    }).catch(error => {
      if (error instanceof FeedbackChangedError) throw new HttpApiError(412, 'feedback_changed', error.message);
      throw error;
    });
    if (!ok) throw new HttpApiError(502, 'cloud_reply_failed', 'Failed to deliver reply to cloud feedback inbox');
    const freshWo = requireWorkOrder(wo.id);
    // A replay acknowledges the original reply without re-closing the order or its linked threads.
    if (receipt.replayed || !mapped || !sameExecution(wo, freshWo)) {
      return c.json({ ok: true, ...receipt, workOrder: freshWo });
    }
    if (reopen && mapped.local === 'needs_info') {
      const workOrder = await reopenForAnswer({
        store, inbox: patchInbox, logger: deps.logger, flushNow: true, workOrder: freshWo, threadId,
        question: { body: replyBody, quickReplies: quickReplies ?? [] },
      });
      return c.json({ ok: true, ...receipt, workOrder });
    }
    const workerActive = actionContext().workerActive(wo.id);
    const isReqOrder = freshWo.kind === 'requirement' || freshWo.status === 'collected';
    const nextLocalStatus: WorkOrderStatus = mapped.local === 'in_progress'
      && (isReqOrder || (!workerActive && !freshWo.manualControl && !isHandoffRef(freshWo.sessionRef)))
        ? (isReqOrder ? 'collected' : 'needs_human')
        : mapped.local;
    const workOrder = await changeAndSync(
      () => applyReportedStatus(store, freshWo, nextLocalStatus, 'manual_closed', replyBody),
      isTerminalWorkOrderStatus(nextLocalStatus)
        ? { status: mapped.cloud, resolutionNote, reopen } : undefined,
      threadId,
    );
    return c.json({ ok: true, ...receipt, workOrder });
  });

  app.post('/api/work-orders/:id/kind', async c => {
    const { wo, body } = await request(c, false);
    const kind = body.kind === 'feedback' || body.kind === 'requirement' ? body.kind : null;
    if (!kind) throw new HttpApiError(400, 'invalid_kind', 'kind must be feedback or requirement');
    const dispatch = optBool(body.dispatch, 'dispatch');
    const requirement = kind === 'requirement';
    const start = !requirement && dispatch;
    assertAllowed(wo, requirement ? 'to_requirement' : start ? 'develop' : 'to_feedback');
    // Refuse before the order changes. The worker would fail on this after the order is already queued.
    if (start && deps.resolveRepoRoot && !deps.resolveRepoRoot(wo.appId)) {
      throw new HttpApiError(409, 'no_repository', '这个项目还没有绑定代码仓库，不能开工。');
    }
    const keepStatus = !start && !isTerminalWorkOrderStatus(wo.status) && isSplitParent(store, wo);
    let workOrder = await changeKind(wo, kind, requirement ? 'collected' : start ? 'queued' : keepStatus ? wo.status : 'needs_human');
    let dispatched = false;
    if (requirement && workOrder.kind === 'requirement') {
      const alreadyDigested = wo.kind === 'requirement' && Boolean(wo.triageSummary?.trim());
      if (deps.onDigestWorkOrder && !alreadyDigested) {
        void deps.onDigestWorkOrder(wo.id).catch(err =>
          deps.logger?.warn('background requirement digest failed after kind switch', { workOrderId: wo.id, error: errMsg(err) }),
        );
      }
    } else if (start && workOrder.status === 'queued' && !workOrder.manualControl) {
      ({ started: dispatched, workOrder } = await deps.onRunAcpWorker(wo.id));
    }
    return c.json({ ok: true, workOrder, dispatched: dispatch === undefined ? undefined : dispatched });
  });

  app.post('/api/work-orders/:id/digest', async c => {
    const { wo } = await request(c);
    if (!deps.onDigestWorkOrder) throw new HttpApiError(503, 'digest_unavailable', 'Requirement digest is not configured');
    const { workOrder, digest, costCny, error } = await deps.onDigestWorkOrder(wo.id);
    return c.json({ ok: true, workOrder, digest, costCny, error });
  });

  app.post('/api/work-orders/:id/research', async c => {
    const { wo, body } = await request(c, false);
    if (!deps.onResearchWorkOrder) throw new HttpApiError(503, 'research_unavailable', 'Requirement research is not configured');
    assertAllowed(wo, 'research');
    const model = optString(body.model, 'model');
    const prompt = optString(body.prompt, 'prompt');
    const { workOrder, researchPath, summary, costCny, error } = await deps.onResearchWorkOrder(wo.id, { model, prompt });
    return c.json({ ok: !error, workOrder, researchPath, summary, costCny, error });
  });

  app.post('/api/work-orders/:id/status', async c => {
    const { wo, body: payload } = await request(c, false);
    const requested = optString(payload.status, 'status');
    const status = WORK_ORDER_STATUSES.find(s => s === requested);
    if (!status) throw new HttpApiError(400, 'invalid_status', `status must be one of: ${WORK_ORDER_STATUSES.join(', ')}`);
    if (status !== wo.status && ['queued', 'triaging', 'in_progress', 'verifying', 'coordinating'].includes(status)) {
      throw new HttpApiError(409, 'execution_required', '请从分诊、执行或拆分入口启动任务，不能通过改状态启动。');
    }
    if (status === 'collected' && status !== wo.status && wo.kind !== 'requirement') {
      throw new HttpApiError(409, 'kind_required', '请通过工单类型转换转入需求池。');
    }
    const raw = optString(payload.syncCloudStatus, 'syncCloudStatus');
    const syncCloudStatus = FEEDBACK_STATUSES.find(s => s === raw);
    if (raw && !syncCloudStatus) throw new HttpApiError(400, 'invalid_cloud_status', `Unsupported syncCloudStatus '${raw}'`);
    const mapped = replyStatus(status);
    const terminalCloud = syncCloudStatus === 'resolved' || syncCloudStatus === 'wontfix';
    if (syncCloudStatus && ((mapped && syncCloudStatus !== mapped.cloud)
      || (terminalCloud && (!mapped || mapped.cloud !== syncCloudStatus)))) {
      throw new HttpApiError(400, 'invalid_cloud_status', '本地和云端的处理结果不一致。');
    }
    if (status !== wo.status) {
      if (status === 'shipped' || status === 'dropped') assertAllowed(wo, status === 'shipped' ? 'close' : 'drop');
      else assertUnblocked(closedParentBlocker(store, wo));
    }
    const resolutionNote = optString(payload.resolutionNote, 'resolutionNote');
    const resolvedCommit = optString(payload.resolvedCommit, 'resolvedCommit') ?? optString(payload.commit, 'commit');
    const report = status === 'shipped' && resolvedCommit;
    const repoRoot = report ? deps.resolveRepoRoot?.(wo.appId) ?? null : null;
    const verified = report
      ? await verifyExternalCommitResolution({
          order: wo, appId: wo.appId, repoRoot,
          resolvedCommit, acceptance: resolutionNote,
          deploymentCheckCommand: deps.resolveDeploymentCheck?.(wo.appId) ?? null,
          homeDir,
          fallback: 'manual_closed',
        })
      : null;
    if (report && (repoRoot ? usesCustomer(homeDir, wo.appId, repoRoot) : typeof deps.loadConfig().agentFind?.[wo.appId] === 'object') &&
        (verified?.resolutionKind !== 'deployed' || store.operatorNotes.pending(wo.id).length || !sameExecution(wo, store.getWorkOrder(wo.id)))) {
      throw new HttpApiError(409, 'unverified_customer_release', '请核对本工单的改动和线上版本后重试');
    }
    const cloudPatch = syncCloudStatus
      ? {
          status: syncCloudStatus, ...(resolutionNote ? { resolutionNote } : {}),
          ...(resolvedCommit ? { resolvedCommit: verified?.commitSha ?? resolvedCommit } : {}),
          ...(isTerminalWorkOrderStatus(wo.status) && status !== wo.status ? { reopen: true } : {}),
        }
      : undefined;
    const workOrder = await changeAndSync(
      () => applyReportedStatus(store, wo, status, 'manual_closed', resolutionNote, verified
        ? { resolutionKind: verified.resolutionKind, commitSha: verified.commitSha, verifyClosure: wo.status === 'shipped' }
        : undefined),
      cloudPatch,
    );
    return c.json({ ok: true, workOrder });
  });

  app.post('/api/work-orders/:id/merge', async c => {
    const { wo, body } = await request(c, false);
    const sourceIds = optStringList(body.sourceIds, 'sourceIds') ?? [];
    const dispatch = optBool(body.dispatch, 'dispatch') ?? false, later = optBool(body.later, 'later') ?? false;
    const note = body.body === undefined ? undefined : requiredBody(body.body, 'invalid_note_body', MAX_OPERATOR_NOTE_LEN);
    if (later && dispatch) throw new HttpApiError(400, 'invalid_dispatch', '先记成想法时不能同时开工。');
    if (later) assertAllowed(wo, 'to_requirement');
    const ctx = actionContext();
    const result = mergeWorkOrders(ctx, { primaryId: wo.id, sourceIds, body: note });
    for (const closed of result.mergedSources) {
      if (!deps.onWorkOrderClosed) continue;
      try {
        await deps.onWorkOrderClosed(closed);
      } catch (err) {
        deps.logger?.warn('failed to clean worktree after merge closure', { workOrderId: closed.id, error: errMsg(err) });
      }
    }
    let primary = result.primary;
    let dispatched = false;
    let waiting: ReturnType<typeof holdNote> = null;
    if (later) primary = await changeKind(primary, 'requirement', 'collected');
    else {
      // The inbox shows each report as an idea or as work, so the merged ones follow the primary.
      const moved = result.mergedSources.filter(source => source.kind !== primary.kind).flatMap(collectWorkOrderThreadIds);
      if (moved.length) await enqueueCloudSync({
        store, inbox: patchInbox, workOrderId: primary.id, threadIds: moved, action: 'update_status',
        payload: { kind: primary.kind }, flushNow: Boolean(patchInbox), logger: deps.logger,
      });
    }
    if (dispatch && !primary.activeRunId && !ctx.workerActive(primary.id)) {
      waiting = holdNote(primary);
      if (!waiting) {
        const run = await deps.onRunAcpWorker(primary.id);
        dispatched = run.started;
        primary = run.workOrder;
      }
    }
    if (result.linkedThreadIds.length && (primary.status === 'in_progress' || primary.status === 'queued')) {
      await enqueueCloudSync({
        store,
        inbox: patchInbox,
        workOrderId: primary.id,
        threadIds: result.linkedThreadIds,
        action: 'update_status',
        payload: { status: 'in_progress', progressNote: reporterNote('orderLinked') },
        flushNow: Boolean(patchInbox),
        logger: deps.logger,
      });
    }
    return c.json({
      ok: true, workOrder: primary, mergedIds: result.mergedSources.map(s => s.id), relatedIds: result.relatedIds, dispatched, ...waiting,
    });
  });
}
