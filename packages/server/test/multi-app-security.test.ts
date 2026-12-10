import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signReporterAssertion, signServerErrorAuth } from '@shipbox/core';
import { createInboxApp } from '../src/app';

const ADMIN_TOKEN = 'test-admin-token-multi-app';
const tmpDirs: string[] = [];

function createTestServer() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-srv-multi-'));
  tmpDirs.push(dir);
  return createInboxApp({
    dataDir: dir,
    adminToken: ADMIN_TOKEN,
    initialApps: [
      {
        appId: 'app-a',
        name: 'App A',
        ingestKey: 'sbk_app_a',
        reporterSecret: 'sbs_secret_app_a_0123456789abcdef',
        allowedOrigins: ['https://a.example.com'],
        requireAssertion: true,
      },
      {
        appId: 'app-b',
        name: 'App B',
        ingestKey: 'sbk_app_b',
        reporterSecret: 'sbs_secret_app_b_0123456789abcdef',
        allowedOrigins: ['https://b.example.com'],
        requireAssertion: false,
      },
    ],
  });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('multi-app security & isolation', () => {
  test('POST /v1/errors accepts body-bound sbs1 without Origin and rejects tampering or frontend source', async () => {
    const srv = createTestServer();
    try {
      const payload = JSON.stringify({
        appId: 'app-a',
        source: 'backend',
        kind: 'http_5xx',
        release: 'build-1',
        requestId: 'req-shared-123',
        route: '/api/proxy/generate',
        method: 'POST',
        status: 502,
        errorName: 'UpstreamError',
        message: 'Gateway timeout',
      });
      const sig = signServerErrorAuth('sbs_secret_app_a_0123456789abcdef', 'app-a', payload);
      const okRes = await srv.app.request('/v1/errors', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-shipbox-server-auth': sig,
        },
        body: payload,
      });
      expect(okRes.status).toBe(201);

      const tamperedRes = await srv.app.request('/v1/errors', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-shipbox-server-auth': sig,
        },
        body: payload.replace('Gateway timeout', 'Tampered payload'),
      });
      expect(tamperedRes.status).toBe(401);

      const frontendPayload = JSON.stringify({
        appId: 'app-a',
        source: 'frontend',
        kind: 'unhandled_error',
        release: 'build-1',
        route: '/',
        errorName: 'TypeError',
        message: 'bad',
      });
      const frontendSig = signServerErrorAuth('sbs_secret_app_a_0123456789abcdef', 'app-a', frontendPayload);
      const badSourceRes = await srv.app.request('/v1/errors', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-shipbox-server-auth': frontendSig,
        },
        body: frontendPayload,
      });
      expect(badSourceRes.status).toBe(400);
    } finally {
      srv.close();
    }
  });

  test('requireAssertion blocks anonymous feedback while leaving default apps compatible', async () => {
    const srv = createTestServer();
    try {
      const fbBody = JSON.stringify({
        appId: 'app-a',
        ingestKey: 'sbk_app_a',
        message: 'anonymous attempt',
        route: '/',
        viewport: { width: 1280, height: 800, dpr: 2 },
      });
      const blocked = await srv.app.request('/v1/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://a.example.com' },
        body: fbBody,
      });
      expect(blocked.status).toBe(401);
      const blockedJson = (await blocked.json()) as { code: string };
      expect(blockedJson.code).toBe('reporter_assertion_required');

      const assertion = signReporterAssertion('sbs_secret_app_a_0123456789abcdef', {
        appId: 'app-a',
        sub: 'user-uuid-1',
        name: 'alice',
      });
      const allowed = await srv.app.request('/v1/feedback', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://a.example.com',
          'x-shipbox-assertion': assertion,
        },
        body: fbBody,
      });
      expect(allowed.status).toBe(201);

      const anonB = await srv.app.request('/v1/feedback', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://b.example.com' },
        body: JSON.stringify({
          appId: 'app-b',
          ingestKey: 'sbk_app_b',
          message: 'tier 1 anonymous ok',
          route: '/',
          viewport: { width: 1280, height: 800, dpr: 2 },
        }),
      });
      expect(anonB.status).toBe(201);
    } finally {
      srv.close();
    }
  });

  test('GET /v1/admin/errors/:key returns 409 on cross-app request_id collision unless appId is passed', async () => {
    const srv = createTestServer();
    try {
      for (const app of [
        { id: 'app-a', secret: 'sbs_secret_app_a_0123456789abcdef', msg: 'Error in A' },
        { id: 'app-b', secret: 'sbs_secret_app_b_0123456789abcdef', msg: 'Error in B' },
      ]) {
        const body = JSON.stringify({
          appId: app.id,
          source: 'backend',
          kind: 'http_5xx',
          release: 'r1',
          requestId: 'req-collision-99',
          route: '/api/test',
          status: 500,
          errorName: 'Error',
          message: app.msg,
        });
        const sig = signServerErrorAuth(app.secret, app.id, body);
        const res = await srv.app.request('/v1/errors', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-shipbox-server-auth': sig },
          body,
        });
        expect(res.status).toBe(201);
      }

      const ambiguous = await srv.app.request('/v1/admin/errors/req-collision-99', {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      expect(ambiguous.status).toBe(409);

      const scopedA = await srv.app.request('/v1/admin/errors/req-collision-99?appId=app-a', {
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
      });
      expect(scopedA.status).toBe(200);
      const dataA = (await scopedA.json()) as { group: { appId: string; messageTemplate: string } };
      expect(dataA.group.appId).toBe('app-a');
      expect(dataA.group.messageTemplate).toBe('Error in A');
    } finally {
      srv.close();
    }
  });
});
