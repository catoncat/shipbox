import '../../../scripts/test-preload';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, type AssetSummary, type FeedbackDetailRecord, type FeedbackEvidenceRecord, type FeedbackMessageRecord } from '@shipbox/core';
import { type AcpTriagePromptResult } from '../src/acp-client';
import { AcpTriageSessionPool, type AcpTriagePoolPromptInput } from '../src/acp-triage-pool';
import { startDaemonHttpServer, type DaemonHttpServerDeps } from '../src/http-api';
import type { InboxAdminClient } from '../src/inbox-client';
import { DaemonStore } from '../src/store';
import type { DaemonEvent, DaemonLocalConfig, WorkOrderRecord } from '../src/types';

export const silentLogger = { info() {}, warn() {}, error() {} };

export class TestStore extends DaemonStore {
  constructor(file = ':memory:') { super(file); }
  [Symbol.dispose]() { this.close(); }

  seed(id: string, status: WorkOrderRecord['status'], fields: Partial<WorkOrderRecord> = {}) {
    return this.upsertWorkOrder({ id, appId: 'shop-web', title: id, track: 'A', status, ...fields });
  }
}

export function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function initGitRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(path.join(dir, 'index.ts'), 'export const ok = true;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return git(dir, 'rev-parse', 'HEAD');
}

export const makeEvent = (id: number, overrides: Partial<DaemonEvent> = {}): DaemonEvent => ({
  id, eventType: 'feedback.created', appId: 'shop-web', threadId: `fb_${id}`,
  payload: { title: `Issue ${id}`, route: '/checkout', author: 'alice', bodyPreview: 'Button fails' },
  createdAt: '2026-12-06T12:00:00Z', ...overrides,
});
export const makeFeedback = (id: string, overrides: Partial<FeedbackDetailRecord> = {}): FeedbackDetailRecord => ({
  id, appId: 'shop-web', status: 'open', title: `Feedback ${id}`, createdAt: '2026-12-06T12:00:00Z', updatedAt: '2026-12-06T12:00:00Z',
  route: '/checkout', pageTitle: 'Checkout', messagePreview: 'Error on click', author: 'alice', hasScreenshot: false, annotationKind: 'none',
  message: 'Clicking submit throws TypeError', viewport: { width: 1280, height: 800, dpr: 2 }, annotation: null, anchors: [], context: null,
  diagnostics: { consoleErrors: [{ ts: '2026-12-06T12:00:00Z', level: 'error', message: 'TypeError: null' }], failedRequests: [] },
  screenshotExt: null, resolutionNote: null, resolvedCommit: null, releaseNoteId: null, ...overrides,
});

export function inbox(overrides: Partial<InboxAdminClient> = {}): InboxAdminClient {
  return {
    getFeedback: async id => makeFeedback(id),
    downloadAssetBytes: async () => null,
    downloadScreenshotBytes: async () => null,
    replyFeedback: async () => true,
    updateFeedbackStatus: async () => true,
    ...overrides,
  };
}

export function controlApi(store: DaemonStore, overrides: Partial<DaemonHttpServerDeps> = {}) {
  let config: DaemonLocalConfig = {};
  const unexpected = async () => { throw new Error('unexpected dispatch'); };
  const server = startDaemonHttpServer({
    store, port: 0, logger: silentLogger,
    getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now(), lastEventAt: null }),
    loadConfig: () => config,
    saveConfig: next => { config = next; },
    loadPricing: () => createDefaultGlobalConfig(),
    savePricing: () => {},
    onTriageWorkOrder: unexpected,
    onRunAcpWorker: unexpected,
    onAttachRex: unexpected,
    ...overrides,
  });
  async function request(route: string, method: string, body?: unknown, headers?: Record<string, string>) {
    const res = await fetch(server.url + '/api/' + route, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() as Record<string, unknown> };
  }
  return {
    ...server, request,
    get: (route: string) => request(route, 'GET'),
    post: (route: string, body: unknown = {}) => request(route, 'POST', body),
    [Symbol.dispose]() { server.close(); },
  };
}

export function report(id: string, body: string, fields: Partial<FeedbackMessageRecord> = {}): FeedbackMessageRecord {
  return {
    id, body, author: '张三', role: 'reporter', createdAt: '2026-12-09T01:00:00Z',
    evidences: [], quickReplies: [], ...fields,
  };
}

export function attachment(id: string, ext: AssetSummary['ext'], fields: Partial<AssetSummary> = {}): FeedbackEvidenceRecord {
  const createdAt = '2026-12-09T01:00:00Z';
  const mime = ['png', 'webp', 'jpeg'].includes(ext) ? `image/${ext}` : `application/${ext}`;
  return {
    id: 'ev_' + id, kind: 'file', route: '/checkout', pageTitle: 'Checkout', anchorLabel: '', note: '',
    viewport: null, annotation: null, anchors: [], diagnostics: null, createdAt,
    asset: { id, kind: 'attachment', ext, mime, originalName: `${id}.${ext}`, sizeBytes: 128, createdAt, ...fields },
  };
}

type Answer = Pick<AcpTriagePromptResult, 'text'> & Partial<AcpTriagePromptResult>;

export function triagePool(answer: (input: AcpTriagePoolPromptInput) => Answer) {
  const pool = new AcpTriageSessionPool();
  pool.prompt = async input => ({
    sessionId: 'test', stopReason: 'end_turn', costCny: null,
    effectiveModel: input.model, accountSlot: null,
    ...answer(input),
  });
  return pool;
}
