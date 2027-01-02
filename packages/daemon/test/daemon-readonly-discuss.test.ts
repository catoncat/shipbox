import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { discussWorkOrder, getPendingDiscussion, isDiscussionActive, runReadOnlyInvestigation } from '../src/investigate';
import { isOutage } from '../src/intake-check-plan';
import { runReadOnlyAgent } from '../src/readonly-agent';
import { errorIssueCode } from '../src/work-order-eligibility';
import { DEFAULT_DISPATCH_POLICY, selectInvestigateModel } from '../src/policy';
import { projectIndex } from '../src/project-evidence';
import { startReadOnlyRepoMcp, verifyFileCitations } from '../src/repo-readonly-mcp';
import { parseTailscaleServeUrl } from '../src/remote-url';
import { formatDiscussionContext } from '../src/work-order-discussions';
import { createTestHarness, REAL_PNG_BYTES } from './helpers';
import { mockAcp } from './mock-acp';
import { controlApi, git, initGitRepo, silentLogger, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

function makeRepo() {
  const dir = harness.makeTempDir('ro-mcp-');
  initGitRepo(dir);
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src/orders.ts'), [
    'export function listOrders() {',
    '  const status = "open";',
    '  return status;',
    '}',
    'const apiKey = "super-secret-value";',
    'export const ok = true;',
  ].join('\n'));
  writeFileSync(path.join(dir, '.env.ts'), 'export const hidden = true;\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  // Uncommitted change must stay invisible to repo_ro MCP.
  writeFileSync(path.join(dir, 'src/orders.ts'), 'export const uncommitted = true;\n');
  writeFileSync(path.join(dir, 'src/new-untracked.ts'), 'export const untracked = true;\n');
  return dir;
}

test('repo-readonly-mcp enforces auth, 202 empty body, snapshot isolation, redaction, and call/size limits', async () => {
  const repo = makeRepo();
  const index = await projectIndex(repo);
  const mcp = startReadOnlyRepoMcp(index, { maxCalls: 4, maxResponseBytes: 400 });
  try {
    // Reject missing/wrong token
    expect((await fetch(mcp.url, { method: 'POST', body: '{}' })).status).toBe(401);

    const authHeaders = { [mcp.headers[0]!.name]: mcp.headers[0]!.value, 'Content-Type': 'application/json' };
    const rpc = (body: unknown) => fetch(mcp.url, { method: 'POST', headers: authHeaders, body: JSON.stringify(body) });

    // Empty body & notifications return 202
    expect((await fetch(mcp.url, { method: 'POST', headers: authHeaders, body: '' })).status).toBe(202);
    expect((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);

    // Initialize + tools/list
    const init = await (await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).json() as any;
    expect(init.result.serverInfo.name).toBe('repo_ro');
    const list = await (await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json() as any;
    expect(list.result.tools.map((t: any) => t.name)).toEqual(['repo_find', 'repo_grep', 'repo_read']);

    // Call 1: repo_find hides .env.ts and untracked files
    const find = await (await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'repo_find', arguments: { pattern: '.ts' } } })).json() as any;
    expect(find.result.content[0].text).toContain('src/orders.ts');
    expect(find.result.content[0].text).not.toContain('.env.ts');
    expect(find.result.content[0].text).not.toContain('new-untracked.ts');

    // Call 2: repo_grep sees committed snapshot only
    const grep = await (await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'repo_grep', arguments: { query: 'listOrders' } } })).json() as any;
    expect(grep.result.content[0].text).toContain('src/orders.ts:1');
    expect(grep.result.content[0].text).not.toContain('uncommitted');

    // Call 3: repo_read redacts sensitive line and hides uncommitted edits
    const read = await (await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'repo_read', arguments: { path: 'src/orders.ts', start: 1, end: 10 } } })).json() as any;
    expect(read.result.content[0].text).toContain('L1: export function listOrders()');
    expect(read.result.content[0].text).toContain('[REDACTED]');
    expect(read.result.content[0].text).not.toContain('super-secret-value');

    // Call 4: excluded file fails
    const bad = await (await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'repo_read', arguments: { path: '.env.ts' } } })).json() as any;
    expect(bad.result.isError).toBe(true);

    // Call 5: budget cap enforced
    const over = await (await rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'repo_find', arguments: { pattern: 'src' } } })).json() as any;
    expect(over.result.isError).toBe(true);
    expect(over.result.content[0].text).toContain('budget exhausted');
    expect(mcp.getCallCount()).toBe(4);
  } finally {
    mcp.stop();
  }
});

