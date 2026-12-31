import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalizeErrorTemplate, normalizeMessageTemplate, parseErrorEventIngest } from '@shipbox/core';
import { createInboxApp } from '../../server/src/app';
import { ErrorDesk, selectErrorDeskModel } from '../src/error-desk';
import { hydrateAppIncidents, parseErrorDeskOutput, shouldRunErrorDesk } from '../src/error-desk-prompt';
import type { ErrorDeskStatus, ErrorIncident, MutedErrorItem } from '../src/error-desk-types';
import { DEFAULT_BOARD_ERROR_WINDOW_DAYS, listErrorFamilies, type ErrorFamily } from '../src/error-families';
import { extractErrorConclusion, formatErrorPrecedentsBlock, listErrorPrecedents } from '../src/error-precedents';
import { createInboxAdminClient } from '../src/inbox-client';
import { buildCheckPrompt } from '../src/intake-check-protocol';
import { scanInputs } from '../src/intake-sources';
import { resolvePolicyForApp } from '../src/policy';
import { prepareWorkerPromptContext } from '../src/worker-prompt';
import { controlApi, TestStore } from './worker-fixture';

const silentLogger = { info() {}, warn() {}, error() {} };

function fakeSpawn(reply: string, costUsd = 0.001) {
  let calls = 0;
  const spawnImpl = () => {
    calls += 1;
    const line = JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: reply }],
        usage: { cost: { total: costUsd } },
      },
    }) + '\n';
    return {
      stdin: { write() {}, flush() {}, end() {} },
      stdout: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(line));
          controller.close();
        },
      }),
      stderr: null,
      exited: Promise.resolve(0),
      kill() {},
    };
  };
  return { spawnImpl, calls: () => calls };
}

test('Layer 0 source fingerprinting collapses request ids & build hashes while preserving semantic identifiers', () => {
  const a = normalizeMessageTemplate('gpt-image-2 req_f712cd34e3 #1 故事线 1 (1): invalid_input_fidelity_model');
  const b = normalizeMessageTemplate('gpt-image-2 req_ab98ef10a2 #9 另一任务 (9): invalid_input_fidelity_model');
  expect(a).toBe(b);
  expect(a).toContain('invalid_input_fidelity_model');
  expect(normalizeMessageTemplate('Failed to fetch module: /assets/Cart-C5wasU3c.js'))
    .toBe(normalizeMessageTemplate('Failed to fetch module: /assets/Cart-Dk29sLq1.js'));

  // Regression: digit-heavy request IDs like req_2847392a (or legacy DB rows already stored as req_<num>a) must collapse identically.
  const liveJob = normalizeMessageTemplate('gemini-nano-banana-3 req_2847392a #1 z1-5 (2)_晴雪生欢: 上游请求超时');
  const legacyJob = canonicalizeErrorTemplate('gemini-nano-banana-<num> req_<num>a #<num> z1-<num> (<num>)_晴雪生欢: 上游请求超时');
  expect(liveJob).toBe('gemini-nano-banana-<num> <id>: 上游请求超时');
  expect(legacyJob).toBe(liveJob);
  // Real semantic identifiers like http_5xx stay untouched.
  expect(canonicalizeErrorTemplate('http_<num>xx error_v<num>')).toBe('http_<num>xx error_v<num>');
});

test('selectErrorDeskModel prefers explicit economy model, then cheap fast catalog model', () => {
  expect(selectErrorDeskModel(
    { runner: 'pi', economyWorkerModel: 'google/gemini-2.5-flash' },
    'anthropic/claude-sonnet-4-6',
    ['anthropic/claude-opus-4-6', 'google/gemini-2.5-flash-lite'],
  )).toBe('google/gemini-2.5-flash');

  expect(selectErrorDeskModel(
    { runner: 'agy-acp', economyWorkerModel: null },
    'gemini-2.5-pro',
    ['gemini-2.5-pro', 'gemini-2.5-flash-lite', 'gemini-2.5-flash'],
  )).toBe('gemini-2.5-flash-lite');

  expect(selectErrorDeskModel(
    { runner: 'claude', economyWorkerModel: null },
    'claude-sonnet-4-6',
    ['claude-opus-4-6', 'claude-haiku-4-5'],
  )).toBe('claude-haiku-4-5');
});

