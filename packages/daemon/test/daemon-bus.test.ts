import { describe, expect, test } from 'bun:test';
import type { FeedbackDetailRecord } from '@shipbox/core';
import { PluginBus } from '../src/plugin-bus';
import { DaemonStore } from '../src/store';
import type { DaemonEvent, DaemonLogger, DaemonPlugin } from '../src/types';

const silentLogger: DaemonLogger = { info() {}, warn() {}, error() {} };

const makeEvent = (id: number, overrides: Partial<DaemonEvent> = {}): DaemonEvent => ({
  id, eventType: 'feedback.created', appId: 'app-a', threadId: `fb_${id}`,
  payload: { title: `Issue ${id}` }, createdAt: '2026-12-07T00:00:00Z', ...overrides,
});

const makeDetail = (id: string, status: FeedbackDetailRecord['status']): FeedbackDetailRecord => ({
  id, appId: 'app-a', status, title: id, createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z',
  route: '/', pageTitle: '', messagePreview: '', author: 'u', hasScreenshot: false, annotationKind: 'none',
  message: '', viewport: { width: 1280, height: 800, dpr: 2 }, annotation: null, anchors: [], context: null,
  diagnostics: { consoleErrors: [], failedRequests: [] },
  screenshotExt: null, resolutionNote: null, resolvedCommit: null, releaseNoteId: null,
});