test('verifyFileCitations keeps real refs and removes hallucinated file/line refs', async () => {
  const repo = makeRepo();
  const index = await projectIndex(repo);
  const res = await verifyFileCitations(
    index,
    '入口在 src/orders.ts:1，越界 src/orders.ts:99，幻觉 src/ghost.ts:5，链接 https://example.com:8080/a.ts:10。',
  );
  expect(res.total).toBe(3);
  expect(res.verified).toBe(1);
  expect(res.removed).toEqual(['src/orders.ts:99', 'src/ghost.ts:5']);
  expect(res.text).toContain('src/orders.ts:1');
  expect(res.text).not.toContain('src/orders.ts:99');
  expect(res.text).not.toContain('src/ghost.ts:5');
  expect(res.text).toContain('已自动移除 2 处');
});

test('discussWorkOrder persists answers, charges triageCostCny, enforces concurrency lock, and never changes status', async () => {
  using store = new TestStore();
  const repo = makeRepo();
  const wo = store.seed('wo-disc', 'needs_human', { triageCostCny: 0.5 });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });

  const first = discussWorkOrder({
    workOrder: wo,
    question: '当前订单列表函数在哪？',
    repoRoot: repo,
    store,
    dispatch: { ...DEFAULT_DISPATCH_POLICY, economyWorkerModel: 'eco-investigate' },
    logger: silentLogger,
    investigateFn: async opts => {
      expect(opts.model).toBe('eco-investigate');
      await gate;
      return {
        ok: true, text: '在 src/orders.ts:1。', rawText: '在 src/orders.ts:1。',
        model: opts.model, accountSlot: 2, costCny: 0.3, headSha: opts.index!.sha,
        mcpCalls: 1, citations: { total: 1, verified: 1, removed: [] },
      };
    },
  });

  // Wait a microtask until lock is held
  await Promise.resolve();
  expect(isDiscussionActive(wo.id)).toBe(true);
  expect(getPendingDiscussion(wo.id)?.question).toBe('当前订单列表函数在哪？');
  using pendingApi = controlApi(store, { getPendingDiscussion });
  const pendingDetail = await pendingApi.get(`work-orders/${wo.id}`);
  const pendingData = pendingDetail.data as any;
  expect(pendingData.pendingDiscussion?.question).toBe('当前订单列表函数在哪？');
  expect(pendingData.actions.find((a: any) => a.action === 'discuss')?.blocked?.code).toBe('discussion_active');
  await expect(discussWorkOrder({
    workOrder: wo, question: '重复问', repoRoot: repo, store,
    dispatch: DEFAULT_DISPATCH_POLICY, logger: silentLogger,
  })).rejects.toMatchObject({ status: 409, code: 'discussion_active' });

  release();
  const out = await first;
  expect(isDiscussionActive(wo.id)).toBe(false);
  expect(getPendingDiscussion(wo.id)).toBeNull();
  expect(out.discussion?.answer).toBe('在 src/orders.ts:1。');
  expect(out.workOrder.status).toBe('needs_human');
  expect(out.workOrder.triageCostCny).toBe(0.8);
  expect(store.discussions.list(wo.id)).toHaveLength(1);
  expect(store.listWorkOrderEvents(wo.id).some(e => e.kind === 'discussion_completed')).toBe(true);
  expect(formatDiscussionContext(store.discussions.recent(wo.id, 2))).toContain('在 src/orders.ts:1。');

  // Verify HTTP API returns discussions
  using api = controlApi(store);
  const detail = await api.get(`work-orders/${wo.id}`);
  expect(detail.status).toBe(200);
  expect(detail.data.discussions).toHaveLength(1);
  expect(selectInvestigateModel({ ...DEFAULT_DISPATCH_POLICY, investigateModel: 'custom-inv', economyWorkerModel: 'eco' }, 'triage')).toBe('custom-inv');
});