test('parseErrorDeskOutput & hydrateAppIncidents enforce fact fidelity, safety wake-up, and linked order verification', () => {
  const fam = (id: string, overrides: Partial<ErrorFamily> = {}): ErrorFamily => ({
    id, fingerprint: 'fp_' + id, appId: 'app', source: 'backend', title: 'raw ' + id,
    routes: ['/api/' + id], count: 5, count15m: 0, uniqueSessions15m: 0, lastRelease: 'v1',
    firstSeenAt: '2026-12-29T00:00:00Z', lastSeenAt: '2026-12-29T01:00:00Z', ...overrides,
  });
  const parsed = parseErrorDeskOutput(JSON.stringify({
    incidents: [
      { lane: 'linked', title: '重复问题', cause: '同因', recommendation: '看原单', priority: 10, familyIds: ['f1', 'invented'], linkedWorkOrderId: 'wo_gone' },
      { lane: 'noise', title: '偶发断网', cause: '网络抖动', recommendation: '观察', priority: 90, familyIds: ['f2', 'f1'], linkedWorkOrderId: null },
    ],
  }), new Set(['f1', 'f2', 'f3']), new Set(['wo_live']));

  // Invented familyId dropped, duplicate f1 kept only once, invalid linkedWorkOrderId downgraded to fix.
  expect(parsed).toHaveLength(2);
  expect(parsed[0]).toMatchObject({ lane: 'fix', familyIds: ['f1'], linkedWorkOrderId: null });
  expect(parsed[1]).toMatchObject({ lane: 'noise', familyIds: ['f2'] });

  const hydrated = hydrateAppIncidents('app', [
    fam('f1', { count: 10, count15m: 0 }),
    fam('f2', { count: 12, count15m: 5, uniqueSessions15m: 3 }), // surged!
    fam('f3', { count: 2, count15m: 0 }), // missed by model!
  ], {
    appId: 'app', triggerSignature: 'sig', incidents: parsed, model: 'fast', costCny: 0.01,
    generatedAt: '2026-12-29T01:00:00Z', error: null, errorAt: null,
  }, new Map());

  // f2 surged in 15m -> auto-woken from noise to fix and ranked #1; f3 never silently dropped!
  expect(hydrated.map(i => [i.familyIds, i.lane, i.aiOrganized])).toEqual([
    [['f2'], 'fix', true],
    [['f1'], 'fix', true],
    [['f3'], 'fix', false],
  ]);
});

