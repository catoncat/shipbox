import { expect, spyOn, test } from 'bun:test';
import { signServerErrorAuth, type ErrorGroupDetail, type FeedbackDetailRecord } from '@shipbox/core';
import { appId, json, openInbox, origin } from './helpers';

const backend = {
  appId, source: 'backend', kind: 'http_5xx', release: 'v1', route: '/orders/123',
  errorName: 'OrderError', message: 'Timeout after 1200ms', method: 'POST', status: 500,
} as const;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
type ErrorReceipt = { fingerprint: string; countTotal: number };
type Detail = { group: ErrorGroupDetail };

test('JSON and text/plain beacons share a fingerprint and IP quota, only from trusted origins', async () => {
  using box = openInbox({ rateLimitMax: 2, rateLimitWindowMs: 60_000 });
  const { visitor, request, ingestKey } = box;
  const headers = { ...visitor, 'X-Real-IP': '10.0.0.1' };
  const event = {
    appId, source: 'frontend', kind: 'unhandled_error', errorName: 'TypeError',
    route: origin + '/orders/123?token=secret', message: 'Invalid phone 13812345678',
    stack: 'TypeError: boom\n    at renderOrder (https://shop.example/assets/app.js?v=1:44:9)',
  };
  const preflight = (Origin: string) => request('OPTIONS', 'errors?appId=' + appId, undefined, { Origin });
  expect((await preflight(origin)).headers.get('access-control-allow-origin')).toBe(origin);
  expect((await preflight('https://evil.test')).status).toBe(403);
  const post = (fields = {}, auth = {}) => request('POST', 'errors', { ...event, ...fields }, { ...headers, ...auth });
  await json(post({}, { Origin: 'https://evil.test' }), 403);
  await json(post({}, { 'X-Shipbox-Key': 'bad' }), 401);
  await json(post({}, { 'Content-Type': 'application/octet-stream' }), 415);
  await json(post({ message: 'x'.repeat(35 * 1024) }), 413);
  const { fingerprint } = await json<ErrorReceipt>(post(), 201);
  const beacon = request('POST', 'errors', {
    ...event, ingestKey, route: '/orders/456', message: 'Invalid phone 15999998888',
  }, { Origin: origin, 'Content-Type': 'text/plain;charset=UTF-8', 'X-Real-IP': '10.0.0.1' });
  expect(await json(beacon)).toMatchObject({ fingerprint, countTotal: 2 });
  expect(box.store.getErrorGroupByKey(fingerprint)?.samples).toHaveLength(2);
  const limited = await post();
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
});

test('server signatures bind app, body and time, ambiguous request IDs require app scope', async () => {
  using box = openInbox();
  const other = box.store.upsertApp({ appId: 'other', name: 'Other', allowedOrigins: [] });
  const event = { ...backend, requestId: 'req_shared' };
  function post(data: object = event, secret = box.reporterSecret, body: { appId: string } = event, now = Date.now()) {
    const signature = signServerErrorAuth(secret, body.appId, JSON.stringify(body), now);
    return box.request('POST', 'errors', data, { 'X-Shipbox-Server-Auth': signature });
  }
  await json(post({ ...event, message: 'tampered' }), 401);
  await json(post(event, other.reporterSecret), 401);
  await json(post(event, box.reporterSecret, event, Date.now() - 3600_000), 401);
  const forged = { ...event, source: 'frontend' };
  await json(post(forged, box.reporterSecret, forged), 400);
  await json(post(), 201);
  const second = { ...event, appId: other.appId, message: 'Other failure' };
  await json(post(second, other.reporterSecret, second), 201);
  await json(box.get('admin/errors', {}), 401);
  await json(box.get('admin/errors/req_shared'), 409);
  expect(await json(box.get('admin/errors/req_shared?appId=' + appId))).toMatchObject({ group: { appId } });
});

test('group samples roll over separately from session counts and request lookup, regressions need a new release', async () => {
  using box = openInbox();
  const post = (fields: object) => box.request('POST', 'admin/errors', { ...backend, ...fields });
  const { fingerprint } = await json<ErrorReceipt>(post({ ts: ago(8 * 1440), requestId: 'req_old' }), 201);
  for (const [i, minutes] of [25, 5, 2, 1].entries()) {
    await json(post({
      route: '/orders/' + (123 + i), message: `Timeout after ${1200 + i}ms`,
      ts: ago(minutes), requestId: 'req_' + i, sessionHash: i === 3 ? 'beta' : 'alpha',
    }));
  }
  await json(box.get('admin/errors/req_old'), 404);
  const { group } = await json<Detail>(box.get('admin/errors/req_0'));
  expect(group).toMatchObject({ fingerprint, countTotal: 5, count15m: 3, uniqueSessions15m: 2 });
  expect(group.samples.map(s => s.requestId)).toEqual(['req_3', 'req_2', 'req_1']);
  const patch = (status: string) => box.request('PATCH', 'admin/errors/' + fingerprint,
    { status, resolvedInRelease: 'v2', workOrderId: 'WO-42' });
  expect(await json(patch('resolved'))).toMatchObject({ group: { status: 'resolved', workOrderId: 'WO-42' } });
  await json(patch('ignored'), 409);
  for (const release of ['v2', 'unknown']) {
    expect(await json(post({ release }))).toMatchObject({ status: 'resolved', regressed: false });
  }
  expect(await json(post({ release: 'v3' }))).toMatchObject({ fingerprint, status: 'open', regressed: true });
});

