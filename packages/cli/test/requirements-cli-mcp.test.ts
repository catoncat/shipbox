import { afterEach, describe, expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, FEEDBACK_KINDS, saveGlobalConfig } from '@shipbox/core';
import {
  ADMIN_TOKEN,
  buildIsolatedEnv,
  createTestHarness,
  runBin,
  SHIPBOX_BIN,
} from './helpers';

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
    stdin: new Response(`${requests.map(r => JSON.stringify(r)).join('\n')}\n`),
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
    .map(line => JSON.parse(line) as { id: number; result?: Record<string, unknown>; error?: { code: number; message: string } });
}

function setupRepoAndServer() {
  const homeDir = harness.makeTempDir('req-home');
  const repoDir = harness.makeTempDir('req-repo');
  const srv = harness.startInboxServer();
  srv.instance.store.upsertApp({
    appId: 'req-app',
    name: 'Req App',
    allowedOrigins: ['*'],
  });
  writeFileSync(
    path.join(repoDir, '.shipbox.json'),
    JSON.stringify({ appId: 'req-app', inboxUrl: srv.baseUrl }, null, 2),
    'utf8',
  );
  saveGlobalConfig(
    { ...createDefaultGlobalConfig(), inbox: { url: srv.baseUrl, adminToken: ADMIN_TOKEN } },
    path.join(homeDir, '.config', 'shipbox', 'config.json'),
  );
  return { homeDir, repoDir, srv };
}