test('what the owner said stays in the order when the AI fails to answer, and asking again answers it', async () => {
  using store = new TestStore();
  const repo = makeRepo(), wo = store.seed('wo-lost', 'needs_human');
  const saved = () => store.discussions.list(wo.id).map(d => [d.question, d.answer, d.files ?? []]);
  let during: unknown;
  const ask = (question: string, answer: string, files?: string[]) => discussWorkOrder({
    workOrder: wo, question, files, mayStart: true, repoRoot: repo, store, dispatch: DEFAULT_DISPATCH_POLICY, logger: silentLogger,
    investigateFn: async ({ model, index }) => {
      during = saved();
      return { ok: !!answer, text: answer, rawText: answer, model, accountSlot: null, costCny: 0.1, headSha: index!.sha, mcpCalls: 0, citations: { total: 0, verified: 0, removed: [] }, error: answer ? undefined : 'quota' };
    },
  });

  await expect(ask('全面开放排名', '', ['/tmp/七列.png'])).rejects.toMatchObject({ code: 'discuss_failed' });
  expect(store.operatorNotes.list(wo.id)).toHaveLength(0);
  expect(store.getWorkOrder(wo.id)!.triageCostCny).toBe(0.1);
  expect(store.listWorkOrderEvents(wo.id)).toContainEqual(expect.objectContaining({
    kind: 'discussion_failed', costCny: 0.1, error: 'quota',
  }));
  expect(during).toEqual([['全面开放排名', '', ['/tmp/七列.png']]]);
  expect(saved()).toEqual([['全面开放排名', '', ['/tmp/七列.png']]]);
  // A worker that starts now still learns what the owner decided.
  expect(formatDiscussionContext(store.discussions.recent(wo.id))).toContain('全面开放排名');

  await ask('全面开放排名', '好的。');
  expect(saved()).toEqual([['全面开放排名', '好的。', ['/tmp/七列.png']]]);
  await ask('全面开放排名', '已经说过。');
  expect(saved()).toHaveLength(2);

  const freeWo = store.seed('wo-free-fail', 'needs_human');
  await expect(discussWorkOrder({
    workOrder: freeWo, question: '未计费失败', repoRoot: repo, store, dispatch: DEFAULT_DISPATCH_POLICY, logger: silentLogger,
    investigateFn: async ({ model, index }) => ({
      ok: false, text: '', rawText: '', model, accountSlot: null, costCny: null, headSha: index!.sha,
      mcpCalls: 0, citations: { total: 0, verified: 0, removed: [] }, error: 'quota_before_bill',
    }),
  })).rejects.toMatchObject({ code: 'discuss_failed' });
  expect(store.listWorkOrderEvents(freeWo.id).filter(e => e.kind === 'discussion_failed')).toHaveLength(0);
});