describe('P0-4 PluginBus cursor safety, triage error preservation, and multi-thread cluster close', () => {
  test('holds cursor behind earlier in-flight and queued events when later cross-app event completes first', async () => {
    const store = new DaemonStore(':memory:');
    try {
      let release1!: () => void;
      const gate1 = new Promise<void>(r => { release1 = r; });
      let release2!: () => void;
      const gate2 = new Promise<void>(r => { release2 = r; });
      let started1!: () => void;
      const ev1Started = new Promise<void>(r => { started1 = r; });
      let started2!: () => void;
      const ev2Started = new Promise<void>(r => { started2 = r; });

      const plugin: DaemonPlugin = {
        name: 'ordered-check',
        async triage(ev) {
          if (ev.id === 1) { started1(); await gate1; }
          if (ev.id === 2) { started2(); await gate2; }
          return { action: 'ignore', workOrderId: `wo_${ev.id}`, title: `T${ev.id}`, track: 'A', status: 'needs_human', repoRoot: null };
        },
      };

      const bus = new PluginBus({ store, plugins: [plugin], logger: silentLogger });
      const p1 = bus.enqueue(makeEvent(1, { appId: 'app-a' }));
      const p2 = bus.enqueue(makeEvent(2, { appId: 'app-a' }));
      const p3 = bus.enqueue(makeEvent(3, { appId: 'app-b' }));

      await ev1Started;
      await p3; // ev3 completes while ev1 is still running and ev2 is queued
      expect(store.hasProcessedEvent(3)).toBe(true);
      expect(store.getCursor()).toBe(0);

      release1();
      await p1;
      await ev2Started; // ev1 finished, ev2 now running -> cursor may advance to 1, NEVER 3!
      expect(store.hasProcessedEvent(1)).toBe(true);
      expect(store.getCursor()).toBe(1);

      release2();
      await p2; // all 1, 2, 3 done -> cursor advances cleanly to 3
      expect(store.hasProcessedEvent(2)).toBe(true);
      expect(store.getCursor()).toBe(3);
    } finally {
      store.close();
    }
  });

  test('does not swallow throwing triage hook error as processed and allows retry once healthy', async () => {
    const store = new DaemonStore(':memory:');
    try {
      let failId10 = true;
      const plugin: DaemonPlugin = {
        name: 'flaky-triage',
        async triage(ev) {
          if (ev.id === 10 && failId10) throw new Error('transient SQLite/ACP error');
          return { action: 'ignore', workOrderId: `wo_${ev.id}`, title: `T${ev.id}`, track: 'A', status: 'needs_human', repoRoot: null };
        },
      };

      const bus = new PluginBus({ store, plugins: [plugin], logger: silentLogger });
      await bus.enqueue(makeEvent(10));
      await bus.enqueue(makeEvent(11));

      expect(store.hasProcessedEvent(10)).toBe(false);
      expect(store.hasProcessedEvent(11)).toBe(true);
      expect(store.getCursor()).toBe(0);

      failId10 = false;
      await bus.enqueue(makeEvent(10));
      expect(store.hasProcessedEvent(10)).toBe(true);
      expect(store.getCursor()).toBe(11);
    } finally {
      store.close();
    }
  });

  test('does not close multi-thread WorkOrder when only secondary thread closes, closes when all closed, and maps wontfix to dropped', async () => {
    const store = new DaemonStore(':memory:');
    try {
      const shippedCalls: string[] = [];
      const cloudStatusById = new Map<string, FeedbackDetailRecord['status']>([
        ['fb_main', 'open'],
        ['fb_dup1', 'open'],
        ['fb_dup2', 'open'],
      ]);
      const spyPlugin: DaemonPlugin = {
        name: 'ship-spy',
        async onShipped(wo) { shippedCalls.push(wo.id); },
      };

      store.upsertWorkOrder({
        id: 'wo_cluster', appId: 'app-a', title: 'Cluster issue', status: 'ready_review', track: 'B',
        primaryThreadId: 'fb_main', threadIds: ['fb_main', 'fb_dup1', 'fb_dup2'],
      });
      store.upsertWorkOrder({
        id: 'wo_single_wontfix', appId: 'app-a', title: 'Single wontfix', status: 'needs_human', track: 'C',
        primaryThreadId: 'fb_wf', threadIds: ['fb_wf'],
      });

      const bus = new PluginBus({
        store, plugins: [spyPlugin], logger: silentLogger,
        inbox: {
          getFeedback: async id => {
            const st = cloudStatusById.get(id);
            return st ? makeDetail(id, st) : null;
          },
        },
      });

      // Secondary thread fb_dup1 resolved while fb_main still open -> cluster MUST stay open
      cloudStatusById.set('fb_dup1', 'resolved');
      await bus.enqueue(makeEvent(1, { eventType: 'feedback.updated', threadId: 'fb_dup1', payload: { status: 'resolved' } }));
      expect(store.getWorkOrder('wo_cluster')?.status).toBe('ready_review');
      expect(shippedCalls).toEqual([]);

      // Secondary thread fb_dup2 wontfix while fb_main still open -> cluster MUST stay open
      cloudStatusById.set('fb_dup2', 'wontfix');
      await bus.enqueue(makeEvent(2, { eventType: 'feedback.updated', threadId: 'fb_dup2', payload: { status: 'wontfix' } }));
      expect(store.getWorkOrder('wo_cluster')?.status).toBe('ready_review');

      // Single thread wontfix -> maps to dropped, NEVER shipped, no onShipped
      await bus.enqueue(makeEvent(3, { eventType: 'feedback.updated', threadId: 'fb_wf', payload: { status: 'wontfix' } }));
      expect(store.getWorkOrder('wo_single_wontfix')?.status).toBe('dropped');
      expect(shippedCalls).toEqual([]);

      // When ALL threads in cluster are closed (fb_main also wontfix, fb_dup1 was resolved), secondary close converges cluster
      store.upsertWorkOrder({
        id: 'wo_all_wf', appId: 'app-a', title: 'All wontfix cluster', status: 'needs_human', track: 'C',
        primaryThreadId: 'fb_aw1', threadIds: ['fb_aw1', 'fb_aw2'],
      });
      cloudStatusById.set('fb_aw1', 'wontfix');
      cloudStatusById.set('fb_aw2', 'wontfix');
      await bus.enqueue(makeEvent(4, { eventType: 'feedback.updated', threadId: 'fb_aw2', payload: { status: 'wontfix' } }));
      expect(store.getWorkOrder('wo_all_wf')?.status).toBe('dropped');
      expect(shippedCalls).toEqual([]);
    } finally {
      store.close();
    }
  });

  test('deduplicates duplicate feedback.created events for the same threadId while still processing feedback.replied', async () => {
    const store = new DaemonStore(':memory:');
    try {
      const seenTriage: string[] = [];
      const seenDispatch: string[] = [];
      const plugin: DaemonPlugin = {
        name: 'dup-guard-probe',
        async triage(ev, ctx) {
          seenTriage.push(`${ev.id}:${ev.eventType}:${ev.threadId}`);
          const wo = ctx.store.upsertWorkOrder({
            id: `wo_${ev.threadId}`, appId: ev.appId, title: `T:${ev.threadId}`, status: 'queued', track: 'A',
            primaryThreadId: ev.threadId, threadIds: [ev.threadId],
          });
          return { action: 'dispatch', workOrderId: wo.id, title: wo.title, track: wo.track, status: wo.status, repoRoot: '/tmp/repo' };
        },
        async dispatch(dec, ev) {
          seenDispatch.push(`${ev.id}:${dec.workOrderId}`);
          return { outcome: 'acp_started', workOrderId: dec.workOrderId };
        },
      };

      const bus = new PluginBus({ store, plugins: [plugin], logger: silentLogger });
      await bus.enqueue(makeEvent(100, { threadId: 'fb_same' }));
      await bus.enqueue(makeEvent(101, { threadId: 'fb_same' }));

      // Even after the WorkOrder closes to shipped, a replayed feedback.created with a new eventId stays idempotent
      store.upsertWorkOrder({
        id: 'wo_fb_same', appId: 'app-a', title: 'T:fb_same', status: 'shipped', track: 'A',
        primaryThreadId: 'fb_same', threadIds: ['fb_same'],
      });
      await bus.enqueue(makeEvent(102, { threadId: 'fb_same' }));

      // Pre-seeded WorkOrder (e.g., from cloud sync) also prevents duplicate feedback.created triage
      store.upsertWorkOrder({
        id: 'wo_fb_synced', appId: 'app-a', title: 'Pre-synced', status: 'needs_human', track: 'B',
        primaryThreadId: 'fb_synced', threadIds: ['fb_synced'],
      });
      await bus.enqueue(makeEvent(103, { threadId: 'fb_synced' }));

      // Follow-up reporter reply on the same thread MUST still pass through
      await bus.enqueue(makeEvent(104, {
        eventType: 'feedback.replied',
        threadId: 'fb_same',
        payload: { role: 'reporter', bodyPreview: '还有个补充' },
      }));

      expect(seenTriage).toEqual([
        '100:feedback.created:fb_same',
        '104:feedback.replied:fb_same',
      ]);
      expect(seenDispatch).toEqual([
        '100:wo_fb_same',
        '104:wo_fb_same',
      ]);
      expect(store.getCursor()).toBe(104);
      const events = store.listProcessedEventsForThreads(['fb_same', 'fb_synced']);
      expect(events.find(e => e.eventId === 101)?.outcome).toBe('ignored:duplicate_created');
      expect(events.find(e => e.eventId === 102)?.outcome).toBe('ignored:duplicate_created');
      expect(events.find(e => e.eventId === 103)?.outcome).toBe('ignored:duplicate_created');
    } finally {
      store.close();
    }
  });
});