test('slow interactions aggregate by metric across duration buckets, separate from HTTP failures', async () => {
  using box = openInbox();
  const report = (errorName: string, message: string) => box.request('POST', 'admin/errors', {
    appId, source: 'frontend', kind: 'slow_interaction', route: '/orders', errorName, message,
  });
  await json(box.request('POST', 'admin/errors', backend), 201);
  const first = await json<ErrorReceipt>(report('longtask', '400-800ms: 612ms, nodes=1234'), 201);
  expect(await json(report('longtask', '800-1500ms: 901ms, nodes=1300'))).toMatchObject({
    fingerprint: first.fingerprint, countTotal: 2,
  });
  await json(report('slow_capture', 'capture >1500ms: 1800ms'), 201);
  const query = `admin/errors?appId=${appId}&source=frontend&status=open&since=${ago(5)}&limit=10`;
  const { items } = await json<{ items: ErrorGroupDetail[] }>(box.get(query));
  expect(items.map(row => row.errorName).sort()).toEqual(['longtask', 'slow_capture']);
  await json(box.request('POST', 'admin/errors', { ...backend, kind: 'bogus' }), 400);
});
test('request IDs in feedback and evidence win over route matching, repeat reads link only once', async () => {
  using box = openInbox();
  for (const requestId of ['req_order', 'req_pay']) {
    box.store.ingestErrorEvent({ ...backend, requestId, errorName: requestId, ts: ago(0.2) });
  }
  const diagnostics = (requestId: string) => ({
    consoleErrors: [{ level: 'warn', message: 'Timeout' }], captureWarning: 'screenshot_capture_timeout (8012ms)',
    failedRequests: [{ ts: ago(0.2), method: 'POST', path: '/orders/123', status: 500, requestId }],
  });
  const { id } = await box.create('下单和支付都报错', {
    diagnostics: diagnostics('req_order'),
    items: [{ kind: 'text', note: '支付失败', route: '/pay', diagnostics: diagnostics('req_pay') }],
  });
  const read = async (key: string) =>
    (await json<{ feedback: FeedbackDetailRecord }>(box.get('admin/feedback/' + key))).feedback.diagnostics;
  const detail = await read(id);
  expect(detail.consoleErrors).toMatchObject([{ level: 'warn', message: 'Timeout' }]);
  expect(detail.captureWarning).toBe('screenshot_capture_timeout (8012ms)');
  expect(detail.correlatedErrors?.map(e => e.requestId).sort()).toEqual(['req_order', 'req_pay']);
  await read(id);
  for (const key of ['req_order', 'req_pay']) expect(box.store.getErrorGroupByKey(key)?.linkedThreadIds).toEqual([id]);

  for (const [i, age] of [0.1, 0.2, 0.3, 0.4, 10].entries()) {
    box.store.ingestErrorEvent({ ...backend, route: '/checkout/111', errorName: 'Failure' + i, ts: ago(age) });
  }
  box.store.ingestErrorEvent({ ...backend, route: '/checkout/222', source: 'frontend', errorName: 'Browser' });
  const thread = await box.create('结算页报错', { route: '/checkout/333' });
  const matches = (await read(thread.id)).correlatedErrors ?? [];
  expect(matches.map(e => e.errorName).sort()).toEqual(['Failure0', 'Failure1', 'Failure2']);
});

test('internal 500 carries the same request ID in the response, log and stored sample', async () => {
  using box = openInbox();
  const requestId = 'req_self_boom_1';
  box.app.get('/boom/:id', () => {
    throw new TypeError('https://internal.test/pay?key=secret Bearer jwt_super_secret 13812345678 11010119900101123X');
  });
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    const res = await box.app.request('/boom/98765', { headers: { 'X-Request-Id': requestId } });
    expect(res.headers.get('x-request-id')).toBe(requestId);
    expect(await json(res, 500)).toEqual({ ok: false, code: 'internal_error', error: 'Internal server error', requestId });
    const entry = JSON.parse(log.mock.calls[0]!.join(' '));
    expect(entry).toMatchObject({ requestId, route: '/boom/:id', status: 500 });
    const group = box.store.getErrorGroupByKey(requestId)!;
    expect(group).toMatchObject({ appId: 'shipbox-server', source: 'backend', kind: 'http_5xx' });
    expect(entry.message).toBe('https://internal.test/pay?key=secret Bearer jwt_super_secret 13812345678 11010119900101123X');
    expect(group.samples[0]!.message).toBe(entry.message);
  } finally {
    log.mockRestore();
  }
});
