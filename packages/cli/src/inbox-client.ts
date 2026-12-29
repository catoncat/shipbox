import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  type AllowedAssetExt,
  BoundaryValidationError,
  type ErrorGroupDetail,
  type ErrorGroupStatus,
  type ErrorGroupSummary,
  type ErrorSource,
  type FeedbackDetailRecord,
  type FeedbackKind,
  type FeedbackStatus,
  type FeedbackSummaryItem,
  type RequirementsDigestResponse,
  isImageAssetExt,
  normalizeAssetExt,
  verifyAssetBytes,
  verifyScreenshotBytes,
} from '@shipbox/core';
import type { AppRecord, ScreenshotExt, UpdateFeedbackPatch, UpsertAppInput } from '@shipbox/server';
import { resolveShotCacheDir } from './shared';

const SAFE_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const SAFE_ERROR_KEY_RE = /^[a-zA-Z0-9._:-]{1,120}$/;
const SAFE_FINGERPRINT_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const ALLOWED_EXTS = new Set<string>(['webp', 'png', 'jpeg']);
export const DEFAULT_MAX_ASSET_DOWNLOADS = 20;
export const MAX_ASSET_DOWNLOADS_LIMIT = 50;

export interface MediaDownloadFailure {
  readonly kind: 'screenshot' | 'asset';
  readonly id: string;
  readonly error: string;
  readonly status?: number;
  readonly code?: string;
}

export interface DownloadFeedbackMediaOptions {
  readonly includeScreenshot?: boolean;
  readonly includeEvidences?: boolean;
  readonly maxAssetDownloads?: number;
  readonly cacheDir?: string;
}

export interface DownloadFeedbackMediaResult {
  readonly screenshotLocalPath: string | null;
  readonly assetLocalPaths: Record<string, string>;
  readonly downloadErrors: MediaDownloadFailure[];
  readonly screenshotWarning: string | null;
  readonly skippedAssetIds: string[];
}

export class InboxClientError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'InboxClientError';
    this.status = status;
    this.code = code;
  }
}

export interface InboxClientOptions {
  readonly baseUrl: string;
  readonly adminToken: string;
  readonly fetchImpl?: typeof fetch;
}

export interface ListFeedbackQuery {
  readonly appId?: string;
  readonly status?: FeedbackStatus;
  readonly kind?: FeedbackKind | 'all';
  readonly source?: string;
  readonly q?: string;
  readonly limit?: number;
  readonly timeoutMs?: number;
}

export interface CountFeedbackQuery {
  readonly appId?: string;
  readonly status?: FeedbackStatus;
  readonly kind?: FeedbackKind | 'all';
  readonly source?: string;
  readonly q?: string;
  readonly timeoutMs?: number;
}

export interface RequirementsDigestQuery {
  readonly appId?: string;
  readonly limit?: number;
  readonly historyLimit?: number;
}

export interface AdminReplyInput {
  readonly idempotencyKey?: string;
  readonly expectedMessageId?: string;
  readonly body: string;
  readonly role?: 'agent' | 'system';
  readonly author?: string;
  readonly status?: FeedbackStatus;
  /** Let a closed report take this status. */
  readonly reopen?: boolean;
  readonly progressNote?: string | null;
  readonly quickReplies?: readonly string[];
  readonly resolvedCommit?: string | null;
  readonly releaseNoteId?: string | null;
}

interface ReplyResult {
  readonly feedback: FeedbackDetailRecord;
  readonly messageId?: string;
  readonly replayed: boolean;
}

export interface ListErrorsQuery {
  readonly appId?: string;
  readonly status?: ErrorGroupStatus;
  readonly source?: ErrorSource;
  readonly since?: string;
  readonly limit?: number;
}

export interface UpdateErrorPatch {
  readonly status?: ErrorGroupStatus;
  readonly resolvedInRelease?: string | null;
  readonly workOrderId?: string | null;
}

export interface InboxClient {
  /** Throws unless the inbox accepts it. */
  request(endpoint: string, init?: RequestInit): Promise<Response>;
  listFeedback(query?: ListFeedbackQuery): Promise<FeedbackSummaryItem[]>;
  countFeedback(query?: CountFeedbackQuery): Promise<number>;
  getFeedback(id: string): Promise<FeedbackDetailRecord>;
  downloadScreenshot(id: string, ext: ScreenshotExt, cacheDir?: string): Promise<string>;
  downloadAsset(assetId: string, ext: AllowedAssetExt, cacheDir?: string): Promise<string>;
  updateFeedback(id: string, patch: UpdateFeedbackPatch): Promise<FeedbackDetailRecord>;
  replyFeedback(id: string, input: AdminReplyInput): Promise<ReplyResult>;
  getRequirementsDigest(opts?: RequirementsDigestQuery): Promise<RequirementsDigestResponse>;
  registerApp(input: UpsertAppInput): Promise<AppRecord>;
  listErrors(filter?: ListErrorsQuery): Promise<ErrorGroupSummary[]>;
  getError(key: string, appId?: string): Promise<ErrorGroupDetail>;
  updateError(fingerprint: string, patch: UpdateErrorPatch): Promise<ErrorGroupDetail>;
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InboxClientError(`Invalid inbox URL: ${raw}`, 0, 'invalid_url');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InboxClientError(`Inbox URL must use http or https: ${raw}`, 0, 'invalid_url');
  }
  return trimmed;
}

