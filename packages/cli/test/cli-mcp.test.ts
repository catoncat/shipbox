import { expect, test } from 'bun:test';
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, FEEDBACK_KINDS, FEEDBACK_STATUSES, saveGlobalConfig } from '@shipbox/core';
import { createInboxClient, InboxClientError } from '../src/inbox-client';
import { ADMIN_TOKEN, project, REAL_PNG_BYTES, seedMultiAgentHome } from './helpers';

type Project = ReturnType<typeof project>;
const appId = 'demo-app';
const viewport = { width: 1280, height: 800, dpr: 1 };
const screenshot = { ext: 'png', mime: 'image/png', bytes: REAL_PNG_BYTES } as const;

function connect(ctx: Project) {
  const { instance, baseUrl, dataDir, stop } = ctx.startInboxServer();
  writeFileSync(path.join(ctx.repoDir, '.shipbox.json'), JSON.stringify({ appId, inboxUrl: baseUrl }));
  const auth = { url: baseUrl, adminToken: ADMIN_TOKEN };
  saveGlobalConfig({ ...createDefaultGlobalConfig(), usdToCny: 10, inbox: auth }, ctx.configPath);
  const client = createInboxClient({ baseUrl, adminToken: ADMIN_TOKEN });
  return { store: instance.store, client, dataDir, stop };
}

interface RpcResponse {
  id: string;
  result: {
    isError: boolean;
    content: { text: string }[];
    tools: { name: string; inputSchema: { properties: Record<string, unknown> } }[];
  };
}

function parseFrames(raw: Buffer) {
  const replies: RpcResponse[] = [];
  while (raw.length) {
    const end = raw.indexOf('\r\n\r\n');
    expect(end).toBeGreaterThan(0);
    const [, length] = /^Content-Length: (\d+)$/i.exec(raw.subarray(0, end).toString())!;
    const next = end + 4 + Number(length);
    expect(next).toBeLessThanOrEqual(raw.length);
    replies.push(JSON.parse(raw.subarray(end + 4, next).toString()));
    raw = raw.subarray(next);
  }
  return replies;
}