test('a message in a finished order is answered when it only asks, and starts the work when it asks for more or gets no answer', async () => {
  using store = new TestStore();
  const repo = makeRepo(), prompts: string[] = [], started: string[] = [];
  store.seed('wo-done', 'shipped', { workerSummary: '排名改为按总分排序。', triageCostCny: 1 });
  let reply = '';
  using api = controlApi(store, {
    onRunAcpWorker: async id => { started.push(id); return { started: true, workOrder: store.getWorkOrder(id)! }; },
    onDiscussWorkOrder: (id, opts) => discussWorkOrder({
      ...opts, workOrder: store.getWorkOrder(id)!, question: opts.body, repoRoot: repo, store, dispatch: DEFAULT_DISPATCH_POLICY, logger: silentLogger,
      investigateFn: async ({ model, index, blocks }) => {
        prompts.push(JSON.stringify(blocks));
        return { ok: !!reply, text: reply, rawText: reply, model, accountSlot: null, costCny: 0.1, headSha: index!.sha, mcpCalls: 0, citations: { total: 0, verified: 0, removed: [] } };
      },
    }),
  });
  const send = (body: string, answer: string) => { reply = answer; return api.post('work-orders/wo-done/discuss', { body, mayStart: true }); };
  const kept = () => ({ asked: store.discussions.list('wo-done').map(d => [d.question, d.answer]), notes: store.operatorNotes.list('wo-done').map(n => n.body), started: started.length });

  expect((await send('现在按什么排？', '按总分排。')).data).toMatchObject({ discussion: { answer: '按总分排。' }, workOrder: { status: 'shipped' } });
  expect(prompts[0]).toContain('排名改为按总分排序。');
  expect(kept()).toEqual({ asked: [['现在按什么排？', '按总分排。']], notes: [], started: 0 });

  expect((await send('改成按均单排', 'START_WORK')).data).toMatchObject({ dispatched: true, note: { body: '改成按均单排' } });
  expect((await send('还是不对', '')).data).toMatchObject({ dispatched: true });
  expect(kept()).toEqual({ asked: [['现在按什么排？', '按总分排。']], notes: ['改成按均单排', '还是不对'], started: 2 });
  expect(store.getWorkOrder('wo-done')!.triageCostCny).toBeCloseTo(1.3);
  const discEvents = store.listWorkOrderEvents('wo-done').filter(e => e.kind === 'discussion_completed');
  expect(discEvents).toHaveLength(3);
  expect(discEvents.map(e => e.costCny)).toEqual([0.1, 0.1, 0.1]);
});

test('a message in an idea starts work only on explicit START_WORK, checks repo, converts to feedback, and never starts on empty reply', async () => {
  using store = new TestStore();
  const repo = makeRepo(), prompts: string[] = [], started: string[] = [];
  store.seed('wo-idea', 'collected', { kind: 'requirement', track: 'C', triageCostCny: 0.2 });
  let reply = '';
  let boundRepo: string | null = repo;
  using api = controlApi(store, {
    resolveRepoRoot: () => boundRepo,
    onRunAcpWorker: async id => { started.push(id); return { started: true, workOrder: store.getWorkOrder(id)! }; },
    onDiscussWorkOrder: (id, opts) => discussWorkOrder({
      ...opts, workOrder: store.getWorkOrder(id)!, question: opts.body, repoRoot: repo, store, dispatch: DEFAULT_DISPATCH_POLICY, logger: silentLogger,
      investigateFn: async ({ model, index, blocks }) => {
        prompts.push(JSON.stringify(blocks));
        return { ok: !!reply, text: reply, rawText: reply, model, accountSlot: null, costCny: 0.1, headSha: index!.sha, mcpCalls: 0, citations: { total: 0, verified: 0, removed: [] } };
      },
    }),
  });
  const send = (body: string, answer: string) => { reply = answer; return api.post('work-orders/wo-idea/discuss', { body, mayStart: true }); };

  // Pure discussion stays an idea and uses the strict idea prompt.
  const q1 = await send('这个按钮改成什么好？', '建议改成「开始开发」。');
  expect(q1.status).toBe(200);
  expect(q1.data).toMatchObject({ discussion: { answer: '建议改成「开始开发」。' }, workOrder: { kind: 'requirement', status: 'collected' } });
  expect(prompts[0]).toContain('这是一条想法，目前只是只读讨论、不改代码');
  expect(started).toEqual([]);

  // Empty AI reply in an idea must NOT trigger work (strictly unlike finished orders).
  const empty = await send('我再想想', '');
  expect(empty.status).toBe(502);
  expect(empty.data).toMatchObject({ code: 'discuss_failed' });
  expect(store.getWorkOrder('wo-idea')).toMatchObject({ kind: 'requirement', status: 'collected' });
  expect(store.operatorNotes.list('wo-idea')).toHaveLength(0);
  expect(started).toEqual([]);

  // Explicit START_WORK when repository is unbound holds the note without converting the idea.
  boundRepo = null;
  const noRepo = await send('按你推荐的来', 'START_WORK');
  expect(noRepo.status).toBe(200);
  expect(noRepo.data).toMatchObject({ dispatched: false, workOrder: { kind: 'requirement', status: 'collected' } });
  expect(noRepo.data.message).toContain('代码仓库');
  expect(started).toEqual([]);

  // Explicit START_WORK with repository bound converts to feedback/queued and dispatches the worker.
  boundRepo = repo;
  const go = await send('按你推荐的来，现在开工', 'START_WORK');
  expect(go.status).toBe(200);
  expect(go.data).toMatchObject({ dispatched: true, note: { body: '按你推荐的来，现在开工' }, workOrder: { kind: 'feedback', status: 'queued', track: 'B' } });
  expect(started).toEqual(['wo-idea']);
  expect(store.getWorkOrder('wo-idea')).toMatchObject({ kind: 'feedback', status: 'queued', track: 'B' });
});

