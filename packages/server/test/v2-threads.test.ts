import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signReporterAssertion, verifyReporterAssertion } from '../../core/src/reporter-auth';
import { createInboxApp, type InboxAppInstance } from '../src/app';

const ADMIN_TOKEN = 'test-v2-admin-token-001';
const REAL_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);
const REAL_PNG_DATA_URL = `data:image/png;base64,${REAL_PNG_BYTES.toString('base64')}`;

const tempDirs: string[] = [];
const activeApps: InboxAppInstance[] = [];

function createEnv() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-v2-test-'));
  tempDirs.push(dataDir);
  const instance = createInboxApp({ dataDir, adminToken: ADMIN_TOKEN });
  activeApps.push(instance);
  return { dataDir, instance };
}

function adminHeaders() {
  return { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' };
}

async function registerApp(instance: InboxAppInstance, appId = 'demo-hub') {
  const res = await instance.app.request('/v1/admin/apps', {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify({
      appId,
      name: 'Demo Hub',
      allowedOrigins: ['https://203.0.113.10', 'http://127.0.0.1:*'],
    }),
  });
  expect(res.status).toBe(201);
  const data = (await res.json()) as { app: { appId: string; ingestKey: string; reporterSecret: string } };
  return data.app;
}

afterEach(() => {
  while (activeApps.length > 0) activeApps.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Shipbox v0.2 Threads, Assets, Two-Tier Reporter Identity & Migration', () => {
  test('HMAC reporter assertion signs, verifies, and rejects wrong secret/app/expired tokens', () => {
    const now = Date.UTC(2026, 11, 6, 10, 0, 0);
    const token = signReporterAssertion('sbs_secret_a', { appId: 'demo-hub', sub: 'usr_ye', name: 'Alice Chen', ttlSeconds: 300 }, now);
    const ok = verifyReporterAssertion(token, 'sbs_secret_a', 'demo-hub', now + 60_000);
    expect(ok).toMatchObject({ appId: 'demo-hub', sub: 'usr_ye', name: 'Alice Chen' });

    expect(verifyReporterAssertion(token, 'sbs_wrong_secret', 'demo-hub', now)).toBeNull();
    expect(verifyReporterAssertion(token, 'sbs_secret_a', 'other-app', now)).toBeNull();
    expect(verifyReporterAssertion(token, 'sbs_secret_a', 'demo-hub', now + 500_000)).toBeNull();
  });

  test('Two-step asset upload, batch submit, idempotency, agent XY reply, and reporter follow-up', async () => {
    const { instance } = createEnv();
    const app = await registerApp(instance);
    const origin = 'https://203.0.113.10';
    const userAAssertion = signReporterAssertion(app.reporterSecret, { appId: app.appId, sub: 'usr_a', name: 'Alice Chen' });
    const userBAssertion = signReporterAssertion(app.reporterSecret, { appId: app.appId, sub: 'usr_b', name: 'Alex' });

    // 1. Upload screenshot via JSON + CSV attachment via multipart
    const shotRes = await instance.app.request('/v1/assets', {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'X-Shipbox-Key': app.ingestKey,
        'X-Shipbox-Assertion': userAAssertion,
      },
      body: JSON.stringify({ appId: app.appId, kind: 'screenshot', filename: 'finance.png', dataUrl: REAL_PNG_DATA_URL }),
    });
    expect(shotRes.status).toBe(201);
    const shotData = (await shotRes.json()) as { asset: { id: string; ext: string } };
    expect(shotData.asset.id.startsWith('ast_')).toBe(true);

    const form = new FormData();
    form.set('appId', app.appId);
    form.set('kind', 'attachment');
    form.set('file', new File(['订单号,金额\nORD-1,12800\n'], 'report.csv', { type: 'text/csv' }));
    const fileRes = await instance.app.request('/v1/assets', {
      method: 'POST',
      headers: {
        Origin: origin,
        'X-Shipbox-Key': app.ingestKey,
        'X-Shipbox-Assertion': userAAssertion,
      },
      body: form,
    });
    expect(fileRes.status).toBe(201);
    const fileData = (await fileRes.json()) as { asset: { id: string; ext: string; originalName: string } };
    expect(fileData.asset.ext).toBe('csv');

    // Reject forged/disallowed upload (.svg and binary NUL .txt)
    const badForm = new FormData();
    badForm.set('appId', app.appId);
    badForm.set('file', new File(['<svg><script>alert(1)</script></svg>'], 'xss.svg', { type: 'image/svg+xml' }));
    const badRes = await instance.app.request('/v1/assets', {
      method: 'POST',
      headers: { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': userAAssertion },
      body: badForm,
    });
    expect(badRes.status).toBe(400);

    // 2. User B cannot hijack User A's asset
    const hijackRes = await instance.app.request('/v1/feedback', {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'X-Shipbox-Key': app.ingestKey,
        'X-Shipbox-Assertion': userBAssertion,
      },
      body: JSON.stringify({
        appId: app.appId,
        message: 'Hijack attempt',
        items: [{ kind: 'frame', assetId: shotData.asset.id, note: 'stolen' }],
      }),
    });
    expect(hijackRes.status).toBe(403);

    // 3. Submit batch feedback with idempotent clientMessageId
    const batchBody = {
      appId: app.appId,
      title: '财务明细增加导出按钮',
      message: '方便每天往群里发收款汇报',
      route: '/finance',
      pageTitle: '财务明细',
      clientMessageId: 'sub_idempotent_01',
      items: [
        {
          kind: 'frame',
          route: '/finance',
          pageTitle: '财务明细',
          anchorLabel: '今日收款流水',
          note: '这里增加导出按钮',
          annotation: { kind: 'box', x: 0.2, y: 0.15, w: 0.5, h: 0.25 },
          assetId: shotData.asset.id,
        },
        {
          kind: 'file',
          route: '/finance',
          pageTitle: '附件',
          anchorLabel: 'report.csv',
          assetId: fileData.asset.id,
        },
      ],
    };
    const sub1 = await instance.app.request('/v1/feedback', {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'X-Shipbox-Key': app.ingestKey,
        'X-Shipbox-Assertion': userAAssertion,
      },
      body: JSON.stringify(batchBody),
    });
    expect(sub1.status).toBe(201);
    const sub1Data = (await sub1.json()) as { id: string; deduplicated: boolean };
    expect(sub1Data.deduplicated).toBe(false);

    // Duplicate retry returns same id cleanly
    const sub2 = await instance.app.request('/v1/feedback', {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'X-Shipbox-Key': app.ingestKey,
        'X-Shipbox-Assertion': userAAssertion,
      },
      body: JSON.stringify(batchBody),
    });
    expect(sub2.status).toBe(200);
    const sub2Data = (await sub2.json()) as { id: string; deduplicated: boolean };
    expect(sub2Data.id).toBe(sub1Data.id);
    expect(sub2Data.deduplicated).toBe(true);

    // 4. Reporter isolation: User B sees 0 items and gets 404 on User A's thread & assets
    const bList = (await (await instance.app.request(`/v1/me/feedback?appId=${app.appId}`, {
      headers: { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': userBAssertion },
    })).json()) as { items: unknown[] };
    expect(bList.items).toHaveLength(0);

    const bDetail = await instance.app.request(`/v1/me/feedback/${sub1Data.id}?appId=${app.appId}`, {
      headers: { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': userBAssertion },
    });
    expect(bDetail.status).toBe(404);

    const bAsset = await instance.app.request(`/v1/me/assets/${fileData.asset.id}?appId=${app.appId}`, {
      headers: { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': userBAssertion },
    });
    expect(bAsset.status).toBe(404);

    // Non-image asset download by User A includes sandbox CSP + attachment disposition + private no-store + Vary
    const aAsset = await instance.app.request(`/v1/me/assets/${fileData.asset.id}?appId=${app.appId}`, {
      headers: { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': userAAssertion },
    });
    expect(aAsset.status).toBe(200);
    expect(aAsset.headers.get('content-disposition')).toContain('attachment');
    expect(aAsset.headers.get('content-security-policy')).toBe('sandbox');
    expect(aAsset.headers.get('cache-control')).toBe('private, no-store');
    expect(aAsset.headers.get('vary')).toContain('X-Shipbox-Assertion');
    expect(aAsset.headers.get('vary')).toContain('X-Shipbox-Reporter-Token');

    // 5. Agent posts XY clarification with needs_info + quickReplies
    const adminReply = await instance.app.request(`/v1/admin/feedback/${sub1Data.id}/messages`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        body: '导 Excel 主要是为了每晚发微信群汇报吗？',
        status: 'needs_info',
        progressNote: '待确认群汇报使用场景',
        quickReplies: ['对，一键复制群汇报更省事', '还是需要原始 Excel'],
      }),
    });
    expect(adminReply.status).toBe(201);

    // User A sees unreadCount = 1 and status = needs_info
    const aList1 = (await (await instance.app.request(`/v1/me/feedback?appId=${app.appId}`, {
      headers: { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': userAAssertion },
    })).json()) as { unreadCount: number; items: Array<{ id: string; status: string; unread: boolean; thumbAssetId: string }> };
    expect(aList1.unreadCount).toBe(1);
    expect(aList1.items[0]).toMatchObject({ id: sub1Data.id, status: 'needs_info', unread: true, thumbAssetId: shotData.asset.id });

    // Opening thread clears unread
    const aDetail = (await (await instance.app.request(`/v1/me/feedback/${sub1Data.id}?appId=${app.appId}`, {
      headers: { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': userAAssertion },
    })).json()) as { thread: { messages: Array<{ quickReplies: string[] }> } };
    expect(aDetail.thread.messages).toHaveLength(2);
    expect(aDetail.thread.messages[1]?.quickReplies).toEqual(['对，一键复制群汇报更省事', '还是需要原始 Excel']);

    // User A replies -> auto-transitions needs_info -> in_progress
    const repRes = await instance.app.request(`/v1/me/feedback/${sub1Data.id}/messages`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'X-Shipbox-Key': app.ingestKey,
        'X-Shipbox-Assertion': userAAssertion,
      },
      body: JSON.stringify({
        appId: app.appId,
        body: '对，一键复制群汇报更省事',
        clientMessageId: 'rep_01',
      }),
    });
    expect(repRes.status).toBe(201);
    const repData = (await repRes.json()) as { thread: { status: string; messages: unknown[] } };
    expect(repData.thread.status).toBe('in_progress');
    expect(repData.thread.messages).toHaveLength(3);

    // Legacy admin screenshot endpoint falls back to primary_asset_id seamlessly
    const adminShot = await instance.app.request(`/v1/admin/feedback/${sub1Data.id}/screenshot`, { headers: adminHeaders() });
    expect(adminShot.status).toBe(200);
    expect(Buffer.compare(Buffer.from(await adminShot.arrayBuffer()), REAL_PNG_BYTES)).toBe(0);
  });

  test('Tier-1 anonymous reporter token issuance, isolation, and 24h orphan asset GC', async () => {
    const { instance } = createEnv();
    const app = await registerApp(instance, 'anon-app');

    // First submit issues reporterToken
    const res1 = await instance.app.request('/v1/feedback', {
      method: 'POST',
      headers: { Origin: 'https://203.0.113.10', 'Content-Type': 'application/json', 'X-Shipbox-Key': app.ingestKey },
      body: JSON.stringify({ appId: app.appId, message: 'Anonymous bug' }),
    });
    expect(res1.status).toBe(201);
    const d1 = (await res1.json()) as { id: string; reporterToken?: string };
    expect(d1.reporterToken?.startsWith('sbr_')).toBe(true);

    // Using that token retrieves the thread
    const listRes = await instance.app.request(`/v1/me/feedback?appId=${app.appId}`, {
      headers: {
        Origin: 'https://203.0.113.10',
        'X-Shipbox-Key': app.ingestKey,
        'X-Shipbox-Reporter-Token': d1.reporterToken!,
      },
    });
    const listData = (await listRes.json()) as { items: Array<{ id: string }> };
    expect(listData.items.map(x => x.id)).toEqual([d1.id]);

    // Same-origin browser GET omits Origin header (uses Referer or Sec-Fetch-Site: same-origin)
    const sameOriginRefGet = await instance.app.request(`/v1/me/feedback?appId=${app.appId}`, {
      headers: {
        Referer: 'https://203.0.113.10/overview',
        'X-Shipbox-Key': app.ingestKey,
        'X-Shipbox-Reporter-Token': d1.reporterToken!,
      },
    });
    expect(sameOriginRefGet.status).toBe(200);

    const evilRefGet = await instance.app.request(`/v1/me/feedback?appId=${app.appId}`, {
      headers: {
        Referer: 'https://evil.example.com/phish',
        'Sec-Fetch-Site': 'same-origin',
        'X-Shipbox-Key': app.ingestKey,
        'X-Shipbox-Reporter-Token': d1.reporterToken!,
      },
    });
    expect(evilRefGet.status).toBe(403);

    // Streamed multipart upload > 6 MiB without Content-Length is rejected with 413 before parsing
    const boundary = '----shipboxTestBoundary';
    const bigPayload = new Uint8Array(6 * 1024 * 1024 + 4096).fill(0x61);
    const streamed = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="big.txt"\r\nContent-Type: text/plain\r\n\r\n`));
        controller.enqueue(bigPayload);
        controller.enqueue(new TextEncoder().encode(`\r\n--${boundary}--\r\n`));
        controller.close();
      },
    });
    const oversizedMultipart = await instance.app.request('/v1/assets', {
      method: 'POST',
      headers: {
        Origin: 'https://203.0.113.10',
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'X-Shipbox-Key': app.ingestKey,
      },
      body: streamed,
    });
    expect(oversizedMultipart.status).toBe(413);

    // Orphan asset GC prunes stale unlinked assets without touching linked ones
    const orphan = instance.store.createAsset({
      appId: app.appId,
      reporterKey: null,
      kind: 'attachment',
      ext: 'txt',
      originalName: 'stale.txt',
      bytes: new Uint8Array(Buffer.from('stale log')),
    });
    expect(instance.store.getAssetBinary(orphan.id)).not.toBeNull();
    const pruned = instance.store.pruneOrphanAssets(0, Date.now() + 60_000);
    expect(pruned).toBe(1);
    expect(instance.store.getAssetBinary(orphan.id)).toBeNull();
  });

  test('Non-destructive migration preserves v0.1 database rows, shots, and backfills reporter_secret + initial message', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-v1-migrate-'));
    tempDirs.push(dataDir);
    mkdirSync(path.join(dataDir, 'shots'), { recursive: true });
    writeFileSync(path.join(dataDir, 'shots', 'fb_legacy_01.png'), REAL_PNG_BYTES);

    // Create exact v0.1 schema
    const legacyDb = new Database(path.join(dataDir, 'inbox.db'), { create: true });
    legacyDb.exec(`
      CREATE TABLE apps (
        app_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        ingest_key TEXT NOT NULL,
        allowed_origins_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE feedback (
        id TEXT PRIMARY KEY,
        app_id TEXT NOT NULL REFERENCES apps(app_id),
        status TEXT NOT NULL,
        message TEXT NOT NULL,
        route TEXT NOT NULL,
        page_title TEXT NOT NULL,
        viewport_json TEXT NOT NULL,
        annotation_json TEXT,
        anchors_json TEXT NOT NULL,
        context_json TEXT,
        diagnostics_json TEXT NOT NULL,
        screenshot_ext TEXT,
        resolution_note TEXT,
        resolved_commit TEXT,
        release_note_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    legacyDb.run(
      `INSERT INTO apps VALUES ('demo-hub', 'Demo Hub', 'sbk_old', '["https://203.0.113.10"]', '2026-12-06T06:00:00Z')`,
    );
    legacyDb.run(
      `INSERT INTO feedback VALUES (
        'fb_legacy_01', 'demo-hub', 'open', '这个侧边栏菜单不好用', '/overview', '蓝礼经营总览',
        '{"width":1440,"height":900,"dpr":2}', '{"kind":"box","x":0,"y":0,"w":0.2,"h":0.9}',
        '[]', '{"user":"Alice Chen"}', '{"consoleErrors":[],"failedRequests":[]}', 'png',
        NULL, NULL, NULL, '2026-12-06T06:26:00Z', '2026-12-06T06:26:00Z'
      )`,
    );
    legacyDb.close();

    // Boot v0.2 app on top of v0.1 DB
    const instance = createInboxApp({ dataDir, adminToken: ADMIN_TOKEN });
    activeApps.push(instance);

    const app = instance.store.getApp('demo-hub');
    expect(app?.ingestKey).toBe('sbk_old');
    expect(app?.reporterSecret.startsWith('sbs_')).toBe(true);

    const detail = instance.store.getFeedback('fb_legacy_01');
    expect(detail).not.toBeNull();
    expect(detail?.title).toBe('这个侧边栏菜单不好用');
    expect(detail?.messages).toHaveLength(1);
    expect(detail?.messages?.[0]).toMatchObject({ role: 'reporter', author: 'Alice Chen', body: '这个侧边栏菜单不好用' });

    const shot = instance.store.getScreenshot('fb_legacy_01');
    expect(shot).not.toBeNull();
    expect(Buffer.compare(Buffer.from(shot!.bytes), REAL_PNG_BYTES)).toBe(0);
    expect(existsSync(path.join(dataDir, 'shots', 'fb_legacy_01.png'))).toBe(true);
  });

  test('listReporterThreads ranks needs_info first, orders open and in_progress jointly by recency, and places resolved/wontfix after active items', async () => {
    const { instance } = createEnv();
    const app = await registerApp(instance, 'sort-app');
    const origin = 'https://203.0.113.10';
    const assertion = signReporterAssertion(app.reporterSecret, { appId: app.appId, sub: 'usr_sort', name: '排序验证员' });
    const reporterHeaders = {
      Origin: origin,
      'Content-Type': 'application/json',
      'X-Shipbox-Key': app.ingestKey,
      'X-Shipbox-Assertion': assertion,
    };

    const submitOne = async (title: string): Promise<string> => {
      const res = await instance.app.request('/v1/feedback', {
        method: 'POST',
        headers: reporterHeaders,
        body: JSON.stringify({ appId: app.appId, title, message: title, route: '/overview' }),
      });
      expect(res.status).toBe(201);
      const data = (await res.json()) as { id: string };
      return data.id;
    };

    const patchStatus = async (id: string, status: 'in_progress' | 'resolved' | 'wontfix' | 'needs_info', progressNote?: string) => {
      const res = await instance.app.request(`/v1/admin/feedback/${id}`, {
        method: 'PATCH',
        headers: adminHeaders(),
        body: JSON.stringify({ status, ...(progressNote ? { progressNote } : {}) }),
      });
      expect(res.status).toBe(200);
    };

    const resolvedId = await submitOne('旧的已上线反馈');
    await patchStatus(resolvedId, 'resolved');
    await Bun.sleep(10);

    const wontfixId = await submitOne('较新的暂不调整反馈');
    await patchStatus(wontfixId, 'wontfix');
    await Bun.sleep(10);

    const olderInProgressId = await submitOne('更早的处理中反馈');
    await patchStatus(olderInProgressId, 'in_progress', '正在排查');
    await Bun.sleep(10);

    const needsInfoId = await submitOne('需要我回复的反馈');
    await patchStatus(needsInfoId, 'needs_info', '请补充截图');
    await Bun.sleep(10);

    const newerOpenId = await submitOne('刚提交的新反馈');

    const list1 = (await (await instance.app.request(`/v1/me/feedback?appId=${app.appId}`, {
      headers: { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': assertion },
    })).json()) as { items: Array<{ id: string; status: string; createdAt: string; updatedAt: string }> };

    expect(list1.items.map(it => it.id)).toEqual([
      needsInfoId,
      newerOpenId,
      olderInProgressId,
      wontfixId,
      resolvedId,
    ]);
    expect(list1.items.every(it => Boolean(it.createdAt && it.updatedAt))).toBe(true);

    // Updating older in_progress makes it fresher than newerOpenId while needs_info remains pinned first
    await Bun.sleep(10);
    await patchStatus(olderInProgressId, 'in_progress', '已定位根因，修复中');

    const list2 = (await (await instance.app.request(`/v1/me/feedback?appId=${app.appId}`, {
      headers: { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': assertion },
    })).json()) as { items: Array<{ id: string }> };

    expect(list2.items.map(it => it.id)).toEqual([
      needsInfoId,
      olderInProgressId,
      newerOpenId,
      wontfixId,
      resolvedId,
    ]);
  });

  test('rejects default placeholder-only submissions ("1. 纯文字想法" / punctuation-only) at intake and reply boundaries', async () => {
    const { instance } = createEnv();
    const app = await registerApp(instance, 'noise-guard-app');
    const origin = 'https://203.0.113.10';
    const assertion = signReporterAssertion(app.reporterSecret, {
      appId: app.appId,
      sub: 'usr_noise',
      name: '测试用户',
    });
    const headers = {
      Origin: origin,
      'Content-Type': 'application/json',
      'X-Shipbox-Key': app.ingestKey,
      'X-Shipbox-Assertion': assertion,
    };

    for (const payload of [
      { appId: app.appId, message: '1. 纯文字想法' },
      { appId: app.appId, message: '1. 纯文字想法\n2. image.png · 72 KB', items: [{ kind: 'text', anchorLabel: '纯文字想法', note: '' }] },
      { appId: app.appId, message: '', items: [{ kind: 'text', anchorLabel: '纯文字想法', note: '' }] },
      { appId: app.appId, message: '......' },
    ]) {
      const res = await instance.app.request('/v1/feedback', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code?: string };
      expect(body.code).toBe('placeholder_message');
    }

    const validRes = await instance.app.request('/v1/feedback', {
      method: 'POST',
      headers,
      body: JSON.stringify({ appId: app.appId, message: '排档页面加载报错' }),
    });
    expect(validRes.status).toBe(201);
    const { id } = (await validRes.json()) as { id: string };

    const badReply = await instance.app.request(`/v1/me/feedback/${id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ appId: app.appId, body: '1. 纯文字想法' }),
    });
    expect(badReply.status).toBe(400);
    expect(((await badReply.json()) as { code?: string }).code).toBe('placeholder_message');
  });
});