test('Error Desk clusters upstream waves, shields Layer 2 check quota, syncs promoted/muted states, and tracks budget', async () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'errdesk-'));
  const origin = 'https://example.test', adminToken = 'local-errdesk-admin';
  const cloud = createInboxApp({
    dataDir: homeDir, adminToken,
    initialApps: ['atlas', 'canvas'].map(appId => ({ appId, name: appId, allowedOrigins: [origin] })),
  });
  const inbox = createInboxAdminClient(origin, adminToken, ((url: string, init?: RequestInit) => cloud.app.request(url, init)) as typeof fetch);
  using store = new TestStore();
  const now = Date.now();
  const agoMin = (m: number) => new Date(now - m * 60_000).toISOString();

  const ingest = (appId: string, fields: object) => cloud.store.ingestErrorEvent(parseErrorEventIngest({
    appId, source: 'backend', kind: 'http_5xx', errorName: 'HTTP 502', route: '/api/health', release: 'v1',
    ts: agoMin(2), ...fields,
  }));

  try {
    // Atlas has a 502 wave across three endpoints and one network failure. Canvas has 39 parameter errors.
    for (let i = 0; i < 6; i++) ingest('atlas', { route: '/api/health', message: 'GET /api/health failed with HTTP 502', sessionHash: 's' + (i % 2) });
    for (let i = 0; i < 5; i++) ingest('atlas', { route: '/api/inference', message: 'POST /api/inference failed with HTTP 502', sessionHash: 's1' });
    for (let i = 0; i < 4; i++) ingest('atlas', { route: '/api/atlas/render', message: 'Upstream service temporarily unavailable', ts: agoMin(45) });
    ingest('atlas', { source: 'frontend', kind: 'network_fail', errorName: 'TypeError', route: '/home', message: 'TypeError: Failed to fetch', ts: agoMin(60) });
    for (let i = 0; i < 39; i++) {
      ingest('canvas', {
        errorName: 'InvalidParamError', route: '/api/generate',
        message: "gpt-image-2: invalid_input_fidelity_model. The model does not support 'input_fidelity'",
        sessionHash: 'u' + (i % 4), ts: agoMin(3),
      });
    }

    const atlasFams = (await listErrorFamilies(inbox.errors!, ['atlas'])).items;
    const canvasFams = (await listErrorFamilies(inbox.errors!, ['canvas'])).items;
    const atlasWaveIds = atlasFams.filter(f => !f.title.includes('Failed to fetch')).map(f => f.id);
    const atlasNoiseId = atlasFams.find(f => f.title.includes('Failed to fetch'))!.id;
    const canvasBugId = canvasFams[0]!.id;

    let responseForApp: Record<string, string> = {
      atlas: JSON.stringify({
        incidents: [
          {
            lane: 'upstream', title: '第三方推理与网关 502 波动', cause: '上游服务短暂不可用导致多接口 502',
            recommendation: '观察是否持续，无需改代码', priority: 20, familyIds: atlasWaveIds, linkedWorkOrderId: null,
          },
          {
            lane: 'noise', title: '单次前端断网', cause: '用户端网络瞬断',
            recommendation: '自动收纳', priority: 90, familyIds: [atlasNoiseId], linkedWorkOrderId: null,
          },
        ],
      }),
      canvas: JSON.stringify({
        incidents: [
          {
            lane: 'fix', title: '生图接口传入模型不支持的 input_fidelity 参数', cause: '参数不兼容导致 39 次生图失败',
            recommendation: '移除该模型分支的 input_fidelity 参数', priority: 5, familyIds: [canvasBugId], linkedWorkOrderId: null,
          },
        ],
      }),
    };

    let currentApp = 'atlas';
    const spawnCalls: string[] = [];
    const desk = new ErrorDesk({
      store,
      inbox: inbox.errors!,
      homeDir,
      listApps: () => ['atlas', 'canvas'],
      resolvePolicy: appId => resolvePolicyForApp({
        mode: 'acp-triage',
        triage: { enabled: true, engine: 'runner', autoCheck: true },
        dispatch: { runner: 'pi', economyWorkerModel: 'google/gemini-2.5-flash' },
      }, appId),
      spawnImpl: (_cmd, opts) => {
        const promptFile = opts.env?.SHIPBOX_PROMPT_FILE;
        const promptText = promptFile ? require('node:fs').readFileSync(promptFile, 'utf8') : '';
        currentApp = promptText.includes('项目：canvas') ? 'canvas' : 'atlas';
        spawnCalls.push(currentApp);
        return fakeSpawn(responseForApp[currentApp]!, 0.002).spawnImpl();
      },
      cooldownMs: 5 * 60_000,
      logger: silentLogger,
    });

    // Organize both apps via cheap text-only agent.
    await desk.organizeNow();
    expect(spawnCalls).toEqual(['atlas', 'canvas']);

    // Steady-state cooldown: immediate second runOnce makes 0 calls!
    expect(await desk.runOnce()).toBeNull();
    expect(spawnCalls).toHaveLength(2);

    // Cost is recorded into Shipbox's shared automatic daily budget.
    expect(store.runs.automaticCostSince(new Date(now - 3600_000).toISOString())).toBeGreaterThan(0);

    // Layer 2 check scan: atlas's upstream wave & noise are SKIPPED (0 check quota spent), canvas's fix defect ENTERS!
    const atlasDue = await scanInputs({ store, inbox, listCloudFeedback: async () => [], errorDesk: desk, logger: silentLogger }, 'atlas', now);
    expect(atlasDue).toEqual([]);
    const canvasDue = await scanInputs({ store, inbox, listCloudFeedback: async () => [], errorDesk: desk, logger: silentLogger }, 'canvas', now);
    expect(canvasDue).toHaveLength(1);
    expect(canvasDue[0]!.kind).toBe('error');

    // Board HTTP API returns hydrated, prioritized incidents with 0 LLM calls.
    using api = controlApi(store, {
      errorInbox: inbox.errors,
      errorDesk: desk,
      loadConfig: () => ({ repoPaths: { atlas: '/atlas', canvas: '/canvas' } }),
    });
    const board = (await api.get('errors')).data as unknown as {
      incidents: ErrorIncident[]; muted: MutedErrorItem[]; badgeCount: number; deskStatus: ErrorDeskStatus;
    };
    expect(spawnCalls).toHaveLength(2); // 0 LLM calls on GET /api/errors!
    expect(board.incidents.map(i => [i.appId, i.lane, i.ongoing, i.count, i.members.length])).toEqual([
      ['canvas', 'fix', true, 39, 1],
      ['atlas', 'upstream', true, 15, 3],
      ['atlas', 'noise', false, 1, 1],
    ]);
    // Homepage badge excludes noise (counts only fix + ongoing upstream = 2).
    expect(board.badgeCount).toBe(2);

    // Promoting the canvas incident creates a work order with human-readable title and removes it from the unbilled drawer!
    const canvasInc = board.incidents[0]!;
    const promoted = await api.post(`errors/${canvasInc.primaryFingerprint}/promote`, {
      familyIds: canvasInc.familyIds, title: canvasInc.title, cause: canvasInc.cause,
    });
    expect(promoted.status).toBe(200);
    expect(store.getWorkOrder(promoted.data.workOrderId as string)?.title).toBe(canvasInc.title);

    const afterPromote = (await api.get('errors')).data as unknown as { incidents: ErrorIncident[]; badgeCount: number };
    expect(afterPromote.incidents.some(i => i.appId === 'canvas')).toBe(false);
    expect(afterPromote.badgeCount).toBe(1);

    // Muting atlas's 3-member upstream wave for 'release' mutes all 3 families at once and is restorable.
    const atlasWave = afterPromote.incidents.find(i => i.lane === 'upstream')!;
    const muteRes = await api.post(`errors/${atlasWave.primaryFingerprint}/resolve`, {
      mode: 'release', familyIds: atlasWave.familyIds, title: atlasWave.title,
    });
    expect(muteRes.data.muted).toBe(3);
    const afterMute = (await api.get('errors')).data as unknown as { incidents: ErrorIncident[]; muted: MutedErrorItem[]; badgeCount: number };
    expect(afterMute.badgeCount).toBe(0);
    expect(afterMute.muted).toHaveLength(3);

    // Unmuting restores the family; and a new release (v2) also wakes a release-muted family automatically!
    ingest('atlas', { route: '/api/health', message: 'GET /api/health failed with HTTP 502', release: 'v2', ts: agoMin(0.5) });
    const afterRegression = (await api.get('errors?app=atlas')).data as unknown as { incidents: ErrorIncident[] };
    expect(afterRegression.incidents.some(i => i.routes.includes('/api/health'))).toBe(true);

    // Manual unmute removes local mute rule.
    const remainingMuted = afterMute.muted.find(m => m.familyId !== atlasWave.familyIds[0])!;
    expect((await api.post(`errors/${remainingMuted.familyId}/unmute`)).data.unmuted).toBe(true);

    // Trigger check: crossing magnitude tier wakes up Error Desk after cooldown.
    const snap = store.errorDesk.getSnapshot('canvas');
    expect(shouldRunErrorDesk(snap, canvasFams, [], now + 10 * 60_000)).toBe(false);
    const surged = [{ ...canvasFams[0]!, count: 55 }];
    expect(shouldRunErrorDesk(snap, surged, [], now + 10 * 60_000)).toBe(true);
  } finally {
    cloud.store.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test('prior error handling memory feeds Error Desk, IntakeCheck, and Worker across similar errors and languages', async () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'errdesk-prec-'));
  const origin = 'https://example.test', adminToken = 'local-errdesk-prec';
  const cloud = createInboxApp({
    dataDir: homeDir, adminToken,
    initialApps: [{ appId: 'demo-hub', name: 'demo-hub', allowedOrigins: [origin] }],
  });
  const inbox = createInboxAdminClient(origin, adminToken, ((url: string, init?: RequestInit) => cloud.app.request(url, init)) as typeof fetch);
  using store = new TestStore();
  const now = Date.now();
  const isoAgoHours = (h: number) => new Date(now - h * 3600_000).toISOString();

  try {
    // 1. Seed real-world prior dispositions in work_orders + error_mutes.
    store.seed('wo_err_oldchunk11111111', 'shipped', {
      appId: 'demo-hub',
      title: '旧版页面按需加载分片失败',
      resolutionKind: 'answered_no_code',
      workerSummary: '- 调查发现旧页面在发布 6 天后才加载旧分片。\n\nUSER_SUMMARY: 该问题为旧版本页面缓存过期引起的历史加载失败，线上已具备自动刷新恢复机制，无需修改代码。\n\n[无需改代码 · 已结单]',
      updatedAt: isoAgoHours(3),
    });
    store.seed('wo_err_gateway22222222', 'dropped', {
      appId: 'demo-hub',
      title: 'POST /v1beta/models/gemini:generateContent failed with HTTP 503',
      triageRoute: 'ignore',
      triageReason: '[核查] 不属实：浏览器直连外部上游网关短暂不可用',
      triageSummary: '该请求由浏览器直连外部上游网关，并非本应用后端路由。\nsrc/proxy.ts:42 `const url = upstreamUrl;`',
      updatedAt: isoAgoHours(5),
    });
    // Noise that must NOT pollute precedents: merged duplicate & inbox-closed drop & silent drop.
    store.seed('wo_err_merged33333333', 'dropped', {
      appId: 'demo-hub', title: 'duplicate', triageRoute: 'merge', triageReason: '[核查] 与 wo_err_gateway22222222 同因', updatedAt: isoAgoHours(2),
    });
    store.seed('wo_err_inbox44444444', 'dropped', {
      appId: 'demo-hub', title: 'closed in inbox', triageReason: '错误已在收件箱关闭', updatedAt: isoAgoHours(1),
    });
    // Multi-episode family: older episode should be deduplicated in favor of newer episode.
    store.seed('wo_err_retry55555555', 'shipped', {
      appId: 'demo-hub', title: 'ERP 503 old', resolutionKind: 'deployed',
      workerSummary: 'USER_SUMMARY: 旧一轮已加退避重试。', updatedAt: isoAgoHours(48),
    });
    store.seed('wo_err_retry55555555_2', 'shipped', {
      appId: 'demo-hub', title: 'ERP 503 latest', resolutionKind: 'answered_no_code',
      workerSummary: 'USER_SUMMARY: 近期线上无复现，退避重试已覆盖，无需改动。', updatedAt: isoAgoHours(2),
    });
    store.errorDesk.mute({
      familyId: 'fam_muted_abort', appId: 'demo-hub', fingerprint: 'fp_muted_abort',
      title: '页面切换主动取消旧请求', mode: 'forever', nowMs: now,
    });

    // Cross-language query (English raw error vs Chinese-titled precedent): still surfaces the no_code precedent!
    const prec = listErrorPrecedents(store, 'demo-hub', {
      query: 'Failed to fetch dynamically imported module: /assets/ReportDrawer-Ab12Cd34.js',
      nowMs: now,
    });
    expect(prec.precedents.map(p => [p.workOrderId, p.outcome])).toEqual([
      ['wo_err_gateway22222222', 'rejected'],
      ['wo_err_retry55555555_2', 'no_code'],
      ['wo_err_oldchunk11111111', 'no_code'],
    ]);
    expect(prec.precedents.find(p => p.workOrderId === 'wo_err_oldchunk11111111')?.conclusion)
      .toContain('旧版本页面缓存过期');
    // Code evidence line stripped from rejected summary.
    expect(prec.precedents.find(p => p.workOrderId === 'wo_err_gateway22222222')?.conclusion)
      .not.toContain('src/proxy.ts:42');
    expect(prec.mutes).toHaveLength(1);
    expect(extractErrorConclusion(store.getWorkOrder('wo_err_oldchunk11111111')!))
      .toBe('该问题为旧版本页面缓存过期引起的历史加载失败，线上已具备自动刷新恢复机制，无需修改代码。');

    // 2. Error Desk receives precedents, validates priorWorkOrderId, and hydrates priorWorkOrderTitle.
    cloud.store.ingestErrorEvent(parseErrorEventIngest({
      appId: 'demo-hub', source: 'frontend', kind: 'unhandled_rejection', errorName: 'TypeError',
      route: '/reports', release: 'v2', ts: isoAgoHours(1),
      message: 'Failed to fetch dynamically imported module: https://app.test/assets/ReportDrawer-Xy99Zz11.js',
    }));
    const [newFam] = (await listErrorFamilies(inbox.errors!, ['demo-hub'])).items;
    expect(newFam).toBeDefined();

    let capturedDeskPrompt = '';
    const desk = new ErrorDesk({
      store, inbox: inbox.errors!, homeDir, listApps: () => ['demo-hub'],
      resolvePolicy: appId => resolvePolicyForApp({
        mode: 'acp-triage', triage: { enabled: true, engine: 'runner', autoCheck: true },
        dispatch: { runner: 'pi', economyWorkerModel: 'google/gemini-2.5-flash' },
      }, appId),
      spawnImpl: (_cmd, opts) => {
        const promptFile = opts.env?.SHIPBOX_PROMPT_FILE;
        capturedDeskPrompt = promptFile ? require('node:fs').readFileSync(promptFile, 'utf8') : '';
        return fakeSpawn(JSON.stringify({
          incidents: [{
            lane: 'noise',
            title: '旧版页面加载过期分片失败',
            cause: '与此前排查确认的旧版缓存过期同类，线上已自动刷新恢复且近期无蔓延',
            recommendation: '自动收纳，若持续出现再复核',
            priority: 85,
            familyIds: [newFam!.id],
            linkedWorkOrderId: null,
            priorWorkOrderId: 'wo_err_oldchunk11111111',
          }],
        })).spawnImpl();
      },
      logger: silentLogger,
    });
    await desk.organizeNow('demo-hub');
    expect(capturedDeskPrompt).toContain('既往报错处置记录');
    expect(capturedDeskPrompt).toContain('wo_err_oldchunk11111111');
    expect(capturedDeskPrompt).toContain('wo_err_gateway22222222');
    expect(capturedDeskPrompt).toContain('页面切换主动取消旧请求');

    const view = await desk.buildBoardView(['demo-hub'], { nowMs: now });
    expect(view.badgeCount).toBe(0);
    expect(view.incidents[0]).toMatchObject({
      lane: 'noise',
      priorWorkOrderId: 'wo_err_oldchunk11111111',
      priorWorkOrderTitle: '旧版页面按需加载分片失败',
    });

    // Hallucinated priorWorkOrderId is rejected by parser.
    const parsedBad = parseErrorDeskOutput(JSON.stringify({
      incidents: [{
        lane: 'noise', title: '测试', cause: '原因', recommendation: '收纳', priority: 50,
        familyIds: ['f1'], linkedWorkOrderId: null, priorWorkOrderId: 'wo_err_invented',
      }],
    }), new Set(['f1']), new Set(), new Set(['wo_err_oldchunk11111111']));
    expect(parsedBad[0]?.priorWorkOrderId).toBeNull();

    // New precedent changes trigger signature so Error Desk knows to refresh after cooldown.
    const snap = store.errorDesk.getSnapshot('demo-hub');
    const prevPrec = listErrorPrecedents(store, 'demo-hub', { nowMs: now });
    expect(shouldRunErrorDesk(snap, [newFam!], [], now + 10 * 60_000, { precedents: prevPrec })).toBe(false);
    store.seed('wo_err_brandnew66666666', 'shipped', {
      appId: 'demo-hub', title: '新排查无需处理', resolutionKind: 'answered_no_code',
      workerSummary: 'USER_SUMMARY: 属已知良性取消，无需改动。', updatedAt: new Date(now + 60_000).toISOString(),
    });
    const nextPrec = listErrorPrecedents(store, 'demo-hub', { nowMs: now + 10 * 60_000 });
    expect(shouldRunErrorDesk(snap, [newFam!], [], now + 10 * 60_000, { precedents: nextPrec })).toBe(true);

    // 3. IntakeCheck prompt includes formatted priorErrorCases block.
    const checkOrder = store.seed(`wo_err_${newFam!.id}`, 'needs_human', {
      appId: 'demo-hub', title: 'Failed to fetch dynamically imported module: ReportDrawer',
    });
    const checkPrompt = buildCheckPrompt({
      order: checkOrder,
      feedback: null,
      error: { family: newFam!, detail: null },
      openOrders: [],
      notes: [],
      earlier: [],
      priorErrorCases: formatErrorPrecedentsBlock(prec, {
        heading: '同类报错的既往处理记录（同项目其他报错，代码可能已变，请先对照再看码核实）：',
      }),
    });
    expect(checkPrompt).toContain('同类报错的既往处理记录');
    expect(checkPrompt).toContain('wo_err_oldchunk11111111');
    expect(checkPrompt).toContain('页面切换主动取消旧请求');

    // 4. Coding Worker prompt for an error work order receives priorErrorHandling (no_code + rejected + mutes).
    const workerCtx = await prepareWorkerPromptContext({
      wo: checkOrder, worktreePath: homeDir, repoRoot: homeDir, branchName: 'shipbox/test',
      allowAutoShip: false, homeDir, catalog: [], store, inbox: null, logger: silentLogger,
    });
    expect(workerCtx.promptText).toContain('priorErrorHandling');
    expect(workerCtx.promptText).toContain('wo_err_oldchunk11111111');
    expect(workerCtx.promptText).toContain('wo_err_gateway22222222');
    expect(workerCtx.promptText).toContain('priorMutedErrors');
    expect(workerCtx.promptText).toContain('页面切换主动取消旧请求');
  } finally {
    cloud.store.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
});

