import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { CorrelatedErrorSummary, FeedbackDetailRecord } from '@shipbox/core';
import type { InboxAdminClient } from '../src/plugin-acp-triage';
import { attachWorkOrderInRex, buildFreshRexWorkOrderPrompt, type ExecCmdFn } from '../src/plugin-rex';
import { saveDaemonLocalConfig } from '../src/policy';
import { toCloudFeedbackDetailLite } from '../src/reconciler';
import { attachWorkOrderRex } from '../src/runner';
import { DaemonStore } from '../src/store';
import { buildTriageUserPrompt, formatFeedbackDiagnosticsLines } from '../src/triage-prompt';
import type { DaemonEvent, DaemonLogger, WorkOrderRecord } from '../src/types';
import { buildWorkerPrompt } from '../src/worker-prompt';
import { createTestHarness } from './helpers';

const silentLogger: DaemonLogger = { info: () => {}, warn: () => {}, error: () => {} };

function makeFeedback(overrides: Partial<FeedbackDetailRecord> = {}): FeedbackDetailRecord {
  return {
    id: 'fb_diag_1',
    appId: 'shop-web',
    status: 'open',
    title: 'Checkout submit failed',
    createdAt: '2026-12-08T08:00:00.000Z',
    updatedAt: '2026-12-08T08:00:00.000Z',
    route: '/checkout',
    pageTitle: 'Checkout',
    messagePreview: 'Submit throws 500',
    author: 'alice',
    hasScreenshot: false,
    annotationKind: 'none',
    message: 'Clicking submit returns 500 error',
    viewport: { width: 1280, height: 800, dpr: 2 },
    annotation: null,
    anchors: [],
    context: null,
    diagnostics: { consoleErrors: [], failedRequests: [] },
    screenshotExt: null,
    resolutionNote: null,
    resolvedCommit: null,
    releaseNoteId: null,
    messages: [],
    ...overrides,
  };
}

function makeWorkOrder(overrides: Partial<WorkOrderRecord> = {}): WorkOrderRecord {
  return {
    id: 'wo_diag_1',
    appId: 'shop-web',
    title: 'Fix checkout 500',
    status: 'needs_human',
    track: 'A',
    worktreePath: null,
    sessionRef: null,
    primaryThreadId: 'fb_diag_1',
    threadIds: ['fb_diag_1'],
    triageRoute: 'auto_acp',
    triageReason: 'POST /api/orders failed with 500',
    triageModel: 'gemini-2.5-flash',
    triageCostCny: 0.02,
    triageSummary: 'POST /api/orders failed with 500',
    acpSessionId: null,
    accountSlot: null,
    workerModel: null,
    workerCostCny: null,
    injectedSkills: [],
    workerSummary: null,
    workerError: null,
    createdAt: '2026-12-08T08:00:00.000Z',
    updatedAt: '2026-12-08T08:00:00.000Z',
    ...overrides,
  };
}

function makeCorrelated(overrides: Partial<CorrelatedErrorSummary> = {}): CorrelatedErrorSummary {
  return {
    fingerprint: 'fp_order_500',
    source: 'backend',
    kind: 'http_5xx',
    route: '/api/orders',
    errorName: 'TypeError',
    messageTemplate: 'Cannot read properties of undefined (reading stock)',
    topFrame: 'reserveStock (src/orders.ts:42)',
    stack: 'TypeError: Cannot read properties of undefined\n  at reserveStock (src/orders.ts:42)\n  at createOrder (src/orders.ts:88)\n  at handlePost (src/routes.ts:19)\n  at dispatch (src/router.ts:99)',
    release: 'v2.4.1',
    requestId: 'req_500_a',
    countTotal: 4,
    lastSeenAt: '2026-12-08T08:00:00.000Z',
    ...overrides,
  };
}

