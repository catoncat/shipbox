import { authorToEnglish, reporterNoteToEnglish } from '../../core/src/reporter-notes.ts';
import type {
  AssetSummary,
  FeedbackContext,
  FeedbackDiagnostics,
  FeedbackEvidenceInput,
  FeedbackKind,
  FeedbackViewport,
  ReporterThreadDetail,
  ReporterThreadSummary,
} from '../../core/src/types.ts';
import { DEFAULT_WIDGET_I18N, type WidgetI18n } from './i18n.ts';
import type { ReporterViewScope } from './types-local.ts';

export interface WidgetApiOptions {
  readonly endpoint: string;
  readonly appId: string;
  readonly ingestKey: string;
  readonly getAssertion: () => string | undefined;
  readonly i18n?: WidgetI18n;
}

function threadToEnglish<T extends ReporterThreadSummary | ReporterThreadDetail>(thread: T): T {
  const note = (text: string | null | undefined) => text && reporterNoteToEnglish(text);
  return {
    ...thread,
    progressNote: note(thread.progressNote),
    ...('excerpt' in thread ? { excerpt: note(thread.excerpt) } : {}),
    ...('messages' in thread ? {
      resolutionNote: note(thread.resolutionNote),
      messages: thread.messages.map(m => ({
        ...m, author: authorToEnglish(m.author), body: m.role === 'reporter' ? m.body : reporterNoteToEnglish(m.body),
      })),
    } : {}),
  };
}

export class WidgetApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function formatApiError(err: unknown, i18n: WidgetI18n = DEFAULT_WIDGET_I18N): string {
  const s = i18n.strings;
  if (err instanceof WidgetApiError) {
    if (err.status === 429 || err.code === 'rate_limited') return s.apiErrRateLimited;
    if (err.status === 413 || err.code === 'payload_too_large' || err.code === 'asset_size_invalid') return s.apiErrTooLarge;
    if (err.code === 'unsupported_file_type' || err.code === 'invalid_asset_magic') return s.apiErrUnsupportedFile;
    if (err.code === 'placeholder_message' || err.code === 'empty_message') return s.validationEmptyText;
    if (err.status === 401 || err.status === 403) return s.apiErrAuth;
    if (err.status === 0) return s.apiErrNetwork;
  }
  return s.apiErrGeneric;
}

export class WidgetApiClient {
  private static readonly MAX_CONCURRENT_ASSET_FETCHES = 4;
  private readonly baseUrl: string;
  private readonly tokenKey: string;
  private readonly assetUrlCache = new Map<string, string>();
  private readonly inflightAssets = new Map<string, Promise<string | null>>();
  private readonly assetFetchQueue: Array<() => void> = [];
  private activeAssetFetches = 0;
  private memToken: string | null = null;
  private disposeEpoch = 0;

  constructor(private readonly opts: WidgetApiOptions) {
    this.baseUrl = opts.endpoint.trim().replace(/\/+$/, '').replace(/\/v1\/feedback$/, '');
    this.tokenKey = `shipbox_reporter_token:${opts.appId}`;
  }

  private localize<T extends ReporterThreadSummary | ReporterThreadDetail>(thread: T): T {
    return this.opts.i18n?.locale === 'en' && thread ? threadToEnglish(thread) : thread;
  }

  getStoredToken(): string | null {
    try {
      const stored = window.localStorage.getItem(this.tokenKey);
      if (stored) {
        this.memToken = stored;
        return stored;
      }
    } catch {
    }
    return this.memToken;
  }

  setStoredToken(token: string | undefined): void {
    const trimmed = token?.trim();
    if (!trimmed) return;
    this.memToken = trimmed;
    try {
      window.localStorage.setItem(this.tokenKey, trimmed);
    } catch {
    }
  }

  clearStoredToken(): void {
    this.memToken = null;
    try {
      window.localStorage.removeItem(this.tokenKey);
    } catch {
    }
  }

  private buildHeaders(extra?: Record<string, string>): Headers {
    const headers = new Headers(extra);
    headers.set('X-Shipbox-Key', this.opts.ingestKey);
    const assertion = this.opts.getAssertion()?.trim();
    if (assertion) {
      headers.set('X-Shipbox-Assertion', assertion);
    } else {
      const tok = this.getStoredToken();
      if (tok) headers.set('X-Shipbox-Reporter-Token', tok);
    }
    return headers;
  }

