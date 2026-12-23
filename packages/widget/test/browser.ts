import { mock } from 'bun:test';
import { signReporterAssertion, verifyReporterAssertion } from '../../core/src/reporter-auth';
import type { ReporterThreadDetail, ReporterThreadSummary, ShipboxFeedbackOptions } from '../src/index';
import { FakeEvent, installDomEnv, type FakeElement } from './dom-shim';

let capture: () => Promise<null>;
mock.module('modern-screenshot', () => ({ domToCanvas: () => capture() }));
const { mountShipboxFeedback } = await import('../src/index');

export const flush = () => Bun.sleep(0);
export const event = (type: string, props: object = {}) => Object.assign(new FakeEvent(type), props);
export const image = (name = 'bug.png') => new File(['png-data'], name, { type: 'image/png' });
export const options: ShipboxFeedbackOptions = {
  appId: 'test-widget', mode: 'menu', locale: 'zh', endpoint: 'https://feedback.example.test', ingestKey: 'key', pollIntervalMs: 0,
};

const secret = 'widget-test-key';
export const assertion = (sub: string, extra: Partial<Parameters<typeof signReporterAssertion>[1]> = {}) =>
  signReporterAssertion(secret, { appId: options.appId, sub, ...extra });

export function row(id: string, fields: Partial<ReporterThreadSummary> = {}): ReporterThreadSummary {
  return {
    id, title: id, route: '/dashboard', pageTitle: 'Dashboard', status: 'open', excerpt: 'Missing export',
    createdAt: '2026-12-06T10:00:00Z', updatedAt: '2026-12-06T10:05:00Z',
    unread: false, messageCount: 1, evidenceCount: 0, thumbAssetId: null,
    thumbAnnotation: null, progressNote: null, ...fields,
  };
}

export function detail(summary: ReporterThreadSummary, fields: Partial<ReporterThreadDetail> = {}): ReporterThreadDetail {
  const messages = [{
    id: 'msg_1', role: 'reporter' as const, author: 'Me', body: summary.excerpt,
    createdAt: summary.createdAt, quickReplies: [], evidences: [],
  }];
  return { ...summary, releaseNoteId: null, messages, ...fields };
}

interface Call {
  path: string;
  assertion: string | null;
  token: string | null;
  payload: Record<string, unknown>;
}

export function browser() {
  const calls: Call[] = [];
  const uploads: string[] = [];
  const pending = new Set<() => void>();
  const created: string[] = [];
  const revoked: string[] = [];
  const urls = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
  URL.createObjectURL = () => `blob:preview-${created.push('preview')}`;
  URL.revokeObjectURL = url => { revoked.push(url); };

  const state = {
    threads: [] as ReporterThreadSummary[],
    accounts: {} as Record<string, ReporterThreadSummary[]>,
    team: [] as ReporterThreadSummary[],
    details: {} as Record<string, ReporterThreadDetail>,
    viewScope: 'self', captures: 0, assets: 0, pause: '', rejectSubmission: 0,
  };
  async function waitFor(action: string) {
    if (state.pause === action) await new Promise<void>(resolve => pending.add(resolve));
  }
  function resume() {
    state.pause = '';
    for (const resolve of pending) resolve();
    pending.clear();
  }
  capture = async () => {
    state.captures++;
    await waitFor('capture');
    return null;
  };

  async function request(input: RequestInfo | URL, init?: RequestInit) {
    const url = new URL(input instanceof Request ? input.url : input);
    const path = url.pathname;
    const headers = new Headers(init?.headers);
    const auth = headers.get('X-Shipbox-Assertion');
    const token = headers.get('X-Shipbox-Reporter-Token');
    const payload = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    calls.push({ path, assertion: auth, token, payload });
    const subject = auth && verifyReporterAssertion(auth, secret, options.appId)?.sub;
    const mine = (subject && state.accounts[subject]) || state.threads;
    const reply = (data: object) => Response.json({ ok: true, ...data });
    if (path === '/v1/me/feedback') {
      const items = url.searchParams.get('scope') === 'team' ? state.team : mine;
      return reply({ items, unreadCount: items.filter(item => item.unread).length, viewScope: state.viewScope });
    }
    if (path === '/v1/assets') {
      const file = init?.body instanceof FormData ? init.body.get('file') as File : undefined;
      const id = 'ast_' + uploads.push(file?.name ?? 'screenshot');
      await waitFor('upload');
      return reply({
        reporterToken: !auth && !token ? 'anonymous-token' : undefined,
        asset: { id, kind: file ? 'attachment' : 'screenshot', originalName: file?.name, ext: file?.name.split('.').pop() },
      });
    }
    if (path.startsWith('/v1/me/assets/')) {
      state.assets++;
      await waitFor('asset');
      return new Response('image', { headers: { 'content-type': 'image/png' } });
    }
    if (path === '/v1/feedback') {
      await waitFor('submit');
      if (state.rejectSubmission) return Response.json({ ok: false }, { status: state.rejectSubmission });
      const id = 'fb_new_' + calls.length;
      const summary = row(id, { title: payload.title || 'Reported', excerpt: payload.message, kind: payload.kind });
      mine.unshift(summary);
      return reply({ id, thread: detail(summary) });
    }
    const id = path.split('/')[4];
    const summary = [...mine, ...state.team].find(item => item.id === id);
    if (summary) return reply({ thread: state.details[id] ?? detail(summary) });
    return Response.json({ ok: false, error: 'unknown route' }, { status: 404 });
  }

  const env = installDomEnv(request as typeof fetch);
  let handle: ReturnType<typeof mountShipboxFeedback> | undefined;
  async function mount(extra: Partial<ShipboxFeedbackOptions> = {}) {
    handle?.destroy();
    handle = mountShipboxFeedback({ ...options, ...extra });
    await flush();
    return handle;
  }
  function shadow() {
    const root = env.document.body.querySelector('[data-shipbox-root="true"]')?.shadowRoot;
    if (!root) throw new Error('No mounted widget');
    return root;
  }
  function get(selector: string): FakeElement {
    const el = shadow().querySelector(selector);
    if (!el) throw new Error('Missing ' + selector);
    return el;
  }
  const role = (name: string) => get(`[data-role="${name}"]`);
  const active = (name: string) => get(`[data-pane="${name}"]`).classList.contains('active');
  function input(selector: string, text: string) {
    const el = get(selector);
    el.value = text;
    el.dispatchEvent(event('input'));
    return el;
  }
  function attach(name: string, ...files: File[]) {
    const el = role(name);
    el.files = files;
    el.dispatchEvent(event('change'));
  }
  return {
    ...env, state, calls, uploads, pending, resume, revoked, mount, shadow, role, active, get, input, attach,
    requests: (path: string) => calls.filter(c => c.path === path),
    [Symbol.dispose]() {
      resume();
      handle?.destroy();
      env.window.ShipboxFeedback?.destroy();
      Object.assign(URL, urls);
      env.uninstall();
    },
  };
}

export function override(target: object, key: string, value: unknown) {
  const saved = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
  return {
    [Symbol.dispose]() {
      if (saved) Object.defineProperty(target, key, saved);
      else Reflect.deleteProperty(target, key);
    },
  };
}
