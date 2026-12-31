import { parseAppPlan } from '../../core/src/delivery';
import type { Hono } from 'hono';
import {
  BoundaryValidationError,
  decodeAndVerifyScreenshot,
  MAX_ASSET_BYTES,
  normalizeAssetExt,
  parseAdminReplyInput,
  parseAppId,
  parseErrorEventIngest,
  parseErrorGroupStatus,
  parseErrorSource,
  parseFeedbackKind,
  parseFeedbackSubmission,
  parseFeedbackStatus,
  parseRelatedIds,
  parseRequirementPriority,
} from '../../core/src/validation';
import type { FeedbackKind } from '../../core/src/types';
import type { InboxEventRecord, InboxStore } from './db';
import {
  buildAssetDownloadResponse,
  MAX_ADMIN_BODY_BYTES,
  MAX_ERROR_BODY_BYTES,
  MAX_FEEDBACK_BODY_BYTES,
  parseAllowedOrigins,
  parseJsonObject,
  parseOptionalNullableString,
  readBoundedBody,
  safeEqual,
} from './http-helpers';

export interface AdminRoutesOptions {
  readonly keepaliveIntervalMs?: number;
}

const DEFAULT_SSE_KEEPALIVE_MS = 20_000;
const SSE_REPLAY_PAGE_SIZE = 200;

function parseNonNegativeIntParam(raw: string | undefined, field: string): number {
  if (raw === undefined) return 0;
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  if (!/^\d+$/.test(trimmed)) {
    throw new BoundaryValidationError('invalid_since_id', `${field} must be a non-negative integer`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new BoundaryValidationError('invalid_since_id', `${field} must be a non-negative integer`);
  }
  return parsed;
}

function parseSinceParam(raw: string): string {
  const trimmed = raw.trim();
  const rel = /^(\d+)(m|h|d)$/.exec(trimmed);
  if (rel) {
    const amount = Number(rel[1]);
    const unitMs = rel[2] === 'm' ? 60_000 : rel[2] === 'h' ? 3_600_000 : 86_400_000;
    if (Number.isSafeInteger(amount) && amount >= 1 && amount <= 36500) {
      return new Date(Date.now() - amount * unitMs).toISOString();
    }
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new BoundaryValidationError(
      'invalid_since',
      'since must be a valid ISO timestamp or relative duration (e.g. 15m, 24h, 7d)',
    );
  }
  return new Date(ms).toISOString();
}

export function formatSseFrame(ev: InboxEventRecord): string {
  return `id: ${ev.id}\nevent: ${ev.eventType}\ndata: ${JSON.stringify(ev)}\n\n`;
}

function parseLimitQuery(raw: string | undefined, field: string, max: number): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) {
    throw new BoundaryValidationError('invalid_limit', `${field} must be an integer between 1 and ${max}`);
  }
  return parsed;
}

function parseFeedbackListQuery(query: (key: string) => string | undefined): {
  appId?: string; status?: ReturnType<typeof parseFeedbackStatus>; kind?: FeedbackKind; source?: string; q?: string;
} {
  const rawAppId = query('appId')?.trim();
  const rawStatus = query('status')?.trim();
  const rawKind = query('kind')?.trim();
  const q = query('q')?.trim().slice(0, 120);
  return {
    source: query('source')?.trim(),
    ...(rawAppId ? { appId: parseAppId(rawAppId) } : {}),
    ...(rawStatus ? { status: parseFeedbackStatus(rawStatus) } : {}),
    ...(rawKind && rawKind !== 'all' ? { kind: parseFeedbackKind(rawKind) } : {}),
    ...(q ? { q } : {}),
  };
}

function parseOptionalIsoTimestamp(raw: unknown, field: string): string | null | undefined {
  if (raw === undefined || raw === null) return raw;
  const ms = typeof raw === 'string' ? Date.parse(raw.trim()) : Number.NaN;
  if (!Number.isFinite(ms)) {
    throw new BoundaryValidationError(`invalid_${field}`, `${field} must be an ISO timestamp or null`);
  }
  return new Date(ms).toISOString();
}