test('a question and its follow-up reach the AI with readable copies of the attached files', async () => {
  using store = new TestStore();
  const repo = makeRepo(), homeDir = harness.makeTempDir('ask files');
  for (const id of ['wo-ask', 'wo-other']) store.seed(id, 'needs_human');
  const seen: { text: string; files: Record<string, string> }[] = [];
  const fake = mockAcp(({ prompt, sendUpdate }) => {
    const text = JSON.stringify(prompt), files: Record<string, string> = {};
    for (const [, file] of text.matchAll(/\\"(\/[^"\\]+)\\"/g)) if (existsSync(file!)) files[path.basename(file!)] = readFileSync(file!, 'latin1');
    seen.push({ text, files });
    sendUpdate('看到了附件。');
    return {};
  });
  using api = controlApi(store, {
    homeDir,
    onDiscussWorkOrder: (id, opts) => discussWorkOrder({
      ...opts, workOrder: store.getWorkOrder(id)!, question: opts.body, repoRoot: repo, store, homeDir, agyBin: '/mock/agy',
      dispatch: { ...DEFAULT_DISPATCH_POLICY, modelRoutes: { investigate: { runner: 'agy-acp', model: 'gemini-example' } } }, logger: silentLogger,
      investigateFn: input => runReadOnlyInvestigation({ ...input, spawnImpl: fake.spawnImpl }),
    }),
  });
  const upload = async (name: string, bytes: Uint8Array) =>
    (await api.post('work-orders/wo-ask/note-assets', { name, data: Buffer.from(bytes).toString('base64') })).data.assetId as string;
  const png = await upload('页面.png', REAL_PNG_BYTES);
  const first = await upload('步骤.csv', Buffer.from('first')), second = await upload('步骤.csv', Buffer.from('second'));
  const ask = (body: string, assetIds: string[], id = 'wo-ask') => api.post(`work-orders/${id}/discuss`, { body, assetIds });

  expect(await ask('这是什么？', [png], 'wo-other')).toMatchObject({ status: 400, data: { code: 'asset_not_found' } });
  expect((await ask('这是什么？', [png, first])).status).toBe(200);
  expect((await ask('和这份比呢？', [second])).status).toBe(200);
  const image = Buffer.from(REAL_PNG_BYTES).toString('latin1');
  expect(seen.map(s => s.files)).toEqual([
    { '1-页面.png': image, '2-步骤.csv': 'first' },
    { '1-页面.png': image, '2-步骤.csv': 'first', '3-步骤.csv': 'second' },
  ]);
  // The agent has no permission outside its own directory, so it must not be sent there.
  expect(seen.some(s => s.text.includes(homeDir))).toBe(false);

  const { discussions, screenshotUrls } = (await api.get('work-orders/wo-ask')).data as any;
  expect(discussions.map((d: any) => [d.question, d.files.length])).toEqual([['这是什么？', 2], ['和这份比呢？', 1]]);
  expect(screenshotUrls.map((shot: any) => shot.label)).toEqual(['提问图片 #1']);
  expect((await fetch(screenshotUrls[0].url)).headers.get('content-type')).toBe('image/png');

  rmSync(path.join(homeDir, '.local/state/shipbox/note-files'), { recursive: true });
  expect((await ask('文件清理后还能问吗？', [])).status).toBe(200);
});

