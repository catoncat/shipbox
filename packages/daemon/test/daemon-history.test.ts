import { describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmSync } from 'node:fs';
import { createDaemonHttpApp } from '../src/http-api';
import { classifyRexCaptureActivity, dismissSelfHealSession, readSelfHealStatus } from '../src/self-heal-status';
import { DaemonStore } from '../src/store';
import { buildWorkOrderHistory, computeInboxOverviewStats } from '../src/work-order-history';
import type { ExecCmdFn } from '../src/rex-live';

describe('work order lead-time metrics, multi-round rework history, and self-heal liveness', () => {
  test('classifies busy vs idle agy Rex terminal captures accurately', () => {
    const busy = [
      '● Read(/tmp/foo.ts)',
      '⣽  Running command...',
      '────────────────────────',
      '>',
      '────────────────────────',
      'S11 4 Neon (XHigh) ● working │ 17 tok/s',
    ].join('\n');
    const idle = [
      '已完成修复并结单。',
      '',
      '────────────────────────',
      '>',
      '────────────────────────',
      'S11 4 Neon (XHigh) │ 100 tok/s │ cold │ shipbox',
    ].join('\n');
    const exited = 'done\n[Process exited with code 0]\n';
    expect(classifyRexCaptureActivity(busy)).toBe('working');
    expect(classifyRexCaptureActivity(idle)).toBe('idle');
    expect(classifyRexCaptureActivity(exited)).toBe('idle');
    expect(classifyRexCaptureActivity('')).toBe('unknown');
  });

  test('marks self-heal session resolved when all linked work orders are shipped, idle at prompt, and supports dismiss', async () => {
    const tmpHome = path.join(os.tmpdir(), `shipbox-sh-live-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    const stateDir = path.join(tmpHome, '.local', 'state', 'shipbox');
    mkdirSync(stateDir, { recursive: true });
    const baseMs = 1_796_715_000_000;
    writeFileSync(
      path.join(stateDir, 'self-heal-state.json'),
      JSON.stringify({
        activeSession: {
          sessionId: 'session:s1',
          windowId: 'window:w1',
          blockId: 'block:heal-1',
          openedAtMs: baseMs,
          lastAppendedAtMs: baseMs,
          workOrderIds: ['wo_1'],
        },
        launchTimestampsMs: [baseMs],
        cooldownByKey: {},
      }),
    );

    const store = new DaemonStore(':memory:');
    store.upsertWorkOrder({ id: 'wo_1', appId: 'demo-hub', title: 'Bug', status: 'shipped', track: 'A' });

    let captureOut = '──────────────\n>\n──────────────\nS11 4 Neon │ cold\n';
    const execCmd: ExecCmdFn = async (_cmd, args) => {
      if (args[0] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ sessions: [{ session_id: 'session:s1', label: 'shipbox' }] }), stderr: '' };
      if (args[0] === 'block' && args[1] === 'ls') return { exitCode: 0, stdout: JSON.stringify({ blocks: [{ block_id: 'block:heal-1', window_id: 'window:w1' }] }), stderr: '' };
      if (args[0] === 'capture') return { exitCode: 0, stdout: captureOut, stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    };

    try {
      // Shipped WO + idle prompt => resolved (NOT running)
      const snapResolved = await readSelfHealStatus({
        homeDir: tmpHome, enabled: false, rexBin: '/mock/rex', execCmd, store, nowFn: () => baseMs + 60_000,
      });
      expect(snapResolved.activeSession?.alive).toBe(true);
      expect(snapResolved.activeSession?.running).toBe(false);
      expect(snapResolved.activeSession?.state).toBe('resolved');
      expect(snapResolved.activeSession?.unresolvedWorkOrderIds).toEqual([]);

      // Unresolved WO + idle prompt past grace => idle (NOT running)
      store.upsertWorkOrder({ id: 'wo_1', appId: 'demo-hub', title: 'Bug', status: 'needs_human', track: 'A', workerError: 'boom' });
      const snapIdle = await readSelfHealStatus({
        homeDir: tmpHome, enabled: false, rexBin: '/mock/rex', execCmd, store, nowFn: () => baseMs + 60_000,
      });
      expect(snapIdle.activeSession?.running).toBe(false);
      expect(snapIdle.activeSession?.state).toBe('idle');
      expect(snapIdle.activeSession?.unresolvedWorkOrderIds).toEqual(['wo_1']);

      // Unresolved WO + active ● working in terminal => running
      captureOut = '⣽ Running...\n──────────────\n>\n──────────────\nS11 4 Neon ● working\n';
      const snapWorking = await readSelfHealStatus({
        homeDir: tmpHome, enabled: false, rexBin: '/mock/rex', execCmd, store, nowFn: () => baseMs + 3_600_000,
      });
      expect(snapWorking.activeSession?.running).toBe(true);
      expect(snapWorking.activeSession?.state).toBe('running');

      // Dismiss clears persisted activeSession cleanly
      const dis = dismissSelfHealSession({ homeDir: tmpHome });
      expect(dis.ok).toBe(true);
      expect(dis.dismissed).toBe(true);
      const after = await readSelfHealStatus({ homeDir: tmpHome, enabled: false, rexBin: '/mock/rex', execCmd, store });
      expect(after.activeSession).toBeNull();
    } finally {
      store.close();
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('synthesizes post-ship rework rounds from historical processed_events, cloud_outbox, and thread messages', () => {
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_rework', appId: 'demo-hub', title: '重构个人账号二级菜单', status: 'in_progress', track: 'B',
        primaryThreadId: 'fb_rw', threadIds: ['fb_rw'], workerModel: 'gemini-3.1-pro', accountSlot: 1,
        triageCostCny: 0.09, workerCostCny: 18.62,
        createdAt: '2026-12-09T01:21:41.000Z', updatedAt: '2026-12-09T02:10:44.000Z',
      });
      const hist = buildWorkOrderHistory({
        workOrder: wo,
        cloudCreatedAt: '2026-12-09T01:21:31.000Z',
        messages: [
          { role: 'reporter', author: 'Alice Chen', body: '这里的多账号设计太随意了', createdAt: '2026-12-09T01:21:31.000Z' },
          { role: 'reporter', author: 'Alice Chen', body: '菜单可以做二级的啊', createdAt: '2026-12-09T02:10:28.000Z' },
        ],
        processedEvents: [
          { eventId: 1, eventType: 'feedback.created', appId: 'demo-hub', threadId: 'fb_rw', outcome: 'dispatch:acp_started', processedAt: '2026-12-09T01:21:41.000Z' },
          { eventId: 2, eventType: 'feedback.updated', appId: 'demo-hub', threadId: 'fb_rw', outcome: 'shipped', processedAt: '2026-12-09T01:34:00.000Z' },
          { eventId: 3, eventType: 'feedback.replied', appId: 'demo-hub', threadId: 'fb_rw', outcome: 'dispatch:acp_started', processedAt: '2026-12-09T02:10:37.000Z' },
        ],
        outbox: [
          {
            id: 10, workOrderId: 'wo_rework', threadId: 'fb_rw', action: 'update_status',
            payload: { status: 'resolved', resolutionNote: '已上线：已收口到顶部账号卡' },
            attempts: 0, maxAttempts: 8, nextAttemptAt: '2026-12-09T01:33:59.000Z', lastError: null, status: 'done',
            createdAt: '2026-12-09T01:33:59.000Z', updatedAt: '2026-12-09T01:33:59.000Z',
          },
        ],
      });

      expect(hist.rounds.length).toBe(2);
      expect(hist.rounds[0]).toMatchObject({
        round: 1, trigger: 'initial', outcome: 'shipped', triageSec: 10, durationSec: 749,
        userNote: '这里的多账号设计太随意了', resultNote: '已收口到顶部账号卡',
      });
      expect(hist.rounds[1]).toMatchObject({
        round: 2, trigger: 'rework', outcome: 'running', triageSec: 9, durationSec: null,
        waitBeforeSec: 2188, userNote: '菜单可以做二级的啊',
      });
      expect(hist.metrics).toMatchObject({
        reportedAt: '2026-12-09T01:21:31.000Z',
        firstShipSec: 749,
        shippedAt: null,
        totalLeadSec: null,
        roundCount: 2,
        reworkCount: 1,
        userWaitSec: 2188,
      });
    } finally {
      store.close();
    }
  });

  test('records work_order_events across status transitions and exposes metrics/rounds/overview via HTTP API', async () => {
    const store = new DaemonStore(':memory:');
    try {
      store.upsertWorkOrder({
        id: 'wo_fast', appId: 'demo-hub', title: '快速修复', status: 'queued', track: 'A',
        triageCostCny: 0.2, createdAt: '2026-12-09T01:00:00Z', updatedAt: '2026-12-09T01:00:00Z',
      });
      store.upsertWorkOrder({
        id: 'wo_fast', appId: 'demo-hub', title: '快速修复', status: 'in_progress', track: 'A',
        acpSessionId: 'acp_1', workerModel: 'gemini-3.1-pro', accountSlot: 2,
        updatedAt: '2026-12-09T01:00:10Z',
      });
      store.upsertWorkOrder({
        id: 'wo_fast', appId: 'demo-hub', title: '快速修复', status: 'shipped', track: 'A',
        workerCostCny: 5.5, workerSummary: 'USER_SUMMARY: 已修好按钮间距。',
        updatedAt: '2026-12-09T01:04:00Z',
      });

      // Reopen and ship Round 2
      store.upsertWorkOrder({
        id: 'wo_fast', appId: 'demo-hub', title: '快速修复', status: 'queued', track: 'A',
        triageReason: '用户要求再放大字号', updatedAt: '2026-12-09T01:24:00Z',
      });
      store.upsertWorkOrder({
        id: 'wo_fast', appId: 'demo-hub', title: '快速修复', status: 'shipped', track: 'A',
        workerCostCny: 9.0, workerSummary: 'USER_SUMMARY: 字号已放大至 14px。',
        updatedAt: '2026-12-09T01:30:00Z',
      });

      const events = store.listWorkOrderEvents('wo_fast');
      expect(events.map(e => e.kind)).toEqual(['created', 'shipped', 'reopened', 'shipped']);
      expect(events[3]?.costCny).toBeCloseTo(3.5, 4);

      const app = createDaemonHttpApp({
        store, port: 4195,
        getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now(), lastEventAt: null }),
        loadConfig: () => ({}),
        saveConfig: () => {},
        onTriageWorkOrder: async () => { throw new Error('unused'); },
        onRunAcpWorker: async () => { throw new Error('unused'); },
        onAttachRex: async () => { throw new Error('unused'); },
        onDismissSelfHeal: () => ({ ok: true, dismissed: true, blockId: 'block:x', message: 'cleared' }),
      });

      const inboxRes = await app.request('http://127.0.0.1:4195/api/inbox?bucket=all');
      const inboxJson = await inboxRes.json() as { items: Array<{ metrics: { roundCount: number; reworkCount: number; totalLeadSec: number } }>; overview: ReturnType<typeof computeInboxOverviewStats> };
      expect(inboxJson.items[0]?.metrics).toMatchObject({ roundCount: 2, reworkCount: 1, totalLeadSec: 1800 });
      expect(inboxJson.overview.shippedCount).toBe(1);
      expect(inboxJson.overview.reworkOrders).toBe(1);
      expect(inboxJson.overview.medianLeadSec).toBe(1800);

      const detailRes = await app.request('http://127.0.0.1:4195/api/work-orders/wo_fast');
      const detailJson = await detailRes.json() as { rounds: Array<{ round: number; trigger: string; costCny: number | null; resultNote: string | null }> };
      expect(detailJson.rounds.length).toBe(2);
      expect(detailJson.rounds[0]).toMatchObject({ round: 1, trigger: 'initial', costCny: 5.5, resultNote: '已修好按钮间距。' });
      expect(detailJson.rounds[1]).toMatchObject({ round: 2, trigger: 'rework', costCny: 3.5, resultNote: '字号已放大至 14px。' });

      const dismissRes = await app.request('http://127.0.0.1:4195/api/self-heal/dismiss', { method: 'POST' });
      expect(dismissRes.status).toBe(200);
    } finally {
      store.close();
    }
  });
});