async function mcp(ctx: Project, calls: Record<string, [string, object]>, framed = false) {
  const requests = [
    { id: 'init', method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { method: 'notifications/initialized' },
    { id: 'ping', method: 'ping' },
    { id: 'list', method: 'tools/list' },
    ...Object.entries(calls).map(([id, [name, args]]) => ({
      id, method: 'tools/call', params: { name, arguments: { cwd: ctx.repoDir, ...args } },
    })),
  ];
  const stdin = requests.map(request => {
    const json = JSON.stringify({ jsonrpc: '2.0', ...request });
    if (!framed) return json + '\n';
    // A CRLF blank line inside an LF-framed body belongs to the JSON.
    const ping = 'id' in request && request.id === 'ping';
    const body = ping ? json.replace(',', ',\r\n\r\n') : json;
    return `Content-Length: ${Buffer.byteLength(body)}${ping ? '\n\n' : '\r\n\r\n'}${body}`;
  }).join('');
  const { stdout, stderr } = await ctx.run(['mcp'], { stdin });
  expect(stderr).toBe('');
  const messages: RpcResponse[] = framed
    ? parseFrames(Buffer.from(stdout))
    : stdout.trim().split('\n').map(line => JSON.parse(line));
  expect(messages.map(r => r.id)).toEqual(['init', 'ping', 'list', ...Object.keys(calls)]);
  const results = new Map(messages.map(r => [r.id, r.result]));
  expect(results.get('init')).toMatchObject({ protocolVersion: '2025-03-26', serverInfo: { name: 'shipbox' } });
  expect<unknown>(results.get('ping')).toEqual({});
  const schemas = Object.fromEntries(results.get('list')!.tools.map(tool => [tool.name, tool.inputSchema.properties]));
  const read = (id: string, failed = false) => {
    const result = results.get(id)!;
    const text = result.content[0]!.text;
    expect(result.isError, id + ': ' + text.slice(0, 180)).toBe(failed);
    return text;
  };
  return { schemas, ok: (id: string) => JSON.parse(read(id)), error: (id: string) => read(id, true) };
}
test('CLI app binding, MCP clarification, resolution and billing agree on the same project', async () => {
  using ctx = project();
  const { store, stop } = connect(ctx);
  const registered = await ctx.json(['feedback', 'register-app', appId, '--name', 'Demo', '--origin', 'https://demo.example']);
  expect(registered.app.ingestKey).toMatch(/^sbk_/);
  const { id } = store.createFeedback({
    submission: { appId, viewport, message: '导出按钮被遮住', route: '/reports' }, screenshot,
  });
  const signal = store.createFeedback({
    submission: { appId, viewport, message: '可能是筛选条件', route: '/reports', context: { extra: { source: 'external' } } },
  });
  const observations = await ctx.run(['feedback', 'list', '--source', 'observations']);
  expect(observations.stdout).toContain('[external · pending review]');
  expect(observations.stdout).not.toContain(id);
  seedMultiAgentHome(ctx.homeDir, ctx.repoDir);
  const hint = async (cwd = ctx.repoDir) => (await ctx.run(['hook-hint', '--timeout-ms', '500'], { cwd })).stdout;
  expect(await hint(ctx.makeTempDir('unregistered'))).toBe('');
  expect(await hint()).toContain(appId);
  expect(await ctx.json(['feedback', 'count', '--status', 'open'])).toEqual({ appId, count: 1, status: 'open' });
  const quickReplies = ['手机', '平板', '电脑', '都不行'];
  const expectedMessageId = store.getFeedback(id)!.messages![0]!.id;
  const question = { id, body: '哪种设备？', status: 'needs_info', quickReplies, expectedMessageId };
  const { schemas, ok, error } = await mcp(ctx, {
    progress: ['feedback_update', { id, progressNote: '已排期' }],
    empty: ['feedback_update', { id }],
    forged: ['feedback_reply', { id, role: 'reporter', body: '假冒' }],
    excess: ['feedback_reply', { id, body: '设备', quickReplies: [...quickReplies, '其他'] }],
    ask: ['feedback_reply', { ...question, idempotencyKey: 'device' }],
    stale: ['feedback_reply', { ...question, idempotencyKey: 'another-action' }],
    pending: ['feedback_list', { status: 'needs_info' }],
    inspect: ['feedback_list', { source: 'observations' }],
    all: ['feedback_list', { source: 'all' }],
    get: ['feedback_get', { id }],
    close: ['feedback_update', { id, status: 'resolved', resolutionNote: '已修复', resolvedCommit: 'abc1234', releaseNoteId: 'release-1' }],
    cost: ['dev_cost_summary', {}],
  });
  expect(schemas.feedback_list).toMatchObject({
    status: { enum: FEEDBACK_STATUSES }, kind: { enum: [...FEEDBACK_KINDS, 'all'] }, limit: { minimum: 1, maximum: 200 },
  });
  expect(schemas.feedback_list.source).toMatchObject({ enum: expect.arrayContaining(['observations', 'all']) });
  expect(ok('inspect')).toMatchObject({ count: 1, items: [{ id: signal.id, source: 'external' }] });
  expect(ok('all').count).toBe(2);
  expect(schemas.feedback_reply).toMatchObject({ quickReplies: { maxItems: 4 } });
  expect(ok('progress').feedback).toMatchObject({ status: 'open', progressNote: '已排期' });
  expect(error('empty')).toContain('progressNote');
  expect(error('forged')).toContain('role');
  expect(error('excess')).toContain('at most 4');
  expect(ok('ask').feedback.messages[1]).toMatchObject({ id: ok('ask').messageId, quickReplies });
  expect(error('stale')).toContain('Feedback changed');
  const replay = await ctx.json(['feedback', 'reply', id, '--body', question.body, '--status', question.status,
    '--idempotency-key', 'device', '--expected-message-id', expectedMessageId, ...quickReplies.flatMap(q => ['--quick-reply', q])]);
  expect(replay).toMatchObject({ replayed: true, messageId: ok('ask').messageId, feedback: { status: 'resolved', messageCount: 2 } });
  expect(ok('pending')).toMatchObject({ appId, count: 1, items: [{ id, status: 'needs_info' }] });
  expect(ok('pending').items[0]).not.toHaveProperty('screenshotDataUrl');
  const shot = ok('get').screenshotLocalPath;
  expect(shot).toBe(path.join(ctx.homeDir, '.cache', 'shipbox', 'shots', id + '.png'));
  expect(new Uint8Array(readFileSync(shot))).toEqual(REAL_PNG_BYTES);
  expect(ok('cost')).toMatchObject({
    total: { turns: 4, usd: 18.75 }, releaseNoteCost: { costCny: 187.5 },
    byAgent: { agy: { turns: 2 }, claude: { turns: 1 }, codex: { turns: 1 } },
  });
  expect(ok('close').feedback).toMatchObject({ status: 'resolved', resolvedCommit: 'abc1234', releaseNoteId: 'release-1' });
  expect(store.getFeedback(id)?.status).toBe('resolved');
  expect(await hint()).toBe('');
  expect((await ctx.json(['feedback', 'reply', id, '--body', '平板是横屏吗？', '--status', 'needs_info'])).feedback.status).toBe('needs_info');
  stop();
  expect(await hint()).toBe('');
}, 30_000);

test('framed MCP and CLI preserve a thread when screenshots expire, with explicit download limits', async () => {
  using ctx = project();
  const { store, dataDir } = connect(ctx);
  const reporterKey = 'tok:test';
  store.upsertApp({ appId, name: 'Demo', allowedOrigins: ['*'] });
  const image = store.createAsset({ appId, reporterKey, ...screenshot, originalName: 'shot.png', kind: 'screenshot' });
  const log = store.createAsset({
    appId, reporterKey, kind: 'attachment', ext: 'txt', originalName: 'console.txt', bytes: Buffer.from('stack trace'),
  });
  const { id } = store.createFeedback({
    reporterKey, screenshot,
    submission: {
      appId, viewport, message: '导出卡住了', route: '/export',
      items: [{
        kind: 'frame', assetId: image.id, note: '卡住', route: '/export?token=private',
        anchors: ['第 2 行', '第 2 行', '合计 31'].map(text => ({ text, tag: 'td', selector: '.row' })),
      }, { kind: 'file', assetId: log.id, note: '日志' }],
    },
  });
  const reply = ['feedback', 'reply', id, '--body', '导出哪种格式？'];
  await ctx.run([...reply, '--role', 'reporter'], { code: 1 });
  await ctx.run([...reply, ...['1', '2', '3', '4', '5'].flatMap(v => ['--quick-reply', v])], { code: 1 });
  const asked = await ctx.json([...reply, '--status', 'needs_info', '--quick-reply', 'PDF', '--quick-reply', 'Excel']);
  expect(asked.feedback.messages[1].quickReplies).toEqual(['PDF', 'Excel']);
  const updated = await ctx.json([
    'feedback', 'update', id, '--status', 'in_progress', '--progress-note', '排查中',
    '--resolution-note', 'Pending', '--commit', 'deadbeef', '--release-note', 'release-7',
  ]);
  expect(updated.feedback).toMatchObject({ status: 'in_progress', progressNote: '排查中', resolvedCommit: 'deadbeef' });
  const get = ['feedback', 'get', id];
  const skipped = await ctx.json([...get, '--no-screenshot', '--no-evidences']);
  expect(skipped).toMatchObject({ screenshotLocalPath: null, assetLocalPaths: {} });
  const limited = await mcp(ctx, { one: ['feedback_get', { id, includeScreenshot: false, maxAssets: 1 }] });
  expect(limited.ok('one').skippedAssetIds).toEqual([log.id]);
  const file = limited.ok('one').assetLocalPaths[image.id];
  expect(new Uint8Array(readFileSync(file))).toEqual(REAL_PNG_BYTES);

  unlinkSync(file);
  unlinkSync(path.join(dataDir, 'shots', id + '.png'));
  unlinkSync(path.join(dataDir, 'assets', image.id + '.png'));
  const { ok } = await mcp(ctx, {
    original: ['feedback_get', { id, reporterOnly: true }],
    selected: ['feedback_get', { id, assetId: log.id }],
    text: ['feedback_get', { id, includeScreenshot: false, includeEvidences: false }],
    full: ['feedback_get', { id }],
  }, true);
  const original = ok('original');
  expect(original).toEqual(await ctx.json([...get, '--reporter-only']));
  expect(original.messages).toHaveLength(1);
  const select = [...get, '--asset-id'];
  const selected = ok('selected');
  expect(selected).toEqual(await ctx.json([...select, log.id]));
  const files = selected.messages[0].evidence;
  expect(files[0].assetLocalPath).toBeUndefined();
  expect(files[1].fileName).toBe('console.txt');
  expect(files[1].capturedPageText).toBeUndefined();
  expect(readFileSync(files[1].assetLocalPath, 'utf8')).toBe('stack trace');
  const unrelated = store.createAsset({ appId, reporterKey, kind: 'attachment', ext: 'txt',
    originalName: 'unrelated.txt', bytes: Buffer.from('unrelated') });
  await ctx.run([...select, unrelated.id], { code: 1 });
  expect(original.messages[0].body).toBe('导出卡住了');
  expect(original.messages[0].evidence[0]).toMatchObject({ route: '/export', capturedPageText: ['第 2 行', '合计 31'] });
  expect(JSON.stringify(original)).not.toMatch(/排查中|导出哪种格式|deadbeef|token=private|downloadErrors|assetLocalPaths|selector/);
  expect(ok('text').downloadErrors).toBeUndefined();
  for (const result of [ok('full'), await ctx.json(get)]) {
    expect(result).toMatchObject({ id, message: '导出卡住了', progressNote: '排查中', screenshotLocalPath: null });
    expect(result.downloadErrors).toHaveLength(2);
    expect(result.screenshotWarning).toContain(image.id);
    expect(result.assetLocalPaths[image.id]).toBeUndefined();
    expect(readFileSync(result.assetLocalPaths[log.id], 'utf8')).toBe('stack trace');
  }
  expect((await ctx.run(get)).stdout).toContain(image.id);
});

test('cache writes validate MIME and image magic and respect the larger attachment limit', async () => {
  using ctx = project();
  const cache = ctx.makeTempDir('cache');
  const payload = new Uint8Array(4_300_000);
  payload.set(REAL_PNG_BYTES);
  const images = new Map([
    ['html', new Response('<html>missing</html>', { headers: { 'Content-Type': 'text/html' } })],
    ['fake', new Response(new Uint8Array(32), { headers: { 'Content-Type': 'image/png' } })],
    ['good', new Response(REAL_PNG_BYTES, { headers: { 'Content-Type': 'image/png' } })],
  ]);
  const client = createInboxClient({
    baseUrl: 'https://example.test/inbox', adminToken: ADMIN_TOKEN,
    fetchImpl: (async (url: string) => {
      if (url.endsWith('/ast_large_png_1')) return new Response(payload, { headers: { 'Content-Type': 'image/png' } });
      const id = /\/inbox\/v1\/admin\/feedback\/fb_(\w+)_01\/screenshot$/.exec(url)![1]!;
      return images.get(id)!;
    }) as unknown as typeof fetch,
  });
  for (const id of ['fb_html_01', 'fb_fake_01']) {
    await expect(client.downloadScreenshot(id, 'png', cache)).rejects.toThrow(InboxClientError);
    expect(existsSync(path.join(cache, id + '.png'))).toBe(false);
  }
  const file = await client.downloadScreenshot('fb_good_01', 'png', cache);
  expect(new Uint8Array(readFileSync(file))).toEqual(REAL_PNG_BYTES);
  const large = await client.downloadAsset('ast_large_png_1', 'png', cache);
  expect(statSync(large).size).toBe(payload.byteLength);
});

test('requirements keep authors and links across CLI edits, MCP curation and digest refresh', async () => {
  using ctx = project();
  const { store } = connect(ctx);
  store.upsertApp({ appId, name: 'Demo', allowedOrigins: ['*'] });
  const create = (message: string, kind: 'requirement' | 'feedback' = 'requirement') => store.createFeedback({
    submission: { appId, kind, message, route: '/orders', viewport, context: { user: 'alice' } },
    reporterKey: 'sub:' + appId + ':alice', reporterName: 'alice',
  }).id;
  const id = create('Export payroll to CSV');
  store.addReporterReply({
    appId, threadId: id, reporterKey: 'sub:' + appId + ':bob', reporterName: 'bob', viewScope: 'all',
    reply: { body: 'Include overtime', items: [] },
  });
  const other = create('Order shortcuts');
  const bug = create('Flicker', 'feedback');
  const history = create('Print logo');
  store.updateFeedback(history, { status: 'resolved', resolutionNote: 'Printed', resolvedCommit: 'deadbee' });
  const edit = ['feedback', 'update', id];
  await ctx.json([...edit, '--topic', 'payroll', '--priority', 'high', '--ai-summary', 'Draft',
    '--related-ids', [bug, history].join(','), '--digest-updated-at', '2025-01-01T00:00:00Z']);
  await ctx.json(['feedback', 'update', other, '--topic', 'shortcuts', '--priority', 'medium']);
  const digest = await ctx.json(['requirements', 'digest', '--next']);
  expect(digest.next).toMatchObject({ id, priority: 'high', needsDigest: true });
  expect(await ctx.json(['requirements', 'list'])).toMatchObject({ count: 3, kind: 'requirement' });
  expect(await ctx.json(['feedback', 'count', '--kind', 'requirement', '--q', 'payroll'])).toMatchObject({ count: 1 });

  const { schemas, ok, error } = await mcp(ctx, {
    find: ['feedback_list', { kind: 'requirement', q: 'payroll' }],
    before: ['requirements_digest', { historyLimit: 10 }],
    toReq: ['feedback_update', { id: bug, kind: 'requirement' }],
    revert: ['feedback_update', { id: bug, kind: 'feedback' }],
    curate: ['feedback_update', { id, aiSummary: '含加班明细', relatedIds: [bug, history] }],
    get: ['feedback_get', { id }],
    after: ['requirements_digest', {}],
    priority: ['feedback_update', { id, priority: 'urgent' }],
    relatedIds: ['feedback_update', { id, relatedIds: ['../bad'] }],
    digestUpdatedAt: ['feedback_update', { id, digestUpdatedAt: 'invalid' }],
    clear: ['feedback_update', { id: other, aiSummary: null, topic: null, priority: null, relatedIds: [] }],
  }, true);
  expect(schemas.requirements_digest).toMatchObject({ historyLimit: { maximum: 100 }, limit: { maximum: 200 } });
  expect(ok('find')).toMatchObject({ count: 1, items: [{ id, contributors: ['alice', 'bob'] }] });
  expect(ok('before')).toMatchObject({
    counts: { requirements: 2, needsDigest: 1, inFlight: 1, recentHistory: 1 },
    inFlight: [{ id: bug }], recentHistory: [{ id: history, resolvedCommit: 'deadbee' }],
  });
  expect(ok('toReq').feedback.kind).toBe('requirement');
  expect(ok('revert').feedback.kind).toBe('feedback');
  expect(ok('curate').feedback.digestUpdatedAt).toBeString();
  expect(ok('get')).toMatchObject({
    id, priority: 'high', topic: 'payroll', aiSummary: '含加班明细', relatedIds: [bug, history], contributors: ['alice', 'bob'],
  });
  expect(ok('after').counts.needsDigest).toBe(0);
  for (const key of ['priority', 'relatedIds', 'digestUpdatedAt']) expect(error(key)).toContain(key);
  expect(ok('clear').feedback).toMatchObject({ topic: null, priority: null, aiSummary: null, relatedIds: [] });
  await ctx.run([...edit, '--topic', 'abc', '--clear-topic'], { code: 1 });
  expect((await ctx.json([...edit, '--clear-topic'])).feedback.topic).toBeNull();
});

test('errors correlate by request ID across InboxClient and MCP and enforce state transitions', async () => {
  using ctx = project();
  const { store, client } = connect(ctx);
  store.upsertApp({ appId, name: 'Demo', allowedOrigins: ['*'] });
  const requestId = 'req_orders_500';
  const route = '/orders/54321';
  const { fingerprint } = store.ingestErrorEvent({
    appId, requestId, route, source: 'backend', kind: 'http_5xx', release: 'v1', status: 500,
    errorName: 'SqlError', message: 'constraint failed for 13812345678 Bearer secret_tok_999',
    stack: 'SqlError: constraint failed\n    at createOrder (/app/src/orders.ts:44:9)\n    at node_modules/hono/dist/index.js:12:3',
  }).group;
  store.ingestErrorEvent({ appId, route, source: 'frontend', kind: 'render_crash', errorName: 'TypeError', message: 'Empty order' });
  const { id } = store.createFeedback({
    submission: {
      appId, route, viewport, message: '保存报错',
      diagnostics: { consoleErrors: [], failedRequests: [{ ts: new Date().toISOString(), method: 'POST', path: route, status: 500, requestId }] },
    },
  });
  expect(store.getFeedback(id)?.diagnostics.correlatedErrors?.[0]?.fingerprint).toBe(fingerprint);
  const query = { appId, source: 'backend', status: 'open', since: '24h', limit: 5 } as const;
  const { ok, error } = await mcp(ctx, {
    all: ['errors_list', {}],
    backend: ['errors_list', query],
    detail: ['error_get', { key: fingerprint }],
    request: ['error_get', { key: requestId }],
    unknown: ['error_get', { key: 'req_missing' }],
  });
  expect(ok('all')).toMatchObject({ appId, count: 2 });
  expect(ok('all').items[0]).not.toHaveProperty('samples');
  expect(ok('backend').items).toEqual(await client.listErrors(query));
  expect(ok('backend').items).toMatchObject([{ fingerprint, route: '/orders/:id', linkedThreadIds: [id] }]);
  const flags = ['--app', appId, '--source', query.source, '--status', query.status, '--since', query.since, '--limit', '5'];
  expect((await ctx.json(['errors', 'list', ...flags])).items).toEqual(ok('backend').items);
  const group = await client.getError(requestId);
  expect((await ctx.json(['errors', 'get', requestId])).group).toEqual(group);
  expect(ok('request').group).toEqual(group);
  expect(ok('detail').group).toEqual(group);
  expect(group.samples[0]?.message).toBe('constraint failed for 13812345678 Bearer secret_tok_999');
  expect(group.samples[0]?.stack).toContain('createOrder');
  expect(group.samples[0]?.stack).not.toContain('node_modules');
  expect(error('unknown')).toContain('not found');
  const patch = { status: 'resolved', resolvedInRelease: 'v2', workOrderId: 'wo_1234' } as const;
  expect(await client.updateError(fingerprint, patch)).toMatchObject(patch);
  await expect(client.updateError(fingerprint, { status: 'ignored' })).rejects.toMatchObject({ status: 409, code: 'invalid_transition' });
  await expect(client.getError('req_missing')).rejects.toMatchObject({ status: 404, code: 'not_found' });
  await expect(client.getError('../bad')).rejects.toMatchObject({ status: 400, code: 'invalid_error_key' });
});