test('repo-readonly-mcp accepts common alias args and string line numbers for pagination', async () => {
  const dir = harness.makeTempDir('ro-mcp-page-');
  initGitRepo(dir);
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src/long.ts'), Array.from({ length: 200 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join('\n'));
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'long');
  const index = await projectIndex(dir);
  const mcp = startReadOnlyRepoMcp(index, { maxCalls: 10, maxResponseBytes: 12_288 });
  try {
    const authHeaders = { [mcp.headers[0]!.name]: mcp.headers[0]!.value, 'Content-Type': 'application/json' };
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(mcp.url, {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const json = await res.json() as any;
      return json.result.content[0].text as string;
    };
    const paged = await call('repo_read', { path: 'src/long.ts', startLine: '151', endLine: '175' });
    expect(paged).toContain('lines 151-175 of 200');
    expect(paged).toContain('L151: export const line_151 = 151;');
    expect(paged).toContain('L175: export const line_175 = 175;');
    expect(paged).toContain('start=176');

    const grepAlias = await call('repo_grep', { pattern: 'line_160', path: 'src' });
    expect(grepAlias).toContain('src/long.ts:160');

    const findAlias = await call('repo_find', { query: 'long' });
    expect(findAlias).toContain('src/long.ts');
  } finally {
    mcp.stop();
  }
});

test('parseTailscaleServeUrl resolves matching local port without hardcoding hosts', () => {
  const sample = JSON.stringify({
    TCP: { 443: { HTTPS: true }, 8081: { HTTP: true }, 8082: { HTTP: true }, 8447: { HTTPS: true } },
    Web: {
      'box.example.ts.net:8081': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4195' } } },
      'box.example.ts.net:8082': { Handlers: { '/': { Proxy: 'http://127.0.0.1:6000' } } },
      'box.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:5173' } } },
      'box.example.ts.net:8447': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4195/' } } },
    },
  });
  expect(parseTailscaleServeUrl(sample, 4195)).toBe('https://box.example.ts.net:8447/console/');
  expect(parseTailscaleServeUrl(sample, 5173)).toBe('https://box.example.ts.net/console/');
  expect(parseTailscaleServeUrl(sample, 6000)).toBeNull();
  expect(parseTailscaleServeUrl(sample, 9999)).toBeNull();
  expect(parseTailscaleServeUrl('not-json', 4195)).toBeNull();
});

