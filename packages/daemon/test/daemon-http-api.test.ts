import { afterEach, describe, expect, test } from 'bun:test';
import {
  startDaemonHttpServer,
  type CloudFeedbackDetailLite, type CloudFeedbackSummaryLite, type DaemonHttpServerDeps,
} from '../src/http-api';
import { DaemonStore } from '../src/store';
import type { AcpTriageVerdict, DaemonLocalConfig, DaemonStoreApi, WorkOrderRecord } from '../src/types';

const servers: Array<() => void> = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()!();
});

const dummyVerdict: AcpTriageVerdict = {
  route: 'needs_human', track: 'B', title: 'Test', reason: 'Test reason',
};

const jsonReq = async <T = Record<string, unknown>>(url: string): Promise<{ status: number; data: T }> => {
  const res = await fetch(url);
  return { status: res.status, data: (await res.json()) as T };
};

const makeCloudSummary = (id: string, extra: Partial<CloudFeedbackSummaryLite> = {}): CloudFeedbackSummaryLite => ({
  id, appId: 'demo-hub', status: 'open', title: id, route: '/ops', author: 'reporter', messagePreview: 'preview',
  hasScreenshot: false, primaryAssetId: null, createdAt: '2026-12-06T10:00:00Z', updatedAt: '2026-12-06T10:00:00Z',
  ...extra,
});

function withProvenanceStore(
  base: DaemonStore,
  provenanceById: Readonly<Record<string, { readonly accountSlot?: number | null; readonly workerModel?: string | null }>>,
): DaemonStoreApi {
  const attach = (wo: WorkOrderRecord): WorkOrderRecord => {
    const extra = provenanceById[wo.id];
    return extra ? ({ ...wo, ...extra } as WorkOrderRecord) : wo;
  };
  return {
    getCursor: appId => base.getCursor(appId),
    setCursor: (id, appId) => base.setCursor(id, appId),
    hasProcessedEvent: id => base.hasProcessedEvent(id),
    markEventProcessed: input => base.markEventProcessed(input),
    listProcessedEvents: limit => base.listProcessedEvents(limit),
    getWorkOrder: id => { const wo = base.getWorkOrder(id); return wo ? attach(wo) : null; },
    upsertWorkOrder: input => attach(base.upsertWorkOrder(input)),
    linkThreadToWorkOrder: (woId, tid) => base.linkThreadToWorkOrder(woId, tid),
    findOpenWorkOrderForThread: (appId, tid) => { const wo = base.findOpenWorkOrderForThread(appId, tid); return wo ? attach(wo) : null; },
    listOpenWorkOrders: appId => base.listOpenWorkOrders(appId).map(attach),
    listWorkOrders: filter => base.listWorkOrders(filter).map(attach),
    getOrchestrator: appId => base.getOrchestrator(appId),
    upsertOrchestrator: input => base.upsertOrchestrator(input),
    close: () => base.close(),
  };
}

function startFixture(
  overrides: Partial<DaemonHttpServerDeps> = {},
  provenanceById: Readonly<Record<string, { readonly accountSlot?: number | null; readonly workerModel?: string | null }>> = {},
) {
  const baseStore = new DaemonStore(':memory:');
  const store = Object.keys(provenanceById).length > 0 ? withProvenanceStore(baseStore, provenanceById) : baseStore;
  let config: DaemonLocalConfig = { mode: 'acp-triage' };
  const srv = startDaemonHttpServer({
    store, port: 0, version: '0.4.2-test',
    getRuntimeState: () => ({ sseConnected: true, startedAtMs: Date.now() - 2_000, lastEventAt: '2026-12-06T16:00:00Z' }),
    loadConfig: () => config,
    saveConfig: next => { config = next; },
    onTriageWorkOrder: async id => ({ workOrder: store.getWorkOrder(id)!, verdict: dummyVerdict, costCny: 0.05 }),
    onRunAcpWorker: async id => ({ started: true, workOrder: store.getWorkOrder(id)! }),
    onAttachRex: async () => ({ outcome: 'spawned_new', rexBlockId: 'blk-1', rexWindowId: 'win-1', acpSessionId: null }),
    ...overrides,
  });
  servers.push(() => { srv.close(); store.close(); });
  return { srv, baseStore };
}