describe('Requirements collection CLI & MCP tools', () => {
  test('MCP feedback_list (kind/q), feedback_update (curation + validation), feedback_get, and requirements_digest roundtrip', async () => {
    const { homeDir, repoDir, srv } = setupRepoAndServer();

    const req1 = srv.instance.store.createFeedback({
      submission: {
        appId: 'req-app',
        kind: 'requirement',
        title: 'Batch export payroll CSV',
        message: 'Finance wants one-click payroll export with tax breakdown',
        route: '/finance/payroll',
        viewport: { width: 1280, height: 800, dpr: 1 },
        context: { user: 'alice' },
      },
      reporterKey: 'sub:req-app:alice',
      reporterName: 'alice',
    });
    // Multi-author append to req1
    const appended = srv.instance.store.addReporterReply({
      appId: 'req-app',
      reporterKey: 'sub:req-app:bob',
      reporterName: 'bob',
      viewScope: 'all',
      threadId: req1.id,
      reply: { body: 'Also include overtime hours column', items: [] },
    });
    expect(appended).not.toBeNull();

    const req2 = srv.instance.store.createFeedback({
      submission: {
        appId: 'req-app',
        kind: 'requirement',
        title: 'Keyboard shortcuts for dispatch board',
        message: 'Operators want hotkeys to assign orders',
        route: '/dispatch',
        viewport: { width: 1280, height: 800, dpr: 1 },
        context: { user: 'carol' },
      },
      reporterKey: 'sub:req-app:carol',
      reporterName: 'carol',
    });
    // Curate req2 so digestUpdatedAt is stamped and needsDigest is false
    srv.instance.store.updateFeedback(req2.id, {
      topic: 'dispatch-ux',
      priority: 'low',
      aiSummary: 'Keyboard navigation for order assignment.',
    });

    const bug1 = srv.instance.store.createFeedback({
      submission: {
        appId: 'req-app',
        kind: 'feedback',
        title: 'Invoice modal flickers',
        message: 'Modal flickers when switching tabs',
        route: '/finance/invoices',
        viewport: { width: 1280, height: 800, dpr: 1 },
        context: { user: 'dave' },
      },
      reporterKey: 'sub:req-app:dave',
      reporterName: 'dave',
    });

    const hist1 = srv.instance.store.createFeedback({
      submission: {
        appId: 'req-app',
        kind: 'requirement',
        title: 'PDF receipt header logo',
        message: 'Add store logo to printed receipts',
        route: '/receipts',
        viewport: { width: 1280, height: 800, dpr: 1 },
        context: { user: 'eve' },
      },
      reporterKey: 'sub:req-app:eve',
      reporterName: 'eve',
    });
    srv.instance.store.updateFeedback(hist1.id, {
      status: 'resolved',
      resolutionNote: 'Added configurable store logo header to receipt template',
      resolvedCommit: 'deadbee',
    });

    const responses = await callMcpBatch(repoDir, homeDir, [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'feedback_list', arguments: { cwd: repoDir, kind: 'requirement', q: 'payroll' } },
      },
      // Digest BEFORE curating req1: req1 has needsDigest=true, req2 has needsDigest=false
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'requirements_digest', arguments: { cwd: repoDir, limit: 50, historyLimit: 10 } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'feedback_update',
          arguments: {
            id: req1.id,
            topic: 'payroll-export',
            priority: 'high',
            aiSummary: 'Finance + ops request batch CSV export with tax and overtime columns.',
            relatedIds: [bug1.id, hist1.id],
            cwd: repoDir,
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'feedback_update', arguments: { id: bug1.id, kind: 'requirement', cwd: repoDir } },
      },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'feedback_update', arguments: { id: bug1.id, kind: 'feedback', cwd: repoDir } },
      },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'feedback_get', arguments: { id: req1.id, cwd: repoDir, includeScreenshot: false, includeEvidences: false } },
      },
      // Digest AFTER curating req1: both requirements are now freshly curated (needsDigest=0)
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'requirements_digest', arguments: { cwd: repoDir, limit: 50, historyLimit: 10 } },
      },
      // Validation error cases
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'feedback_update', arguments: { id: req1.id, priority: 'urgent', cwd: repoDir } },
      },
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'feedback_update', arguments: { id: req1.id, relatedIds: ['../bad'], cwd: repoDir } },
      },
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'feedback_update', arguments: { id: req1.id, digestUpdatedAt: 'not-a-date', cwd: repoDir } },
      },
      // Clear nullable fields (also resets digestUpdatedAt -> null)
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'feedback_update',
          arguments: { id: req2.id, topic: null, priority: null, aiSummary: null, relatedIds: null, digestUpdatedAt: null, cwd: repoDir },
        },
      },
    ]);

    const parseOk = <T>(idx: number): T => {
      const res = responses[idx]?.result as { content: Array<{ text: string }>; isError: boolean };
      expect(res.isError).toBe(false);
      return JSON.parse(res.content[0]!.text) as T;
    };

    // 1) Schema assertions
    const tools = responses[0]?.result?.tools as Array<{
      name: string;
      inputSchema: { properties: Record<string, Record<string, unknown>>; additionalProperties?: boolean };
    }>;
    const byName = new Map(tools.map(t => [t.name, t.inputSchema]));
    expect(byName.get('feedback_list')?.properties.kind?.enum).toEqual([...FEEDBACK_KINDS, 'all']);
    expect(byName.get('feedback_list')?.properties.q).toMatchObject({ type: 'string', maxLength: 120 });
    expect(byName.get('feedback_update')?.properties.kind?.enum).toEqual([...FEEDBACK_KINDS]);
    expect(byName.get('feedback_update')?.properties).toHaveProperty('topic');
    expect(byName.get('feedback_update')?.properties).toHaveProperty('priority');
    expect(byName.get('feedback_update')?.properties).toHaveProperty('aiSummary');
    expect(byName.get('feedback_update')?.properties).toHaveProperty('relatedIds');
    expect(byName.get('feedback_update')?.properties).toHaveProperty('digestUpdatedAt');
    expect(byName.get('requirements_digest')?.additionalProperties).toBe(false);
    expect(byName.get('requirements_digest')?.properties.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 200 });
    expect(byName.get('requirements_digest')?.properties.historyLimit).toMatchObject({ type: 'integer', minimum: 1, maximum: 100 });

    // 2) feedback_list filtered by kind=requirement & q=payroll
    const listed = parseOk<{ count: number; items: Array<Record<string, unknown>> }>(1);
    expect(listed.count).toBe(1);
    expect(listed.items[0]?.id).toBe(req1.id);
    expect(listed.items[0]?.kind).toBe('requirement');
    expect(listed.items[0]?.contributors).toEqual(['alice', 'bob']);
    expect('screenshotDataUrl' in listed.items[0]!).toBe(false);
    expect('anchors' in listed.items[0]!).toBe(false);

    // 3) requirements_digest BEFORE curating req1: req1 needsDigest=true, req2 needsDigest=false
    type DigestPayload = {
      appId: string;
      generatedAt: string;
      counts: { requirements: number; needsDigest: number; inFlight: number; recentHistory: number };
      requirements: Array<{ id: string; needsDigest: boolean; priority?: string | null; contributors?: string[]; topic?: string | null }>;
      inFlight: Array<{ id: string }>;
      recentHistory: Array<{ id: string; resolutionNotePreview?: string | null; resolvedCommit?: string | null }>;
    };
    const digestBefore = parseOk<DigestPayload>(2);
    expect(digestBefore.appId).toBe('req-app');
    expect(digestBefore.generatedAt).toBeTruthy();
    expect(digestBefore.counts).toEqual({ requirements: 2, needsDigest: 1, inFlight: 1, recentHistory: 1 });
    expect(digestBefore.requirements.find(r => r.id === req1.id)).toMatchObject({
      id: req1.id,
      needsDigest: true,
      contributors: ['alice', 'bob'],
    });
    expect(digestBefore.requirements.find(r => r.id === req2.id)).toMatchObject({
      id: req2.id,
      needsDigest: false,
      priority: 'low',
      topic: 'dispatch-ux',
    });
    expect(digestBefore.inFlight.map(i => i.id)).toEqual([bug1.id]);
    expect(digestBefore.recentHistory[0]).toMatchObject({
      id: hist1.id,
      resolutionNotePreview: 'Added configurable store logo header to receipt template',
      resolvedCommit: 'deadbee',
    });

    // 4) feedback_update curation fields (auto-stamps digestUpdatedAt on server)
    const curated = parseOk<{ feedback: Record<string, unknown> }>(3);
    expect(curated.feedback).toMatchObject({
      id: req1.id,
      kind: 'requirement',
      topic: 'payroll-export',
      priority: 'high',
      aiSummary: 'Finance + ops request batch CSV export with tax and overtime columns.',
      relatedIds: [bug1.id, hist1.id],
    });
    expect(typeof curated.feedback.digestUpdatedAt).toBe('string');

    // 5 & 6) kind conversion feedback -> requirement -> feedback
    expect(parseOk<{ feedback: { kind: string } }>(4).feedback.kind).toBe('requirement');
    expect(parseOk<{ feedback: { kind: string } }>(5).feedback.kind).toBe('feedback');

    // 7) feedback_get preserves curation fields + contributors
    const detail = parseOk<Record<string, unknown>>(6);
    expect(detail).toMatchObject({
      id: req1.id,
      kind: 'requirement',
      topic: 'payroll-export',
      priority: 'high',
      aiSummary: 'Finance + ops request batch CSV export with tax and overtime columns.',
      relatedIds: [bug1.id, hist1.id],
      contributors: ['alice', 'bob'],
    });

    // 8) requirements_digest AFTER curating req1: needsDigest drops to 0
    const digestAfter = parseOk<DigestPayload>(7);
    expect(digestAfter.counts).toEqual({ requirements: 2, needsDigest: 0, inFlight: 1, recentHistory: 1 });
    expect(digestAfter.requirements.find(r => r.id === req1.id)).toMatchObject({
      id: req1.id,
      needsDigest: false,
      priority: 'high',
      topic: 'payroll-export',
      contributors: ['alice', 'bob'],
    });

    // 9, 10, 11) Validation errors
    const expectErr = (idx: number, substring: string) => {
      const res = responses[idx]?.result as { isError: boolean; content: Array<{ text: string }> } | undefined;
      expect(res?.isError).toBe(true);
      expect(res?.content[0]?.text).toContain(substring);
    };
    expectErr(8, 'priority');
    expectErr(9, 'relatedIds');
    expectErr(10, 'digestUpdatedAt');

    // 12) Clear curation fields with null
    const cleared = parseOk<{ feedback: Record<string, unknown> }>(11);
    expect(cleared.feedback).toMatchObject({
      id: req2.id,
      topic: null,
      priority: null,
      aiSummary: null,
      relatedIds: [],
      digestUpdatedAt: null,
    });
  });

  test('CLI shipbox feedback list/count/get/update and shipbox requirements digest/list work end-to-end', async () => {
    const { homeDir, repoDir, srv } = setupRepoAndServer();

    const reqA = srv.instance.store.createFeedback({
      submission: {
        appId: 'req-app',
        kind: 'requirement',
        title: 'Bulk import SKU Excel',
        message: 'Allow uploading SKU catalog spreadsheets',
        route: '/inventory/import',
        viewport: { width: 1280, height: 800, dpr: 1 },
        context: { user: 'alice' },
      },
      reporterKey: 'sub:req-app:alice',
      reporterName: 'alice',
    });
    const appendedA = srv.instance.store.addReporterReply({
      appId: 'req-app',
      reporterKey: 'sub:req-app:bob',
      reporterName: 'bob',
      viewScope: 'all',
      threadId: reqA.id,
      reply: { body: 'Need template download too', items: [] },
    });
    expect(appendedA).not.toBeNull();

    const reqB = srv.instance.store.createFeedback({
      submission: {
        appId: 'req-app',
        kind: 'requirement',
        title: 'Dark theme toggle',
        message: 'Add dark mode switch in navbar',
        route: '/settings',
        viewport: { width: 1280, height: 800, dpr: 1 },
        context: { user: 'carol' },
      },
      reporterKey: 'sub:req-app:carol',
      reporterName: 'carol',
    });

    const bug = srv.instance.store.createFeedback({
      submission: {
        appId: 'req-app',
        kind: 'feedback',
        title: 'Broken pagination on orders',
        message: 'Page 2 repeats page 1 rows',
        route: '/orders',
        viewport: { width: 1280, height: 800, dpr: 1 },
        context: { user: 'dave' },
      },
      reporterKey: 'sub:req-app:dave',
      reporterName: 'dave',
    });

    // Update reqA via CLI flags with an older digest timestamp to simulate a stale curation needing re-digest
    const staleDigestIso = new Date(Date.now() - 60_000).toISOString();
    const updReqA = await runBin(
      SHIPBOX_BIN,
      [
        'feedback', 'update', reqA.id,
        '--topic', 'sku-import',
        '--priority', 'high',
        '--ai-summary', 'Bulk SKU Excel import with downloadable template.',
        '--related-ids', `${reqB.id},${bug.id}`,
        '--digest-updated-at', staleDigestIso,
        '--cwd', repoDir,
        '--json',
      ],
      { homeDir },
    );
    expect(updReqA.exitCode).toBe(0);
    expect(JSON.parse(updReqA.stdout).feedback).toMatchObject({
      id: reqA.id,
      topic: 'sku-import',
      priority: 'high',
      aiSummary: 'Bulk SKU Excel import with downloadable template.',
      relatedIds: [reqB.id, bug.id],
    });

    // Mark reqB as already digested in the future so reqA is unambiguously top --next
    const futureIso = new Date(Date.now() + 60_000).toISOString();
    const updReqB = await runBin(
      SHIPBOX_BIN,
      [
        'feedback', 'update', reqB.id,
        '--topic', 'theme',
        '--priority', 'medium',
        '--digest-updated-at', futureIso,
        '--cwd', repoDir,
        '--json',
      ],
      { homeDir },
    );
    expect(updReqB.exitCode).toBe(0);

    // feedback list --kind requirement text output shows [req], [topic], and contributor count
    const listText = await runBin(
      SHIPBOX_BIN,
      ['feedback', 'list', '--kind', 'requirement', '--cwd', repoDir],
      { homeDir },
    );
    expect(listText.exitCode).toBe(0);
    expect(listText.stdout).toContain('[req] [sku-import]');
    expect(listText.stdout).toContain('2 contributors');
    expect(listText.stdout).not.toContain(bug.id);

    // feedback list --kind requirement --q Excel --json
    const listJson = await runBin(
      SHIPBOX_BIN,
      ['feedback', 'list', '--kind', 'requirement', '--q', 'Excel', '--cwd', repoDir, '--json'],
      { homeDir },
    );
    expect(listJson.exitCode).toBe(0);
    expect(JSON.parse(listJson.stdout)).toMatchObject({
      appId: 'req-app',
      kind: 'requirement',
      q: 'Excel',
      count: 1,
    });

    // feedback count --kind requirement --json
    const countJson = await runBin(
      SHIPBOX_BIN,
      ['feedback', 'count', '--kind', 'requirement', '--cwd', repoDir, '--json'],
      { homeDir },
    );
    expect(countJson.exitCode).toBe(0);
    expect(JSON.parse(countJson.stdout)).toEqual({
      appId: 'req-app',
      status: null,
      kind: 'requirement',
      count: 2,
    });

    // feedback get text output shows curation metadata and contributors
    const getText = await runBin(
      SHIPBOX_BIN,
      ['feedback', 'get', reqA.id, '--no-screenshot', '--no-evidences', '--cwd', repoDir],
      { homeDir },
    );
    expect(getText.exitCode).toBe(0);
    expect(getText.stdout).toContain('Kind      : requirement');
    expect(getText.stdout).toContain('Topic     : sku-import');
    expect(getText.stdout).toContain('Priority  : high');
    expect(getText.stdout).toContain('Contributors: alice, bob');
    expect(getText.stdout).toContain('AI Summary: Bulk SKU Excel import with downloadable template.');
    expect(getText.stdout).toContain(`Related   : ${reqB.id}, ${bug.id}`);

    // shipbox requirements digest --json
    const digestJsonRes = await runBin(
      SHIPBOX_BIN,
      ['requirements', 'digest', '--cwd', repoDir, '--json'],
      { homeDir },
    );
    expect(digestJsonRes.exitCode).toBe(0);
    const digestJson = JSON.parse(digestJsonRes.stdout) as {
      appId: string;
      counts: { requirements: number; needsDigest: number; inFlight: number; recentHistory: number };
      requirements: Array<{ id: string; needsDigest: boolean }>;
      inFlight: Array<{ id: string }>;
    };
    expect(digestJson.appId).toBe('req-app');
    expect(digestJson.counts).toEqual({ requirements: 2, needsDigest: 1, inFlight: 1, recentHistory: 0 });
    expect(digestJson.inFlight.map(i => i.id)).toEqual([bug.id]);

    // shipbox requirements digest --next --json & text
    const nextJsonRes = await runBin(
      SHIPBOX_BIN,
      ['requirements', 'digest', '--next', '--cwd', repoDir, '--json'],
      { homeDir },
    );
    expect(nextJsonRes.exitCode).toBe(0);
    const nextJson = JSON.parse(nextJsonRes.stdout) as { next: { id: string; needsDigest: boolean; priority: string } };
    expect(nextJson.next).toMatchObject({ id: reqA.id, needsDigest: true, priority: 'high' });

    const nextTextRes = await runBin(
      SHIPBOX_BIN,
      ['requirements', 'digest', '--next', '--cwd', repoDir],
      { homeDir },
    );
    expect(nextTextRes.exitCode).toBe(0);
    expect(nextTextRes.stdout).toContain('2 requirements (1 need digest), 1 in-flight, 0 recent history');
    expect(nextTextRes.stdout).toContain(`Next Requirement: ${reqA.id}`);
    expect(nextTextRes.stdout).toContain('Topic       : sku-import');

    // shipbox requirements list --json
    const reqListRes = await runBin(
      SHIPBOX_BIN,
      ['requirements', 'list', '--cwd', repoDir, '--json'],
      { homeDir },
    );
    expect(reqListRes.exitCode).toBe(0);
    expect(JSON.parse(reqListRes.stdout)).toMatchObject({ kind: 'requirement', count: 2 });

    // --clear-topic clears topic; combining --topic and --clear-topic errors
    const clearTopic = await runBin(
      SHIPBOX_BIN,
      ['feedback', 'update', reqB.id, '--clear-topic', '--cwd', repoDir, '--json'],
      { homeDir },
    );
    expect(clearTopic.exitCode).toBe(0);
    expect(JSON.parse(clearTopic.stdout).feedback.topic).toBeNull();

    const conflictTopic = await runBin(
      SHIPBOX_BIN,
      ['feedback', 'update', reqB.id, '--topic', 'abc', '--clear-topic', '--cwd', repoDir],
      { homeDir },
    );
    expect(conflictTopic.exitCode).toBe(1);
    expect(conflictTopic.stderr).toContain('Specify either --topic or --clear-topic');
  });
});