test('runReadOnlyAgent wires repo_ro MCP for agy-acp and does not misclassify empty/cancelled replies as provider outages', async () => {
  const repo = makeRepo();
  const homeDir = harness.makeTempDir('ro-agent-home-');
  const acp = mockAcp(async turn => {
    turn.sendUpdate('{"verdict":"confirmed"}');
    return {};
  });
  const reply = await runReadOnlyAgent({
    runner: 'agy-acp',
    model: 'gemini-4-neon-medium',
    appId: 'app',
    cwd: repo,
    homeDir,
    agyBin: 'agy',
    blocks: [{ type: 'text', text: 'check this' }],
    systemPrompt: 'check rules',
    timeoutMs: 10_000,
    idleTimeoutMs: 5_000,
    spawnImpl: acp.spawnImpl,
    executionResolver: async () => ({
      source: 'default', model: 'gemini-4-neon-medium', bin: 'agy', env: {}, slot: 1, exhausted: false,
    }),
  });
  expect(reply.text).toBe('{"verdict":"confirmed"}');
  const newSession = acp.frames.find(f => f.method === 'session/new') as any;
  expect(newSession.params.mcpServers).toHaveLength(1);
  expect(newSession.params.mcpServers[0].name).toBe('repo_ro');
  expect(newSession.params._meta.antigravity.systemPrompt.append).toContain('repo_ro');

  const cancelledAcp = mockAcp(async () => ({ text: '', stopReason: 'cancelled' } as any));
  let caught: Error | null = null;
  try {
    await runReadOnlyAgent({
      runner: 'agy-acp',
      model: 'gemini-4-neon-medium',
      appId: 'app',
      cwd: repo,
      homeDir,
      agyBin: 'agy',
      blocks: [{ type: 'text', text: 'check this' }],
      systemPrompt: 'check rules',
      timeoutMs: 10_000,
      idleTimeoutMs: 5_000,
      spawnImpl: cancelledAcp.spawnImpl,
      executionResolver: async () => ({
        source: 'default', model: 'gemini-4-neon-medium', bin: 'agy', env: {}, slot: 1, exhausted: false,
      }),
    });
  } catch (err) {
    caught = err as Error;
  }
  expect(caught?.message).toContain('turn cancelled (empty reply)');
  expect(errorIssueCode(caught!.message)).toBe('failed');
  expect(isOutage(caught!.message)).toBe(false);
});

test('runReadOnlyAgent reports partial usage when aborted mid-run on a streaming CLI runner', async () => {
  const repo = makeRepo();
  const homeDir = harness.makeTempDir('ro-abort-cost-');
  const controller = new AbortController();
  const encoder = new TextEncoder();
  let killed = false;
  let closeStdout: (() => void) | undefined;
  const exited = Promise.withResolvers<number>();
  const partial: Array<{ model: string; sessionId: string | null; costCny: number | null }> = [];
  const spawnImpl = () => {
    const stdout = new ReadableStream<Uint8Array>({
      start(ctrl) {
        closeStdout = () => { try { ctrl.close(); } catch {} };
        ctrl.enqueue(encoder.encode(JSON.stringify({ type: 'session', id: 'pi-sess-abort' }) + '\n'));
        ctrl.enqueue(encoder.encode(JSON.stringify({
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'inspecting...' }],
            stopReason: 'toolUse',
            usage: { cost: { total: 0.25 } },
          },
        }) + '\n'));
        setTimeout(() => controller.abort(new Error('stale input')), 25);
      },
    });
    return {
      stdin: { write() {}, flush() {}, end() {} },
      stdout,
      stderr: null,
      exited: exited.promise,
      kill() {
        killed = true;
        closeStdout?.();
        exited.resolve(143);
      },
    };
  };

  await expect(runReadOnlyAgent({
    runner: 'pi',
    model: 'railway/codex/gpt-5',
    appId: 'app',
    cwd: repo,
    homeDir,
    blocks: [{ type: 'text', text: 'check this' }],
    systemPrompt: 'check rules',
    timeoutMs: 10_000,
    idleTimeoutMs: 5_000,
    signal: controller.signal,
    onPartialUsage: usage => partial.push(usage),
    spawnImpl,
  })).rejects.toThrow('Aborted by signal');

  expect(killed).toBe(true);
  expect(partial).toHaveLength(1);
  expect(partial[0]).toMatchObject({ model: 'railway/codex/gpt-5', sessionId: 'pi-sess-abort' });
  expect(partial[0]!.costCny).toBeGreaterThan(0);
});
