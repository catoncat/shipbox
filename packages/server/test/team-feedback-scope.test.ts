import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signReporterAssertion, verifyReporterAssertion } from '../../core/src/reporter-auth';
import { createInboxApp, type InboxAppInstance } from '../src/app';

const ADMIN_TOKEN = 'test-scope-admin-token-001';
const REAL_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);
const REAL_PNG_DATA_URL = `data:image/png;base64,${REAL_PNG_BYTES.toString('base64')}`;

const tempDirs: string[] = [];
const activeApps: InboxAppInstance[] = [];

afterEach(() => {
  while (activeApps.length > 0) activeApps.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function setup() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-scope-test-'));
  tempDirs.push(dataDir);
  const instance = createInboxApp({ dataDir, adminToken: ADMIN_TOKEN });
  activeApps.push(instance);
  const res = await instance.app.request('/v1/admin/apps', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: 'demo-hub', name: 'Demo Hub', allowedOrigins: ['https://hub.example.test'] }),
  });
  const data = (await res.json()) as { app: { ingestKey: string; reporterSecret: string } };
  return { app: instance.app, ingestKey: data.app.ingestKey, secret: data.app.reporterSecret };
}

function reporterHeaders(ingestKey: string, assertion: string) {
  return {
    Origin: 'https://hub.example.test',
    'Content-Type': 'application/json',
    'X-Shipbox-Key': ingestKey,
    'X-Shipbox-Assertion': assertion,
  };
}

