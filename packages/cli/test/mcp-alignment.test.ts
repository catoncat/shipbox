import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, FEEDBACK_STATUSES, saveGlobalConfig } from '@shipbox/core';
import { createInboxApp } from '@shipbox/server';
import {
  ADMIN_TOKEN,
  buildIsolatedEnv,
  createTestHarness,
  REAL_PNG_BYTES,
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

describe('MCP & CLI v0.3 schema alignment and graceful 404 media degradation', () => {
  test('MCP feedback_get and CLI feedback get degrade gracefully when screenshot and evidence assets return 404', async () => {
    const homeDir = harness.makeTempDir('mcp-404-home');
    const repoDir = harness.makeTempDir('mcp-404-repo');
    const dataDir = harness.makeTempDir('mcp-404-data');
    const instance = createInboxApp({
      dataDir,
      adminToken: ADMIN_TOKEN,
      initialApps: [{ appId: 'degrade-app', name: 'Degrade App', allowedOrigins: ['*'] }],
    });
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: instance.app.fetch });
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;

      const missingShotAsset = instance.store.createAsset({
        appId: 'degrade-app',
        reporterKey: 'tok:test',
        kind: 'screenshot',
        ext: 'png',
        originalName: 'expired-shot.png',
        bytes: new Uint8Array(REAL_PNG_BYTES),
      });
      const healthyTxtAsset = instance.store.createAsset({
        appId: 'degrade-app',
        reporterKey: 'tok:test',
        kind: 'attachment',
        ext: 'txt',
        originalName: 'console.txt',
        bytes: new TextEncoder().encode('stack trace line 1\n'),
      });

      const created = instance.store.createFeedback({
        submission: {
          appId: 'degrade-app',
          title: 'Export modal freezes',
          message: 'Clicking export freezes for 10 seconds',
          route: '/reports/export',
          pageTitle: 'Reports',
          viewport: { width: 1440, height: 900, dpr: 2 },
          items: [
            { kind: 'frame', route: '/reports/export', anchorLabel: 'Export Button', note: 'Frozen here', assetId: missingShotAsset.id },
            { kind: 'file', route: '/reports/export', anchorLabel: 'console.txt', note: 'Logs', assetId: healthyTxtAsset.id },
          ],
        },
        screenshot: { ext: 'png', mime: 'image/png', bytes: REAL_PNG_BYTES },
        reporterKey: 'tok:test',
      });

      instance.store.updateFeedback(created.id, {
        status: 'in_progress',
        progressNote: '正在排查导出超时',
        resolutionNote: 'Pending profiling',
        resolvedCommit: '1122334',
        releaseNoteId: '2026-12-07-export-fix',
      });

      // Delete both legacy screenshot file and missingShotAsset file on disk to produce real 404s from server
      const legacyShotPath = path.join(dataDir, 'shots', `${created.id}.png`);
      const missingAssetPath = path.join(dataDir, 'assets', `${missingShotAsset.id}.png`);
      expect(existsSync(legacyShotPath)).toBe(true);
      expect(existsSync(missingAssetPath)).toBe(true);
      unlinkSync(legacyShotPath);
      unlinkSync(missingAssetPath);

      writeFileSync(path.join(repoDir, '.shipbox.json'), JSON.stringify({ appId: 'degrade-app', inboxUrl: baseUrl }), 'utf8');
      saveGlobalConfig(
        { ...createDefaultGlobalConfig(), inbox: { url: baseUrl, adminToken: ADMIN_TOKEN } },
        path.join(homeDir, '.config', 'shipbox', 'config.json'),
      );

      const responses = await callMcpBatch(repoDir, homeDir, [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'feedback_get', arguments: { id: created.id, cwd: repoDir } } },
      ]);

      const toolResult = responses[0]?.result as { content: Array<{ text: string }>; isError: boolean };
      expect(toolResult.isError).toBe(false);
      const data = JSON.parse(toolResult.content[0]!.text) as {
        id: string;
        title: string;
        message: string;
        status: string;
        progressNote: string;
        resolutionNote: string;
        resolvedCommit: string;
        releaseNoteId: string;
        messages: Array<{ evidences: Array<{ asset: { id: string } | null }> }>;
        screenshotLocalPath: string | null;
        assetLocalPaths: Record<string, string>;
        screenshotWarning?: string;
        downloadErrors?: Array<{ kind: string; id: string; status?: number; code?: string; error: string }>;
      };

      expect(data.id).toBe(created.id);
      expect(data.title).toBe('Export modal freezes');
      expect(data.message).toBe('Clicking export freezes for 10 seconds');
      expect(data.status).toBe('in_progress');
      expect(data.progressNote).toBe('正在排查导出超时');
      expect(data.resolutionNote).toBe('Pending profiling');
      expect(data.resolvedCommit).toBe('1122334');
      expect(data.releaseNoteId).toBe('2026-12-07-export-fix');
      expect(data.messages).toHaveLength(1);
      expect(data.messages[0]?.evidences).toHaveLength(2);
      expect(data.screenshotLocalPath).toBeNull();
      expect(data.assetLocalPaths[missingShotAsset.id]).toBeUndefined();
      expect(data.assetLocalPaths[healthyTxtAsset.id]).toBeTruthy();
      expect(readFileSync(data.assetLocalPaths[healthyTxtAsset.id]!, 'utf8')).toBe('stack trace line 1\n');
      expect(data.screenshotWarning).toContain(created.id);
      expect(data.screenshotWarning).toContain(missingShotAsset.id);
      expect(data.downloadErrors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'screenshot', id: created.id, status: 404, code: 'screenshot_not_found' }),
          expect.objectContaining({ kind: 'asset', id: missingShotAsset.id, status: 404, code: 'asset_not_found' }),
        ]),
      );

      // CLI feedback get (--json & text) degrades with the same warnings
      const cliJsonRes = await runBin(SHIPBOX_BIN, ['feedback', 'get', created.id, '--cwd', repoDir, '--json'], { homeDir });
      expect(cliJsonRes.exitCode).toBe(0);
      const cliJson = JSON.parse(cliJsonRes.stdout) as typeof data;
      expect(cliJson.screenshotLocalPath).toBeNull();
      expect(cliJson.screenshotWarning).toContain(created.id);
      expect(cliJson.downloadErrors).toHaveLength(2);
      expect(existsSync(cliJson.assetLocalPaths[healthyTxtAsset.id]!)).toBe(true);

      const cliTextRes = await runBin(SHIPBOX_BIN, ['feedback', 'get', created.id, '--cwd', repoDir], { homeDir });
      expect(cliTextRes.exitCode).toBe(0);
      expect(cliTextRes.stdout).toContain('Export modal freezes');
      expect(cliTextRes.stdout).toContain('Warning   : Failed to download screenshot');
      expect(cliTextRes.stdout).toContain(`Failed to download asset ${missingShotAsset.id}`);
    } finally {
      server.stop(true);
      instance.close();
    }
  });

  test('MCP tools/list schemas and runtime validation align with v0.3 routes-admin API', async () => {
    const homeDir = harness.makeTempDir('mcp-v03-home');
    const repoDir = harness.makeTempDir('mcp-v03-repo');
    const srv = harness.startInboxServer();

    srv.instance.store.upsertApp({
      appId: 'align-app',
      name: 'Align App',
      allowedOrigins: ['*'],
    });
    const a1 = srv.instance.store.createAsset({
      appId: 'align-app',
      reporterKey: 'tok:u1',
      kind: 'attachment',
      ext: 'txt',
      originalName: 'a1.txt',
      bytes: new TextEncoder().encode('one'),
    });
    const a2 = srv.instance.store.createAsset({
      appId: 'align-app',
      reporterKey: 'tok:u1',
      kind: 'attachment',
      ext: 'txt',
      originalName: 'a2.txt',
      bytes: new TextEncoder().encode('two'),
    });
    const fb = srv.instance.store.createFeedback({
      submission: {
        appId: 'align-app',
        message: 'Need keyboard shortcut for search',
        route: '/search',
        viewport: { width: 1280, height: 800, dpr: 1 },
        items: [
          { kind: 'file', route: '/search', anchorLabel: 'a1.txt', note: 'first', assetId: a1.id },
          { kind: 'file', route: '/search', anchorLabel: 'a2.txt', note: 'second', assetId: a2.id },
        ],
      },
      screenshot: { ext: 'png', mime: 'image/png', bytes: REAL_PNG_BYTES },
      reporterKey: 'tok:u1',
    });

    writeFileSync(path.join(repoDir, '.shipbox.json'), JSON.stringify({ appId: 'align-app', inboxUrl: srv.baseUrl }), 'utf8');
    saveGlobalConfig(
      { ...createDefaultGlobalConfig(), inbox: { url: srv.baseUrl, adminToken: ADMIN_TOKEN } },
      path.join(homeDir, '.config', 'shipbox', 'config.json'),
    );

    const responses = await callMcpBatch(repoDir, homeDir, [
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      // feedback_get with includeScreenshot: false, includeEvidences: false skips downloads
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'feedback_get',
          arguments: { id: fb.id, cwd: repoDir, includeScreenshot: false, includeEvidences: false },
        },
      },
      // feedback_get with maxAssets: 1 caps evidence asset downloads and reports skippedAssetIds
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'feedback_get',
          arguments: { id: fb.id, cwd: repoDir, includeScreenshot: false, includeEvidences: true, maxAssets: 1 },
        },
      },
      // feedback_update without status (only progressNote) succeeds
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'feedback_update',
          arguments: { id: fb.id, progressNote: '已排期处理', cwd: repoDir },
        },
      },
      // feedback_update with empty patch fails cleanly
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'feedback_update', arguments: { id: fb.id, cwd: repoDir } },
      },
      // feedback_reply with needs_info + progressNote + 4 quickReplies + resolvedCommit + releaseNoteId succeeds
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'feedback_reply',
          arguments: {
            id: fb.id,
            body: '你更希望用哪个快捷键唤起搜索？',
            status: 'needs_info',
            progressNote: '等待确认快捷键偏好',
            quickReplies: ['Cmd+K', '/', 'Cmd+P', '都可以'],
            resolvedCommit: 'abc1234',
            releaseNoteId: '2026-12-07-search',
            cwd: repoDir,
          },
        },
      },
      // feedback_list filtered by needs_info finds updated thread
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'feedback_list', arguments: { cwd: repoDir, status: 'needs_info', limit: 10 } },
      },
      // feedback_reply rejects > 4 quickReplies
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'feedback_reply',
          arguments: {
            id: fb.id,
            body: 'Too many options',
            quickReplies: ['1', '2', '3', '4', '5'],
            cwd: repoDir,
          },
        },
      },
      // feedback_reply rejects invalid role
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'feedback_reply',
          arguments: { id: fb.id, body: 'Bad role', role: 'reporter', cwd: repoDir },
        },
      },
    ]);

    // 1) Schema audit
    const tools = responses[0]?.result?.tools as Array<{
      name: string;
      inputSchema: { required?: string[]; properties: Record<string, Record<string, unknown>> };
    }>;
    const byName = new Map(tools.map((t) => [t.name, t.inputSchema]));
    expect(byName.get('feedback_list')?.properties.status?.enum).toEqual([...FEEDBACK_STATUSES]);
    expect(byName.get('feedback_list')?.properties.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 200 });
    expect(byName.get('feedback_get')?.properties).toHaveProperty('includeScreenshot');
    expect(byName.get('feedback_get')?.properties).toHaveProperty('includeEvidences');
    expect(byName.get('feedback_get')?.properties).toHaveProperty('maxAssets');
    expect(byName.get('feedback_update')?.required).toEqual(['id']);
    expect(byName.get('feedback_update')?.properties.status?.enum).toEqual([...FEEDBACK_STATUSES]);
    expect(byName.get('feedback_update')?.properties).toHaveProperty('progressNote');
    expect(byName.get('feedback_update')?.properties).toHaveProperty('resolutionNote');
    expect(byName.get('feedback_update')?.properties).toHaveProperty('resolvedCommit');
    expect(byName.get('feedback_update')?.properties).toHaveProperty('releaseNoteId');
    expect(byName.get('feedback_reply')?.properties.status?.enum).toEqual([...FEEDBACK_STATUSES]);
    expect(byName.get('feedback_reply')?.properties.quickReplies).toMatchObject({ type: 'array', maxItems: 4 });

    const parseOk = (idx: number): Record<string, unknown> => {
      const res = responses[idx]?.result as { content: Array<{ text: string }>; isError: boolean };
      expect(res.isError).toBe(false);
      return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
    };

    // 2) includeScreenshot: false, includeEvidences: false
    const getNoMedia = parseOk(1);
    expect(getNoMedia.screenshotLocalPath).toBeNull();
    expect(getNoMedia.assetLocalPaths).toEqual({});
    expect(getNoMedia.downloadErrors).toBeUndefined();

    // 3) maxAssets: 1
    const getCapped = parseOk(2) as { assetLocalPaths: Record<string, string>; skippedAssetIds: string[] };
    expect(Object.keys(getCapped.assetLocalPaths)).toEqual([a1.id]);
    expect(getCapped.skippedAssetIds).toEqual([a2.id]);

    // 4) progressNote-only update without status
    const updProgress = parseOk(3) as { feedback: { status: string; progressNote: string } };
    expect(updProgress.feedback.status).toBe('open');
    expect(updProgress.feedback.progressNote).toBe('已排期处理');

    // 5) empty patch rejected
    const emptyPatchRes = responses[4]?.result as { content: Array<{ text: string }>; isError: boolean };
    expect(emptyPatchRes.isError).toBe(true);
    expect(emptyPatchRes.content[0]?.text).toContain('progressNote');

    // 6) full v0.3 reply
    const replyData = parseOk(5) as {
      feedback: {
        status: string;
        progressNote: string;
        resolvedCommit: string;
        releaseNoteId: string;
        messages: Array<{ quickReplies: string[] }>;
      };
    };
    expect(replyData.feedback.status).toBe('needs_info');
    expect(replyData.feedback.progressNote).toBe('等待确认快捷键偏好');
    expect(replyData.feedback.resolvedCommit).toBe('abc1234');
    expect(replyData.feedback.releaseNoteId).toBe('2026-12-07-search');
    expect(replyData.feedback.messages[1]?.quickReplies).toEqual(['Cmd+K', '/', 'Cmd+P', '都可以']);

    // 7) feedback_list status=needs_info
    const listed = parseOk(6) as { count: number; items: Array<{ id: string; status: string; progressNote: string }> };
    expect(listed.count).toBe(1);
    expect(listed.items[0]?.id).toBe(fb.id);
    expect(listed.items[0]?.status).toBe('needs_info');
    expect(listed.items[0]?.progressNote).toBe('等待确认快捷键偏好');

    // 8) > 4 quickReplies rejected
    const tooManyQr = responses[7]?.result as { content: Array<{ text: string }>; isError: boolean };
    expect(tooManyQr.isError).toBe(true);
    expect(tooManyQr.content[0]?.text).toContain('at most 4');

    // 9) invalid role rejected
    const badRole = responses[8]?.result as { content: Array<{ text: string }>; isError: boolean };
    expect(badRole.isError).toBe(true);
    expect(badRole.content[0]?.text).toContain("role must be 'agent' or 'system'");
  });

  test('CLI shipbox feedback update, reply, and get support all v0.3 flags and validations', async () => {
    const homeDir = harness.makeTempDir('cli-v03-home');
    const repoDir = harness.makeTempDir('cli-v03-repo');
    const srv = harness.startInboxServer();

    srv.instance.store.upsertApp({
      appId: 'cli-v03-app',
      name: 'CLI v0.3 App',
      allowedOrigins: ['*'],
    });
    const fb = srv.instance.store.createFeedback({
      submission: {
        appId: 'cli-v03-app',
        message: 'Dark mode contrast is low',
        route: '/settings',
        viewport: { width: 1280, height: 800, dpr: 1 },
      },
      screenshot: { ext: 'png', mime: 'image/png', bytes: REAL_PNG_BYTES },
    });

    writeFileSync(path.join(repoDir, '.shipbox.json'), JSON.stringify({ appId: 'cli-v03-app', inboxUrl: srv.baseUrl }), 'utf8');
    saveGlobalConfig(
      { ...createDefaultGlobalConfig(), inbox: { url: srv.baseUrl, adminToken: ADMIN_TOKEN } },
      path.join(homeDir, '.config', 'shipbox', 'config.json'),
    );

    // Update progressNote alone (no --status required)
    const upd1 = await runBin(
      SHIPBOX_BIN,
      ['feedback', 'update', fb.id, '--progress-note', '正在调整暗黑主题对比度', '--cwd', repoDir, '--json'],
      { homeDir },
    );
    expect(upd1.exitCode).toBe(0);
    expect(JSON.parse(upd1.stdout).feedback).toMatchObject({
      status: 'open',
      progressNote: '正在调整暗黑主题对比度',
    });

    // Update all v0.3 PATCH fields via explicit flags
    const upd2 = await runBin(
      SHIPBOX_BIN,
      [
        'feedback', 'update', fb.id,
        '--status', 'in_progress',
        '--progress-note', '已定位样式变量',
        '--resolution-note', 'Adjusting contrast tokens',
        '--commit', 'deadbeef',
        '--release-note', '2026-12-07-dark-contrast',
        '--cwd', repoDir,
        '--json',
      ],
      { homeDir },
    );
    expect(upd2.exitCode).toBe(0);
    expect(JSON.parse(upd2.stdout).feedback).toMatchObject({
      status: 'in_progress',
      progressNote: '已定位样式变量',
      resolutionNote: 'Adjusting contrast tokens',
      resolvedCommit: 'deadbeef',
      releaseNoteId: '2026-12-07-dark-contrast',
    });

    // Reply with --progress-note and 4 quick replies
    const repOk = await runBin(
      SHIPBOX_BIN,
      [
        'feedback', 'reply', fb.id,
        '--body', '请确认是否只在侧边栏出现？',
        '--status', 'needs_info',
        '--progress-note', '待确认页面范围',
        '--quick-reply', '仅侧边栏',
        '--quick-reply', '全站都有',
        '--quick-reply', '仅表格',
        '--quick-reply', '不确定',
        '--cwd', repoDir,
        '--json',
      ],
      { homeDir },
    );
    expect(repOk.exitCode).toBe(0);
    expect(JSON.parse(repOk.stdout).feedback).toMatchObject({
      status: 'needs_info',
      progressNote: '待确认页面范围',
    });

    // Reply rejects > 4 --quick-reply options
    const repTooMany = await runBin(
      SHIPBOX_BIN,
      [
        'feedback', 'reply', fb.id,
        '--body', 'Too many',
        '--quick-reply', '1',
        '--quick-reply', '2',
        '--quick-reply', '3',
        '--quick-reply', '4',
        '--quick-reply', '5',
        '--cwd', repoDir,
      ],
      { homeDir },
    );
    expect(repTooMany.exitCode).toBe(1);
    expect(repTooMany.stderr).toContain('At most 4 --quick-reply');

    // Reply rejects invalid --role
    const repBadRole = await runBin(
      SHIPBOX_BIN,
      ['feedback', 'reply', fb.id, '--body', 'Bad role', '--role', 'reporter', '--cwd', repoDir],
      { homeDir },
    );
    expect(repBadRole.exitCode).toBe(1);
    expect(repBadRole.stderr).toContain("--role must be 'agent' or 'system'");

    // Get with --no-screenshot --no-evidences skips media downloads
    const getSkipped = await runBin(
      SHIPBOX_BIN,
      ['feedback', 'get', fb.id, '--no-screenshot', '--no-evidences', '--cwd', repoDir, '--json'],
      { homeDir },
    );
    expect(getSkipped.exitCode).toBe(0);
    const getSkippedJson = JSON.parse(getSkipped.stdout) as { screenshotLocalPath: string | null; assetLocalPaths: Record<string, string> };
    expect(getSkippedJson.screenshotLocalPath).toBeNull();
    expect(getSkippedJson.assetLocalPaths).toEqual({});
  });
});