export function mountAdminRoutes(
  app: Hono,
  store: InboxStore,
  adminToken: string,
  options: AdminRoutesOptions = {},
): void {
  const keepaliveMs = options.keepaliveIntervalMs ?? DEFAULT_SSE_KEEPALIVE_MS;
  app.use('/v1/admin/*', async (c, next) => {
    const auth = c.req.header('authorization') ?? '';
    if (!auth.startsWith('Bearer ')) {
      return c.json({ ok: false, code: 'unauthorized', error: 'Bearer admin token required' }, 401);
    }
    const token = auth.slice('Bearer '.length).trim();
    if (!safeEqual(token, adminToken)) {
      return c.json({ ok: false, code: 'unauthorized', error: 'Invalid admin token' }, 401);
    }
    await next();
  });

  app.get('/v1/admin/apps', (c) => {
    return c.json({ ok: true, apps: store.listApps() });
  });

  app.post('/v1/admin/apps', async (c) => {
    const body = await parseJsonObject(c, MAX_ADMIN_BODY_BYTES);
    const appId = parseAppId(body.appId);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 120) {
      throw new BoundaryValidationError('invalid_app_name', 'name must be a non-empty string up to 120 characters');
    }
    const allowedOrigins = parseAllowedOrigins(body.allowedOrigins);
    let ingestKey: string | undefined;
    if (body.ingestKey !== undefined) {
      if (typeof body.ingestKey !== 'string' || !body.ingestKey.trim() || body.ingestKey.trim().length > 128) {
        throw new BoundaryValidationError('invalid_ingest_key', 'ingestKey must be a non-empty string up to 128 characters');
      }
      ingestKey = body.ingestKey.trim();
    }
    let reporterSecret: string | undefined;
    if (body.reporterSecret !== undefined) {
      if (typeof body.reporterSecret !== 'string' || !body.reporterSecret.trim() || body.reporterSecret.trim().length > 128) {
        throw new BoundaryValidationError('invalid_reporter_secret', 'reporterSecret must be a non-empty string up to 128 characters');
      }
      reporterSecret = body.reporterSecret.trim();
    }

    let requireAssertion: boolean | undefined;
    if (body.requireAssertion !== undefined) {
      if (typeof body.requireAssertion !== 'boolean') {
        throw new BoundaryValidationError('invalid_require_assertion', 'requireAssertion must be a boolean');
      }
      requireAssertion = body.requireAssertion;
    }

    const existed = store.getApp(appId) !== null;
    const saved = store.upsertApp({
      appId,
      name,
      allowedOrigins,
      ...(ingestKey ? { ingestKey } : {}),
      ...(reporterSecret ? { reporterSecret } : {}),
      ...(requireAssertion !== undefined ? { requireAssertion } : {}),
    });
    return c.json({ ok: true, app: saved }, existed ? 200 : 201);
  });

  app.get('/v1/admin/feedback/count', (c) => {
    const filter = parseFeedbackListQuery((k) => c.req.query(k));
    const count = store.countFeedback(filter);
    return c.json({
      ok: true,
      appId: filter.appId ?? null,
      status: filter.status ?? null,
      ...(filter.kind ? { kind: filter.kind } : {}),
      count,
    });
  });

  app.get('/v1/admin/feedback', (c) => {
    const filter = parseFeedbackListQuery((k) => c.req.query(k));
    const limit = parseLimitQuery(c.req.query('limit')?.trim(), 'limit', 200);
    const items = store.listFeedback({ ...filter, limit });
    const deliveryPeople = c.req.query('deliveryPeople') === '1' ? store.deliveryPeople(filter.appId) : undefined;
    return c.json({ ok: true, items, deliveryPeople });
  });

  app.post('/v1/admin/inquiries', async c => {
    const result = store.askReporter(await parseJsonObject(c, MAX_ADMIN_BODY_BYTES), c.req.header('Idempotency-Key'));
    return c.json({ ok: true, ...result }, result.replayed ? 200 : 201);
  });

  app.post('/v1/admin/feedback', async (c) => {
    const submission = parseFeedbackSubmission(await parseJsonObject(c, MAX_FEEDBACK_BODY_BYTES));
    if (!store.getApp(submission.appId)) {
      return c.json({ ok: false, code: 'unknown_app', error: 'App is not registered' }, 404);
    }
    const { record, deduplicated } = store.createFeedbackWithView({
      submission,
      screenshot: submission.screenshotDataUrl ? decodeAndVerifyScreenshot(submission.screenshotDataUrl) : undefined,
    });
    return c.json({ ok: true, feedback: record, deduplicated }, deduplicated ? 200 : 201);
  });

  app.get('/v1/admin/requirements/digest', (c) => {
    const rawAppId = c.req.query('appId')?.trim();
    const digest = store.getRequirementsDigest({
      ...(rawAppId ? { appId: parseAppId(rawAppId) } : {}),
      limit: parseLimitQuery(c.req.query('limit')?.trim(), 'limit', 200),
      historyLimit: parseLimitQuery(c.req.query('historyLimit')?.trim(), 'historyLimit', 100),
    });
    return c.json({ ok: true, ...digest });
  });

  app.get('/v1/admin/feedback/:id/screenshot', (c) => {
    const id = c.req.param('id');
    const asset = store.getScreenshot(id);
    if (!asset) {
      return c.json({ ok: false, code: 'screenshot_not_found', error: 'Screenshot not found' }, 404);
    }
    return new Response(new Uint8Array(asset.bytes), {
      status: 200,
      headers: {
        'Content-Type': asset.mime,
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });

  app.post('/v1/admin/assets', async (c) => {
    const appId = parseAppId(c.req.query('appId'));
    if (!store.getApp(appId)) {
      return c.json({ ok: false, code: 'unknown_app', error: 'App is not registered' }, 404);
    }
    const originalName = c.req.query('name') ?? '';
    const ext = normalizeAssetExt(originalName.split('.').at(-1)!);
    if (!ext) throw new BoundaryValidationError('unsupported_file_type', 'File type is not supported');
    const bytes = await readBoundedBody(c, MAX_ASSET_BYTES);
    return c.json({ ok: true, asset: store.createAsset({ appId, reporterKey: null, kind: 'attachment', ext, originalName, bytes }) }, 201);
  });

  app.get('/v1/admin/assets/:assetId', (c) => {
    const asset = store.getAssetBinary(c.req.param('assetId'));
    if (!asset) {
      return c.json({ ok: false, code: 'asset_not_found', error: 'Asset not found' }, 404);
    }
    return buildAssetDownloadResponse(asset);
  });

  app.get('/v1/admin/feedback/:id', (c) => {
    const id = c.req.param('id');
    const feedback = store.getFeedback(id);
    if (!feedback) {
      return c.json({ ok: false, code: 'not_found', error: 'Feedback not found' }, 404);
    }
    const subject = c.req.header('X-Shipbox-Subject') === '1' ? store.feedbackSubject(id, feedback.appId) : undefined;
    return c.json({ ok: true, feedback, subject });
  });

  app.patch('/v1/admin/feedback/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonObject(c, MAX_ADMIN_BODY_BYTES);
    const status = body.status !== undefined ? parseFeedbackStatus(body.status) : undefined;
    const resolutionNote = parseOptionalNullableString(body.resolutionNote, 'resolutionNote', 2000);
    const resolvedCommit = parseOptionalNullableString(body.resolvedCommit, 'resolvedCommit', 80);
    const releaseNoteId = parseOptionalNullableString(body.releaseNoteId, 'releaseNoteId', 120);
    const progressNote = parseOptionalNullableString(body.progressNote, 'progressNote', 300);
    const kind = body.kind !== undefined ? parseFeedbackKind(body.kind) : undefined;
    const topic = parseOptionalNullableString(body.topic, 'topic', 80);
    const priority = body.priority === undefined || body.priority === null ? body.priority : parseRequirementPriority(body.priority);
    const aiSummary = parseOptionalNullableString(body.aiSummary, 'aiSummary', 2000);
    const relatedIds = body.relatedIds === undefined || body.relatedIds === null ? body.relatedIds : parseRelatedIds(body.relatedIds);
    const digestUpdatedAt = parseOptionalIsoTimestamp(body.digestUpdatedAt, 'digestUpdatedAt');

    const followUp = parseAppPlan(body.followUp);
    if (body.followUp !== undefined && !followUp) throw new BoundaryValidationError('invalid_follow_up','Invalid plan',400);
    const updated = store.updateFeedback(id, {
      reopen: body.reopen === true,
      expectedMessageId: parseOptionalNullableString(body.expectedMessageId, 'expectedMessageId', 80) ?? undefined,
      followUp: followUp ?? undefined, status, resolutionNote, resolvedCommit, releaseNoteId, progressNote, kind,
      topic: topic === '' ? null : topic, priority, aiSummary: aiSummary === '' ? null : aiSummary, relatedIds, digestUpdatedAt,
    });

    if (!updated) {
      return c.json({ ok: false, code: 'not_found', error: 'Feedback not found' }, 404);
    }
    return c.json({ ok: true, feedback: updated });
  });

  app.post('/v1/admin/feedback/:id/review', async c => {
    const { decision } = await parseJsonObject(c, MAX_ADMIN_BODY_BYTES);
    if (decision !== 'confirm' && decision !== 'dismiss') {
      throw new BoundaryValidationError('invalid_decision', 'Expected confirm or dismiss', 400);
    }
    const id = c.req.param('id');
    if (!store.reviewObservation(id, decision)) {
      return c.json({ ok: false, code: 'not_pending', error: 'Observation is no longer pending' }, 409);
    }
    return c.json({ ok: true, id, decision });
  });

  app.post('/v1/admin/feedback/:id/messages', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonObject(c, MAX_ADMIN_BODY_BYTES);
    const updated = store.addAdminReply(id, {
      ...parseAdminReplyInput(body),
      reopen: body.reopen === true,
      expectedMessageId: parseOptionalNullableString(body.expectedMessageId, 'expectedMessageId', 80) ?? undefined,
      idempotencyKey: c.req.header('Idempotency-Key'),
      resolutionNote: parseOptionalNullableString(body.resolutionNote, 'resolutionNote', 2000),
    });
    if (!updated) {
      return c.json({ ok: false, code: 'not_found', error: 'Feedback not found' }, 404);
    }
    const { messageId, replayed, ...feedback } = updated;
    return c.json({ ok: true, feedback, messageId, replayed }, 201);
  });

  app.post('/v1/admin/errors', async (c) => {
    const body = await parseJsonObject(c, MAX_ERROR_BODY_BYTES);
    const parsed = parseErrorEventIngest(body);
    const result = store.ingestErrorEvent(parsed);
    return c.json(
      {
        ok: true,
        fingerprint: result.group.fingerprint,
        status: result.group.status,
        countTotal: result.group.countTotal,
        regressed: result.regressed,
      },
      result.created ? 201 : 200,
    );
  });

  app.get('/v1/admin/errors', (c) => {
    const rawAppId = c.req.query('appId')?.trim();
    const rawStatus = c.req.query('status')?.trim();
    const rawSource = c.req.query('source')?.trim();
    const rawSince = c.req.query('since')?.trim();
    const rawLimit = c.req.query('limit')?.trim();

    const appId = rawAppId ? parseAppId(rawAppId) : undefined;
    const status = rawStatus ? parseErrorGroupStatus(rawStatus) : undefined;
    const source = rawSource ? parseErrorSource(rawSource) : undefined;
    const sinceIso = rawSince ? parseSinceParam(rawSince) : undefined;
    const limit = parseLimitQuery(rawLimit, 'limit', 200);

    const items = store.listErrorGroups({ appId, status, source, sinceIso, limit });
    return c.json({ ok: true, items });
  });

  app.get('/v1/admin/errors/:key', (c) => {
    const rawAppId = c.req.query('appId')?.trim();
    const appId = rawAppId ? parseAppId(rawAppId) : undefined;
    const group = store.getErrorGroupByKey(c.req.param('key'), appId);
    if (!group) {
      return c.json({ ok: false, code: 'not_found', error: 'Error group not found' }, 404);
    }
    return c.json({ ok: true, group });
  });

  app.patch('/v1/admin/errors/:fingerprint', async (c) => {
    const fingerprint = c.req.param('fingerprint');
    const body = await parseJsonObject(c, MAX_ADMIN_BODY_BYTES);
    const status = body.status !== undefined ? parseErrorGroupStatus(body.status) : undefined;
    const resolvedInRelease = parseOptionalNullableString(body.resolvedInRelease, 'resolvedInRelease', 80);
    const workOrderId = parseOptionalNullableString(body.workOrderId, 'workOrderId', 120);

    const updated = store.updateErrorGroup(fingerprint, {
      ...(status !== undefined ? { status } : {}),
      ...(resolvedInRelease !== undefined ? { resolvedInRelease } : {}),
      ...(workOrderId !== undefined ? { workOrderId } : {}),
    });
    if (!updated) {
      return c.json({ ok: false, code: 'not_found', error: 'Error group not found' }, 404);
    }
    return c.json({ ok: true, group: updated });
  });

  app.get('/v1/admin/events/poll', (c) => {
    const sinceId = parseNonNegativeIntParam(c.req.query('sinceId'), 'sinceId');
    const rawAppId = c.req.query('appId')?.trim();
    const appId = rawAppId ? parseAppId(rawAppId) : undefined;
    const limit = parseLimitQuery(c.req.query('limit')?.trim(), 'limit', 200) ?? 100;
    const events = store.listEventsSince(sinceId, { appId, limit });
    const lastEventId = events.length > 0 ? events[events.length - 1]!.id : sinceId;
    return c.json({ ok: true, events, lastEventId });
  });

  app.get('/v1/admin/events', (c) => {
    const rawHeaderCursor = c.req.header('last-event-id')?.trim();
    const rawQueryCursor = c.req.query('sinceId')?.trim();
    const cursor = rawHeaderCursor
      ? parseNonNegativeIntParam(rawHeaderCursor, 'Last-Event-ID')
      : parseNonNegativeIntParam(rawQueryCursor, 'sinceId');
    const rawAppId = c.req.query('appId')?.trim();
    const appId = rawAppId ? parseAppId(rawAppId) : undefined;
    const signal = c.req.raw.signal;
    const encoder = new TextEncoder();

    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    let onAbort: (() => void) | null = null;

    const cleanup = (controller?: ReadableStreamDefaultController<Uint8Array>) => {
      if (closed) return;
      closed = true;
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = null;
      }
      if (controller) {
        try {
          controller.close();
        } catch {
          // Stream already closed or cancelled
        }
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (signal.aborted) {
          cleanup(controller);
          return;
        }
        onAbort = () => cleanup(controller);
        signal.addEventListener('abort', onAbort, { once: true });

        let lastSentId = cursor;
        let replaying = true;
        const buffered: InboxEventRecord[] = [];

        const enqueueRaw = (chunk: string): boolean => {
          if (closed) return false;
          try {
            controller.enqueue(encoder.encode(chunk));
            return true;
          } catch {
            cleanup();
            return false;
          }
        };

        const sendEvent = (ev: InboxEventRecord): void => {
          if (closed) return;
          if (appId && ev.appId !== appId) return;
          if (ev.id <= lastSentId) return;
          lastSentId = ev.id;
          enqueueRaw(formatSseFrame(ev));
        };

        // Subscribe BEFORE replaying so live events during replay are buffered without gaps
        unsubscribe = store.subscribeEvents((ev) => {
          if (closed) return;
          if (appId && ev.appId !== appId) return;
          if (replaying) {
            buffered.push(ev);
            return;
          }
          sendEvent(ev);
        }, () => cleanup(controller));

        while (!closed) {
          const page = store.listEventsSince(lastSentId, { appId, limit: SSE_REPLAY_PAGE_SIZE });
          if (page.length === 0) break;
          for (const ev of page) {
            sendEvent(ev);
            if (closed) break;
          }
          if (page.length < SSE_REPLAY_PAGE_SIZE) break;
        }

        replaying = false;
        if (!closed && buffered.length > 0) {
          buffered.sort((a, b) => a.id - b.id);
          for (const ev of buffered) {
            sendEvent(ev);
            if (closed) break;
          }
          buffered.length = 0;
        }

        if (!closed) {
          enqueueRaw(': connected\n\n');
        }

        if (!closed && keepaliveMs > 0) {
          keepaliveTimer = setInterval(() => {
            enqueueRaw(': keepalive\n\n');
          }, keepaliveMs);
          if (typeof keepaliveTimer === 'object' && 'unref' in keepaliveTimer && typeof keepaliveTimer.unref === 'function') {
            keepaliveTimer.unref();
          }
        }
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  });
}
