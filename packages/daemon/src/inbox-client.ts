import type { ErrorGroupDetail, ErrorGroupSummary, FeedbackKind, FeedbackStatus, RequirementPriority, RequirementsDigestResponse } from '@shipbox/core';
import type { ErrorInbox } from './error-families';
import type { FeedbackDetail } from './triage-prompt';

export const DAEMON_REPLY_AUTHOR = 'shipboxd';
/** 负责人从看板回复提交人时写进 thread 的作者名。 */
export const OWNER_REPLY_AUTHOR = '负责人';
/** The inbox app that collects feedback about the console itself. Only its owner can open the console. */
export const CONSOLE_APP_ID = 'shipbox-console';

export class FeedbackChangedError extends Error {}
/** The inbox answered, but did not accept the submission. */
export class InboxRejectedError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export interface InboxCreateInput {
  readonly appId: string; readonly kind: FeedbackKind; readonly message: string; readonly clientMessageId?: string;
  readonly assetIds?: readonly string[];
}

export interface InboxReplyInput {
  readonly onReceipt?: (id: string, replayed: boolean) => void;
  readonly progressNote?: string | null;
  readonly expectedMessageId?: string;
  readonly idempotencyKey?: string;
  readonly resolutionNote?: string | null;
  readonly resolvedCommit?: string | null;
  readonly releaseNoteId?: string | null;
  readonly reopen?: boolean;
  readonly confirmResolution?: boolean;
  readonly plan?: import('@shipbox/core').AppPlan;
  readonly assetIds?: readonly string[];
  readonly body: string; readonly role?: 'agent' | 'system'; readonly author?: string;
  readonly status?: FeedbackStatus; readonly quickReplies?: readonly string[];
}
export type InboxStatusUpdateInput = {
  readonly expectedMessageId?: string;
  readonly reopen?: boolean;
  readonly followUp?: import('@shipbox/core').AppPlan;
  readonly status?: FeedbackStatus;
  readonly resolutionNote?: string | null;
  readonly resolvedCommit?: string | null;
  readonly releaseNoteId?: string | null;
  readonly progressNote?: string | null;
  readonly kind?: FeedbackKind;
  readonly topic?: string | null;
  readonly priority?: RequirementPriority | null;
  readonly aiSummary?: string | null;
  readonly relatedIds?: readonly string[] | null;
  readonly digestUpdatedAt?: string | null;
};
export interface InboxApp {
  readonly appId: string; readonly name: string; readonly ingestKey: string; readonly reporterSecret: string;
  readonly allowedOrigins: readonly string[]; readonly requireAssertion: boolean;
}
export interface InboxAppUpsertInput {
  readonly appId: string; readonly name: string; readonly allowedOrigins: readonly string[];
  readonly requireAssertion?: boolean;
}
export interface InboxAdminClient {
  /** Sends a request to the admin API and returns the answer as it is. */
  request?(endpoint: string, init?: RequestInit): Promise<Response>;
  readonly errors?: ErrorInbox;
  listApps?(): Promise<InboxApp[]>;
  upsertApp?(input: InboxAppUpsertInput): Promise<InboxApp>;
  createFeedback?(input: InboxCreateInput): Promise<string>;
  uploadAsset?(input: { readonly appId: string; readonly name: string; readonly bytes: Uint8Array<ArrayBuffer> }): Promise<string>;
  reviewObservation?(id: string, decision: 'confirm' | 'dismiss'): Promise<boolean>;
  getBoundFeedback?(id: string): Promise<{feedback: FeedbackDetail; subject: string | null}>;
  getFeedback(id: string): Promise<FeedbackDetail | null>;
  downloadAssetBytes(assetId: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; mime: string } | null>;
  downloadScreenshotBytes(threadId: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
  replyFeedback(id: string, input: InboxReplyInput): Promise<boolean>;
  updateFeedbackStatus(id: string, input: InboxStatusUpdateInput): Promise<boolean>;
  getRequirementsDigest?(opts?: {
    readonly appId?: string; readonly limit?: number; readonly historyLimit?: number;
  }): Promise<RequirementsDigestResponse | null>;
}
const filesOf = (assetIds: readonly string[] = []) => assetIds.map(assetId => ({ kind: 'file', assetId }));

export function createInboxAdminClient(baseUrl: string, adminToken: string, fetchImpl: typeof fetch = fetch): InboxAdminClient {
  const [root, token] = [baseUrl.trim().replace(/\/+$/, ''), adminToken.trim()];
  const authed = (endpoint: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (init.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    return fetchImpl(`${root}${endpoint}`, { ...init, headers });
  };
  const fetchBytes = async (endpoint: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; mime: string } | null> => {
    const res = await authed(endpoint, { signal });
    if (!res.ok) return null;
    return { bytes: new Uint8Array(await res.arrayBuffer()), mime: (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() || 'image/png' };
  };
  const url = (id: string) => `/v1/admin/feedback/${encodeURIComponent(id)}`;
  const write = async (path: string, method: 'PATCH' | 'POST', data: object, key?: string, onReceipt?: InboxReplyInput['onReceipt']) => {
    const res = await authed(path, {
      method, body: JSON.stringify(data), headers: key ? { 'Idempotency-Key': key } : undefined,
    });
    if (res.status === 412) throw new FeedbackChangedError('反馈已有更新，跳过过期回复');
    if (res.ok && onReceipt) {
      const result = await res.json() as { messageId?: string; replayed?: boolean };
      if (!result.messageId) throw new Error('Inbox did not acknowledge this message');
      onReceipt(result.messageId, result.replayed === true);
    }
    return res.ok;
  };
  const created = async (path: string, init: RequestInit): Promise<string> => {
    const res = await authed(path, { ...init, method: 'POST' });
    const data = await res.json().catch(() => null) as { feedback?: { id: string }; asset?: { id: string }; code?: string; error?: string } | null;
    const id = (data?.feedback ?? data?.asset)?.id;
    if (!res.ok || !id) throw new InboxRejectedError(data?.code ?? 'cloud_create_failed', data?.error ?? `Inbox returned HTTP ${res.status}`);
    return id;
  };
  const errorUrl = (fingerprint: string) => `/v1/admin/errors/${encodeURIComponent(fingerprint)}`;
  return {
    request: authed,
    listApps: async () => {
      const res = await authed('/v1/admin/apps');
      const data = await res.json().catch(() => null) as { apps?: InboxApp[]; code?: string; error?: string } | null;
      if (!res.ok || !Array.isArray(data?.apps)) {
        throw new InboxRejectedError(data?.code ?? 'cloud_apps_failed', data?.error ?? `Inbox returned HTTP ${res.status}`);
      }
      return data.apps;
    },
    upsertApp: async input => {
      const res = await authed('/v1/admin/apps', { method: 'POST', body: JSON.stringify(input) });
      const data = await res.json().catch(() => null) as { app?: InboxApp; code?: string; error?: string } | null;
      if (!res.ok || !data?.app) {
        throw new InboxRejectedError(data?.code ?? 'cloud_app_failed', data?.error ?? `Inbox returned HTTP ${res.status}`);
      }
      return data.app;
    },
    errors: {
      listErrors: async ({ appId, source, limit, sinceIso }) => {
        const params = new URLSearchParams({ appId, source, status: 'open', limit: String(limit) });
        if (sinceIso) params.set('since', sinceIso);
        const res = await authed('/v1/admin/errors?' + params);
        if (!res.ok) throw new Error('List errors failed with HTTP ' + res.status);
        return (await res.json() as { items: ErrorGroupSummary[] }).items;
      },
      getError: async fingerprint => {
        const res = await authed(errorUrl(fingerprint));
        if (res.status === 404) return null;
        if (!res.ok) throw new Error('Read error failed with HTTP ' + res.status);
        return (await res.json() as { group: ErrorGroupDetail }).group;
      },
      resolveError: async (fingerprint, resolvedInRelease) => {
        const patch = { status: 'resolved', ...(resolvedInRelease ? { resolvedInRelease } : {}) };
        if (!await write(errorUrl(fingerprint), 'PATCH', patch)) throw new Error('Could not resolve error ' + fingerprint);
      },
    },
    createFeedback: ({ assetIds, ...input }) => created('/v1/admin/feedback', {
      body: JSON.stringify({
        ...input, items: filesOf(assetIds), adminsOnly: true, context: { user: OWNER_REPLY_AUTHOR },
      }),
    }),
    uploadAsset: ({ appId, name, bytes }) => created('/v1/admin/assets?' + new URLSearchParams({ appId, name }), {
      body: bytes, headers: { 'Content-Type': 'application/octet-stream' },
    }),
    reviewObservation: async (id, decision) => {
      const res = await authed(url(id) + '/review', {
        method: 'POST', body: JSON.stringify({ decision }),
      });
      if (res.status === 409) return false;
      if (!res.ok) throw new Error('Feedback review failed with HTTP ' + res.status);
      return true;
    },
    getBoundFeedback: async id => {
      const res = await authed(url(id), { headers: { 'X-Shipbox-Subject': '1' } });
      if (!res.ok) throw new Error('Could not verify reporter');
      return await res.json() as { feedback: FeedbackDetail; subject: string | null };
    },
    getFeedback: async id => {
      const res = await authed(url(id));
      if (res.status === 404) return null;
      if (!res.ok) throw new Error('Read feedback failed with HTTP ' + res.status);
      return (await res.json() as { feedback: FeedbackDetail }).feedback;
    },
    downloadAssetBytes: (id, signal) => fetchBytes(`/v1/admin/assets/${encodeURIComponent(id)}`, signal),
    downloadScreenshotBytes: id => fetchBytes(url(id) + '/screenshot'),
    replyFeedback: (id, { idempotencyKey, onReceipt, assetIds, ...message }) =>
      write(url(id) + '/messages', 'POST', { role: 'agent', author: DAEMON_REPLY_AUTHOR, items: filesOf(assetIds), ...message }, idempotencyKey, onReceipt),
    updateFeedbackStatus: (id, patch) => write(url(id), 'PATCH', patch),
    getRequirementsDigest: async (opts = {}) => {
      try {
        const params = new URLSearchParams();
        if (opts.appId?.trim()) params.set('appId', opts.appId.trim());
        if (opts.limit !== undefined) params.set('limit', String(opts.limit));
        if (opts.historyLimit !== undefined) params.set('historyLimit', String(opts.historyLimit));
        const qs = params.toString();
        const res = await authed(`/v1/admin/requirements/digest${qs ? `?${qs}` : ''}`);
        return res.ok ? await res.json() as RequirementsDigestResponse : null;
      } catch {
        return null;
      }
    },
  };
}
