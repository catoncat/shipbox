import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, saveGlobalConfig, upsertReleaseNote } from '@shipbox/core';
import { createInboxApp } from '@shipbox/server';
import { createInboxClient, InboxClientError } from '../src/inbox-client';
import { resolveScriptEndpoint } from '../../widget/src/auto-script';
import {
  ADMIN_TOKEN,
  buildIsolatedEnv,
  createTestHarness,
  DEV_COST_BIN,
  frameContentLength,
  INSTALL_SCRIPT,
  parseContentLengthStream,
  REAL_PNG_BYTES,
  runBin,
  runGit,
  seedMultiAgentHome,
  SHIPBOX_BIN,
} from './helpers';

const harness = createTestHarness();

afterEach(() => {
  harness.cleanupAll();
});

describe('Shipbox CLI, MCP stdio server, hook-hint, release gate, and dev-cost', () => {
  test('shipbox mcp roundtrips JSON-RPC over stdio (jsonl & Content-Length), downloads screenshot bytes, updates status, and computes costs', async () => {
    const homeDir = harness.makeTempDir('home');
    const repoDir = harness.makeTempDir('demo-app');
    const srv = harness.startInboxServer();

    const app = srv.instance.store.upsertApp({
      appId: 'demo-app',
      name: 'Demo App',
      allowedOrigins: ['https://demo.example.com'],
    });
    const created = srv.instance.store.createFeedback({
      submission: {
        appId: app.appId,
        message: 'Save button overlaps footer on 1280px screen',
        route: '/orders',
        pageTitle: 'Orders',
        viewport: { width: 1280, height: 720, dpr: 2 },
        annotation: { kind: 'pin', x: 0.4, y: 0.6 },
        anchors: [{ tag: 'button', text: 'Save', selector: '#save-btn' }],
        context: { user: 'alice', role: 'manager' },
        diagnostics: { consoleErrors: [], failedRequests: [] },
      },
      screenshot: { ext: 'png', mime: 'image/png', bytes: REAL_PNG_BYTES },
    });

    writeFileSync(
      path.join(repoDir, '.shipbox.json'),
      JSON.stringify({ appId: 'demo-app', inboxUrl: srv.baseUrl }, null, 2),
      'utf8',
    );
    saveGlobalConfig(
      { ...createDefaultGlobalConfig(), usdToCny: 10, inbox: { url: srv.baseUrl, adminToken: ADMIN_TOKEN } },
      path.join(homeDir, '.config', 'shipbox', 'config.json'),
    );
    seedMultiAgentHome(homeDir, repoDir);

    const env = buildIsolatedEnv(homeDir);
    const jsonlRequests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'feedback_list', arguments: { cwd: repoDir } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'feedback_get', arguments: { id: created.id, cwd: repoDir } } },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'feedback_update',
          arguments: {
            id: created.id,
            status: 'resolved',
            resolutionNote: 'Aligned button spacing',
            resolvedCommit: 'abc1234',
            releaseNoteId: '2026-12-06-fix-save-btn',
            cwd: repoDir,
          },
        },
      },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'dev_cost_summary', arguments: { cwd: repoDir } } },
    ];

    const proc = Bun.spawn([process.execPath, 'run', SHIPBOX_BIN, 'mcp'], {
      cwd: repoDir,
      env,
      stdin: new Response(`${jsonlRequests.map(r => JSON.stringify(r)).join('\n')}\n`),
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

    const responses = stdout.trim().split('\n').map(line => JSON.parse(line) as {
      id: number;
      result?: Record<string, unknown>;
    });
    expect(responses.map(r => r.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(responses[0]?.result).toMatchObject({ protocolVersion: '2025-03-26', serverInfo: { name: 'shipbox' } });
    expect(responses[1]?.result).toEqual({});

    const tools = (responses[2]?.result?.tools as Array<{ name: string }>) ?? [];
    expect(tools.map(t => t.name)).toEqual([
      'feedback_list',
      'feedback_get',
      'feedback_update',
      'feedback_reply',
      'requirements_digest',
      'errors_list',
      'error_get',
      'dev_cost_summary',
    ]);

    const parseToolText = (idx: number) => {
      const res = responses[idx]?.result as { content: Array<{ text: string }>; isError: boolean };
      expect(res.isError).toBe(false);
      return JSON.parse(res.content[0]!.text) as Record<string, unknown>;
    };

    const listData = parseToolText(3) as { appId: string; count: number; items: Array<Record<string, unknown>> };
    expect(listData.appId).toBe('demo-app');
    expect(listData.count).toBe(1);
    expect(listData.items[0]?.id).toBe(created.id);
    expect('screenshotDataUrl' in listData.items[0]!).toBe(false);
    expect('anchors' in listData.items[0]!).toBe(false);

    const getData = parseToolText(4) as { id: string; screenshotLocalPath: string };
    expect(getData.id).toBe(created.id);
    expect(getData.screenshotLocalPath).toBe(path.join(homeDir, '.cache', 'shipbox', 'shots', `${created.id}.png`));
    expect(existsSync(getData.screenshotLocalPath)).toBe(true);
    expect(new Uint8Array(readFileSync(getData.screenshotLocalPath))).toEqual(REAL_PNG_BYTES);

    const updateData = parseToolText(5) as { feedback: { status: string; resolvedCommit: string; releaseNoteId: string } };
    expect(updateData.feedback.status).toBe('resolved');
    expect(updateData.feedback.resolvedCommit).toBe('abc1234');
    expect(updateData.feedback.releaseNoteId).toBe('2026-12-06-fix-save-btn');
    expect(srv.instance.store.getFeedback(created.id)?.status).toBe('resolved');

    const costData = parseToolText(6) as {
      total: { turns: number; usd: number };
      byAgent: Record<string, { turns: number }>;
      releaseNoteCost: { costCny: number };
    };
    expect(costData.total.turns).toBe(4);
    expect(costData.byAgent.agy?.turns).toBe(2);
    expect(costData.byAgent.claude?.turns).toBe(1);
    expect(costData.byAgent.codex?.turns).toBe(1);
    expect(costData.total.usd).toBeCloseTo(18.75, 4);
    expect(costData.releaseNoteCost.costCny).toBe(187.5);

    const clInput =
      frameContentLength({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2024-11-05' } })
      + frameContentLength({ jsonrpc: '2.0', id: 11, method: 'ping' });

    const clProc = Bun.spawn([process.execPath, 'run', SHIPBOX_BIN, 'mcp'], {
      cwd: repoDir,
      env,
      stdin: new Response(clInput),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const clRaw = Buffer.from(await new Response(clProc.stdout).arrayBuffer());
    expect(await clProc.exited).toBe(0);
    expect(clRaw.toString('ascii').startsWith('Content-Length: ')).toBe(true);
    const clMessages = parseContentLengthStream(clRaw) as Array<{ id: number; result?: unknown }>;
    expect(clMessages.map(m => m.id)).toEqual([10, 11]);
    expect(clMessages[1]?.result).toEqual({});
  });

  test('shipbox hook-hint and feedback CLI manage apps, count open items, and stay silent when unbound, resolved, or offline', async () => {
    const homeDir = harness.makeTempDir('hint-home');
    const unregisteredDir = harness.makeTempDir('unregistered');
    const repoDir = harness.makeTempDir('bound-repo');
    const srv = harness.startInboxServer();

    writeFileSync(path.join(repoDir, '.shipbox.json'), JSON.stringify({ appId: 'shop-portal', inboxUrl: srv.baseUrl }), 'utf8');
    saveGlobalConfig(
      { ...createDefaultGlobalConfig(), inbox: { url: srv.baseUrl, adminToken: ADMIN_TOKEN } },
      path.join(homeDir, '.config', 'shipbox', 'config.json'),
    );

    const regRes = await runBin(
      SHIPBOX_BIN,
      ['feedback', 'register-app', 'shop-portal', '--name', 'Shop Portal', '--origin', 'https://shop.example.com', '--cwd', repoDir, '--json'],
      { homeDir },
    );
    expect(regRes.exitCode).toBe(0);
    const regJson = JSON.parse(regRes.stdout) as { app: { appId: string; ingestKey: string } };
    expect(regJson.app.appId).toBe('shop-portal');
    expect(regJson.app.ingestKey.startsWith('sbk_')).toBe(true);

    const fb = srv.instance.store.createFeedback({
      submission: {
        appId: 'shop-portal',
        message: 'Filter dropdown clips on mobile',
        route: '/products',
        viewport: { width: 390, height: 844, dpr: 3 },
      },
      screenshot: { ext: 'png', mime: 'image/png', bytes: REAL_PNG_BYTES },
    });

    const unregistered = await runBin(SHIPBOX_BIN, ['hook-hint', '--cwd', unregisteredDir], { homeDir });
    expect(unregistered.exitCode).toBe(0);
    expect(unregistered.stdout).toBe('');
    expect(unregistered.stderr).toBe('');

    const openHint = await runBin(SHIPBOX_BIN, ['hook-hint', '--cwd', repoDir], { homeDir });
    expect(openHint.exitCode).toBe(0);
    expect(openHint.stdout).toBe(
      '[shipbox] shop-portal 有 1 条待处理用户反馈（可随时让 Agent 调用 feedback_list 查看）\n',
    );

    const countRes = await runBin(SHIPBOX_BIN, ['feedback', 'count', '--status', 'open', '--cwd', repoDir, '--json'], { homeDir });
    expect(countRes.exitCode).toBe(0);
    expect(JSON.parse(countRes.stdout)).toEqual({ appId: 'shop-portal', status: 'open', count: 1 });

    const getRes = await runBin(SHIPBOX_BIN, ['feedback', 'get', fb.id, '--cwd', repoDir, '--json'], { homeDir });
    expect(getRes.exitCode).toBe(0);
    const getJson = JSON.parse(getRes.stdout) as { id: string; screenshotLocalPath: string };
    expect(getJson.id).toBe(fb.id);
    expect(new Uint8Array(readFileSync(getJson.screenshotLocalPath))).toEqual(REAL_PNG_BYTES);

    const upd = await runBin(
      SHIPBOX_BIN,
      ['feedback', 'update', fb.id, '--status', 'resolved', '--note', 'Fixed dropdown', '--cwd', repoDir],
      { homeDir },
    );
    expect(upd.exitCode).toBe(0);

    const resolvedHint = await runBin(SHIPBOX_BIN, ['hook-hint', '--cwd', repoDir], { homeDir });
    expect(resolvedHint.exitCode).toBe(0);
    expect(resolvedHint.stdout).toBe('');

    srv.instance.store.createFeedback({
      submission: {
        appId: 'shop-portal',
        message: 'New issue before server stops',
        route: '/checkout',
        viewport: { width: 1280, height: 800, dpr: 1 },
      },
    });
    srv.stop();

    const offlineHint = await runBin(SHIPBOX_BIN, ['hook-hint', '--cwd', repoDir, '--timeout-ms', '200'], { homeDir });
    expect(offlineHint.exitCode).toBe(0);
    expect(offlineHint.stdout).toBe('');
  });

  test('shipbox release check fails on watched changes without note, passes with --no-note and after shipbox release write', async () => {
    const homeDir = harness.makeTempDir('rel-home');
    const repoDir = harness.makeTempDir('rel-repo');
    runGit(repoDir, ['init']);
    writeFileSync(
      path.join(repoDir, '.shipbox.json'),
      JSON.stringify({ appId: 'rel-app', releaseNotes: { dir: 'release-notes', watchPaths: ['web/src'] } }, null, 2),
      'utf8',
    );
    mkdirSync(path.join(repoDir, 'web', 'src'), { recursive: true });
    writeFileSync(path.join(repoDir, 'web', 'src', 'App.tsx'), 'export const version = 1;\n', 'utf8');
    await upsertReleaseNote(path.join(repoDir, 'release-notes'), {
      date: '2026-12-05',
      slug: 'initial',
      title: 'Initial release',
      items: ['Launched app'],
      watermarkIso: '2026-12-06T02:00:00Z',
    });
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init']);

    saveGlobalConfig(
      { ...createDefaultGlobalConfig(), usdToCny: 10 },
      path.join(homeDir, '.config', 'shipbox', 'config.json'),
    );
    seedMultiAgentHome(homeDir, repoDir);

    writeFileSync(path.join(repoDir, 'web', 'src', 'App.tsx'), 'export const version = 2;\n', 'utf8');
    runGit(repoDir, ['add', 'web/src/App.tsx']);
    runGit(repoDir, ['commit', '-m', 'update app UI']);
    const headSha = runGit(repoDir, ['rev-parse', 'HEAD']);

    const failCheck = await runBin(SHIPBOX_BIN, ['release', 'check', '--cwd', repoDir], { homeDir });
    expect(failCheck.exitCode).toBe(1);
    expect(failCheck.stderr).toContain('web/src/App.tsx');

    const skipCheck = await runBin(SHIPBOX_BIN, ['release', 'check', '--cwd', repoDir, '--no-note'], { homeDir });
    expect(skipCheck.exitCode).toBe(0);
    expect(skipCheck.stdout).toContain('--no-note');

    const noScope = await runBin(
      SHIPBOX_BIN,
      ['release', 'write', '--cwd', repoDir, '--title', 'UI Polish', '--slug', 'ui-polish', '--date', '2026-12-06', '--item', 'Improved header spacing'],
      { homeDir },
    );
    expect(noScope.exitCode).toBe(1);
    expect(noScope.stderr).toContain('ANTIGRAVITY_CONVERSATION_ID');

    const sinceLastNoScope = await runBin(
      SHIPBOX_BIN,
      ['release', 'write', '--cwd', repoDir, '--since-last', '--title', 'UI Polish', '--slug', 'ui-polish', '--date', '2026-12-06', '--item', 'Improved header spacing'],
      { homeDir },
    );
    expect(sinceLastNoScope.exitCode).toBe(1);
    expect(sinceLastNoScope.stderr).toContain('--since-last no longer implies --all-sessions');

    const writeRes = await runBin(
      SHIPBOX_BIN,
      [
        'release',
        'write',
        '--cwd',
        repoDir,
        '--all-sessions',
        '--title',
        'UI Polish',
        '--slug',
        'ui-polish',
        '--date',
        '2026-12-06',
        '--item',
        'Improved header spacing',
        '--json',
      ],
      { homeDir },
    );
    expect(writeRes.exitCode).toBe(0);
    const written = JSON.parse(writeRes.stdout) as {
      mode: string;
      entry: { id: string; commit: string; watermarkIso: string; costCny: number; costDetail: { turns: number } };
    };
    expect(written.mode).toBe('created');
    expect(written.entry.id).toBe('2026-12-06-ui-polish');
    expect(written.entry.commit).toBe(headSha);
    expect(written.entry.watermarkIso).toBeTruthy();
    expect(written.entry.costDetail.turns).toBe(3);
    expect(written.entry.costCny).toBe(147.5);

    const passCheck = await runBin(SHIPBOX_BIN, ['release', 'check', '--cwd', repoDir], { homeDir });
    expect(passCheck.exitCode).toBe(0);

    const listRes = await runBin(SHIPBOX_BIN, ['release', 'list', '--cwd', repoDir, '--json'], { homeDir });
    expect(listRes.exitCode).toBe(0);
    const listed = JSON.parse(listRes.stdout) as { count: number; totalCostCny: number };
    expect(listed.count).toBe(2);
    expect(listed.totalCostCny).toBe(147.5);
  });

  test('dev-cost pricing, conv, current, project --since-last, shipbox init, and install-local shims work end-to-end', async () => {
    const homeDir = harness.makeTempDir('cost-home');
    const repoDir = harness.makeTempDir('cost-repo');
    const binDir = harness.makeTempDir('local-bin');
    runGit(repoDir, ['init']);
    seedMultiAgentHome(homeDir, repoDir);

    const initRes = await runBin(
      SHIPBOX_BIN,
      ['init', '--app', 'billing-web', '--inbox', 'https://inbox.example.test', '--cwd', repoDir, '--json'],
      { homeDir },
    );
    expect(initRes.exitCode).toBe(0);
    const repoCfg = JSON.parse(readFileSync(path.join(repoDir, '.shipbox.json'), 'utf8')) as Record<string, unknown>;
    expect(repoCfg.appId).toBe('billing-web');
    expect('adminToken' in repoCfg).toBe(false);
    expect('ingestKey' in repoCfg).toBe(false);

    const pathRes = await runBin(DEV_COST_BIN, ['pricing', '--path'], { homeDir });
    expect(pathRes.exitCode).toBe(0);
    expect(pathRes.stdout.trim()).toBe(path.join(homeDir, '.config', 'shipbox', 'config.json'));

    const setRateRes = await runBin(DEV_COST_BIN, ['pricing', '--set-rate', '10'], { homeDir });
    expect(setRateRes.exitCode).toBe(0);

    const convRes = await runBin(DEV_COST_BIN, ['conv', 'root-1', '--json'], { homeDir });
    expect(convRes.exitCode).toBe(0);
    const convJson = JSON.parse(convRes.stdout) as {
      total: { turns: number; cny: number };
      release_note_cost: { costCny: number };
      releaseNoteCost: { costCny: number };
    };
    expect(convJson.total.turns).toBe(2);
    expect(convJson.total.cny).toBe(65);
    expect(convJson.release_note_cost).toEqual(convJson.releaseNoteCost);
    expect(convJson.release_note_cost.costCny).toBe(65);

    const currentRes = await runBin(DEV_COST_BIN, ['current', '--cwd', repoDir, '--json'], { homeDir });
    expect(currentRes.exitCode).toBe(0);
    const currentJson = JSON.parse(currentRes.stdout) as { selectedAgent: string; seedIds: string[]; total: { cny: number } };
    expect(currentJson.selectedAgent).toBe('codex');
    expect(currentJson.seedIds).toEqual(['codex-1']);
    expect(currentJson.total.cny).toBe(35);

    await upsertReleaseNote(path.join(repoDir, 'release-notes'), {
      date: '2026-12-06',
      slug: 'midday',
      title: 'Midday',
      items: ['Checkpoint'],
      watermarkIso: '2026-12-06T03:30:00Z',
    });
    const projDelta = await runBin(DEV_COST_BIN, ['project', '--cwd', repoDir, '--since-last', '--json'], { homeDir });
    expect(projDelta.exitCode).toBe(0);
    const projJson = JSON.parse(projDelta.stdout) as { project: string; total: { turns: number; cny: number } };
    expect(projJson.project).toBe('billing-web');
    expect(projJson.total.turns).toBe(2);
    expect(projJson.total.cny).toBe(60);

    const installRes = await runBin(INSTALL_SCRIPT, ['--bin-dir', binDir], { homeDir });
    expect(installRes.exitCode).toBe(0);
    for (const shim of ['shipbox', 'dev-cost']) {
      const p = path.join(binDir, shim);
      expect(existsSync(p)).toBe(true);
      expect((statSync(p).mode & 0o111) !== 0).toBe(true);
    }

    const shimProc = Bun.spawn([path.join(binDir, 'dev-cost'), 'pricing', '--path'], {
      env: buildIsolatedEnv(homeDir),
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const shimOut = (await new Response(shimProc.stdout).text()).trim();
    expect(await shimProc.exited).toBe(0);
    expect(shimOut).toBe(path.join(homeDir, '.config', 'shipbox', 'config.json'));
  });

  test('MCP stdio LF-delimited Content-Length header ignores CRLF blank lines inside body', async () => {
    const homeDir = harness.makeTempDir('mcp-lf-home');
    const rawBody = `{"jsonrpc":"2.0","id":77,"method":"ping",\r\n\r\n"params":{}}`;
    const frame = `Content-Length: ${Buffer.byteLength(rawBody, 'utf8')}\n\n${rawBody}`;
    const proc = Bun.spawn(['bun', SHIPBOX_BIN, 'mcp'], {
      env: buildIsolatedEnv(homeDir),
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    proc.stdin.write(frame);
    proc.stdin.end();
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(out).toContain('"id":77');
  });

  test('downloadScreenshot rejects misrouted HTML and forged image magic bytes without writing cache', async () => {
    const cacheDir = harness.makeTempDir('shot-cache');
    const htmlClient = createInboxClient({
      baseUrl: 'https://203.0.113.10/shipbox',
      adminToken: ADMIN_TOKEN,
      fetchImpl: (async () => new Response('<html><body>not found</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })) as unknown as typeof fetch,
    });
    await expect(htmlClient.downloadScreenshot('fb_html_01', 'png', cacheDir)).rejects.toThrow(InboxClientError);
    expect(existsSync(path.join(cacheDir, 'fb_html_01.png'))).toBe(false);

    const forgedClient = createInboxClient({
      baseUrl: 'https://203.0.113.10/shipbox',
      adminToken: ADMIN_TOKEN,
      fetchImpl: (async () => new Response(new Uint8Array(32).fill(0x41), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })) as unknown as typeof fetch,
    });
    await expect(forgedClient.downloadScreenshot('fb_forged_01', 'png', cacheDir)).rejects.toThrow(InboxClientError);
    expect(existsSync(path.join(cacheDir, 'fb_forged_01.png'))).toBe(false);

    const validClient = createInboxClient({
      baseUrl: 'https://203.0.113.10/shipbox',
      adminToken: ADMIN_TOKEN,
      fetchImpl: (async (url: RequestInfo | URL) => {
        expect(String(url)).toBe('https://203.0.113.10/shipbox/v1/admin/feedback/fb_ok_01/screenshot');
        return new Response(REAL_PNG_BYTES, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }) as unknown as typeof fetch,
    });
    const saved = await validClient.downloadScreenshot('fb_ok_01', 'png', cacheDir);
    expect(saved).toBe(path.join(cacheDir, 'fb_ok_01.png'));
    expect(Buffer.compare(readFileSync(saved), Buffer.from(REAL_PNG_BYTES))).toBe(0);
  });

  test('resolveScriptEndpoint preserves reverse-proxy subpath and honors explicit data-endpoint', () => {
    expect(
      resolveScriptEndpoint({ src: 'https://203.0.113.10/shipbox/widget.js', dataset: {} as DOMStringMap }, 'https://203.0.113.10/'),
    ).toBe('https://203.0.113.10/shipbox');
    expect(
      resolveScriptEndpoint({ src: 'https://feedback.example.com/widget.js?v=1', dataset: {} as DOMStringMap }, 'https://app.example.com/'),
    ).toBe('https://feedback.example.com');
    expect(
      resolveScriptEndpoint({ src: 'https://cdn.example.com/widget.js', dataset: { endpoint: 'https://203.0.113.10/shipbox/' } as unknown as DOMStringMap }),
    ).toBe('https://203.0.113.10/shipbox');
  });

  test('MCP feedback_reply posts agent clarification and feedback_get downloads evidence assets', async () => {
    const homeDir = harness.makeTempDir('mcp-reply-home');
    const dataDir = harness.makeTempDir('mcp-reply-data');
    const repoDir = harness.makeTempDir('mcp-reply-repo');
    writeFileSync(path.join(repoDir, '.shipbox.json'), JSON.stringify({ appId: 'reply-app' }));

    const srv = createInboxApp({
      dataDir,
      adminToken: ADMIN_TOKEN,
      initialApps: [{ appId: 'reply-app', name: 'Reply App', allowedOrigins: ['*'] }],
    });
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: srv.app.fetch });
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const shotAsset = srv.store.createAsset({
        appId: 'reply-app',
        reporterKey: 'tok:test',
        kind: 'screenshot',
        ext: 'png',
        originalName: 'bug.png',
        bytes: new Uint8Array(REAL_PNG_BYTES),
      });
      const created = srv.store.createFeedback({
        submission: {
          appId: 'reply-app',
          message: 'Need export button',
          route: '/finance',
          viewport: { width: 1280, height: 800, dpr: 1 },
          items: [{ kind: 'frame', route: '/finance', anchorLabel: 'Table', note: 'Export here', assetId: shotAsset.id }],
        },
        reporterKey: 'tok:test',
      });

      const cfg = {
        ...createDefaultGlobalConfig(),
        inbox: { url: baseUrl, adminToken: ADMIN_TOKEN },
      };
      saveGlobalConfig(cfg, path.join(homeDir, '.config', 'shipbox', 'config.json'));

      const cliReply = await runBin(
        SHIPBOX_BIN,
        [
          'feedback', 'reply', created.id,
          '--body', '导 Excel 主要是发微信群汇报吗？',
          '--status', 'needs_info',
          '--quick-reply', '对，一键复制群汇报',
          '--quick-reply', '还是要原始 Excel',
          '--cwd', repoDir,
          '--json',
        ],
        { homeDir },
      );
      expect(cliReply.exitCode).toBe(0);
      const cliReplyJson = JSON.parse(cliReply.stdout) as { feedback: { status: string; messages: Array<{ quickReplies: string[] }> } };
      expect(cliReplyJson.feedback.status).toBe('needs_info');
      expect(cliReplyJson.feedback.messages).toHaveLength(2);
      expect(cliReplyJson.feedback.messages[1]?.quickReplies).toEqual(['对，一键复制群汇报', '还是要原始 Excel']);

      const cliGet = await runBin(SHIPBOX_BIN, ['feedback', 'get', created.id, '--cwd', repoDir, '--json'], { homeDir });
      expect(cliGet.exitCode).toBe(0);
      const getJson = JSON.parse(cliGet.stdout) as { assetLocalPaths: Record<string, string> };
      expect(existsSync(getJson.assetLocalPaths[shotAsset.id]!)).toBe(true);
    } finally {
      server.stop(true);
      srv.close();
    }
  });

  test('shipbox release write deduplicates via AGY_CONVERSATION_ID & claim ledger, audit catches overlaps, and check reports uncoveredCommits & --reason', async () => {
    const homeDir = harness.makeTempDir('dedup-cli-home');
    const repoDir = harness.makeTempDir('dedup-cli-repo');
    runGit(repoDir, ['init']);
    writeFileSync(
      path.join(repoDir, '.shipbox.json'),
      JSON.stringify({ appId: 'dedup-app', releaseNotes: { dir: 'release-notes', watchPaths: ['web/src'] } }, null, 2),
      'utf8',
    );
    mkdirSync(path.join(repoDir, 'web', 'src'), { recursive: true });
    writeFileSync(path.join(repoDir, 'web', 'src', 'App.tsx'), 'export const v = 1;\n', 'utf8');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init repo']);

    saveGlobalConfig(
      { ...createDefaultGlobalConfig(), usdToCny: 10 },
      path.join(homeDir, '.config', 'shipbox', 'config.json'),
    );
    seedMultiAgentHome(homeDir, repoDir);

    // Make an uncovered watched commit and verify check prints uncoveredCommits and supports --no-note --reason
    writeFileSync(path.join(repoDir, 'web', 'src', 'App.tsx'), 'export const v = 2;\n', 'utf8');
    runGit(repoDir, ['add', 'web/src/App.tsx']);
    runGit(repoDir, ['commit', '-m', 'feat: improve checkout layout']);

    const checkFail = await runBin(SHIPBOX_BIN, ['release', 'check', '--cwd', repoDir], { homeDir });
    expect(checkFail.exitCode).toBe(1);
    expect(checkFail.stderr).toContain('Uncovered commits:');
    expect(checkFail.stderr).toContain('feat: improve checkout layout');

    const skipReason = await runBin(
      SHIPBOX_BIN,
      ['release', 'check', '--cwd', repoDir, '--no-note', '--reason', 'internal test only', '--json'],
      { homeDir },
    );
    expect(skipReason.exitCode).toBe(0);
    expect(JSON.parse(skipReason.stdout)).toMatchObject({
      ok: true,
      skipped: true,
      skipReason: 'internal test only',
    });

    // Also verify ANTIGRAVITY_CONVERSATION_ID (real AGY CLI env var) auto-scopes cleanly, even with legacy --since-last
    const agyEnvRes = await runBin(
      SHIPBOX_BIN,
      ['release', 'write', '--cwd', repoDir, '--since-last', '--title', 'Part A', '--slug', 'part-a-dry', '--date', '2026-12-06', '--item', 'AGY dry', '--dry-run', '--json'],
      { homeDir, extraEnv: { ANTIGRAVITY_CONVERSATION_ID: 'root-1' } },
    );
    expect(agyEnvRes.exitCode).toBe(0);
    const agyDryDraft = JSON.parse(agyEnvRes.stdout).draft as { costCny: number; costDetail: { claimedSessions: Array<{ sessionId: string }> } };
    expect(agyDryDraft.costCny).toBe(65);
    expect(agyDryDraft.costDetail.claimedSessions.map(s => s.sessionId)).toEqual(['child-1', 'root-1']);

    // Write Note 1 scoped to AGY_CONVERSATION_ID=root-1 (root-1 + child-1 = ¥65 under >200K tier)
    const writeA = await runBin(
      SHIPBOX_BIN,
      ['release', 'write', '--cwd', repoDir, '--title', 'Part A', '--slug', 'part-a', '--date', '2026-12-06', '--item', 'AGY work', '--json'],
      { homeDir, extraEnv: { AGY_CONVERSATION_ID: 'root-1' } },
    );
    expect(writeA.exitCode).toBe(0);
    const noteA = JSON.parse(writeA.stdout) as {
      entry: { costCny: number; costDetail: { claimedSessions: Array<{ sessionId: string }> } };
    };
    expect(noteA.entry.costCny).toBe(65);
    expect(noteA.entry.costDetail.claimedSessions.map(s => s.sessionId)).toEqual(['child-1', 'root-1']);

    // Write Note 2 with --all-sessions -> bills ONLY unclaimed claude-1 (¥87.5) + codex-1 (¥35) = ¥122.5
    const writeB = await runBin(
      SHIPBOX_BIN,
      ['release', 'write', '--cwd', repoDir, '--all-sessions', '--title', 'Part B', '--slug', 'part-b', '--date', '2026-12-06', '--item', 'Claude & Codex work', '--json'],
      { homeDir, extraEnv: { AGY_CONVERSATION_ID: 'root-1' } },
    );
    expect(writeB.exitCode).toBe(0);
    const noteB = JSON.parse(writeB.stdout) as {
      entry: { costCny: number; costDetail: { claimedSessions: Array<{ sessionId: string }> } };
    };
    expect(noteB.entry.costCny).toBe(122.5);
    expect(noteB.entry.costDetail.claimedSessions.map(s => s.sessionId)).toEqual(['claude-1', 'codex-1']);

    // Audit should PASS with 0 overlaps and ¥187.5 total
    const auditOk = await runBin(SHIPBOX_BIN, ['release', 'audit', '--cwd', repoDir, '--json'], { homeDir });
    expect(auditOk.exitCode).toBe(0);
    expect(JSON.parse(auditOk.stdout)).toMatchObject({ ok: true, count: 2, totalCostCny: 187.5, overlaps: [] });

    // Introduce an overlapping note and confirm both audit and release check --strict-cost fail
    await upsertReleaseNote(path.join(repoDir, 'release-notes'), {
      date: '2026-12-06',
      slug: 'dup-claim',
      title: 'Duplicate',
      items: ['Dup'],
      costCny: 40,
      costDetail: {
        claimedSessions: [
          { sessionId: 'root-1', sinceIso: '2026-12-06T01:00:00Z', untilIso: '2026-12-06T01:00:00Z' },
        ],
      },
    });
    const auditFail = await runBin(SHIPBOX_BIN, ['release', 'audit', '--cwd', repoDir, '--json'], { homeDir });
    expect(auditFail.exitCode).toBe(1);
    expect(JSON.parse(auditFail.stdout).overlaps).toHaveLength(1);

    const strictCheck = await runBin(SHIPBOX_BIN, ['release', 'check', '--cwd', repoDir, '--strict-cost'], { homeDir });
    expect(strictCheck.exitCode).toBe(1);
    expect(strictCheck.stderr).toContain('Cost overlaps:');
  });

  test('downloadAsset accepts image attachments between 4 MiB and 5 MiB matching MAX_ASSET_BYTES', async () => {
    const cacheDir = harness.makeTempDir('asset-4-5mb-cache');
    const largePng = new Uint8Array(4_300_000);
    largePng.set(REAL_PNG_BYTES.slice(0, 16));
    const client = createInboxClient({
      baseUrl: 'https://inbox.test',
      adminToken: ADMIN_TOKEN,
      fetchImpl: (async () =>
        new Response(largePng, { status: 200, headers: { 'Content-Type': 'image/png' } })) as unknown as typeof fetch,
    });
    const localPath = await client.downloadAsset('ast_large_png_1', 'png', cacheDir);
    expect(existsSync(localPath)).toBe(true);
    expect(statSync(localPath).size).toBe(4_300_000);
  });
});