describe('daemon diagnostics formatting, prompts, HTTP pass-through, and Rex takeover', () => {
  const harness = createTestHarness();
  afterEach(() => harness.cleanupAll());

  test('keeps LATEST 5 consoleErrors and failedRequests, dedupes preserving newest, and formats requestId', () => {
    const fb = makeFeedback({
      diagnostics: {
        consoleErrors: [
          { ts: '2026-12-08T08:00:01Z', level: 'error', message: 'err-1-old' },
          { ts: '2026-12-08T08:00:02Z', level: 'warn', message: 'err-2-reoccur' },
          { ts: '2026-12-08T08:00:03Z', level: 'error', message: 'err-3' },
          { ts: '2026-12-08T08:00:04Z', level: 'error', message: 'err-4' },
          { ts: '2026-12-08T08:00:05Z', level: 'error', message: 'err-5' },
          { ts: '2026-12-08T08:00:06Z', level: 'error', message: 'err-6' },
          { ts: '2026-12-08T08:00:07Z', level: 'error', message: 'err-7-newest' },
          { ts: '2026-12-08T08:00:08Z', level: 'warn', message: 'err-2-reoccur' },
        ],
        failedRequests: [
          { ts: '2026-12-08T08:00:01Z', method: 'GET', path: '/api/old-1', status: 500 },
          { ts: '2026-12-08T08:00:02Z', method: 'GET', path: '/api/reoccur', status: 502, requestId: 'req_r1' },
          { ts: '2026-12-08T08:00:02Z', method: 'GET', path: '/api/cache', status: 304 },
          { ts: '2026-12-08T08:00:03Z', method: 'POST', path: '/api/r3', status: 400 },
          { ts: '2026-12-08T08:00:04Z', method: 'POST', path: '/api/r4', status: 404 },
          { ts: '2026-12-08T08:00:05Z', method: 'POST', path: '/api/r5', status: 500, requestId: 'req_r5' },
          { ts: '2026-12-08T08:00:06Z', method: 'POST', path: '/api/r6', status: 503 },
          { ts: '2026-12-08T08:00:07Z', method: 'POST', path: '/api/r7', status: 0 },
          { ts: '2026-12-08T08:00:08Z', method: 'GET', path: '/api/reoccur', status: 502, requestId: 'req_r1' },
        ],
      },
    });

    const lines = formatFeedbackDiagnosticsLines(fb);
    expect(lines).toEqual([
      'consoleErrors: error:err-4 | error:err-5 | error:err-6 | error:err-7-newest | warn:err-2-reoccur',
      'failedRequests: POST /api/r4 -> 404 | POST /api/r5 -> 500 (req=req_r5) | POST /api/r6 -> 503 | POST /api/r7 -> 0 | GET /api/reoccur -> 502 (req=req_r1)',
    ]);
  });

  test('merges multi-frame and follow-up messages[].evidences[].diagnostics chronologically and dedupes correlatedErrors', () => {
    const bareFp1 = makeCorrelated({
      fingerprint: 'fp_dup',
      requestId: null,
      stack: null,
      topFrame: null,
      messageTemplate: 'Route match fallback',
    });
    const richFp1 = makeCorrelated({
      fingerprint: 'fp_dup',
      requestId: 'req_ev_500',
      stack: 'Error: boom\n  at firstFrame (a.ts:1)\n  at secondFrame (b.ts:2)\n  at thirdFrame (c.ts:3)\n  at fourthFrame (d.ts:4)\n  at fifthFrame (e.ts:5)',
      topFrame: 'firstFrame (a.ts:1)',
      messageTemplate: 'Exact request match boom',
    });
    const corr2 = makeCorrelated({
      fingerprint: 'fp_second',
      requestId: 'req_ev_502',
      stack: 'Error: second stack should NOT emit a second correlatedStack line',
      messageTemplate: 'Gateway timeout',
      kind: 'network_fail',
      source: 'gateway',
    });
    const corr3 = makeCorrelated({
      fingerprint: 'fp_third',
      requestId: null,
      stack: null,
      topFrame: null,
      messageTemplate: 'Third correlated',
    });
    const corr4 = makeCorrelated({
      fingerprint: 'fp_fourth_dropped',
      requestId: null,
      stack: null,
      topFrame: null,
      messageTemplate: 'Fourth should be capped out',
    });

    const fb = makeFeedback({
      diagnostics: {
        consoleErrors: [{ ts: '2026-12-08T08:00:01Z', level: 'error', message: 'top-err' }],
        failedRequests: [{ ts: '2026-12-08T08:00:01Z', method: 'GET', path: '/api/top', status: 500, requestId: 'req_top' }],
        correlatedErrors: [bareFp1, corr3, corr4],
      },
      messages: [
        {
          id: 'm1',
          role: 'reporter',
          author: 'alice',
          body: 'Follow-up frame',
          quickReplies: [],
          createdAt: '2026-12-08T08:01:00Z',
          evidences: [
            {
              id: 'ev1',
              kind: 'frame',
              route: '/checkout',
              pageTitle: 'Checkout',
              anchorLabel: 'Submit',
              note: 'Retry failed',
              viewport: null,
              annotation: null,
              anchors: [],
              diagnostics: {
                consoleErrors: [{ ts: '2026-12-08T08:01:00Z', level: 'error', message: 'followup-err' }],
                failedRequests: [{ ts: '2026-12-08T08:01:00Z', method: 'POST', path: '/api/retry', status: 502, requestId: 'req_ev_502' }],
                correlatedErrors: [richFp1, corr2],
              },
              asset: null,
              createdAt: '2026-12-08T08:01:00Z',
            },
          ],
        },
      ],
    });

    const lines = formatFeedbackDiagnosticsLines(fb);
    expect(lines[0]).toBe('consoleErrors: error:top-err | error:followup-err');
    expect(lines[1]).toBe('failedRequests: GET /api/top -> 500 (req=req_top) | POST /api/retry -> 502 (req=req_ev_502)');
    expect(lines[2]).toContain('correlatedBackendErrors:');
    expect(lines[2]).toContain('[backend/http_5xx /api/orders TypeError@v2.4.1 fp=fp_dup req=req_ev_500 at firstFrame (a.ts:1)] Exact request match boom');
    expect(lines[2]).toContain('[gateway/network_fail /api/orders TypeError@v2.4.1 fp=fp_second req=req_ev_502');
    expect(lines[2]).toContain('fp=fp_third');
    expect(lines[2]).not.toContain('fp_fourth_dropped');

    const stackLines = lines.filter(l => l.startsWith('correlatedStack('));
    expect(stackLines).toHaveLength(1);
    expect(stackLines[0]).toStartWith('correlatedStack(fp_dup): ');
    expect(stackLines[0]).toContain('at thirdFrame (c.ts:3)');
    expect(stackLines[0]).not.toContain('fifthFrame');
    expect(stackLines[0]!.length).toBeLessThanOrEqual('correlatedStack(fp_dup): '.length + 320);
  });

  test('renders correlatedErrors in both triage and worker prompts, and appends DIAGNOSTICS SCOPE RULE only when diagnostics exist', () => {
    const corr = makeCorrelated();
    const fbWithDiag = makeFeedback({
      diagnostics: {
        consoleErrors: [{ ts: '2026-12-08T08:00:01Z', level: 'error', message: 'Uncaught CheckoutError' }],
        failedRequests: [{ ts: '2026-12-08T08:00:01Z', method: 'POST', path: '/api/orders', status: 500, requestId: 'req_500_a' }],
        correlatedErrors: [corr],
      },
    });
    const ev: DaemonEvent = {
      id: 1,
      eventType: 'feedback.created',
      appId: 'shop-web',
      threadId: fbWithDiag.id,
      payload: { route: '/checkout', title: fbWithDiag.title, author: 'alice', bodyPreview: fbWithDiag.messagePreview },
      createdAt: fbWithDiag.createdAt,
    };

    const triagePrompt = buildTriageUserPrompt({ event: ev, feedback: fbWithDiag, openWorkOrders: [], repoRoot: '/tmp/repo' });
    expect(triagePrompt).toContain('POST /api/orders -> 500 (req=req_500_a)');
    expect(triagePrompt).toContain('correlatedBackendErrors: [backend/http_5xx /api/orders TypeError@v2.4.1 fp=fp_order_500 req=req_500_a at reserveStock (src/orders.ts:42)]');
    expect(triagePrompt).toContain('correlatedStack(fp_order_500):');

    const wo = makeWorkOrder();
    const workerPromptWithDiag = buildWorkerPrompt({
      workOrder: wo,
      worktreePath: '/tmp/wt',
      skillPrompt: '',
      feedback: fbWithDiag,
    });
    expect(workerPromptWithDiag).toContain('correlatedBackendErrors:');
    expect(workerPromptWithDiag).toContain('correlatedStack(fp_order_500):');
    expect(workerPromptWithDiag).toContain('DIAGNOSTICS SCOPE RULE:');
    expect(workerPromptWithDiag).toContain('SIDE_DIAGNOSTIC:');

    const cleanFb = makeFeedback({
      diagnostics: {
        consoleErrors: [],
        failedRequests: [{ ts: '2026-12-08T08:00:01Z', method: 'GET', path: '/api/ok', status: 304 }],
      },
    });
    const workerPromptClean = buildWorkerPrompt({
      workOrder: wo,
      worktreePath: '/tmp/wt',
      skillPrompt: '',
      feedback: cleanFb,
    });
    expect(workerPromptClean).not.toContain('DIAGNOSTICS SCOPE RULE:');
    expect(workerPromptClean).not.toContain('SIDE_DIAGNOSTIC:');
    expect(workerPromptClean).not.toContain('consoleErrors:');
    expect(workerPromptClean).not.toContain('failedRequests:');

    // HTTP detail lite preserves requestId & correlatedErrors without stripping
    const lite = toCloudFeedbackDetailLite(fbWithDiag);
    expect(lite.diagnostics?.failedRequests?.[0]?.requestId).toBe('req_500_a');
    expect(lite.diagnostics?.correlatedErrors?.[0]?.fingerprint).toBe('fp_order_500');
  });

  test('fresh Rex prompt includes diagnosticLines when provided and attachWorkOrderRex fetches best-effort without failing on cloud error', async () => {
    const wo = makeWorkOrder();
    const diagLines = [
      'failedRequests: POST /api/orders -> 500 (req=req_500_a)',
      'correlatedBackendErrors: [backend/http_5xx /api/orders TypeError@v2.4.1 fp=fp_order_500 req=req_500_a] Stock missing',
    ];
    const withDiag = buildFreshRexWorkOrderPrompt(wo, { diagnosticLines: diagLines });
    expect(withDiag).toContain(diagLines[0]!);
    expect(withDiag).toContain(diagLines[1]!);

    const withoutDiag = buildFreshRexWorkOrderPrompt(wo);
    expect(withoutDiag).not.toContain('correlatedBackendErrors:');

    const homeDir = harness.makeTempDir('rex-diag-home');
    const repoDir = path.join(homeDir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const fakeBin = path.join(homeDir, '.local', 'bin');
    mkdirSync(fakeBin, { recursive: true });
    for (const bin of ['rex', 'agent']) {
      const p = path.join(fakeBin, bin);
      writeFileSync(p, '#!/bin/sh\nexit 0\n', 'utf8');
      chmodSync(p, 0o755);
    }
    saveDaemonLocalConfig({ repoPaths: { 'shop-web': repoDir } }, path.join(homeDir, '.config', 'shipbox', 'daemon.json'));

    const spawnedPrompts: string[] = [];
    const mockExec: ExecCmdFn = async (_cmd, args) => {
      if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 's:shop', label: 'shop-web' }] }), stderr: '' };
      if (args[0] === 'window' && args[1] === 'new') {
        const promptArg = args.at(-1);
        if (promptArg) spawnedPrompts.push(promptArg);
        return { exitCode: 0, stdout: JSON.stringify({ session_id: 's:shop', window_id: 'w:1', block_id: 'b:1' }), stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    const directRes = await attachWorkOrderInRex({
      workOrder: wo,
      repoRoot: repoDir,
      homeDir,
      rexBin: path.join(fakeBin, 'rex'),
      agentBin: path.join(fakeBin, 'agent'),
      diagnosticLines: diagLines,
      execCmd: mockExec,
    });
    expect(directRes.outcome).toBe('spawned_new');
    expect(spawnedPrompts.at(-1)).toContain('correlatedBackendErrors:');

    const store = new DaemonStore(':memory:');
    try {
      store.upsertWorkOrder({
        id: wo.id, appId: wo.appId, title: wo.title, status: 'needs_human', track: 'A',
        primaryThreadId: 'fb_diag_1', threadIds: ['fb_diag_1'],
      });
      const fbWithCorr = makeFeedback({
        diagnostics: {
          consoleErrors: [{ ts: '2026-12-08T08:00:01Z', level: 'error', message: 'Checkout crash' }],
          failedRequests: [{ ts: '2026-12-08T08:00:01Z', method: 'POST', path: '/api/orders', status: 500, requestId: 'req_500_a' }],
          correlatedErrors: [makeCorrelated()],
        },
      });
      let fetchedIds: string[] = [];
      const workingInbox: InboxAdminClient = {
        getFeedback: async id => { fetchedIds.push(id); return fbWithCorr; },
        downloadAssetBytes: async () => null,
        downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async () => true,
      };

      spawnedPrompts.length = 0;
      const attachOk = await attachWorkOrderRex({
        workOrderId: wo.id,
        store,
        homeDir,
        inbox: workingInbox,
        logger: silentLogger,
        execCmd: mockExec,
      });
      expect(attachOk.outcome).toBe('spawned_new');
      expect(fetchedIds).toEqual(['fb_diag_1']);
      expect(spawnedPrompts.at(-1)).toContain('consoleErrors: error:Checkout crash');
      expect(spawnedPrompts.at(-1)).toContain('POST /api/orders -> 500 (req=req_500_a)');
      expect(spawnedPrompts.at(-1)).toContain('correlatedStack(fp_order_500):');

      // Resuming an existing ACP session skips redundant cloud diagnostics fetch
      fetchedIds = [];
      store.upsertWorkOrder({
        id: 'wo_resume_1', appId: wo.appId, title: 'Resume existing ACP', status: 'ready_review', track: 'A',
        primaryThreadId: 'fb_diag_1', threadIds: ['fb_diag_1'], acpSessionId: 'acp_existing_7',
      });
      const resumeRes = await attachWorkOrderRex({
        workOrderId: 'wo_resume_1',
        store,
        homeDir,
        inbox: workingInbox,
        logger: silentLogger,
        execCmd: mockExec,
      });
      expect(resumeRes.outcome).toBe('resumed_acp');
      expect(fetchedIds).toEqual([]);

      // Cloud fetch failure NEVER blocks opening Rex
      const warnings: string[] = [];
      const failingInbox: InboxAdminClient = {
        getFeedback: async () => { throw new Error('cloud 503 unavailable'); },
        downloadAssetBytes: async () => null,
        downloadScreenshotBytes: async () => null,
        replyFeedback: async () => true,
        updateFeedbackStatus: async () => true,
      };
      spawnedPrompts.length = 0;
      const degradedRes = await attachWorkOrderRex({
        workOrderId: wo.id,
        store,
        homeDir,
        forceNew: true,
        inbox: failingInbox,
        logger: { info: () => {}, warn: msg => warnings.push(msg), error: () => {} },
        execCmd: mockExec,
      });
      expect(degradedRes.outcome).toBe('spawned_new');
      expect(warnings.some(w => w.includes('Failed to fetch feedback diagnostics'))).toBe(true);
      expect(spawnedPrompts.at(-1)).toContain('[Shipbox 接管]');
    } finally {
      store.close();
    }
  });
});
