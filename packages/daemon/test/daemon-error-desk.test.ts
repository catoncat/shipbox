import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeMessageTemplate, parseErrorEventIngest } from '@shipbox/core';
import { createInboxApp } from '../../server/src/app';
import { ErrorDesk, selectErrorDeskModel } from '../src/error-desk';
import { hydrateAppIncidents, parseErrorDeskOutput, shouldRunErrorDesk } from '../src/error-desk-prompt';
import type { ErrorDeskStatus, ErrorIncident, MutedErrorItem } from '../src/error-desk-types';
import { listErrorFamilies, type ErrorFamily } from '../src/error-families';
import { createInboxAdminClient } from '../src/inbox-client';
import { scanInputs } from '../src/intake-sources';
import { resolvePolicyForApp } from '../src/policy';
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
    initialApps: ['kada', 'shiguang'].map(appId => ({ appId, name: appId, allowedOrigins: [origin] })),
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
    // Seed realistic kada upstream 502 wave (3 endpoints) + calm noise + shiguang real parameter defect (39 hits).
    for (let i = 0; i < 6; i++) ingest('kada', { route: '/api/health', message: 'GET /api/health failed with HTTP 502', sessionHash: 's' + (i % 2) });
    for (let i = 0; i < 5; i++) ingest('kada', { route: '/api/inference', message: 'POST /api/inference failed with HTTP 502', sessionHash: 's1' });
    for (let i = 0; i < 4; i++) ingest('kada', { route: '/api/shiguang/jev', message: 'Upstream service temporarily unavailable', ts: agoMin(45) });
    ingest('kada', { source: 'frontend', kind: 'network_fail', errorName: 'TypeError', route: '/home', message: 'TypeError: Failed to fetch', ts: agoMin(60) });
    for (let i = 0; i < 39; i++) {
      ingest('shiguang', {
        errorName: 'InvalidParamError', route: '/api/generate',
        message: "gpt-image-2: invalid_input_fidelity_model. The model does not support 'input_fidelity'",
        sessionHash: 'u' + (i % 4), ts: agoMin(3),
      });
    }

    const kadaFams = (await listErrorFamilies(inbox.errors!, ['kada'])).items;
    const shiguangFams = (await listErrorFamilies(inbox.errors!, ['shiguang'])).items;
    const kadaWaveIds = kadaFams.filter(f => !f.title.includes('Failed to fetch')).map(f => f.id);
    const kadaNoiseId = kadaFams.find(f => f.title.includes('Failed to fetch'))!.id;
    const shiguangBugId = shiguangFams[0]!.id;

    let responseForApp: Record<string, string> = {
      kada: JSON.stringify({
        incidents: [
          {
            lane: 'upstream', title: '第三方推理与网关 502 波动', cause: '上游服务短暂不可用导致多接口 502',
            recommendation: '观察是否持续，无需改代码', priority: 20, familyIds: kadaWaveIds, linkedWorkOrderId: null,
          },
          {
            lane: 'noise', title: '单次前端断网', cause: '用户端网络瞬断',
            recommendation: '自动收纳', priority: 90, familyIds: [kadaNoiseId], linkedWorkOrderId: null,
          },
        ],
      }),
      shiguang: JSON.stringify({
        incidents: [
          {
            lane: 'fix', title: '生图接口传入模型不支持的 input_fidelity 参数', cause: '参数不兼容导致 39 次生图失败',
            recommendation: '移除该模型分支的 input_fidelity 参数', priority: 5, familyIds: [shiguangBugId], linkedWorkOrderId: null,
          },
        ],
      }),
    };

    let currentApp = 'kada';
    const spawnCalls: string[] = [];
    const desk = new ErrorDesk({
      store,
      inbox: inbox.errors!,
      homeDir,
      listApps: () => ['kada', 'shiguang'],
      resolvePolicy: appId => resolvePolicyForApp({
        mode: 'acp-triage',
        triage: { enabled: true, engine: 'runner', autoCheck: true },
        dispatch: { runner: 'pi', economyWorkerModel: 'google/gemini-2.5-flash' },
      }, appId),
      spawnImpl: (_cmd, opts) => {
        const promptFile = opts.env?.SHIPBOX_PROMPT_FILE;
        const promptText = promptFile ? require('node:fs').readFileSync(promptFile, 'utf8') : '';
        currentApp = promptText.includes('项目：shiguang') ? 'shiguang' : 'kada';
        spawnCalls.push(currentApp);
        return fakeSpawn(responseForApp[currentApp]!, 0.002).spawnImpl();
      },
      cooldownMs: 5 * 60_000,
      logger: silentLogger,
    });

    // Organize both apps via cheap text-only agent.
    await desk.organizeNow();
    expect(spawnCalls).toEqual(['kada', 'shiguang']);

    // Steady-state cooldown: immediate second runOnce makes 0 calls!
    expect(await desk.runOnce()).toBeNull();
    expect(spawnCalls).toHaveLength(2);

    // Cost is recorded into Shipbox's shared automatic daily budget.
    expect(store.runs.automaticCostSince(new Date(now - 3600_000).toISOString())).toBeGreaterThan(0);

    // Layer 2 check scan: kada's upstream wave & noise are SKIPPED (0 check quota spent), shiguang's fix defect ENTERS!
    const kadaDue = await scanInputs({ store, inbox, listCloudFeedback: async () => [], errorDesk: desk, logger: silentLogger }, 'kada', now);
    expect(kadaDue).toEqual([]);
    const shiguangDue = await scanInputs({ store, inbox, listCloudFeedback: async () => [], errorDesk: desk, logger: silentLogger }, 'shiguang', now);
    expect(shiguangDue).toHaveLength(1);
    expect(shiguangDue[0]!.kind).toBe('error');

    // Board HTTP API returns hydrated, prioritized incidents with 0 LLM calls.
    using api = controlApi(store, {
      errorInbox: inbox.errors,
      errorDesk: desk,
      loadConfig: () => ({ repoPaths: { kada: '/k', shiguang: '/s' } }),
    });
    const board = (await api.get('errors')).data as unknown as {
      incidents: ErrorIncident[]; muted: MutedErrorItem[]; badgeCount: number; deskStatus: ErrorDeskStatus;
    };
    expect(spawnCalls).toHaveLength(2); // 0 LLM calls on GET /api/errors!
    expect(board.incidents.map(i => [i.appId, i.lane, i.ongoing, i.count, i.members.length])).toEqual([
      ['shiguang', 'fix', true, 39, 1],
      ['kada', 'upstream', true, 15, 3],
      ['kada', 'noise', false, 1, 1],
    ]);
    // Homepage badge excludes noise (counts only fix + ongoing upstream = 2).
    expect(board.badgeCount).toBe(2);

    // Promoting the shiguang incident creates a work order with human-readable title and removes it from the unbilled drawer!
    const shiguangInc = board.incidents[0]!;
    const promoted = await api.post(`errors/${shiguangInc.primaryFingerprint}/promote`, {
      familyIds: shiguangInc.familyIds, title: shiguangInc.title, cause: shiguangInc.cause,
    });
    expect(promoted.status).toBe(200);
    expect(store.getWorkOrder(promoted.data.workOrderId as string)?.title).toBe(shiguangInc.title);

    const afterPromote = (await api.get('errors')).data as unknown as { incidents: ErrorIncident[]; badgeCount: number };
    expect(afterPromote.incidents.some(i => i.appId === 'shiguang')).toBe(false);
    expect(afterPromote.badgeCount).toBe(1);

    // Muting kada's 3-member upstream wave for 'release' mutes all 3 families at once and is restorable.
    const kadaWave = afterPromote.incidents.find(i => i.lane === 'upstream')!;
    const muteRes = await api.post(`errors/${kadaWave.primaryFingerprint}/resolve`, {
      mode: 'release', familyIds: kadaWave.familyIds, title: kadaWave.title,
    });
    expect(muteRes.data.muted).toBe(3);
    const afterMute = (await api.get('errors')).data as unknown as { incidents: ErrorIncident[]; muted: MutedErrorItem[]; badgeCount: number };
    expect(afterMute.badgeCount).toBe(0);
    expect(afterMute.muted).toHaveLength(3);

    // Unmuting restores the family; and a new release (v2) also wakes a release-muted family automatically!
    ingest('kada', { route: '/api/health', message: 'GET /api/health failed with HTTP 502', release: 'v2', ts: agoMin(0.5) });
    const afterRegression = (await api.get('errors?app=kada')).data as unknown as { incidents: ErrorIncident[] };
    expect(afterRegression.incidents.some(i => i.routes.includes('/api/health'))).toBe(true);

    // Manual unmute removes local mute rule.
    const remainingMuted = afterMute.muted.find(m => m.familyId !== kadaWave.familyIds[0])!;
    expect((await api.post(`errors/${remainingMuted.familyId}/unmute`)).data.unmuted).toBe(true);

    // Trigger check: crossing magnitude tier wakes up Error Desk after cooldown.
    const snap = store.errorDesk.getSnapshot('shiguang');
    expect(shouldRunErrorDesk(snap, shiguangFams, [], now + 10 * 60_000)).toBe(false);
    const surged = [{ ...shiguangFams[0]!, count: 55 }];
    expect(shouldRunErrorDesk(snap, surged, [], now + 10 * 60_000)).toBe(true);
  } finally {
    cloud.store.close();
    rmSync(homeDir, { recursive: true, force: true });
  }
});
