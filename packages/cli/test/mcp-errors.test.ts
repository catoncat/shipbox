import { afterEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createDefaultGlobalConfig,
  ERROR_GROUP_STATUSES,
  ERROR_SOURCES,
  saveGlobalConfig,
  type ErrorGroupDetail,
  type ErrorGroupSummary,
} from '@shipbox/core';
import { createInboxClient, InboxClientError } from '../src/inbox-client';
import { ADMIN_TOKEN, buildIsolatedEnv, createTestHarness, SHIPBOX_BIN } from './helpers';

const harness = createTestHarness();

afterEach(() => {
  harness.cleanupAll();
});

async function callMcpBatch(
  repoDir: string,
  homeDir: string,
  requests: readonly Record<string, unknown>[],
): Promise<Array<{ id: number; result?: Record<string, unknown>; error?: { code: number; message: string } }>> {
  const env = buildIsolatedEnv(homeDir);
  const proc = Bun.spawn([process.execPath, 'run', SHIPBOX_BIN, 'mcp'], {
    cwd: repoDir,
    env,
    stdin: new Response(`${requests.map((r) => JSON.stringify(r)).join('\n')}\n`),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(exitCode).toBe(0);
  expect(stderr).toBe('');
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { id: number; result?: Record<string, unknown>; error?: { code: number; message: string } });
}

describe('InboxClient error methods and MCP errors_list / error_get tools', () => {
  test('InboxClient listErrors, getError (by fingerprint and requestId), and updateError roundtrip against real inbox server', async () => {
    const srv = harness.startInboxServer();
    srv.instance.store.upsertApp({
      appId: 'orders-app',
      name: 'Orders App',
      allowedOrigins: ['*'],
    });

    const backendIngest = srv.instance.store.ingestErrorEvent({
      appId: 'orders-app',
      source: 'backend',
      kind: 'http_5xx',
      release: 'sha_backend_01',
      requestId: 'req_orders_500_aaa',
      route: '/api/orders/98765',
      method: 'POST',
      status: 500,
      errorName: 'SqlError',
      message: 'constraint failed for 13812345678 Bearer secret_tok_999',
      stack: 'SqlError: constraint failed\n    at createOrder (/app/src/orders.ts:44:9)\n    at node_modules/hono/dist/index.js:12:3',
      sessionHash: '0123456789abcdef',
      actorRole: 'dispatcher',
    });

    const frontendIngest = srv.instance.store.ingestErrorEvent({
      appId: 'orders-app',
      source: 'frontend',
      kind: 'render_crash',
      release: 'sha_web_02',
      requestId: 'req_web_render_bbb',
      route: '/orders/98765',
      errorName: 'TypeError',
      message: 'Cannot read properties of undefined (reading total)',
      stack: 'TypeError: Cannot read properties of undefined\n    at OrderRow (/src/OrderRow.tsx:18:5)',
      sessionHash: 'fedcba9876543210',
      actorRole: 'manager',
    });

    const client = createInboxClient({ baseUrl: srv.baseUrl, adminToken: ADMIN_TOKEN });

    // listErrors with filters
    const all = await client.listErrors({ appId: 'orders-app' });
    expect(all).toHaveLength(2);

    const backendOnly = await client.listErrors({ appId: 'orders-app', source: 'backend', status: 'open', since: '24h', limit: 10 });
    expect(backendOnly).toHaveLength(1);
    expect(backendOnly[0]!.fingerprint).toBe(backendIngest.group.fingerprint);
    expect(backendOnly[0]!.route).toBe('/api/orders/:id');

    // getError by fingerprint and by X-Request-Id
    const byFp = await client.getError(backendIngest.group.fingerprint);
    expect(byFp.fingerprint).toBe(backendIngest.group.fingerprint);
    expect(byFp.samples).toHaveLength(1);
    expect(byFp.samples[0]!.requestId).toBe('req_orders_500_aaa');
    expect(byFp.samples[0]!.message).toContain('138****5678');
    expect(byFp.samples[0]!.message).toContain('Bearer <redacted>');

    const byReqId = await client.getError('req_web_render_bbb');
    expect(byReqId.fingerprint).toBe(frontendIngest.group.fingerprint);
    expect(byReqId.source).toBe('frontend');
    expect(byReqId.lastRelease).toBe('sha_web_02');

    // updateError status + resolvedInRelease + workOrderId
    const updated = await client.updateError(backendIngest.group.fingerprint, {
      status: 'resolved',
      resolvedInRelease: 'sha_backend_02',
      workOrderId: 'wo_1234',
    });
    expect(updated.status).toBe('resolved');
    expect(updated.resolvedInRelease).toBe('sha_backend_02');
    expect(updated.workOrderId).toBe('wo_1234');

    const resolvedList = await client.listErrors({ appId: 'orders-app', status: 'resolved' });
    expect(resolvedList.map((i) => i.fingerprint)).toEqual([backendIngest.group.fingerprint]);

    // Invalid transition (resolved -> ignored) returns 409 InboxClientError
    await expect(
      client.updateError(backendIngest.group.fingerprint, { status: 'ignored' }),
    ).rejects.toMatchObject({ status: 409, code: 'invalid_transition' });

    // Unknown key returns 404 InboxClientError, path traversal rejected client-side
    await expect(client.getError('req_does_not_exist')).rejects.toBeInstanceOf(InboxClientError);
    await expect(client.getError('req_does_not_exist')).rejects.toMatchObject({ status: 404, code: 'not_found' });
    await expect(client.getError('../etc/passwd')).rejects.toMatchObject({ status: 400, code: 'invalid_error_key' });
  });

  test('MCP tools/list exposes errors_list & error_get and tools/call queries by filters, fingerprint, and X-Request-Id', async () => {
    const homeDir = harness.makeTempDir('mcp-err-home');
    const repoDir = harness.makeTempDir('mcp-err-repo');
    const srv = harness.startInboxServer();

    srv.instance.store.upsertApp({
      appId: 'err-mcp-app',
      name: 'Error MCP App',
      allowedOrigins: ['*'],
    });

    const ingested = srv.instance.store.ingestErrorEvent({
      appId: 'err-mcp-app',
      source: 'backend',
      kind: 'http_5xx',
      release: 'git_deadbeef',
      requestId: 'req_corr_9988',
      route: '/api/invoices/555',
      method: 'POST',
      status: 500,
      errorName: 'InvoiceError',
      message: 'Failed to lock invoice 555 for 13900001111',
      stack: 'InvoiceError: lock failed\n    at lockInvoice (/srv/invoice.ts:88:11)',
      sessionHash: 'aabbccddeeff0011',
      actorRole: 'finance',
    });

    // Link a feedback thread via matching requestId so linkedThreadIds is populated
    const fb = srv.instance.store.createFeedback({
      submission: {
        appId: 'err-mcp-app',
        message: 'Clicking lock invoice failed with 500',
        route: '/invoices/555',
        viewport: { width: 1280, height: 800, dpr: 1 },
        diagnostics: {
          consoleErrors: [],
          failedRequests: [{ ts: new Date().toISOString(), method: 'POST', path: '/api/invoices/555', status: 500, requestId: 'req_corr_9988' }],
        },
      },
      reporterKey: 'tok:finance1',
    });

    // Trigger feedback detail correlation via requestId so linkedThreadIds is populated on the error group
    const correlatedFeedback = srv.instance.store.getFeedback(fb.id);
    expect(correlatedFeedback?.diagnostics.correlatedErrors?.[0]?.fingerprint).toBe(ingested.group.fingerprint);

    srv.instance.store.ingestErrorEvent({
      appId: 'err-mcp-app',
      source: 'frontend',
      kind: 'unhandled_error',
      release: 'git_deadbeef',
      route: '/invoices/555',
      errorName: 'TypeError',
      message: 'Cannot format null amount',
      sessionHash: '1122334455667788',
    });

    writeFileSync(path.join(repoDir, '.shipbox.json'), JSON.stringify({ appId: 'err-mcp-app', inboxUrl: srv.baseUrl }), 'utf8');
    saveGlobalConfig(
      { ...createDefaultGlobalConfig(), inbox: { url: srv.baseUrl, adminToken: ADMIN_TOKEN } },
      path.join(homeDir, '.config', 'shipbox', 'config.json'),
    );

    const responses = await callMcpBatch(repoDir, homeDir, [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'errors_list', arguments: { cwd: repoDir } } },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'errors_list', arguments: { cwd: repoDir, source: 'backend', status: 'open', since: '24h', limit: 5 } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'error_get', arguments: { key: ingested.group.fingerprint, cwd: repoDir } },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'error_get', arguments: { key: 'req_corr_9988', cwd: repoDir } },
      },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'error_get', arguments: { key: 'req_missing_404', cwd: repoDir } },
      },
    ]);

    // 1) Schema assertions
    const tools = responses[0]?.result?.tools as Array<{
      name: string;
      inputSchema: { required?: string[]; properties: Record<string, Record<string, unknown>> };
    }>;
    const byName = new Map(tools.map((t) => [t.name, t.inputSchema]));
    expect(byName.get('errors_list')?.properties.status?.enum).toEqual([...ERROR_GROUP_STATUSES]);
    expect(byName.get('errors_list')?.properties.source?.enum).toEqual([...ERROR_SOURCES]);
    expect(byName.get('errors_list')?.properties).toHaveProperty('since');
    expect(byName.get('errors_list')?.properties.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 200 });
    expect(byName.get('error_get')?.required).toEqual(['key']);
    expect(byName.get('error_get')?.properties).toHaveProperty('key');
    expect(byName.get('error_get')?.properties).toHaveProperty('cwd');

    const parseOk = <T>(idx: number): T => {
      const res = responses[idx]?.result as { content: Array<{ text: string }>; isError: boolean };
      expect(res.isError).toBe(false);
      return JSON.parse(res.content[0]!.text) as T;
    };

    // 2) errors_list resolves appId from .shipbox.json and returns compact summaries (no samples dump)
    const listedAll = parseOk<{ appId: string | null; count: number; items: ErrorGroupSummary[] }>(1);
    expect(listedAll.appId).toBe('err-mcp-app');
    expect(listedAll.count).toBe(2);
    expect(listedAll.items[0]).not.toHaveProperty('samples');

    // 3) errors_list filtered by source + status + since + limit
    const listedBackend = parseOk<{ appId: string | null; count: number; items: ErrorGroupSummary[] }>(2);
    expect(listedBackend.count).toBe(1);
    expect(listedBackend.items[0]!.fingerprint).toBe(ingested.group.fingerprint);
    expect(listedBackend.items[0]!.linkedThreadIds).toContain(fb.id);

    // 4) error_get by fingerprint
    const detailByFp = parseOk<{ group: ErrorGroupDetail }>(3);
    expect(detailByFp.group.fingerprint).toBe(ingested.group.fingerprint);
    expect(detailByFp.group.lastRelease).toBe('git_deadbeef');
    expect(detailByFp.group.linkedThreadIds).toContain(fb.id);
    expect(detailByFp.group.samples).toHaveLength(1);
    expect(detailByFp.group.samples[0]!.requestId).toBe('req_corr_9988');
    expect(detailByFp.group.samples[0]!.message).toContain('139****1111');
    expect(detailByFp.group.samples[0]!.stack).toContain('lockInvoice (/srv/invoice.ts:88:11)');

    // 5) error_get by X-Request-Id returns identical group
    const detailByReq = parseOk<{ group: ErrorGroupDetail }>(4);
    expect(detailByReq.group.fingerprint).toBe(ingested.group.fingerprint);
    expect(detailByReq.group.samples[0]!.requestId).toBe('req_corr_9988');

    // 6) error_get unknown key returns tool error cleanly
    const notFound = responses[5]?.result as { content: Array<{ text: string }>; isError: boolean };
    expect(notFound.isError).toBe(true);
    expect(notFound.content[0]?.text).toContain('Error group not found');
  });
});
