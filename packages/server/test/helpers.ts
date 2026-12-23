import { createHmac } from 'node:crypto';
import { expect } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { signReporterAssertion } from '@shipbox/core';
import { createInboxApp, type InboxAppOptions } from '../src/app';
import type { UpsertAppInput } from '../src/db';

export const appId = 'demo-hub';
export const origin = 'https://hub.example.test';
export const adminToken = 'test-inbox-admin-001';
export const admin = { Authorization: `Bearer ${adminToken}` };
export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
export const screenshot = 'data:image/png;base64,' + png.toString('base64');
export type Headers = Record<string, string>;

export async function json<T = unknown>(request: Response | Promise<Response>, status = 200): Promise<T> {
  const res = await request;
  const data = await res.json();
  expect(res.status, JSON.stringify(data).slice(0, 240)).toBe(status);
  return data as T;
}

export function openInbox(options: Partial<InboxAppOptions> = {}, settings: Partial<UpsertAppInput> = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'shipbox-inbox-'));
  const instance = createInboxApp({
    adminToken, dataDir, widgetBundlePath: path.join(dataDir, 'widget.js'),
    initialApps: [{ appId, name: 'Demo', allowedOrigins: [origin], ...settings }],
    ...options,
  });
  const { app, store } = instance;
  const { ingestKey, reporterSecret } = store.getApp(appId)!;
  const visitor = { Origin: origin, 'X-Shipbox-Key': ingestKey };
  const reporter = (sub: string, claims: Partial<Parameters<typeof signReporterAssertion>[1]> = {}) => ({
    ...visitor, 'X-Shipbox-Assertion': signReporterAssertion(reporterSecret, { appId, sub, ...claims }),
  });

  function request(method: string, route: string, data?: unknown, headers: Headers = admin) {
    return app.request('/v1/' + route, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  }

  const get = (route: string, headers?: Headers) => request('GET', route, undefined, headers);
  const patch = (id: string, body: unknown) => request('PATCH', 'admin/feedback/' + id, body);
  const answer = (id: string, body: string, fields = {}) =>
    request('POST', `admin/feedback/${id}/messages`, { role: 'agent', body, ...fields });
  const submit = (message: string, fields = {}, headers: Headers = visitor) =>
    request('POST', 'feedback', { appId, message, route: '/orders', viewport: { width: 1280, height: 800, dpr: 1 }, ...fields }, headers);
  const create = (message: string, fields = {}, headers?: Headers) =>
    json<{ id: string; reporterToken?: string; thread: Record<string, unknown> }>(submit(message, fields, headers), 201);

  function upload(file: File | null, headers: Headers = visitor, kind = 'attachment') {
    const form = new FormData();
    form.set('appId', appId);
    form.set('kind', kind);
    if (file) form.set('file', file);
    return app.request('/v1/assets', { method: 'POST', headers, body: form });
  }

  function deliver(id: string, sub: string, action: string, conversation: string, signed = true) {
    const payload = { appId, action, conversation, artifact: 'app-1' };
    const signature = createHmac('sha256', reporterSecret)
      .update(JSON.stringify([id, `sub:${appId}:${sub}`, payload])).digest('hex');
    return request('POST', `me/feedback/${id}/delivery`, payload, {
      ...reporter(sub, { viewScope: 'all' }), 'X-Shipbox-Delivery': signed ? signature : '',
    });
  }

  return {
    deliver, app, store, dataDir, ingestKey, reporterSecret, visitor, reporter, request, get, patch, answer, submit, create, upload,
    [Symbol.dispose]() {
      instance.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
