import { signReporterAssertion } from '@shipbox/core';
import { errMsg } from './env';
import { CONSOLE_APP_ID, type InboxAdminClient } from './inbox-client';
import type { DaemonLogger } from './types';

const CONSOLE_APP_NAME = 'Shipbox 控制台';
/** Pages opened on this computer, on any port. */
export const LOCAL_ORIGINS = ['http://127.0.0.1:*', 'http://localhost:*', 'http://[::1]:*'] as const;
const REGISTER_TIMEOUT_MS = 2_000;
const RETRY_MS = 30_000;
const ASSERTION_TTL_SECONDS = 7 * 86_400;

export interface ConsoleWidget {
  readonly appId: string;
  readonly ingestKey: string;
  readonly reporterSecret: string;
  readonly baseUrl: string;
  readonly origin: string;
}

export interface CreateConsoleFeedbackOptions {
  readonly baseUrl: string;
  readonly inbox: Pick<InboxAdminClient, 'listApps' | 'upsertApp'>;
  readonly logger?: DaemonLogger;
  readonly remoteUrl?: () => string | null;
  readonly enabled?: () => boolean;
  readonly timeoutMs?: number;
  readonly retryMs?: number;
  readonly now?: () => number;
}

function originOf(url: string | null | undefined): string | null {
  try {
    const parsed = new URL(url ?? '');
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

const escapeAttr = (value: string) => value
  .replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/**
 * Everyone who can open the console already sees every order, so all its browsers share one reporter.
 * The `all` scope also shows feedback sent before that, under each browser's own anonymous token.
 * Its first page and Telegram already say what is new, so reply cards would only cover the page.
 */
export function consoleWidgetScript(widget: ConsoleWidget): string {
  const assertion = signReporterAssertion(widget.reporterSecret, {
    appId: widget.appId, sub: 'console', viewScope: 'all', ttlSeconds: ASSERTION_TTL_SECONDS,
  });
  return `<script defer id="shipbox-console-widget" src="/console/widget.js" data-app="${escapeAttr(widget.appId)}" data-key="${escapeAttr(widget.ingestKey)}" data-endpoint="${escapeAttr(widget.baseUrl)}" data-assertion="${escapeAttr(assertion)}" data-mode="menu" data-locale="auto" data-error-reporting="false" data-notifications="false"></script>`;
}

/**
 * Registers the console as a feedback app in the operator's configured inbox and returns the
 * widget settings for its HTML. Failures stay off the page: the console keeps working without it.
 */
export function createConsoleFeedback(options: CreateConsoleFeedbackOptions): () => Promise<ConsoleWidget | null> {
  const baseUrl = options.baseUrl.trim().replace(/\/+$/, '');
  const origin = originOf(baseUrl);
  const { inbox, logger } = options;
  const timeoutMs = options.timeoutMs ?? REGISTER_TIMEOUT_MS;
  const retryMs = options.retryMs ?? RETRY_MS;
  const now = options.now ?? Date.now;
  if (!origin) {
    logger?.warn('console feedback widget unavailable: invalid inbox URL');
    return async () => null;
  }
  let cached: { widget: ConsoleWidget; remoteOrigin: string } | null = null;
  let retryAt = 0;
  let pending: Promise<ConsoleWidget | null> | null = null;

  const remoteOrigin = () => originOf(options.remoteUrl?.() ?? null);

  const register = async (): Promise<ConsoleWidget | null> => {
    if (!inbox.listApps || !inbox.upsertApp) throw new Error('Inbox client cannot register apps');
    const apps = await inbox.listApps();
    const existing = apps.find(app => app.appId === CONSOLE_APP_ID);
    const currentRemote = remoteOrigin();
    const origins = [...new Set([
      ...LOCAL_ORIGINS,
      ...(currentRemote ? [currentRemote] : []),
      ...(existing?.allowedOrigins ?? []),
    ])];
    const app = await inbox.upsertApp({
      appId: CONSOLE_APP_ID,
      name: existing?.name?.trim() || CONSOLE_APP_NAME,
      allowedOrigins: origins,
    });
    if (!app.ingestKey?.trim()) throw new Error('Inbox returned no ingest key for console app');
    if (!app.reporterSecret?.trim()) throw new Error('Inbox returned no reporter secret for console app');
    return { appId: app.appId, ingestKey: app.ingestKey, reporterSecret: app.reporterSecret, baseUrl, origin };
  };

  const bounded = async (work: Promise<ConsoleWidget | null>): Promise<ConsoleWidget | null> => {
    if (timeoutMs <= 0) return work;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  return async () => {
    if (options.enabled && !options.enabled()) return null;
    const currentRemote = remoteOrigin();
    if (cached && (!currentRemote || cached.remoteOrigin === currentRemote)) return cached.widget;
    if (now() < retryAt) return null;
    if (!pending) {
      let started: Promise<ConsoleWidget | null>;
      started = register()
        .then(widget => {
          if (widget) {
            cached = { widget, remoteOrigin: remoteOrigin() ?? '' };
            retryAt = 0;
          } else {
            retryAt = now() + retryMs;
          }
          return widget;
        })
        .catch(error => {
          retryAt = now() + retryMs;
          logger?.warn('console feedback widget unavailable', { error: errMsg(error) });
          return null;
        })
        .finally(() => { if (pending === started) pending = null; });
      pending = started;
    }
    const result = await bounded(pending);
    if (result === null) {
      retryAt = now() + retryMs;
      pending = null;
    }
    return result;
  };
}