  private async requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
    const epoch = this.disposeEpoch;
    let res: Response;
    try {
      res = await window.fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: this.buildHeaders(init.headers as Record<string, string> | undefined),
      });
    } catch {
      throw new WidgetApiError('Network error', 0, 'network_error');
    }
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (epoch === this.disposeEpoch && data && typeof data.reporterToken === 'string') {
      this.setStoredToken(data.reporterToken);
    }
    if (!res.ok) {
      throw new WidgetApiError(
        typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`,
        res.status,
        typeof data?.code === 'string' ? data.code : undefined,
      );
    }
    return data as T;
  }

  async uploadScreenshotDataUrl(dataUrl: string, filename = 'screenshot.webp'): Promise<AssetSummary> {
    const data = await this.requestJson<{ ok: true; asset: AssetSummary }>('/v1/assets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appId: this.opts.appId,
        kind: 'screenshot',
        filename,
        dataUrl,
      }),
    });
    return data.asset;
  }

  async uploadFile(file: File): Promise<AssetSummary> {
    const form = new FormData();
    form.set('appId', this.opts.appId);
    form.set('kind', 'attachment');
    form.set('file', file, file.name);
    const data = await this.requestJson<{ ok: true; asset: AssetSummary }>('/v1/assets', {
      method: 'POST',
      body: form,
    });
    return data.asset;
  }

  async submitFeedback(payload: {
    readonly title?: string;
    readonly message: string;
    readonly route: string;
    readonly pageTitle?: string;
    readonly viewport: FeedbackViewport;
    readonly items: readonly FeedbackEvidenceInput[];
    readonly context?: FeedbackContext;
    readonly diagnostics?: FeedbackDiagnostics;
    readonly clientMessageId: string;
    readonly kind?: FeedbackKind;
    readonly adminsOnly?: boolean;
  }): Promise<{ readonly id: string; readonly thread: ReporterThreadDetail }> {
    const data = await this.requestJson<{ ok: true; id: string; thread: ReporterThreadDetail }>('/v1/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appId: this.opts.appId,
        ...payload,
      }),
    });
    return { id: data.id, thread: this.localize(data.thread) };
  }

  async listMyThreads(
    scope: 'self' | 'team' = 'self',
    kind?: FeedbackKind,
    limit?: number,
  ): Promise<{
    readonly items: ReporterThreadSummary[];
    readonly unreadCount: number;
    readonly viewScope: ReporterViewScope;
  }> {
    const params: Record<string, string> = { appId: this.opts.appId };
    if (scope === 'team') params.scope = 'team';
    if (kind) params.kind = kind;
    if (limit) params.limit = String(limit);
    const qs = new URLSearchParams(params).toString();
    const data = await this.requestJson<{
      ok: true;
      items: ReporterThreadSummary[];
      unreadCount: number;
      viewScope?: ReporterViewScope;
    }>(`/v1/me/feedback?${qs}`);
    const viewScope: ReporterViewScope =
      data.viewScope === 'all' || data.viewScope === 'group' || data.viewScope === 'shop'
        ? data.viewScope
        : 'self';
    return { items: (data.items ?? []).map(item => this.localize(item)), unreadCount: data.unreadCount ?? 0, viewScope };
  }

  recordCreateClick(id: string): void {
    const qs = new URLSearchParams({ appId: this.opts.appId });
    void this.requestJson('/v1/me/feedback/' + encodeURIComponent(id) + '/create-click?' + qs,
      { method: 'POST', keepalive: true }).catch(() => {});
  }

  async getMyThread(id: string): Promise<ReporterThreadDetail> {
    const qs = new URLSearchParams({ appId: this.opts.appId }).toString();
    const data = await this.requestJson<{ ok: true; thread: ReporterThreadDetail }>(
      `/v1/me/feedback/${encodeURIComponent(id)}?${qs}`,
    );
    return this.localize(data.thread);
  }

  async replyMyThread(
    id: string,
    payload: {
      readonly body: string;
      readonly actionFor?: string;
      readonly items: readonly FeedbackEvidenceInput[];
      readonly clientMessageId: string;
    },
  ): Promise<ReporterThreadDetail> {
    const data = await this.requestJson<{ ok: true; thread: ReporterThreadDetail }>(
      `/v1/me/feedback/${encodeURIComponent(id)}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appId: this.opts.appId,
          ...payload,
        }),
      },
    );
    return this.localize(data.thread);
  }

  getCachedAssetObjectUrl(assetId: string): string | null {
    return this.assetUrlCache.get(assetId) ?? null;
  }

  async fetchAssetObjectUrl(assetId: string): Promise<string | null> {
    const cached = this.assetUrlCache.get(assetId);
    if (cached) return cached;
    const inflight = this.inflightAssets.get(assetId);
    if (inflight) return inflight;

    const epoch = this.disposeEpoch;
    const job = (async (): Promise<string | null> => {
      if (this.activeAssetFetches >= WidgetApiClient.MAX_CONCURRENT_ASSET_FETCHES) {
        await new Promise<void>((resolve) => {
          this.assetFetchQueue.push(resolve);
        });
        if (epoch !== this.disposeEpoch) return null;
      }
      this.activeAssetFetches += 1;
      try {
        const qs = new URLSearchParams({ appId: this.opts.appId }).toString();
        const res = await window.fetch(`${this.baseUrl}/v1/me/assets/${encodeURIComponent(assetId)}?${qs}`, {
          headers: this.buildHeaders(),
        });
        if (!res.ok || epoch !== this.disposeEpoch) return null;
        const blob = await res.blob();
        if (epoch !== this.disposeEpoch) return null;
        const objUrl = URL.createObjectURL(blob);
        this.assetUrlCache.set(assetId, objUrl);
        return objUrl;
      } catch {
        return null;
      } finally {
        this.activeAssetFetches = Math.max(0, this.activeAssetFetches - 1);
        const next = this.assetFetchQueue.shift();
        if (next) next();
        if (epoch === this.disposeEpoch) {
          this.inflightAssets.delete(assetId);
        }
      }
    })();
    this.inflightAssets.set(assetId, job);
    return job;
  }

  async downloadAssetFile(assetId: string, filename: string): Promise<void> {
    const url = await this.fetchAssetObjectUrl(assetId);
    if (!url) return;
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  dispose(): void {
    this.disposeEpoch += 1;
    this.memToken = null;
    for (const release of this.assetFetchQueue.splice(0, this.assetFetchQueue.length)) {
      release();
    }
    for (const url of this.assetUrlCache.values()) {
      URL.revokeObjectURL(url);
    }
    this.assetUrlCache.clear();
    this.inflightAssets.clear();
  }
}