describe('shipboxd HTTP API provenance, cloud progress enrichment, and ordering', () => {
  test('exposes accountSlot, workerModel, cloudStatus, and cloudProgressNote on /api/work-orders, /api/inbox, and /api/work-orders/:id', async () => {
    const cloudList: CloudFeedbackSummaryLite[] = [
      makeCloudSummary('fb_ops', {
        status: 'in_progress',
        progressNote: '  feat/ops-pending-redesign (f7e2a0b) 已完成  ',
      }),
      makeCloudSummary('fb_studio', {
        status: 'resolved',
        progressNote: '已合并发布至生产环境',
      }),
      makeCloudSummary('fb_blank', {
        status: 'open',
        progressNote: '   ',
      }),
    ];
    const cloudDetails: Record<string, CloudFeedbackDetailLite> = {
      fb_ops: { ...cloudList[0]!, message: 'Ops queue looks noisy' },
      fb_studio: { ...cloudList[1]!, message: 'Studio sidebar update' },
      fb_blank: { ...cloudList[2]!, message: 'Blank note test' },
    };

    const { srv, baseStore } = startFixture(
      {
        listCloudFeedback: async () => cloudList,
        getCloudFeedback: async id => cloudDetails[id] ?? null,
      },
      {
        wo_ops: { accountSlot: 11, workerModel: ' claude-opus-4-6 ' },
        wo_studio: { accountSlot: 1, workerModel: 'gemini-3.1-pro' },
        wo_blank: { accountSlot: -1, workerModel: '   ' },
      },
    );

    baseStore.upsertWorkOrder({
      id: 'wo_ops', appId: 'demo-hub', title: 'Ops redesign', status: 'needs_human', track: 'B',
      primaryThreadId: 'fb_ops', threadIds: ['fb_ops'], updatedAt: '2026-12-06T16:10:00Z',
    });
    baseStore.upsertWorkOrder({
      id: 'wo_studio', appId: 'demo-hub', title: 'Studio sidebar', status: 'ready_review', track: 'A',
      threadIds: ['fb_studio'], updatedAt: '2026-12-06T16:20:00Z',
    });
    baseStore.upsertWorkOrder({
      id: 'wo_blank', appId: 'demo-hub', title: 'Blank metadata', status: 'needs_human', track: 'A',
      primaryThreadId: 'fb_blank', threadIds: ['fb_blank'], updatedAt: '2026-12-06T16:05:00Z',
    });
    baseStore.upsertWorkOrder({
      id: 'wo_local_only', appId: 'demo-hub', title: 'Local only', status: 'needs_human', track: 'A',
      threadIds: [], updatedAt: '2026-12-06T16:00:00Z',
    });

    const listRes = await jsonReq<{ ok: boolean; items: Array<Record<string, unknown>> }>(`${srv.url}/api/work-orders`);
    expect(listRes.status).toBe(200);
    expect(listRes.data.ok).toBe(true);

    const byId = new Map(listRes.data.items.map(it => [it.id as string, it]));
    expect(byId.get('wo_ops')).toMatchObject({
      accountSlot: 11, workerModel: 'claude-opus-4-6',
      cloudStatus: 'in_progress', cloudProgressNote: 'feat/ops-pending-redesign (f7e2a0b) 已完成',
    });
    expect(byId.get('wo_studio')).toMatchObject({
      accountSlot: 1, workerModel: 'gemini-3.1-pro',
      cloudStatus: 'resolved', cloudProgressNote: '已合并发布至生产环境',
    });
    expect(byId.get('wo_blank')).toMatchObject({
      accountSlot: null, workerModel: null, cloudStatus: 'open', cloudProgressNote: null,
    });
    expect(byId.get('wo_local_only')).toMatchObject({
      accountSlot: null, workerModel: null, cloudStatus: null, cloudProgressNote: null,
    });

    const inboxRes = await jsonReq<{ ok: boolean; items: Array<Record<string, unknown>> }>(`${srv.url}/api/inbox?bucket=actionable`);
    expect(inboxRes.status).toBe(200);
    const inboxOps = inboxRes.data.items.find(it => it.workOrderId === 'wo_ops');
    expect(inboxOps).toMatchObject({
      accountSlot: 11, workerModel: 'claude-opus-4-6',
      cloudStatus: 'in_progress', cloudProgressNote: 'feat/ops-pending-redesign (f7e2a0b) 已完成',
    });

    const searchByBranch = await jsonReq<{ items: Array<Record<string, unknown>> }>(`${srv.url}/api/inbox?q=ops-pending-redesign`);
    expect(searchByBranch.data.items.map(it => it.workOrderId)).toEqual(['wo_ops']);

    const detailRes = await jsonReq<{ ok: boolean; workOrder: Record<string, unknown> }>(`${srv.url}/api/work-orders/wo_ops`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.data.workOrder).toMatchObject({
      id: 'wo_ops', accountSlot: 11, workerModel: 'claude-opus-4-6',
      cloudStatus: 'in_progress', cloudProgressNote: 'feat/ops-pending-redesign (f7e2a0b) 已完成',
    });
  });

  test('degrades cloudStatus and cloudProgressNote to null when cloud API is offline', async () => {
    const { srv, baseStore } = startFixture(
      {
        listCloudFeedback: async () => { throw new Error('ECONNREFUSED'); },
        getCloudFeedback: async () => { throw new Error('ECONNREFUSED'); },
      },
      { wo_off: { accountSlot: 3, workerModel: 'gemini-3.1-pro' } },
    );
    baseStore.upsertWorkOrder({
      id: 'wo_off', appId: 'demo-hub', title: 'Offline test', status: 'needs_human', track: 'A',
      primaryThreadId: 'fb_off', threadIds: ['fb_off'],
    });

    const listRes = await jsonReq<{ ok: boolean; items: Array<Record<string, unknown>> }>(`${srv.url}/api/work-orders`);
    expect(listRes.status).toBe(200);
    expect(listRes.data.items[0]).toMatchObject({
      id: 'wo_off', accountSlot: 3, workerModel: 'gemini-3.1-pro',
      cloudStatus: null, cloudProgressNote: null,
    });

    const detailRes = await jsonReq<{ ok: boolean; workOrder: Record<string, unknown> }>(`${srv.url}/api/work-orders/wo_off`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.data.workOrder).toMatchObject({
      id: 'wo_off', accountSlot: 3, workerModel: 'gemini-3.1-pro',
      cloudStatus: null, cloudProgressNote: null,
    });
  });

  test('orders /api/work-orders and /api/inbox predictably by updatedAt DESC with deterministic ready_review/needs_human tie-breaking', async () => {
    const { srv, baseStore } = startFixture();
    baseStore.upsertWorkOrder({
      id: 'wo_older', appId: 'demo-hub', title: 'Older', status: 'ready_review', track: 'A',
      createdAt: '2026-12-06T12:00:00Z', updatedAt: '2026-12-06T12:00:00Z',
    });
    baseStore.upsertWorkOrder({
      id: 'wo_ms_newer', appId: 'demo-hub', title: 'Newer by ms', status: 'needs_human', track: 'A',
      createdAt: '2026-12-06T12:00:00Z', updatedAt: '2026-12-06T12:00:00.500Z',
    });
    baseStore.upsertWorkOrder({
      id: 'wo_tie_human', appId: 'demo-hub', title: 'Tie human', status: 'needs_human', track: 'A',
      createdAt: '2026-12-06T15:00:00Z', updatedAt: '2026-12-06T15:00:00Z',
    });
    baseStore.upsertWorkOrder({
      id: 'wo_tie_review', appId: 'demo-hub', title: 'Tie review', status: 'ready_review', track: 'A',
      createdAt: '2026-12-06T15:00:00Z', updatedAt: '2026-12-06T15:00:00Z',
    });
    baseStore.upsertWorkOrder({
      id: 'wo_tie_triage', appId: 'demo-hub', title: 'Tie triaging', status: 'triaging', track: 'A',
      createdAt: '2026-12-06T15:00:00Z', updatedAt: '2026-12-06T15:00:00Z',
    });

    const woList = await jsonReq<{ items: Array<{ id: string }> }>(`${srv.url}/api/work-orders`);
    expect(woList.data.items.map(it => it.id)).toEqual([
      'wo_tie_review', 'wo_tie_human', 'wo_tie_triage', 'wo_ms_newer', 'wo_older',
    ]);

    const inboxAct = await jsonReq<{ items: Array<{ workOrderId: string }> }>(`${srv.url}/api/inbox?bucket=actionable`);
    expect(inboxAct.data.items.map(it => it.workOrderId)).toEqual([
      'wo_tie_review', 'wo_tie_human', 'wo_tie_triage', 'wo_ms_newer', 'wo_older',
    ]);
  });

  test('exposes per-app countsByApp on /api/health and /api/inbox for multi-project switcher', async () => {
    const { srv, baseStore } = startFixture({
      loadConfig: () => ({ mode: 'acp-triage', repoPaths: { 'demo-hub': '/tmp/demo-hub', 'demo-portal': '/tmp/demo-portal' } }),
    });
    baseStore.upsertWorkOrder({
      id: 'wo_portal_1', appId: 'demo-portal', title: 'DemoPortal hotkeys', status: 'in_progress', track: 'A',
      createdAt: '2026-12-10T01:00:00Z', updatedAt: '2026-12-10T01:00:00Z',
    });
    baseStore.upsertWorkOrder({
      id: 'wo_hub_1', appId: 'demo-hub', title: 'Hub review', status: 'ready_review', track: 'A',
      createdAt: '2026-12-10T02:00:00Z', updatedAt: '2026-12-10T02:00:00Z',
    });
    baseStore.upsertWorkOrder({
      id: 'wo_hub_2', appId: 'demo-hub', title: 'Hub shipped', status: 'shipped', track: 'A',
      createdAt: '2026-12-10T00:30:00Z', updatedAt: '2026-12-10T00:30:00Z',
    });

    const health = await jsonReq<{
      apps: string[];
      counts: Record<string, number>;
      countsByApp: Record<string, Record<string, number>>;
    }>(`${srv.url}/api/health`);
    expect(health.status).toBe(200);
    expect(health.data.apps).toEqual(['demo-hub', 'demo-portal']);
    expect(health.data.countsByApp['demo-portal']).toMatchObject({ inProgress: 1, readyReview: 0, totalOpen: 1 });
    expect(health.data.countsByApp['demo-hub']).toMatchObject({ readyReview: 1, shipped: 1, totalOpen: 1 });

    const inbox = await jsonReq<{
      items: Array<{ workOrderId: string }>;
      countsByApp: Record<string, Record<string, number>>;
    }>(`${srv.url}/api/inbox?bucket=active&app=demo-portal`);
    expect(inbox.status).toBe(200);
    expect(inbox.data.items.map(it => it.workOrderId)).toEqual(['wo_portal_1']);
    expect(inbox.data.countsByApp['demo-portal']?.inProgress).toBe(1);
    expect(inbox.data.countsByApp['demo-hub']?.readyReview).toBe(1);
  });
});
