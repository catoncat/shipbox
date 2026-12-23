import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import type { AssetKind } from '../../core/src/types';
import {
  BoundaryValidationError,
  decodeAndVerifyScreenshot,
  MAX_ASSET_BYTES,
  MAX_SCREENSHOT_BYTES,
  normalizeAssetExt,
  parseErrorEventIngest,
  parseFeedbackKind,
  parseFeedbackSubmission,
  parseReporterReplyInput,
} from '../../core/src/validation';
import type { InboxStore } from './db';
import {
  applyPublicCors,
  buildAssetDownloadResponse,
  extractClientIp,
  handlePublicPreflight,
  MAX_ASSET_UPLOAD_BYTES,
  MAX_ERROR_BODY_BYTES,
  MAX_FEEDBACK_BODY_BYTES,
  parseBeaconOrJsonWithRaw,
  parseJsonObject,
  readBoundedBody,
  resolveReporterIdentity,
  verifyAppAndOrigin,
  verifyServerErrorRequest,
} from './http-helpers';
import type { SlidingWindowRateLimiter } from './rate-limit';

function detectExtFromFilename(filename: string): string {
  const parts = filename.split('.');
  return parts.length > 1 ? (parts[parts.length - 1] ?? '') : '';
}

export function extFromMime(mime: string): string {
  const clean = mime.split(';')[0]?.trim().toLowerCase() ?? '';
  if (clean === 'image/webp') return 'webp';
  if (clean === 'image/png') return 'png';
  if (clean === 'image/jpeg' || clean === 'image/jpg') return 'jpeg';
  if (clean === 'application/pdf') return 'pdf';
  if (clean === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx';
  if (clean === 'application/vnd.ms-excel') return 'xls';
  if (clean === 'text/csv') return 'csv';
  if (clean === 'text/plain') return 'txt';
  if (clean === 'text/markdown') return 'md';
  if (clean === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (clean === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') return 'pptx';
  return '';
}

export function mountPublicRoutes(
  app: Hono,
  store: InboxStore,
  rateLimiter: SlidingWindowRateLimiter,
): void {
  const preflightPaths = [
    '/v1/feedback',
    '/v1/errors',
    '/v1/assets',
    '/v1/me/feedback',
    '/v1/me/feedback/:id',
    '/v1/me/feedback/:id/messages',
    '/v1/me/assets/:assetId',
  ];
  for (const p of preflightPaths) {
    app.options(p, (c) => handlePublicPreflight(c, store));
  }

  // Two-step asset upload (multipart/form-data OR JSON screenshot dataUrl)
  app.post('/v1/assets', async (c) => {
    const contentType = (c.req.header('content-type') ?? '').toLowerCase();
    let form: FormData | null = null;
    let jsonBody: Record<string, unknown> | null = null;
    let appIdRaw: unknown;
    let bodyIngestKey: unknown;

    if (contentType.includes('multipart/form-data')) {
      const contentLength = Number(c.req.header('content-length') ?? '0');
      if (Number.isFinite(contentLength) && contentLength > MAX_ASSET_UPLOAD_BYTES) {
        throw new BoundaryValidationError('payload_too_large', 'Upload exceeds maximum allowed size', 413);
      }
      const rawContentType = c.req.header('content-type') ?? 'multipart/form-data';
      const boundedBytes = await readBoundedBody(c, MAX_ASSET_UPLOAD_BYTES);
      try {
        form = await new Response(new Uint8Array(boundedBytes), {
          headers: { 'content-type': rawContentType },
        }).formData();
      } catch {
        throw new BoundaryValidationError('invalid_multipart', 'Malformed multipart/form-data payload');
      }
      appIdRaw = form.get('appId') ?? c.req.query('appId');
      bodyIngestKey = form.get('ingestKey');
    } else {
      jsonBody = await parseJsonObject(c, MAX_ASSET_UPLOAD_BYTES);
      appIdRaw = jsonBody.appId ?? c.req.query('appId');
      bodyIngestKey = jsonBody.ingestKey;
    }

    const access = verifyAppAndOrigin(c, store, appIdRaw, bodyIngestKey);
    if (access.error || !access.app) return access.error!;

    const clientIp = extractClientIp(c);
    const limitDecision = rateLimiter.consume(`asset:${access.app.appId}:${clientIp}`);
    if (!limitDecision.allowed) {
      c.header('Retry-After', String(limitDecision.retryAfterSeconds));
      return c.json(
        {
          ok: false,
          code: 'rate_limited',
          error: 'Rate limit exceeded for asset uploads',
          retryAfterSeconds: limitDecision.retryAfterSeconds,
        },
        429,
      );
    }

    let kind: AssetKind;
    let extRaw = '';
    let originalName = 'file';
    let bytes: Uint8Array;

    if (form) {
      const rawKind = String(form.get('kind') ?? 'attachment').trim().toLowerCase();
      kind = rawKind === 'screenshot' ? 'screenshot' : 'attachment';
      const file = form.get('file');
      if (!(file instanceof File)) {
        throw new BoundaryValidationError('missing_file', 'Multipart field "file" is required');
      }
      const maxSize = kind === 'screenshot' ? MAX_SCREENSHOT_BYTES : MAX_ASSET_BYTES;
      if (file.size > maxSize) {
        throw new BoundaryValidationError(
          kind === 'screenshot' ? 'screenshot_size_invalid' : 'asset_size_invalid',
          `File exceeds ${maxSize} bytes`,
          413,
        );
      }
      originalName = file.name || `upload.${extFromMime(file.type) || 'bin'}`;
      extRaw = detectExtFromFilename(originalName) || extFromMime(file.type);
      bytes = new Uint8Array(await file.arrayBuffer());
    } else {
      const body = jsonBody!;
      kind = body.kind === 'attachment' ? 'attachment' : 'screenshot';
      if (typeof body.dataUrl !== 'string' || !body.dataUrl.trim()) {
        throw new BoundaryValidationError('missing_data_url', 'dataUrl is required for JSON asset upload');
      }
      const decoded = decodeAndVerifyScreenshot(body.dataUrl, kind);
      extRaw = decoded.ext;
      originalName = typeof body.filename === 'string' && body.filename.trim()
        ? body.filename.trim()
        : `screenshot.${decoded.ext}`;
      bytes = decoded.bytes;
    }

    const ext = normalizeAssetExt(extRaw);
    if (!ext) {
      throw new BoundaryValidationError('unsupported_file_type', `Unsupported file extension '${extRaw}'`);
    }

    const reporter = resolveReporterIdentity(c, access.app, { issueTokenIfMissing: true });
    const asset = store.createAsset({
      appId: access.app.appId,
      reporterKey: reporter.reporterKey,
      kind,
      ext,
      originalName,
      bytes,
    });

    return c.json(
      {
        ok: true,
        asset,
        ...(reporter.issuedToken ? { reporterToken: reporter.issuedToken } : {}),
      },
      201,
    );
  });

  // Submit v0.1 single feedback OR v0.2 multi-evidence feedback batch
  app.post('/v1/feedback', async (c) => {
    const body = await parseJsonObject(c, MAX_FEEDBACK_BODY_BYTES);
    const access = verifyAppAndOrigin(c, store, body.appId, body.ingestKey);
    if (access.error || !access.app) return access.error!;

    const clientIp = extractClientIp(c);
    const limitDecision = rateLimiter.consume(`${access.app.appId}:${clientIp}`);
    if (!limitDecision.allowed) {
      c.header('Retry-After', String(limitDecision.retryAfterSeconds));
      return c.json(
        {
          ok: false,
          code: 'rate_limited',
          error: 'Rate limit exceeded for feedback submissions',
          retryAfterSeconds: limitDecision.retryAfterSeconds,
        },
        429,
      );
    }

    const reporter = resolveReporterIdentity(c, access.app, { issueTokenIfMissing: true });
    const submission = parseFeedbackSubmission(body);
    const screenshot = submission.screenshotDataUrl
      ? decodeAndVerifyScreenshot(submission.screenshotDataUrl)
      : undefined;

    const { record, reporterView, deduplicated } = store.createFeedbackWithView({
      submission,
      screenshot,
      reporterKey: reporter.reporterKey,
      reporterName: reporter.reporterName,
      ...(reporter.memberOf ? { reporterMemberOf: reporter.memberOf } : {}),
    });

    return c.json(
      {
        ok: true,
        id: record.id,
        createdAt: record.createdAt,
        deduplicated,
        thread: reporterView,
        ...(reporter.issuedToken ? { reporterToken: reporter.issuedToken } : {}),
      },
      deduplicated ? 200 : 201,
    );
  });

  // Ingest frontend/browser error telemetry (supports fetch JSON, sendBeacon text/plain, and server-signed sbs1)
  app.post('/v1/errors', async (c) => {
    const { body, rawBytes } = await parseBeaconOrJsonWithRaw(c, MAX_ERROR_BODY_BYTES);
    const hasServerAuth = Boolean(c.req.header('x-shipbox-server-auth')?.trim());
    const access = hasServerAuth
      ? verifyServerErrorRequest(c, store, body.appId, rawBytes)
      : verifyAppAndOrigin(c, store, body.appId, body.ingestKey);
    if (access.error || !access.app) return access.error!;

    if (hasServerAuth && body.source !== 'backend') {
      throw new BoundaryValidationError(
        'invalid_server_error_source',
        'X-Shipbox-Server-Auth may only be used with source="backend"',
        400,
      );
    }

    const clientIp = extractClientIp(c);
    const limitDecision = hasServerAuth
      ? rateLimiter.consume(`err_srv:${access.app.appId}`, 150)
      : rateLimiter.consume(`err:${access.app.appId}:${clientIp}`);
    if (!limitDecision.allowed) {
      c.header('Retry-After', String(limitDecision.retryAfterSeconds));
      return c.json(
        {
          ok: false,
          code: 'rate_limited',
          error: 'Rate limit exceeded for error telemetry',
          retryAfterSeconds: limitDecision.retryAfterSeconds,
        },
        429,
      );
    }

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

  // Reporter "My Feedback" list
  app.get('/v1/me/feedback', (c) => {
    const access = verifyAppAndOrigin(c, store, c.req.query('appId'));
    if (access.error || !access.app) return access.error!;

    const reporter = resolveReporterIdentity(c, access.app, { issueTokenIfMissing: false });
    if (!reporter.reporterKey) {
      return c.json({ ok: true, items: [], unreadCount: 0, viewScope: 'self' });
    }

    const rawLimit = c.req.query('limit')?.trim();
    const limit = rawLimit ? Math.min(100, Math.max(1, Number(rawLimit) || 50)) : 50;
    const rawScope = c.req.query('scope')?.trim();
    const scope = rawScope === 'team' ? 'team' : 'self';
    const rawKind = c.req.query('kind')?.trim();
    const kind = rawKind && rawKind !== 'all' ? parseFeedbackKind(rawKind) : undefined;
    const { items, unreadCount, viewScope } = store.listReporterThreads(access.app.appId, reporter.reporterKey, limit, {
      scope,
      viewScope: reporter.viewScope,
      allowedShops: reporter.allowedShops,
      ...(kind ? { kind } : {}),
    });
    return c.json({ ok: true, items, unreadCount, viewScope });
  });

  // Reporter thread detail (marks unread_by_reporter = 0)
  app.get('/v1/me/feedback/:id', (c) => {
    const access = verifyAppAndOrigin(c, store, c.req.query('appId'));
    if (access.error || !access.app) return access.error!;

    const reporter = resolveReporterIdentity(c, access.app, { issueTokenIfMissing: false });
    if (!reporter.reporterKey) {
      return c.json({ ok: false, code: 'reporter_identity_required', error: 'Reporter identity required' }, 401);
    }

    const thread = store.getReporterThread(access.app.appId, reporter.reporterKey, c.req.param('id'), {
      peek: c.req.query('peek') === '1', viewScope: reporter.viewScope,
      allowedShops: reporter.allowedShops,
    });
    if (!thread) {
      return c.json({ ok: false, code: 'not_found', error: 'Feedback thread not found' }, 404);
    }
    return c.json({ ok: true, thread });
  });

  app.post('/v1/me/feedback/:id/create-click', c => {
    const access = verifyAppAndOrigin(c, store, c.req.query('appId'));
    if (access.error || !access.app) return access.error!;
    const reporter = resolveReporterIdentity(c, access.app, { issueTokenIfMissing: false });
    if (reporter.tier !== 'assertion' || !reporter.reporterKey) return c.json({ok:false},403);
    store.recordCreateClick(access.app.appId, c.req.param('id'), reporter.reporterKey);
    return c.json({ok:true});
  });

  // Delivery callbacks are signed by the host backend, never by a browser assertion alone.
  app.post('/v1/me/feedback/:id/delivery', async c => {
    const body = await parseJsonObject(c, MAX_FEEDBACK_BODY_BYTES);
    const access = verifyAppAndOrigin(c, store, body.appId, body.ingestKey);
    if (access.error || !access.app) return access.error!;
    const reporter = resolveReporterIdentity(c, access.app, { issueTokenIfMissing: false });
    const id = c.req.param('id');
    const sig = Buffer.from(c.req.header('x-shipbox-delivery') || '', 'hex');
    const expected = createHmac('sha256', access.app.reporterSecret)
      .update(JSON.stringify([id, reporter.reporterKey, body])).digest();
    if (!access.app.reporterSecret || reporter.tier !== 'assertion' || !reporter.reporterKey ||
        sig.length !== expected.length || !timingSafeEqual(sig, expected)) return c.json({ ok: false }, 403);
    const result = store.deliveryAction(access.app.appId, reporter.reporterKey, id, body);
    return result ? c.json({ ok: true, result }) : c.json({ ok: false }, 409);
  });

  // Reporter follow-up reply (supports text + staged screenshots/files)
  app.post('/v1/me/feedback/:id/messages', async (c) => {
    const body = await parseJsonObject(c, MAX_FEEDBACK_BODY_BYTES);
    const access = verifyAppAndOrigin(c, store, body.appId ?? c.req.query('appId'), body.ingestKey);
    if (access.error || !access.app) return access.error!;

    const reporter = resolveReporterIdentity(c, access.app, { issueTokenIfMissing: false });
    if (!reporter.reporterKey) {
      return c.json({ ok: false, code: 'reporter_identity_required', error: 'Reporter identity required' }, 401);
    }

    const clientIp = extractClientIp(c);
    const limitDecision = rateLimiter.consume(`reply:${access.app.appId}:${clientIp}`);
    if (!limitDecision.allowed) {
      c.header('Retry-After', String(limitDecision.retryAfterSeconds));
      return c.json(
        {
          ok: false,
          code: 'rate_limited',
          error: 'Rate limit exceeded for follow-up replies',
          retryAfterSeconds: limitDecision.retryAfterSeconds,
        },
        429,
      );
    }

    const reply = parseReporterReplyInput(body);
    const thread = store.addReporterReply({
      appId: access.app.appId,
      reporterKey: reporter.reporterKey,
      reporterName: reporter.reporterName,
      viewScope: reporter.viewScope,
      allowedShops: reporter.allowedShops,
      threadId: c.req.param('id'),
      reply,
    });
    if (!thread) {
      return c.json({ ok: false, code: 'not_found', error: 'Feedback thread not found' }, 404);
    }
    return c.json({ ok: true, thread }, 201);
  });

  // Reporter-scoped asset download (screenshots & attachments belonging to this reporter)
  app.get('/v1/me/assets/:assetId', (c) => {
    const access = verifyAppAndOrigin(c, store, c.req.query('appId'));
    if (access.error || !access.app) return access.error!;

    const reporter = resolveReporterIdentity(c, access.app, { issueTokenIfMissing: false });
    if (!reporter.reporterKey) {
      return c.json({ ok: false, code: 'reporter_identity_required', error: 'Reporter identity required' }, 401);
    }

    const asset = store.getAssetBinary(c.req.param('assetId'));
    const canReadAsset = Boolean(
      asset
      && asset.appId === access.app.appId
      && (
        asset.reporterKey === reporter.reporterKey
        || (
          asset.linkedThreadId
          && store.canReporterAccessThread(access.app.appId, asset.linkedThreadId, {
            reporterKey: reporter.reporterKey,
            viewScope: reporter.viewScope,
            allowedShops: reporter.allowedShops,
          })
        )
      ),
    );
    if (!asset || !canReadAsset) {
      return c.json({ ok: false, code: 'asset_not_found', error: 'Asset not found' }, 404);
    }

    const res = buildAssetDownloadResponse(asset);
    const origin = c.req.header('origin')?.trim();
    if (origin) {
      applyPublicCors(c, origin);
      res.headers.set('Access-Control-Allow-Origin', origin);
      res.headers.set('Access-Control-Expose-Headers', 'X-Request-Id');
    }
    return res;
  });
}
