import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signReporterAssertion } from '../../core/src/reporter-auth';
import type { FeedbackDetailRecord, FeedbackSummaryItem, RequirementsDigestResponse } from '../../core/src/types';
import { createInboxApp, type InboxAppInstance } from '../src/app';
import { extFromMime } from '../src/routes-public';

const ADMIN_TOKEN = 'test-requirements-admin-token-001';
const ORIGIN = 'https://hub.example.test';
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x08, 0x00]);
const ADMIN_ONLY_KEYS = ['topic', 'priority', 'aiSummary', 'relatedIds', 'digestUpdatedAt'];

const tempDirs: string[] = [];
const activeApps: InboxAppInstance[] = [];

afterEach(() => {
  while (activeApps.length > 0) activeApps.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function setup() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-req-test-'));
  tempDirs.push(dataDir);
  const instance = createInboxApp({ dataDir, adminToken: ADMIN_TOKEN });
  activeApps.push(instance);
  const app = instance.app;
  const res = await app.request('/v1/admin/apps', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: 'demo-hub', name: 'Demo Hub', allowedOrigins: [ORIGIN] }),
  });
  const { app: registered } = (await res.json()) as { app: { ingestKey: string; reporterSecret: string } };
  const tokA = signReporterAssertion(registered.reporterSecret, { appId: 'demo-hub', sub: 'u_a', name: '小美' });
  const tokBoss = signReporterAssertion(registered.reporterSecret, { appId: 'demo-hub', sub: 'u_boss', name: 'Boss Wu', viewScope: 'all' });
  const reporterHeaders = (tok: string, json = true) => ({
    Origin: ORIGIN,
    'X-Shipbox-Key': registered.ingestKey,
    'X-Shipbox-Assertion': tok,
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  });
  const admin = async <T>(url: string, init: { method?: string; body?: unknown } = {}) => {
    const r = await app.request(url, {
      method: init.method ?? 'GET',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    return { status: r.status, data: (await r.json()) as T };
  };
  const submit = async (tok: string, message: string, kind?: string, assetId?: string) => {
    const r = await app.request('/v1/feedback', {
      method: 'POST',
      headers: reporterHeaders(tok),
      body: JSON.stringify({
        appId: 'demo-hub', route: '/reports', pageTitle: '报表', title: message, message,
        ...(kind ? { kind } : {}),
        items: [{ kind: assetId ? 'file' : 'text', note: message, ...(assetId ? { assetId } : {}) }],
      }),
    });
    expect(r.status).toBe(201);
    return (await r.json()) as { id: string; thread: Record<string, unknown> };
  };
  const upload = async (tok: string, file: File) => {
    const form = new FormData();
    form.set('appId', 'demo-hub');
    form.set('kind', 'attachment');
    form.set('file', file);
    const r = await app.request('/v1/assets', { method: 'POST', headers: reporterHeaders(tok, false), body: form });
    return { status: r.status, data: (await r.json()) as { asset?: { id: string; ext: string; mime: string } } };
  };
  const events = async () => {
    const { data } = await admin<{ events: { eventType: string; threadId: string; payload: Record<string, unknown> }[] }>(
      '/v1/admin/events/poll?sinceId=0&limit=200',
    );
    return data.events;
  };
  return { app, tokA, tokBoss, reporterHeaders, admin, submit, upload, events };
}

describe('requirement collection mode', () => {
  test('accepts md/docx/pptx uploads, rejects forged docx, and creates requirement threads with default progress + SSE kind', async () => {
    const { tokA, upload, submit, admin, events } = await setup();
    const docx = await upload(tokA, new File([ZIP_BYTES], '需求说明.docx', { type: '' }));
    expect(docx.status).toBe(201);
    expect(docx.data.asset?.ext).toBe('docx');
    const pptx = await upload(tokA, new File([ZIP_BYTES], 'deck.pptx', {
      type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    }));
    expect(pptx.status).toBe(201);
    expect(pptx.data.asset).toMatchObject({
      ext: 'pptx',
      mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    });
    expect(extFromMime('text/markdown; charset=utf-8')).toBe('md');
    expect(extFromMime('application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('docx');
    expect(extFromMime('application/vnd.openxmlformats-officedocument.presentationml.presentation')).toBe('pptx');
    const md = await upload(tokA, new File(['# 想法\n- 月度汇总'], 'notes.markdown', { type: 'text/markdown' }));
    expect(md.data.asset).toMatchObject({ ext: 'md', mime: 'text/markdown; charset=utf-8' });
    expect((await upload(tokA, new File(['<html>'], 'fake.docx'))).status).toBe(400);
    expect((await upload(tokA, new File([new Uint8Array([0x23, 0x00])], 'bin.md'))).status).toBe(400);

    const created = await submit(tokA, '希望增加月度汇总看板', 'requirement', docx.data.asset!.id);
    expect(created.thread).toMatchObject({ kind: 'requirement', status: 'open', progressNote: '已收录至需求池，可随时继续补充资料' });
    const { data } = await admin<{ feedback: FeedbackDetailRecord }>(`/v1/admin/feedback/${created.id}`);
    expect(data.feedback.kind).toBe('requirement');
    expect(data.feedback.contributors).toEqual(['小美']);

    const plain = await submit(tokA, '导出按钮报错');
    expect(plain.thread.kind).toBe('feedback');
    expect(plain.thread.progressNote).toBeNull();

    const createdEvents = (await events()).filter(e => e.eventType === 'feedback.created');
    expect(createdEvents.map(e => e.payload.kind)).toEqual(['requirement', 'feedback']);
  });

  test('reporter follow-ups keep requirements open, track contributors, and filter by kind/q', async () => {
    const { app, tokA, tokBoss, reporterHeaders, submit, admin, events } = await setup();
    const req = await submit(tokA, '希望增加月度汇总看板', 'requirement');
    const bug = await submit(tokA, '导出按钮报错');

    const reply = async (tok: string, id: string, body: string) => {
      const r = await app.request(`/v1/me/feedback/${id}/messages`, {
        method: 'POST', headers: reporterHeaders(tok), body: JSON.stringify({ appId: 'demo-hub', body }),
      });
      expect(r.status).toBe(201);
      return ((await r.json()) as { thread: { status: string; progressNote: string | null } }).thread;
    };

    await admin(`/v1/admin/feedback/${req.id}`, { method: 'PATCH', body: { status: 'needs_info' } });
    expect(await reply(tokBoss, req.id, '再补充一份门店清单')).toMatchObject({ status: 'open', progressNote: '已补充新资料，待整理' });
    await admin(`/v1/admin/feedback/${req.id}`, { method: 'PATCH', body: { status: 'in_progress', progressNote: '整理中' } });
    expect(await reply(tokA, req.id, '补充截图')).toMatchObject({ status: 'in_progress', progressNote: '整理中' });
    await admin(`/v1/admin/feedback/${req.id}`, { method: 'PATCH', body: { status: 'resolved' } });
    expect(await reply(tokA, req.id, '又想到一点')).toMatchObject({ status: 'open', progressNote: '已补充新资料，待整理' });
    await admin(`/v1/admin/feedback/${req.id}`, { method: 'PATCH', body: { status: 'wontfix' } });
    expect(await reply(tokA, req.id, '补充新场景')).toMatchObject({ status: 'open', progressNote: '已补充新资料，待整理' });

    // Ordinary feedback keeps the legacy needs_info -> in_progress behaviour
    await admin(`/v1/admin/feedback/${bug.id}`, { method: 'PATCH', body: { status: 'needs_info' } });
    expect((await reply(tokA, bug.id, '点击导出就报错')).status).toBe('in_progress');

    const repliedKinds = (await events()).filter(e => e.eventType === 'feedback.replied').map(e => e.payload.kind);
    expect(repliedKinds).toEqual(['requirement', 'requirement', 'requirement', 'requirement', 'feedback']);

    const meList = async (query: string) => {
      const r = await app.request(`/v1/me/feedback?appId=demo-hub${query}`, { headers: reporterHeaders(tokA) });
      return ((await r.json()) as { items: { id: string; kind: string; contributors: string[] }[] }).items;
    };
    const reqOnly = await meList('&kind=requirement');
    expect(reqOnly.map(i => i.id)).toEqual([req.id]);
    expect(reqOnly[0]!.contributors).toEqual(['小美', 'Boss Wu']);
    expect((await meList('&kind=feedback')).map(i => i.id)).toEqual([bug.id]);
    expect((await meList('&kind=all')).length).toBe(2);
    expect((await app.request('/v1/me/feedback?appId=demo-hub&kind=wish', { headers: reporterHeaders(tokA) })).status).toBe(400);

    const list = async (query: string) => (await admin<{ items: FeedbackSummaryItem[] }>(`/v1/admin/feedback?${query}`)).data.items;
    expect((await list('kind=requirement')).map(i => i.id)).toEqual([req.id]);
    expect((await list('kind=all')).length).toBe(2);
    expect((await list('q=%E5%AF%BC%E5%87%BA')).map(i => i.id)).toEqual([bug.id]);
    expect((await list('q=100%25')).length).toBe(0);
    expect((await list('q=%E5%8F%B6%E8%80%81%E6%9D%BF')).length).toBe(0);
    expect((await admin<{ count: number; kind: string }>('/v1/admin/feedback/count?kind=requirement')).data).toMatchObject({ count: 1, kind: 'requirement' });
    expect((await admin<{ count: number }>('/v1/admin/feedback/count?q=%E5%AF%BC%E5%87%BA')).data.count).toBe(1);
    expect((await admin('/v1/admin/feedback?kind=wish')).status).toBe(400);
  });

  test('PATCH kind conversion writes a system message, marks unread, and emits previousKind', async () => {
    const { tokA, submit, admin, events } = await setup();
    const bug = await submit(tokA, '能不能支持批量导出');

    const toReq = await admin<{ feedback: FeedbackDetailRecord }>(`/v1/admin/feedback/${bug.id}`, {
      method: 'PATCH',
      body: { kind: 'requirement' },
    });
    expect(toReq.status).toBe(200);
    expect(toReq.data.feedback).toMatchObject({
      kind: 'requirement',
      unreadByReporter: true,
      progressNote: '已收录至需求池，可随时继续补充资料',
    });
    const sysToReq = toReq.data.feedback.messages?.at(-1);
    expect(sysToReq).toMatchObject({
      role: 'system',
      author: '系统',
      body: '已转为需求资料收录，可随时在此继续补充文字或附件。',
    });

    // Same-kind PATCH is a no-op (no duplicate system message)
    const noop = await admin<{ feedback: FeedbackDetailRecord }>(`/v1/admin/feedback/${bug.id}`, {
      method: 'PATCH',
      body: { kind: 'requirement' },
    });
    expect(noop.data.feedback.messages?.length).toBe(toReq.data.feedback.messages?.length);

    // Converting back to feedback writes system message and preserves custom progressNote when passed
    const toFb = await admin<{ feedback: FeedbackDetailRecord }>(`/v1/admin/feedback/${bug.id}`, {
      method: 'PATCH',
      body: { kind: 'feedback', progressNote: '排期修复' },
    });
    expect(toFb.data.feedback).toMatchObject({
      kind: 'feedback',
      unreadByReporter: true,
      progressNote: '排期修复',
    });
    expect(toFb.data.feedback.messages?.at(-1)).toMatchObject({
      role: 'system',
      author: '系统',
      body: '已转为问题/功能工单跟进处理。',
    });

    // Explicit progressNote when converting to requirement is honored
    const toReqCustom = await admin<{ feedback: FeedbackDetailRecord }>(`/v1/admin/feedback/${bug.id}`, {
      method: 'PATCH',
      body: { kind: 'requirement', progressNote: 'Q2 规划池' },
    });
    expect(toReqCustom.data.feedback.progressNote).toBe('Q2 规划池');

    const updatedEvents = (await events()).filter(e => e.eventType === 'feedback.updated' && e.threadId === bug.id);
    expect(updatedEvents.map(e => ({ kind: e.payload.kind, previousKind: e.payload.previousKind }))).toEqual([
      { kind: 'requirement', previousKind: 'feedback' },
      { kind: 'feedback', previousKind: 'requirement' },
      { kind: 'requirement', previousKind: 'feedback' },
    ]);
  });

  test('admin curation fields auto-update digestUpdatedAt, support q search, and never leak to /v1/me/*', async () => {
    const { app, tokA, reporterHeaders, submit, admin } = await setup();
    const req = await submit(tokA, '门店月报导出', 'requirement');
    const rel = await submit(tokA, '财务对账单');
    const initialUpdatedAt = req.thread.updatedAt;

    const curated = await admin<{ feedback: FeedbackDetailRecord }>(`/v1/admin/feedback/${req.id}`, {
      method: 'PATCH',
      body: {
        topic: 'Billing_Export',
        priority: 'high',
        aiSummary: '整合多门店月度营收与核销明细导出',
        relatedIds: [` ${rel.id} `, rel.id],
      },
    });
    expect(curated.status).toBe(200);
    expect(curated.data.feedback).toMatchObject({
      topic: 'Billing_Export',
      priority: 'high',
      aiSummary: '整合多门店月度营收与核销明细导出',
      relatedIds: [rel.id],
      unreadByReporter: false,
      updatedAt: initialUpdatedAt,
    });
    expect(curated.data.feedback.digestUpdatedAt).toBeTruthy();

    // q searches topic, ai_summary, and reporter_name case-insensitively and escapes LIKE wildcards
    const search = async (q: string) =>
      (await admin<{ items: FeedbackSummaryItem[] }>(`/v1/admin/feedback?q=${encodeURIComponent(q)}`)).data.items.map(i => i.id);
    expect(await search('billing_export')).toEqual([req.id]);
    expect(await search('billingXexport')).toEqual([]);
    expect(await search('核销明细')).toEqual([req.id]);
    expect(await search('小美')).toEqual(expect.arrayContaining([req.id, rel.id]));

    // Explicit digestUpdatedAt is respected; clearing to null works
    const explicitIso = '2026-12-01T08:30:00.000Z';
    const explicit = await admin<{ feedback: FeedbackDetailRecord }>(`/v1/admin/feedback/${req.id}`, {
      method: 'PATCH',
      body: { priority: 'low', digestUpdatedAt: explicitIso },
    });
    expect(explicit.data.feedback).toMatchObject({ priority: 'low', digestUpdatedAt: explicitIso });

    // Validation errors for malformed curation fields
    expect((await admin(`/v1/admin/feedback/${req.id}`, { method: 'PATCH', body: { priority: 'p0' } })).status).toBe(400);
    expect((await admin(`/v1/admin/feedback/${req.id}`, { method: 'PATCH', body: { relatedIds: ['bad!'] } })).status).toBe(400);
    expect((await admin(`/v1/admin/feedback/${req.id}`, { method: 'PATCH', body: { digestUpdatedAt: 'not-a-date' } })).status).toBe(400);

    // Public /v1/me/* endpoints must NEVER expose admin curation fields
    const meListRes = await app.request('/v1/me/feedback?appId=demo-hub', { headers: reporterHeaders(tokA) });
    const meList = (await meListRes.json()) as { items: Record<string, unknown>[] };
    const meItem = meList.items.find(i => i.id === req.id)!;
    const meDetailRes = await app.request(`/v1/me/feedback/${req.id}?appId=demo-hub`, { headers: reporterHeaders(tokA) });
    const meDetail = ((await meDetailRes.json()) as { thread: Record<string, unknown> }).thread;
    for (const key of ADMIN_ONLY_KEYS) {
      expect(Object.prototype.hasOwnProperty.call(meItem, key)).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(meDetail, key)).toBe(false);
    }

    // Nullable reset clears curation fields
    const cleared = await admin<{ feedback: FeedbackDetailRecord }>(`/v1/admin/feedback/${req.id}`, {
      method: 'PATCH',
      body: { topic: null, priority: null, aiSummary: null, relatedIds: null, digestUpdatedAt: null },
    });
    expect(cleared.data.feedback).toMatchObject({
      topic: null, priority: null, aiSummary: null, relatedIds: [], digestUpdatedAt: null,
    });
  });

  test('GET /v1/admin/requirements/digest groups active requirements by priority, inFlight feedback, and recentHistory', async () => {
    const { tokA, submit, admin } = await setup();
    const rNone = await submit(tokA, '未设优先级需求', 'requirement');
    const rLow = await submit(tokA, '低优需求', 'requirement');
    const rMed = await submit(tokA, '中优需求', 'requirement');
    const rHigh = await submit(tokA, '高优需求', 'requirement');
    const fbActive = await submit(tokA, '进行中缺陷');
    const fbDone = await submit(tokA, '已解决缺陷');
    const reqWontfix = await submit(tokA, '暂缓需求', 'requirement');

    await admin(`/v1/admin/feedback/${rLow.id}`, { method: 'PATCH', body: { priority: 'low' } });
    await admin(`/v1/admin/feedback/${rMed.id}`, { method: 'PATCH', body: { priority: 'medium', status: 'in_progress' } });
    await admin(`/v1/admin/feedback/${rHigh.id}`, { method: 'PATCH', body: { priority: 'high', topic: '核心流程' } });
    await admin(`/v1/admin/feedback/${fbActive.id}`, { method: 'PATCH', body: { status: 'in_progress' } });
    const longNote = `修复说明：${'已完成优化并补充回归测试，'.repeat(25)}`;
    await admin(`/v1/admin/feedback/${fbDone.id}`, {
      method: 'PATCH',
      body: { status: 'resolved', resolutionNote: longNote, resolvedCommit: 'abc1234' },
    });
    await admin(`/v1/admin/feedback/${reqWontfix.id}`, {
      method: 'PATCH',
      body: { status: 'wontfix', resolutionNote: '与现有流程冲突，暂不采纳' },
    });

    const { status, data } = await admin<RequirementsDigestResponse & { ok: boolean }>(
      '/v1/admin/requirements/digest?appId=demo-hub',
    );
    expect(status).toBe(200);
    expect(data.ok).toBe(true);
    expect(data.appId).toBe('demo-hub');
    expect(Number.isFinite(Date.parse(data.generatedAt))).toBe(true);
    expect(data.requirements.map(r => r.id)).toEqual([rHigh.id, rMed.id, rLow.id, rNone.id]);
    expect(data.requirements[0]!.resolutionNotePreview).toBeNull();
    expect(data.inFlight.map(f => f.id)).toEqual([fbActive.id]);
    expect(data.recentHistory.map(h => h.id)).toEqual(expect.arrayContaining([fbDone.id, reqWontfix.id]));

    const doneItem = data.recentHistory.find(h => h.id === fbDone.id)!;
    expect(doneItem.resolutionNotePreview).not.toBeNull();
    expect(doneItem.resolutionNotePreview!.length).toBeLessThanOrEqual(200);
    expect(doneItem.resolutionNotePreview!.endsWith('…')).toBe(true);
    expect(doneItem.resolvedCommit).toBe('abc1234');

    // limit & historyLimit caps and validation
    const capped = await admin<RequirementsDigestResponse>('/v1/admin/requirements/digest?limit=2&historyLimit=1');
    expect(capped.data.appId).toBeNull();
    expect(capped.data.requirements.length).toBe(2);
    expect(capped.data.recentHistory.length).toBe(1);
    expect((await admin('/v1/admin/requirements/digest?historyLimit=101')).status).toBe(400);
  });
});