test('finished error orders stay settled (no zombie resurrection), quiet unorganized errors stay out of fix/badge, and board window pushes since to inbox', async () => {
  const homeDir = mkdtempSync(path.join(os.tmpdir(), 'errdesk-settle-'));
  const origin = 'https://example.test', adminToken = 'local-errdesk-settle';
  const cloud = createInboxApp({
    dataDir: homeDir, adminToken,
    initialApps: [{ appId: 'atlas', name: 'atlas', allowedOrigins: [origin] }],
  });
  const inbox = createInboxAdminClient(origin, adminToken, ((url: string, init?: RequestInit) => cloud.app.request(url, init)) as typeof fetch);
  using store = new TestStore();
  const now = Date.now();
  const DAY = 24 * 60 * 60_000;

  try {
    expect(DEFAULT_BOARD_ERROR_WINDOW_DAYS).toBe(3);

    // 1. Ingest: one 5-day-old stale error (must be excluded by 3-day since filter), one error just fixed 1 min ago, one quiet brand-new error, one surging brand-new error.
    cloud.store.ingestErrorEvent(parseErrorEventIngest({
      appId: 'atlas', source: 'backend', kind: 'http_5xx', errorName: 'HTTP 502', route: '/api/old',
      release: 'v1', ts: new Date(now - 5 * DAY).toISOString(), message: 'old stale 502',
    }));
    cloud.store.ingestErrorEvent(parseErrorEventIngest({
      appId: 'atlas', source: 'backend', kind: 'http_5xx', errorName: 'InvalidParamError', route: '/api/gen',
      release: 'v1', ts: new Date(now - 2 * 60_000).toISOString(), message: 'invalid_input_fidelity_model',
    }));
    cloud.store.ingestErrorEvent(parseErrorEventIngest({
      appId: 'atlas', source: 'frontend', kind: 'unhandled_rejection', errorName: 'AbortError', route: '/studio',
      release: 'v1', ts: new Date(now - 60_000).toISOString(), message: 'quiet new abort',
    }));
    for (let i = 0; i < 3; i++) {
      cloud.store.ingestErrorEvent(parseErrorEventIngest({
        appId: 'atlas', source: 'backend', kind: 'http_5xx', errorName: 'TypeError', route: '/api/boom',
        release: 'v1', ts: new Date(now - 30_000).toISOString(), sessionHash: 's' + i, message: 'live crash',
      }));
    }

    const { items } = await listErrorFamilies(inbox.errors!, ['atlas'], { maxAgeMs: DEFAULT_BOARD_ERROR_WINDOW_DAYS * DAY, nowMs: now });
    // 5-day-old error is excluded at server `since` query level.
    expect(items.some(f => f.title.includes('old stale 502'))).toBe(false);

    const fixedFam = items.find(f => f.title.includes('invalid_input_fidelity_model'))!;
    // Simulate that wo_err_<fixedFam.id> just shipped 1 minute ago (after the error's lastSeenAt).
    store.seed(`wo_err_${fixedFam.id}`, 'shipped', {
      appId: 'atlas', title: '已修保真度参数', resolutionKind: 'deployed',
      updatedAt: new Date(now - 60_000).toISOString(),
    });

    const desk = new ErrorDesk({
      store, inbox: inbox.errors!, homeDir, listApps: () => ['atlas'],
      resolvePolicy: appId => resolvePolicyForApp({
        mode: 'acp-triage', triage: { enabled: true, engine: 'runner', autoCheck: true },
        dispatch: { runner: 'pi', economyWorkerModel: 'google/gemini-2.5-flash' },
      }, appId),
      spawnImpl: () => fakeSpawn(JSON.stringify({ incidents: [] })).spawnImpl(),
      logger: silentLogger,
    });

    // Before Error Desk has organized:
    // - fixedFam does NOT resurrect into the board!
    // - quiet new abort (count15m=1) stays out of "fix" & badge while Error Desk is enabled!
    // - surging live crash (count15m=3, sessions=3) immediately surfaces in "fix" & badge!
    const view = await desk.buildBoardView(['atlas'], { maxAgeMs: DEFAULT_BOARD_ERROR_WINDOW_DAYS * DAY, nowMs: now });
    expect(view.incidents.some(i => i.familyIds.includes(fixedFam.id))).toBe(false);
    const quietInc = view.incidents.find(i => i.title.includes('quiet new abort'));
    const liveInc = view.incidents.find(i => i.title.includes('live crash'));
    expect(quietInc?.lane).toBe('noise');
    expect(liveInc?.lane).toBe('fix');
    expect(view.badgeCount).toBe(1);

    // Running Error Desk once settles fixedFam in the inbox so it stops occupying open rows.
    await desk.runOnce();
    await desk.settle();
    const afterSettle = await listErrorFamilies(inbox.errors!, ['atlas'], { maxAgeMs: DEFAULT_BOARD_ERROR_WINDOW_DAYS * DAY, nowMs: now });
    expect(afterSettle.items.some(f => f.id === fixedFam.id)).toBe(false);
  } finally {
    cloud.store.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
});