describe('sba1 viewScope, team feedback visibility, asset access, and unread isolation', () => {
  test('sign/verify supports viewScope all/shop and safely downgrades empty or wildcard shops to self', () => {
    const secret = 'sbs_test_secret_1234567890abcdef';
    const bossTok = signReporterAssertion(secret, { appId: 'demo-hub', sub: 'u_boss', name: 'Boss Wu', viewScope: 'all' });
    expect(verifyReporterAssertion(bossTok, secret, 'demo-hub')?.viewScope).toBe('all');

    const mgrTok = signReporterAssertion(secret, {
      appId: 'demo-hub', sub: 'u_mgr', name: '婷婷', viewScope: 'shop', shops: ['网络店', '全部门店', 'all', '网络店'],
    });
    const verifiedMgr = verifyReporterAssertion(mgrTok, secret, 'demo-hub');
    expect(verifiedMgr?.viewScope).toBe('shop');
    expect(verifiedMgr?.shops).toEqual(['网络店']);

    const emptyShopTok = signReporterAssertion(secret, {
      appId: 'demo-hub', sub: 'u_bad', viewScope: 'shop', shops: ['全部门店', 'all', ''],
    });
    expect(verifyReporterAssertion(emptyShopTok, secret, 'demo-hub')?.viewScope).toBeUndefined();

    // Tampering assertion payload breaks HMAC verification
    const parts = emptyShopTok.split('.');
    const tamperedPayload = Buffer.from(JSON.stringify({ appId: 'demo-hub', sub: 'u_bad', viewScope: 'all', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    expect(verifyReporterAssertion(`${parts[0]}.${tamperedPayload}.${parts[2]}`, secret, 'demo-hub')).toBeNull();
  });

  test('enforces self/shop/all isolation across list, detail, reply, asset download, and preserves owner unread flag', async () => {
    const { app, ingestKey, secret } = await setup();
    const tokStaffNet = signReporterAssertion(secret, { appId: 'demo-hub', sub: 'u_net', name: '小美' });
    const tokStaffPn = signReporterAssertion(secret, { appId: 'demo-hub', sub: 'u_pn', name: '阿强' });
    const tokMgrNet = signReporterAssertion(secret, { appId: 'demo-hub', sub: 'u_mgr', name: '婷婷', viewScope: 'shop', shops: ['网络店'] });
    const tokBoss = signReporterAssertion(secret, { appId: 'demo-hub', sub: 'u_boss', name: 'Boss Wu', viewScope: 'all' });

    const uploadShot = async (tok: string) => {
      const r = await app.request('/v1/assets', {
        method: 'POST',
        headers: reporterHeaders(ingestKey, tok),
        body: JSON.stringify({ appId: 'demo-hub', kind: 'screenshot', filename: 'shot.png', dataUrl: REAL_PNG_DATA_URL }),
      });
      return ((await r.json()) as { asset: { id: string } }).asset.id;
    };

    const submit = async (tok: string, message: string, shop?: string, assetId?: string) => {
      const r = await app.request('/v1/feedback', {
        method: 'POST',
        headers: reporterHeaders(ingestKey, tok),
        body: JSON.stringify({
          appId: 'demo-hub',
          route: '/schedule',
          pageTitle: '排档与选片',
          title: message,
          message,
          context: shop ? { user: 'tester', shop } : { user: 'tester' },
          items: assetId
            ? [{ kind: 'frame', route: '/schedule', pageTitle: '排档与选片', anchorLabel: '拍摄排档', note: message, assetId }]
            : [{ kind: 'text', route: '/schedule', pageTitle: '排档与选片', anchorLabel: '纯文字想法', note: message }],
        }),
      });
      return ((await r.json()) as { id: string }).id;
    };

    const netAssetId = await uploadShot(tokStaffNet);
    const orphanNetAssetId = await uploadShot(tokStaffNet); // unlinked draft asset!
    const pnAssetId = await uploadShot(tokStaffPn);

    const fbNet = await submit(tokStaffNet, '网络店排档为 0', '网络店', netAssetId);
    const fbPn = await submit(tokStaffPn, 'East branch average order mismatch', 'East Branch', pnAssetId);
    const fbAllShop = await submit(tokStaffPn, '全部门店总览慢', '全部门店');
    const fbBoss = await submit(tokBoss, '老板自己的反馈', '总部');

    // Agent sends needs_info to fbNet -> marks unread_by_reporter = 1 for u_net
    await app.request(`/v1/admin/feedback/${fbNet}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'agent', author: 'shipboxd', status: 'needs_info', body: '请问今天原本有几单？' }),
    });

    // 1) Normal staff asking for scope=team still only sees own threads
    const staffListRes = await app.request('/v1/me/feedback?appId=demo-hub&scope=team', {
      headers: reporterHeaders(ingestKey, tokStaffNet),
    });
    const staffList = (await staffListRes.json()) as { items: Array<{ id: string }>; unreadCount: number; viewScope: string };
    expect(staffList.viewScope).toBe('self');
    expect(staffList.items.map(i => i.id)).toEqual([fbNet]);
    expect(staffList.unreadCount).toBe(1);
    expect((await app.request(`/v1/me/feedback/${fbPn}?appId=demo-hub`, { headers: reporterHeaders(ingestKey, tokStaffNet) })).status).toBe(404);

    // 2) Shop manager (网络店) sees 网络店 feedback, NOT East Branch or 全部门店, and NOT orphan draft asset
    const mgrSelf = (await (await app.request('/v1/me/feedback?appId=demo-hub', {
      headers: reporterHeaders(ingestKey, tokMgrNet),
    })).json()) as { items: Array<{ id: string }>; unreadCount: number; viewScope: string };
    expect(mgrSelf.viewScope).toBe('shop');
    expect(mgrSelf.items).toEqual([]);
    expect(mgrSelf.unreadCount).toBe(0);

    const mgrTeam = (await (await app.request('/v1/me/feedback?appId=demo-hub&scope=team', {
      headers: reporterHeaders(ingestKey, tokMgrNet),
    })).json()) as { items: Array<{ id: string; unread: boolean; isMine: boolean; shop?: string }>; unreadCount: number };
    expect(mgrTeam.items.map(i => i.id)).toEqual([fbNet]);
    expect(mgrTeam.items[0]!.isMine).toBe(false);
    expect(mgrTeam.items[0]!.unread).toBe(false);
    expect(mgrTeam.items[0]!.shop).toBe('网络店');
    expect(mgrTeam.unreadCount).toBe(0);

    expect((await app.request(`/v1/me/assets/${netAssetId}?appId=demo-hub`, { headers: reporterHeaders(ingestKey, tokMgrNet) })).status).toBe(200);
    expect((await app.request(`/v1/me/assets/${orphanNetAssetId}?appId=demo-hub`, { headers: reporterHeaders(ingestKey, tokMgrNet) })).status).toBe(404);
    expect((await app.request(`/v1/me/assets/${pnAssetId}?appId=demo-hub`, { headers: reporterHeaders(ingestKey, tokMgrNet) })).status).toBe(404);
    expect((await app.request(`/v1/me/feedback/${fbPn}?appId=demo-hub`, { headers: reporterHeaders(ingestKey, tokMgrNet) })).status).toBe(404);
    expect((await app.request(`/v1/me/feedback/${fbAllShop}?appId=demo-hub`, { headers: reporterHeaders(ingestKey, tokMgrNet) })).status).toBe(404);

    // 3) Boss sees all threads; unreadCount stays 0; opening fbNet does NOT clear u_net's unread flag!
    const bossTeam = (await (await app.request('/v1/me/feedback?appId=demo-hub&scope=team', {
      headers: reporterHeaders(ingestKey, tokBoss),
    })).json()) as { items: Array<{ id: string; unread: boolean; isMine: boolean }>; unreadCount: number; viewScope: string };
    expect(bossTeam.viewScope).toBe('all');
    expect(new Set(bossTeam.items.map(i => i.id))).toEqual(new Set([fbNet, fbPn, fbAllShop, fbBoss]));
    expect(bossTeam.unreadCount).toBe(0);
    expect(bossTeam.items.every(i => i.unread === false)).toBe(true);

    const bossDetailRes = await app.request(`/v1/me/feedback/${fbNet}?appId=demo-hub`, {
      headers: reporterHeaders(ingestKey, tokBoss),
    });
    expect(bossDetailRes.status).toBe(200);
    const bossDetail = ((await bossDetailRes.json()) as { thread: { isMine: boolean; shop?: string } }).thread;
    expect(bossDetail.isMine).toBe(false);
    expect(bossDetail.shop).toBe('网络店');
    expect((await app.request(`/v1/me/assets/${pnAssetId}?appId=demo-hub`, { headers: reporterHeaders(ingestKey, tokBoss) })).status).toBe(200);
    expect((await app.request(`/v1/me/assets/${orphanNetAssetId}?appId=demo-hub`, { headers: reporterHeaders(ingestKey, tokBoss) })).status).toBe(404);

    // Original reporter's unread count is still 1 after boss read it
    const staffUnreadAfterBossRead = ((await (await app.request('/v1/me/feedback?appId=demo-hub', {
      headers: reporterHeaders(ingestKey, tokStaffNet),
    })).json()) as { unreadCount: number }).unreadCount;
    expect(staffUnreadAfterBossRead).toBe(1);

    // 4) Boss posts a collaborative reply on u_net's needs_info thread with boss's real name & own attachment
    const bossReplyAsset = await uploadShot(tokBoss);
    const bossReplyRes = await app.request(`/v1/me/feedback/${fbNet}/messages`, {
      method: 'POST',
      headers: reporterHeaders(ingestKey, tokBoss),
      body: JSON.stringify({
        appId: 'demo-hub',
        body: '我确认过，今天网络店应该有 3 单拍摄',
        items: [{ kind: 'file', route: '/schedule', pageTitle: '附件', anchorLabel: 'shot.png', note: 'ERP截图', assetId: bossReplyAsset }],
      }),
    });
    expect(bossReplyRes.status).toBe(201);
    const replied = ((await bossReplyRes.json()) as { thread: { status: string; messages: Array<{ author: string; body: string }> } }).thread;
    expect(replied.status).toBe('in_progress');
    expect(replied.messages[replied.messages.length - 1]).toMatchObject({
      author: 'Boss Wu',
      body: '我确认过，今天网络店应该有 3 单拍摄',
    });

    // Original reporter still has unread=1 so they get notified of boss's reply; opening it clears to 0
    const staffBeforeRead = ((await (await app.request('/v1/me/feedback?appId=demo-hub', {
      headers: reporterHeaders(ingestKey, tokStaffNet),
    })).json()) as { unreadCount: number }).unreadCount;
    expect(staffBeforeRead).toBe(1);

    await app.request(`/v1/me/feedback/${fbNet}?appId=demo-hub`, { headers: reporterHeaders(ingestKey, tokStaffNet) });
    const staffAfterRead = ((await (await app.request('/v1/me/feedback?appId=demo-hub', {
      headers: reporterHeaders(ingestKey, tokStaffNet),
    })).json()) as { unreadCount: number }).unreadCount;
    expect(staffAfterRead).toBe(0);
  });

  test('supports generic viewScope="group" with groups[] and context.group', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-group-scope-'));
    tempDirs.push(dataDir);
    const { app, store, close } = createInboxApp({ dataDir, adminToken: ADMIN_TOKEN });
    try {
      const secret = 'group-scope-secret-0123456789abcdef';
      const registered = store.upsertApp({
        appId: 'saas-portal',
        name: 'SaaS Portal',
        allowedOrigins: ['https://hub.example.test'],
        reporterSecret: secret,
      });
      const ingestKey = registered.ingestKey;
      const tokMemberA = signReporterAssertion(secret, { appId: 'saas-portal', sub: 'u_a', name: 'Alice' });
      const tokMemberB = signReporterAssertion(secret, { appId: 'saas-portal', sub: 'u_b', name: 'Bob' });
      const tokGroupLead = signReporterAssertion(secret, {
        appId: 'saas-portal',
        sub: 'u_lead',
        name: 'Lead',
        viewScope: 'group',
        groups: ['Design'],
      });

      const postFeedback = async (token: string, message: string, group: string) => {
        const res = await app.request('/v1/feedback', {
          method: 'POST',
          headers: reporterHeaders(ingestKey, token),
          body: JSON.stringify({
            appId: 'saas-portal',
            message,
            route: '/settings',
            viewport: { width: 1280, height: 800, dpr: 1 },
            context: { group },
          }),
        });
        expect(res.status).toBe(201);
        return ((await res.json()) as { id: string }).id;
      };

      const fbDesign = await postFeedback(tokMemberA, 'Design group issue', 'Design');
      const fbEng = await postFeedback(tokMemberB, 'Engineering group issue', 'Engineering');

      const teamList = (await (await app.request('/v1/me/feedback?appId=saas-portal&scope=team', {
        headers: reporterHeaders(ingestKey, tokGroupLead),
      })).json()) as { viewScope: string; items: Array<{ id: string; group: string | null }> };
      expect(teamList.viewScope).toBe('group');
      expect(teamList.items.map(i => i.id)).toEqual([fbDesign]);
      expect(teamList.items[0]?.group).toBe('Design');
      expect((await app.request(`/v1/me/feedback/${fbEng}?appId=saas-portal`, {
        headers: reporterHeaders(ingestKey, tokGroupLead),
      })).status).toBe(404);
    } finally {
      close();
    }
  });
});