function assertSafeFeedbackId(id: string): string {
  const trimmed = id.trim();
  if (!SAFE_ID_RE.test(trimmed)) {
    throw new InboxClientError(`Invalid feedback id: ${id}`, 400, 'invalid_feedback_id');
  }
  return trimmed;
}

function assertSafeErrorKey(key: string): string {
  const trimmed = key.trim();
  if (!SAFE_ERROR_KEY_RE.test(trimmed) || trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
    throw new InboxClientError(`Invalid error key: ${key}`, 400, 'invalid_error_key');
  }
  return trimmed;
}

function assertSafeErrorFingerprint(fingerprint: string): string {
  const trimmed = fingerprint.trim();
  if (!SAFE_FINGERPRINT_RE.test(trimmed)) {
    throw new InboxClientError(`Invalid error fingerprint: ${fingerprint}`, 400, 'invalid_error_fingerprint');
  }
  return trimmed;
}

function assertSafeExt(ext: string): ScreenshotExt {
  if (!ALLOWED_EXTS.has(ext)) {
    throw new InboxClientError(`Unsupported screenshot extension: ${ext}`, 400, 'invalid_screenshot_ext');
  }
  return ext as ScreenshotExt;
}

async function parseErrorResponse(res: Response): Promise<InboxClientError> {
  let code: string | undefined;
  let msg = `Inbox API request failed with HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { code?: unknown; error?: unknown };
    if (typeof body.code === 'string' && body.code) code = body.code;
    if (typeof body.error === 'string' && body.error) msg = body.error;
  } catch {
  }
  return new InboxClientError(msg, res.status, code);
}

export function createInboxClient(options: InboxClientOptions): InboxClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const adminToken = options.adminToken.trim();
  if (!adminToken) {
    throw new InboxClientError('Inbox admin token is required', 401, 'missing_admin_token');
  }
  const fetchFn = options.fetchImpl ?? fetch;

  async function request(
    endpoint: string,
    init: RequestInit = {},
    timeoutMs?: number,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${adminToken}`);
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const signal = timeoutMs !== undefined ? AbortSignal.timeout(timeoutMs) : init.signal;
    const res = await fetchFn(`${baseUrl}${endpoint}`, { ...init, headers, signal });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    return res;
  }

  async function requestJson<T>(endpoint: string, init: RequestInit = {}, timeoutMs?: number): Promise<T> {
    const res = await request(endpoint, init, timeoutMs);
    return (await res.json()) as T;
  }

  return {
    request,

    async listFeedback(query: ListFeedbackQuery = {}): Promise<FeedbackSummaryItem[]> {
      const params = new URLSearchParams();
      if (query.appId) params.set('appId', query.appId);
      if (query.status) params.set('status', query.status);
      if (query.kind && query.kind !== 'all') params.set('kind', query.kind);
      if (query.source) params.set('source', query.source);
      const q = query.q?.trim();
      if (q) params.set('q', q);
      if (query.limit !== undefined) params.set('limit', String(query.limit));
      const qs = params.toString();
      const data = await requestJson<{ items: FeedbackSummaryItem[] }>(
        `/v1/admin/feedback${qs ? `?${qs}` : ''}`,
        {},
        query.timeoutMs,
      );
      return data.items;
    },

    async countFeedback(query: CountFeedbackQuery = {}): Promise<number> {
      const params = new URLSearchParams();
      if (query.appId) params.set('appId', query.appId);
      if (query.status) params.set('status', query.status);
      if (query.kind && query.kind !== 'all') params.set('kind', query.kind);
      if (query.source) params.set('source', query.source);
      const q = query.q?.trim();
      if (q) params.set('q', q);
      const qs = params.toString();
      const data = await requestJson<{ count: number }>(
        `/v1/admin/feedback/count${qs ? `?${qs}` : ''}`,
        {},
        query.timeoutMs,
      );
      return data.count;
    },

    async getFeedback(id: string): Promise<FeedbackDetailRecord> {
      const safeId = assertSafeFeedbackId(id);
      const data = await requestJson<{ feedback: FeedbackDetailRecord }>(
        `/v1/admin/feedback/${encodeURIComponent(safeId)}`,
      );
      return data.feedback;
    },

    async downloadScreenshot(id: string, ext: ScreenshotExt, cacheDir?: string): Promise<string> {
      const safeId = assertSafeFeedbackId(id);
      const safeExt = assertSafeExt(ext);
      const targetDir = resolveShotCacheDir(cacheDir);
      const targetPath = path.resolve(targetDir, `${safeId}.${safeExt}`);
      if (!targetPath.startsWith(`${targetDir}${path.sep}`)) {
        throw new InboxClientError('Screenshot cache path escapes target directory', 400, 'invalid_path');
      }

      const res = await request(`/v1/admin/feedback/${encodeURIComponent(safeId)}/screenshot`);
      const contentType = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      if (contentType && !contentType.startsWith('image/')) {
        throw new InboxClientError(
          `Unexpected screenshot Content-Type '${contentType}' (expected image/${safeExt})`,
          502,
          'invalid_screenshot_content_type',
        );
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      try {
        verifyScreenshotBytes(bytes, safeExt);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Invalid screenshot image payload';
        const code = err instanceof BoundaryValidationError ? err.code : 'invalid_screenshot_magic';
        throw new InboxClientError(message, 502, code);
      }

      mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      const tmpPath = `${targetPath}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        writeFileSync(tmpPath, bytes, { mode: 0o600 });
        chmodSync(tmpPath, 0o600);
        renameSync(tmpPath, targetPath);
        chmodSync(targetPath, 0o600);
      } catch (err) {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
        throw err;
      }
      return targetPath;
    },

    async downloadAsset(assetId: string, ext: AllowedAssetExt, cacheDir?: string): Promise<string> {
      const safeId = assertSafeFeedbackId(assetId);
      const safeExt = normalizeAssetExt(ext);
      if (!safeExt) {
        throw new InboxClientError(`Unsupported asset extension: ${ext}`, 400, 'invalid_asset_ext');
      }
      const targetDir = resolveShotCacheDir(cacheDir);
      const targetPath = path.resolve(targetDir, `${safeId}.${safeExt}`);
      if (!targetPath.startsWith(`${targetDir}${path.sep}`)) {
        throw new InboxClientError('Asset cache path escapes target directory', 400, 'invalid_path');
      }

      const res = await request(`/v1/admin/assets/${encodeURIComponent(safeId)}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (isImageAssetExt(safeExt)) {
        try {
          verifyAssetBytes(bytes, safeExt, 'attachment');
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Invalid asset image payload';
          const code = err instanceof BoundaryValidationError ? err.code : 'invalid_asset_magic';
          throw new InboxClientError(message, 502, code);
        }
      }

      mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      const tmpPath = `${targetPath}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        writeFileSync(tmpPath, bytes, { mode: 0o600 });
        chmodSync(tmpPath, 0o600);
        renameSync(tmpPath, targetPath);
        chmodSync(targetPath, 0o600);
      } catch (err) {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
        throw err;
      }
      return targetPath;
    },

    async updateFeedback(id: string, patch: UpdateFeedbackPatch): Promise<FeedbackDetailRecord> {
      const safeId = assertSafeFeedbackId(id);
      const data = await requestJson<{ feedback: FeedbackDetailRecord }>(
        `/v1/admin/feedback/${encodeURIComponent(safeId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(patch),
        },
      );
      return data.feedback;
    },

    async replyFeedback(id: string, { idempotencyKey, ...input }: AdminReplyInput): Promise<ReplyResult> {
      const safeId = assertSafeFeedbackId(id);
      const { feedback, messageId, replayed } = await requestJson<ReplyResult>(
        '/v1/admin/feedback/' + encodeURIComponent(safeId) + '/messages', {
          method: 'POST', headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
          body: JSON.stringify(input),
        },
      );
      return { feedback, messageId, replayed };
    },

    async getRequirementsDigest(opts: RequirementsDigestQuery = {}): Promise<RequirementsDigestResponse> {
      const params = new URLSearchParams();
      if (opts.appId) params.set('appId', opts.appId);
      if (opts.limit !== undefined) params.set('limit', String(opts.limit));
      if (opts.historyLimit !== undefined) params.set('historyLimit', String(opts.historyLimit));
      const qs = params.toString();
      const data = await requestJson<RequirementsDigestResponse & { ok?: boolean }>(
        `/v1/admin/requirements/digest${qs ? `?${qs}` : ''}`,
      );
      return {
        appId: data.appId ?? null,
        generatedAt: data.generatedAt,
        requirements: data.requirements,
        inFlight: data.inFlight,
        demandTopics: data.demandTopics,
        appTopics: data.appTopics,
        recentHistory: data.recentHistory,
      };
    },

    async registerApp(input: UpsertAppInput): Promise<AppRecord> {
      const data = await requestJson<{ app: AppRecord }>('/v1/admin/apps', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      return data.app;
    },

    async listErrors(filter: ListErrorsQuery = {}): Promise<ErrorGroupSummary[]> {
      const params = new URLSearchParams();
      if (filter.appId) params.set('appId', filter.appId);
      if (filter.status) params.set('status', filter.status);
      if (filter.source) params.set('source', filter.source);
      if (filter.since) params.set('since', filter.since);
      if (filter.limit !== undefined) params.set('limit', String(filter.limit));
      const qs = params.toString();
      const data = await requestJson<{ items: ErrorGroupSummary[] }>(`/v1/admin/errors${qs ? `?${qs}` : ''}`);
      return data.items;
    },

    async getError(key: string, appId?: string): Promise<ErrorGroupDetail> {
      const safeKey = assertSafeErrorKey(key);
      const qs = appId?.trim() ? `?appId=${encodeURIComponent(appId.trim())}` : '';
      const data = await requestJson<{ group: ErrorGroupDetail }>(
        `/v1/admin/errors/${encodeURIComponent(safeKey)}${qs}`,
      );
      return data.group;
    },

    async updateError(fingerprint: string, patch: UpdateErrorPatch): Promise<ErrorGroupDetail> {
      const safeFp = assertSafeErrorFingerprint(fingerprint);
      const data = await requestJson<{ group: ErrorGroupDetail }>(
        `/v1/admin/errors/${encodeURIComponent(safeFp)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(patch),
        },
      );
      return data.group;
    },
  };
}

function toDownloadFailure(kind: 'screenshot' | 'asset', id: string, err: unknown): MediaDownloadFailure {
  const error = err instanceof Error ? err.message : String(err);
  if (err instanceof InboxClientError) {
    return {
      kind,
      id,
      error,
      ...(err.status > 0 ? { status: err.status } : {}),
      ...(err.code ? { code: err.code } : {}),
    };
  }
  return { kind, id, error };
}

export async function downloadFeedbackMedia(
  client: InboxClient,
  feedback: FeedbackDetailRecord,
  options: DownloadFeedbackMediaOptions = {},
): Promise<DownloadFeedbackMediaResult> {
  const includeScreenshot = options.includeScreenshot ?? true;
  const includeEvidences = options.includeEvidences ?? true;
  const maxAssets = Math.min(
    MAX_ASSET_DOWNLOADS_LIMIT,
    Math.max(0, Math.trunc(options.maxAssetDownloads ?? DEFAULT_MAX_ASSET_DOWNLOADS)),
  );

  let screenshotLocalPath: string | null = null;
  const assetLocalPaths: Record<string, string> = {};
  const downloadErrors: MediaDownloadFailure[] = [];
  const skippedAssetIds: string[] = [];
  const warningNotes: string[] = [];

  if (includeScreenshot && feedback.screenshotExt) {
    try {
      screenshotLocalPath = await client.downloadScreenshot(feedback.id, feedback.screenshotExt, options.cacheDir);
    } catch (err) {
      const failure = toDownloadFailure('screenshot', feedback.id, err);
      downloadErrors.push(failure);
      warningNotes.push(
        `screenshot ${feedback.id} unavailable (${failure.status ?? failure.code ?? 'error'}): ${failure.error}`,
      );
    }
  } else if (includeScreenshot && feedback.hasScreenshot && !feedback.primaryAssetId) {
    warningNotes.push(`screenshot metadata for ${feedback.id} has no downloadable extension`);
  }

  if (includeEvidences) {
    const seenAssets = new Set<string>();
    let attemptedCount = 0;
    for (const msg of feedback.messages ?? []) {
      for (const ev of msg.evidences) {
        const asset = ev.asset;
        if (!asset || seenAssets.has(asset.id)) continue;
        seenAssets.add(asset.id);
        if (attemptedCount >= maxAssets) {
          skippedAssetIds.push(asset.id);
          continue;
        }
        attemptedCount += 1;
        try {
          assetLocalPaths[asset.id] = await client.downloadAsset(asset.id, asset.ext, options.cacheDir);
        } catch (err) {
          const failure = toDownloadFailure('asset', asset.id, err);
          downloadErrors.push(failure);
          if (asset.kind === 'screenshot' || asset.id === feedback.primaryAssetId) {
            warningNotes.push(
              `screenshot asset ${asset.id} unavailable (${failure.status ?? failure.code ?? 'error'}): ${failure.error}`,
            );
          }
        }
      }
    }
  }

  return {
    screenshotLocalPath,
    assetLocalPaths,
    downloadErrors,
    screenshotWarning: warningNotes.length > 0 ? warningNotes.join('; ') : null,
    skippedAssetIds,
  };
}
