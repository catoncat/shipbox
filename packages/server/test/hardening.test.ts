import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signReporterAssertion } from '../../core/src/reporter-auth';
import { BoundaryValidationError, verifyAssetBytes } from '../../core/src/validation';
import { createInboxApp, type InboxAppInstance } from '../src/app';
import type { InboxEventRecord } from '../src/db-events';

const ADMIN_TOKEN = 'test-hardening-admin-token-001';
const REAL_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);
const REAL_PNG_DATA_URL = `data:image/png;base64,${REAL_PNG_BYTES.toString('base64')}`;

const tempDirs: string[] = [];
const activeApps: InboxAppInstance[] = [];

function createEnv() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'shipbox-hardening-'));
  tempDirs.push(dataDir);
  const instance = createInboxApp({ dataDir, adminToken: ADMIN_TOKEN });
  activeApps.push(instance);
  return { dataDir, instance };
}

function adminHeaders(extra: Record<string, string> = {}) {
  return { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json', ...extra };
}

async function registerApp(
  instance: InboxAppInstance,
  appId: string,
  allowedOrigins: string[] = ['https://alpha.example.com'],
) {
  const res = await instance.app.request('/v1/admin/apps', {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify({ appId, name: `App ${appId}`, allowedOrigins }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { app: { appId: string; ingestKey: string; reporterSecret: string } }).app;
}

function buildPaddedPng(totalBytes: number) {
  const buf = new Uint8Array(totalBytes);
  buf.set(REAL_PNG_BYTES, 0);
  return buf;
}

function buildPaddedJpeg(totalBytes: number) {
  const buf = new Uint8Array(totalBytes);
  buf.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return buf;
}

function buildPaddedWebp(totalBytes: number) {
  const buf = new Uint8Array(totalBytes);
  buf.set([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20], 0);
  return buf;
}

function uploadAssetForm(
  instance: InboxAppInstance,
  fields: Record<string, string | File>,
  headers: Record<string, string>,
  url = '/v1/assets',
) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return instance.app.request(url, { method: 'POST', headers, body: form });
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (buf: string) => boolean,
  timeoutMs = 2000,
): Promise<string> {
  const decoder = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + timeoutMs;
  while (!predicate(buf)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for SSE data. Received:\n${buf}`);
    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('SSE read timeout')), remaining)),
    ]);
    if (result.done) break;
    if (result.value) buf += decoder.decode(result.value, { stream: true });
  }
  return buf;
}

afterEach(() => {
  while (activeApps.length > 0) activeApps.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave 2 Server & Validation Hardening', () => {
  test('POST /v1/feedback rollback leaves zero orphan disk files and zero orphan assets rows', async () => {
    const { dataDir, instance } = createEnv();
    const app = await registerApp(instance, 'rollback-app');
    const origin = 'https://alpha.example.com';
    const headers = { Origin: origin, 'Content-Type': 'application/json', 'X-Shipbox-Key': app.ingestKey };

    const badAssetRes = await instance.app.request('/v1/feedback', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        appId: app.appId,
        message: 'Should fail cleanly',
        screenshotDataUrl: REAL_PNG_DATA_URL,
        items: [{ kind: 'frame', assetId: 'ast_nonexistent_9999', note: 'missing asset' }],
      }),
    });
    expect(badAssetRes.status).toBe(400);
    expect(badAssetRes.headers.get('access-control-allow-origin')).toBe(origin);
    expect(readdirSync(path.join(dataDir, 'assets'))).toEqual([]);
    expect(readdirSync(path.join(dataDir, 'shots'))).toEqual([]);

    const checkDb = new Database(path.join(dataDir, 'inbox.db'));
    try {
      expect(checkDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM assets').get()?.c).toBe(0);
      expect(checkDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM feedback').get()?.c).toBe(0);

      checkDb.exec(`
        CREATE TRIGGER fail_evidence_insert BEFORE INSERT ON feedback_evidences
        BEGIN SELECT RAISE(ABORT, 'simulated_evidence_failure'); END;
      `);

      const abortedRes = await instance.app.request('/v1/feedback', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          appId: app.appId,
          message: 'Will abort during evidence insert',
          screenshotDataUrl: REAL_PNG_DATA_URL,
        }),
      });
      expect(abortedRes.status).toBe(500);
      expect(abortedRes.headers.get('access-control-allow-origin')).toBe(origin);
      expect(readdirSync(path.join(dataDir, 'assets'))).toEqual([]);
      expect(readdirSync(path.join(dataDir, 'shots'))).toEqual([]);
      expect(checkDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM assets').get()?.c).toBe(0);
      expect(checkDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM feedback').get()?.c).toBe(0);

      checkDb.exec('DROP TRIGGER fail_evidence_insert;');
      const okRes = await instance.app.request('/v1/feedback', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          appId: app.appId,
          message: 'Succeeds cleanly after rollback',
          screenshotDataUrl: REAL_PNG_DATA_URL,
        }),
      });
      expect(okRes.status).toBe(201);
      expect(readdirSync(path.join(dataDir, 'assets'))).toHaveLength(1);
      expect(readdirSync(path.join(dataDir, 'shots'))).toHaveLength(1);
      expect(checkDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM assets').get()?.c).toBe(1);
    } finally {
      checkDb.close();
    }
  });

  test('GET /v1/me/feedback?limit=N returns full unreadCount across all reporter threads', async () => {
    const { instance } = createEnv();
    const app = await registerApp(instance, 'unread-app');
    const origin = 'https://alpha.example.com';
    const userA = signReporterAssertion(app.reporterSecret, { appId: app.appId, sub: 'usr_a', name: 'Alice' });
    const userB = signReporterAssertion(app.reporterSecret, { appId: app.appId, sub: 'usr_b', name: 'Bob' });

    const submit = async (assertion: string, message: string): Promise<string> => {
      const res = await instance.app.request('/v1/feedback', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': assertion },
        body: JSON.stringify({ appId: app.appId, message }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };

    const userAThreads: string[] = [];
    for (let i = 0; i < 5; i += 1) userAThreads.push(await submit(userA, `Thread A-${i}`));
    for (let i = 0; i < 4; i += 1) {
      const reply = await instance.app.request(`/v1/admin/feedback/${userAThreads[i]!}/messages`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({ body: 'Admin update' }),
      });
      expect(reply.status).toBe(201);
    }
    const userBThread = await submit(userB, 'Thread B-0');
    expect((await instance.app.request(`/v1/admin/feedback/${userBThread}/messages`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ body: 'Reply to B' }),
    })).status).toBe(201);

    const headersA = { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': userA };
    const limited1 = (await (await instance.app.request(`/v1/me/feedback?appId=${app.appId}&limit=1`, { headers: headersA })).json()) as {
      items: Array<{ id: string }>;
      unreadCount: number;
    };
    expect(limited1.items).toHaveLength(1);
    expect(limited1.unreadCount).toBe(4);

    const limited2 = (await (await instance.app.request(`/v1/me/feedback?appId=${app.appId}&limit=2`, { headers: headersA })).json()) as {
      items: unknown[];
      unreadCount: number;
    };
    expect(limited2.items).toHaveLength(2);
    expect(limited2.unreadCount).toBe(4);

    const unreadOutsideSlice = userAThreads.find((id) => id !== limited1.items[0]!.id)!;
    expect((await instance.app.request(`/v1/me/feedback/${unreadOutsideSlice}?appId=${app.appId}`, { headers: headersA })).status).toBe(200);

    const afterRead = (await (await instance.app.request(`/v1/me/feedback?appId=${app.appId}&limit=1`, { headers: headersA })).json()) as {
      items: unknown[];
      unreadCount: number;
    };
    expect(afterRead.items).toHaveLength(1);
    expect(afterRead.unreadCount).toBe(3);

    const bList = (await (await instance.app.request(`/v1/me/feedback?appId=${app.appId}&limit=1`, {
      headers: { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': userB },
    })).json()) as { items: unknown[]; unreadCount: number };
    expect(bList.items).toHaveLength(1);
    expect(bList.unreadCount).toBe(1);
  });

  test('Early 400 and 413 errors include verified CORS headers and never emit CORS for disallowed origins', async () => {
    const { instance } = createEnv();
    const appA = await registerApp(instance, 'app-a', ['https://alpha.example.com']);
    await registerApp(instance, 'app-b', ['https://beta.example.com']);
    const alpha = 'https://alpha.example.com';

    const clTooLarge = await instance.app.request('/v1/assets', {
      method: 'POST',
      headers: { Origin: alpha, 'Content-Type': 'multipart/form-data; boundary=----b', 'Content-Length': String(7 * 1024 * 1024), 'X-Shipbox-Key': appA.ingestKey },
      body: 'small',
    });
    expect(clTooLarge.status).toBe(413);
    expect(clTooLarge.headers.get('access-control-allow-origin')).toBe(alpha);
    expect(clTooLarge.headers.get('vary')).toBe('Origin');

    const over5MbRes = await uploadAssetForm(
      instance,
      { appId: appA.appId, kind: 'attachment', file: new File([buildPaddedPng(5 * 1024 * 1024 + 1024)], 'huge.png', { type: 'image/png' }) },
      { Origin: alpha, 'X-Shipbox-Key': appA.ingestKey },
    );
    expect(over5MbRes.status).toBe(413);
    expect(over5MbRes.headers.get('access-control-allow-origin')).toBe(alpha);

    const missingFileRes = await uploadAssetForm(instance, { appId: appA.appId }, { Origin: alpha, 'X-Shipbox-Key': appA.ingestKey });
    expect(missingFileRes.status).toBe(400);
    expect(missingFileRes.headers.get('access-control-allow-origin')).toBe(alpha);

    const badMultipart = await instance.app.request('/v1/assets', {
      method: 'POST',
      headers: { Origin: alpha, 'Content-Type': 'multipart/form-data' },
      body: 'not-a-valid-multipart-body',
    });
    expect(badMultipart.status).toBe(400);
    expect(badMultipart.headers.get('access-control-allow-origin')).toBe(alpha);

    const badJson = await instance.app.request('/v1/assets', {
      method: 'POST',
      headers: { Origin: alpha, 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    expect(badJson.status).toBe(400);
    expect(badJson.headers.get('access-control-allow-origin')).toBe(alpha);

    const feedback413 = await instance.app.request('/v1/feedback', {
      method: 'POST',
      headers: { Origin: alpha, 'Content-Type': 'application/json', 'Content-Length': String(7 * 1024 * 1024) },
      body: '{}',
    });
    expect(feedback413.status).toBe(413);
    expect(feedback413.headers.get('access-control-allow-origin')).toBe(alpha);

    const evil413 = await instance.app.request('/v1/assets', {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com', 'Content-Type': 'multipart/form-data; boundary=----b', 'Content-Length': String(7 * 1024 * 1024) },
      body: 'small',
    });
    expect(evil413.status).toBe(413);
    expect(evil413.headers.get('access-control-allow-origin')).toBeNull();

    const crossApp413 = await instance.app.request('/v1/assets?appId=app-a', {
      method: 'POST',
      headers: { Origin: 'https://beta.example.com', 'Content-Type': 'multipart/form-data; boundary=----b', 'Content-Length': String(7 * 1024 * 1024) },
      body: 'small',
    });
    expect(crossApp413.status).toBe(413);
    expect(crossApp413.headers.get('access-control-allow-origin')).toBeNull();

    const crossBodyRes = await uploadAssetForm(instance, { appId: 'app-b' }, { Origin: alpha, 'X-Shipbox-Key': appA.ingestKey });
    expect(crossBodyRes.status).toBe(403);
    expect(crossBodyRes.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('4.5MB valid PNG attachment succeeds with 201 while >4MB screenshot fails with 413', async () => {
    const { instance } = createEnv();
    const app = await registerApp(instance, 'img-cap-app');
    const origin = 'https://alpha.example.com';
    const size45Mb = Math.floor(4.5 * 1024 * 1024);
    const validPng45Mb = buildPaddedPng(size45Mb);

    const attachRes = await uploadAssetForm(
      instance,
      { appId: app.appId, kind: 'attachment', file: new File([validPng45Mb], 'design-full.png', { type: 'image/png' }) },
      { Origin: origin, 'X-Shipbox-Key': app.ingestKey },
    );
    expect(attachRes.status).toBe(201);
    expect(attachRes.headers.get('access-control-allow-origin')).toBe(origin);
    expect(await attachRes.json()).toMatchObject({ asset: { kind: 'attachment', ext: 'png', sizeBytes: size45Mb } });

    const shotRes = await uploadAssetForm(
      instance,
      { appId: app.appId, kind: 'screenshot', file: new File([validPng45Mb], 'too-big-shot.png', { type: 'image/png' }) },
      { Origin: origin, 'X-Shipbox-Key': app.ingestKey },
    );
    expect(shotRes.status).toBe(413);
    expect(shotRes.headers.get('access-control-allow-origin')).toBe(origin);
    expect(await shotRes.json()).toMatchObject({ ok: false, code: 'screenshot_size_invalid' });

    const jsonShotRes = await instance.app.request('/v1/assets', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Shipbox-Key': app.ingestKey },
      body: JSON.stringify({
        appId: app.appId,
        kind: 'screenshot',
        dataUrl: `data:image/png;base64,${Buffer.from(buildPaddedPng(Math.floor(4.1 * 1024 * 1024))).toString('base64')}`,
      }),
    });
    expect(jsonShotRes.status).toBe(413);
    expect(jsonShotRes.headers.get('access-control-allow-origin')).toBe(origin);

    const forgedRes = await uploadAssetForm(
      instance,
      { appId: app.appId, kind: 'attachment', file: new File([new Uint8Array(size45Mb).fill(0x41)], 'fake.png', { type: 'image/png' }) },
      { Origin: origin, 'X-Shipbox-Key': app.ingestKey },
    );
    expect(forgedRes.status).toBe(400);
    expect(forgedRes.headers.get('access-control-allow-origin')).toBe(origin);
    expect(await forgedRes.json()).toMatchObject({ ok: false, code: 'invalid_asset_magic' });

    expect(() => verifyAssetBytes(buildPaddedJpeg(size45Mb), 'jpeg', 'attachment')).not.toThrow();
    expect(() => verifyAssetBytes(buildPaddedWebp(size45Mb), 'webp', 'attachment')).not.toThrow();
    try {
      verifyAssetBytes(buildPaddedPng(5 * 1024 * 1024 + 1), 'png', 'attachment');
      expect.unreachable('Should have rejected >5MB attachment');
    } catch (err) {
      expect(err).toBeInstanceOf(BoundaryValidationError);
      expect((err as BoundaryValidationError).status).toBe(413);
    }
  });

  test('Tier-2 sba1 authenticated users show verified identity instead of anonymous in admin views', async () => {
    const { dataDir, instance } = createEnv();
    const app = await registerApp(instance, 'sba1-author-app');
    const origin = 'https://alpha.example.com';

    const namedToken = signReporterAssertion(app.reporterSecret, { appId: app.appId, sub: 'usr_ye', name: 'Alice Chen' });
    const subOnlyToken = signReporterAssertion(app.reporterSecret, { appId: app.appId, sub: 'usr_sub_42' });

    const postFeedback = async (body: Record<string, unknown>, assertion?: string) => {
      const res = await instance.app.request('/v1/feedback', {
        method: 'POST',
        headers: {
          Origin: origin,
          'Content-Type': 'application/json',
          'X-Shipbox-Key': app.ingestKey,
          ...(assertion ? { 'X-Shipbox-Assertion': assertion } : {}),
        },
        body: JSON.stringify({ appId: app.appId, ...body }),
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };

    const namedId = await postFeedback({ message: 'Named sba1 feedback', context: { role: 'manager' } }, namedToken);
    const subOnlyId = await postFeedback({ message: 'Sub-only sba1 feedback' }, subOnlyToken);
    const anonId = await postFeedback({ message: 'True anonymous feedback' });

    expect((await instance.app.request(`/v1/me/feedback/${subOnlyId}/messages`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Assertion': subOnlyToken },
      body: JSON.stringify({ appId: app.appId, body: 'Follow-up details' }),
    })).status).toBe(201);

    const listBody = (await (await instance.app.request(`/v1/admin/feedback?appId=${app.appId}`, { headers: adminHeaders() })).json()) as {
      items: Array<{ id: string; author: string }>;
    };
    const authorById = new Map(listBody.items.map((it) => [it.id, it.author]));
    expect(authorById.get(namedId)).toBe('Alice Chen');
    expect(authorById.get(subOnlyId)).toBe('usr_sub_42');
    expect(authorById.get(anonId)).toBe('anonymous');

    const subDetail = (await (await instance.app.request(`/v1/admin/feedback/${subOnlyId}`, { headers: adminHeaders() })).json()) as {
      feedback: { author: string; messages: Array<{ author: string }> };
    };
    expect(subDetail.feedback.author).toBe('usr_sub_42');
    expect(subDetail.feedback.messages.map((m) => m.author)).toEqual(['usr_sub_42', 'usr_sub_42']);

    // Simulate pre-migration DB rows without reporter_name column values
    const rawDb = new Database(path.join(dataDir, 'inbox.db'));
    rawDb.run('UPDATE feedback SET reporter_name = NULL WHERE id IN (?, ?)', [namedId, subOnlyId]);
    rawDb.run("UPDATE feedback_messages SET author = 'anonymous' WHERE thread_id = ?", [subOnlyId]);
    rawDb.close();

    const reopened = createInboxApp({ dataDir, adminToken: ADMIN_TOKEN });
    activeApps.push(reopened);
    const reopenedList = (await (await reopened.app.request(`/v1/admin/feedback?appId=${app.appId}`, { headers: adminHeaders() })).json()) as {
      items: Array<{ id: string; author: string }>;
    };
    const reopenedById = new Map(reopenedList.items.map((it) => [it.id, it.author]));
    expect(reopenedById.get(namedId)).toBe('Alice Chen');
    expect(reopenedById.get(subOnlyId)).toBe('usr_sub_42');
  });

  test('PATCH updating only resolvedCommit or releaseNoteId emits live feedback.updated SSE event', async () => {
    const { instance } = createEnv();
    const app = await registerApp(instance, 'patch-sse-app');
    const createRes = await instance.app.request('/v1/feedback', {
      method: 'POST',
      headers: { Origin: 'https://alpha.example.com', 'Content-Type': 'application/json', 'X-Shipbox-Key': app.ingestKey },
      body: JSON.stringify({ appId: app.appId, message: 'Track commit & release note updates' }),
    });
    expect(createRes.status).toBe(201);
    const { id } = (await createRes.json()) as { id: string };

    const ac = new AbortController();
    const sseRes = await instance.app.request('/v1/admin/events?sinceId=1', { headers: adminHeaders(), signal: ac.signal });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    await readSseUntil(reader, (b) => b.includes(': connected\n\n'));

    expect((await instance.app.request(`/v1/admin/feedback/${id}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ resolvedCommit: 'f00ba42' }),
    })).status).toBe(200);
    const commitFrame = await readSseUntil(reader, (b) => b.includes('f00ba42'));
    expect(commitFrame).toContain('event: feedback.updated');
    const commitEvent = JSON.parse(commitFrame.split('\n').find((l) => l.startsWith('data: '))!.slice(6)) as InboxEventRecord;
    expect(commitEvent).toMatchObject({ eventType: 'feedback.updated', threadId: id, payload: { resolvedCommit: 'f00ba42' } });

    expect((await instance.app.request(`/v1/admin/feedback/${id}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ releaseNoteId: '2026-12-07-wave2' }),
    })).status).toBe(200);
    const rnFrame = await readSseUntil(reader, (b) => b.includes('2026-12-07-wave2'));
    expect(rnFrame).toContain('event: feedback.updated');
    const rnEvent = JSON.parse(rnFrame.split('\n').find((l) => l.startsWith('data: '))!.slice(6)) as InboxEventRecord;
    expect(rnEvent).toMatchObject({ eventType: 'feedback.updated', payload: { resolvedCommit: 'f00ba42', releaseNoteId: '2026-12-07-wave2' } });

    const beforeCount = instance.store.listEventsSince(0).length;
    expect((await instance.app.request(`/v1/admin/feedback/${id}`, {
      method: 'PATCH',
      headers: adminHeaders(),
      body: JSON.stringify({ resolvedCommit: 'f00ba42', releaseNoteId: '2026-12-07-wave2' }),
    })).status).toBe(200);
    expect(instance.store.listEventsSince(0).length).toBe(beforeCount);

    ac.abort();
    await reader.cancel();
  });

  test('Text assets (.txt, .csv, .log) reject NUL bytes beyond 4KB offset and accept clean text', async () => {
    const { instance } = createEnv();
    const app = await registerApp(instance, 'nul-scan-app');
    const origin = 'https://alpha.example.com';

    const payloadWithLateNul = new Uint8Array(10_000).fill(0x61);
    payloadWithLateNul[8192] = 0x00;

    for (const [filename, mime] of [
      ['notes.txt', 'text/plain'],
      ['export.csv', 'text/csv'],
      ['runtime.log', 'text/plain'],
    ] as const) {
      const res = await uploadAssetForm(
        instance,
        { appId: app.appId, kind: 'attachment', file: new File([payloadWithLateNul], filename, { type: mime }) },
        { Origin: origin, 'X-Shipbox-Key': app.ingestKey },
      );
      expect(res.status).toBe(400);
      expect(res.headers.get('access-control-allow-origin')).toBe(origin);
      expect(await res.json()).toMatchObject({ ok: false, code: 'invalid_asset_magic' });
    }

    const cleanRes = await uploadAssetForm(
      instance,
      { appId: app.appId, kind: 'attachment', file: new File([new Uint8Array(10_000).fill(0x61)], 'clean.txt', { type: 'text/plain' }) },
      { Origin: origin, 'X-Shipbox-Key': app.ingestKey },
    );
    expect(cleanRes.status).toBe(201);
  });

  test('Resolving a thread clears stale progressNote, exposes resolutionNote in reporter detail, and avoids stale progress excerpts', async () => {
    const { instance } = createEnv();
    const app = await registerApp(instance, 'resolve-ux-app');
    const origin = 'https://alpha.example.com';

    const createdRes = await instance.app.request('/v1/feedback', {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'X-Shipbox-Key': app.ingestKey,
      },
      body: JSON.stringify({
        appId: app.appId,
        route: '/studio',
        message: '输出排版太长了',
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as { id: string; reporterToken: string };

    // Mark in_progress with developer progress note
    const inProgRes = await instance.app.request(`/v1/admin/feedback/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'in_progress', progressNote: 'AI 工程师正在修复中…' }),
    });
    expect(inProgRes.status).toBe(200);

    // Resolve via PATCH with resolutionNote (no explicit progressNote)
    const resolveRes = await instance.app.request(`/v1/admin/feedback/${created.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'resolved', resolutionNote: '已上线：改为结论+要点折叠卡片' }),
    });
    expect(resolveRes.status).toBe(200);

    const listRes = await instance.app.request(`/v1/me/feedback?appId=${app.appId}`, {
      headers: { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Reporter-Token': created.reporterToken },
    });
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as {
      items: Array<{ id: string; excerpt: string; progressNote: string | null }>;
    };
    expect(listData.items[0]?.progressNote).toBeNull();
    expect(listData.items[0]?.excerpt).toBe('已上线：改为结论+要点折叠卡片');

    const detailRes = await instance.app.request(`/v1/me/feedback/${created.id}?appId=${app.appId}`, {
      headers: { Origin: origin, 'X-Shipbox-Key': app.ingestKey, 'X-Shipbox-Reporter-Token': created.reporterToken },
    });
    expect(detailRes.status).toBe(200);
    const detailData = (await detailRes.json()) as {
      thread: { progressNote: string | null; resolutionNote: string | null };
    };
    expect(detailData.thread.progressNote).toBeNull();
    expect(detailData.thread.resolutionNote).toBe('已上线：改为结论+要点折叠卡片');
  });
});
