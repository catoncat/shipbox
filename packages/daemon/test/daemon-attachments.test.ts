import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_FALLBACK_MODEL, type FeedbackDetailRecord, type GlobalShipboxConfig } from '@shipbox/core';
import type { AcpContentBlock, AcpTriageSessionPool } from '../src/acp-client';
import { fetchThreadImageBlocks } from '../src/feedback-media';
import { buildDetailShots } from '../src/http-helpers';
import { runSingleFeedbackTriage, type InboxAdminClient } from '../src/plugin-acp-triage';
import { defaultExecCmd } from '../src/plugin-rex';
import { toCloudFeedbackDetailLite } from '../src/reconciler';
import { extractUserFacingResolutionNote, shipWorkOrder } from '../src/ship';
import { DaemonStore } from '../src/store';
import type { DaemonEvent, DaemonLocalConfig, DaemonLogger } from '../src/types';
import { prepareWorkerPromptContext } from '../src/worker-prompt';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';

const noopLogger: DaemonLogger = { info: () => {}, warn: () => {}, error: () => {} };

const globalCfg: GlobalShipboxConfig = {
  version: 1,
  currency: 'CNY',
  usdToCny: 7.2,
  updatedAt: '2026-12-09T00:00:00.000Z',
  rateSource: 'manual',
  models: [],
  fallbackModel: DEFAULT_FALLBACK_MODEL,
  projects: {},
};

const daemonCfg: DaemonLocalConfig = {
  triage: { autoReplyNeedsInfo: true, includeScreenshot: true },
};

const pngBytes = (seed: number, size = 64): Uint8Array => {
  const b = new Uint8Array(size);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  b[12] = seed & 0xff;
  b[13] = (seed >> 8) & 0xff;
  return b;
};

const webpBytes = (seed: number, size = 64): Uint8Array => {
  const b = new Uint8Array(size);
  b.set([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  b[16] = seed & 0xff;
  return b;
};

function makeMultiAttachmentFeedback(): FeedbackDetailRecord {
  return {
    id: 'fb_multi_att',
    appId: 'demo-hub',
    status: 'in_progress',
    title: '排档右侧加入Acme客情',
    createdAt: '2026-12-08T05:22:46.817Z',
    updatedAt: '2026-12-08T08:56:58.113Z',
    route: '/schedule',
    pageTitle: '排档与选片',
    messagePreview: '我想在排档右侧加入Acme客情',
    author: 'Ben Li',
    hasScreenshot: true,
    annotationKind: 'box',
    messageCount: 3,
    evidenceCount: 3,
    unreadByReporter: false,
    progressNote: null,
    primaryAssetId: 'ast_frame1',
    message: '我想在排档右侧加入Acme客情\n2. erp.png · 105 KB',
    viewport: { width: 1440, height: 900, dpr: 2 },
    annotation: null,
    anchors: [],
    context: { user: 'Ben Li', shop: '揭阳店' },
    diagnostics: { consoleErrors: [], failedRequests: [] },
    screenshotExt: 'webp',
    resolutionNote: null,
    resolvedCommit: null,
    releaseNoteId: null,
    messages: [
      {
        id: 'msg_1',
        role: 'reporter',
        author: 'Ben Li',
        body: '我想在排档右侧加入Acme客情\n2. erp.png · 105 KB',
        quickReplies: [],
        createdAt: '2026-12-08T05:22:46.817Z',
        evidences: [
          {
            id: 'ev_1', kind: 'frame', route: '/schedule', pageTitle: '排档与选片', anchorLabel: '右侧详情', note: '加入客情',
            viewport: null, annotation: null, anchors: [], diagnostics: null, createdAt: '2026-12-08T05:22:46.817Z',
            asset: { id: 'ast_frame1', kind: 'screenshot', ext: 'webp', mime: 'image/webp', originalName: 'screenshot.webp', sizeBytes: 41_626, createdAt: '2026-12-08T05:22:46.817Z' },
          },
          {
            id: 'ev_2', kind: 'file', route: '/schedule', pageTitle: '附件', anchorLabel: 'erp.png · 105 KB', note: '',
            viewport: null, annotation: null, anchors: [], diagnostics: null, createdAt: '2026-12-08T05:22:46.817Z',
            asset: { id: 'ast_erp1', kind: 'attachment', ext: 'png', mime: 'image/png', originalName: 'erp.png', sizeBytes: 107_159, createdAt: '2026-12-08T05:22:46.817Z' },
          },
        ],
      },
      {
        id: 'msg_2',
        role: 'agent',
        author: 'shipboxd',
        body: '请发送Acme截图',
        quickReplies: [],
        createdAt: '2026-12-08T05:23:00.000Z',
        evidences: [],
      },
      {
        id: 'msg_3',
        role: 'reporter',
        author: 'Ben Li',
        body: '1. erp.png · 105 KB',
        quickReplies: [],
        createdAt: '2026-12-08T08:56:58.113Z',
        evidences: [
          {
            id: 'ev_3', kind: 'file', route: '/schedule', pageTitle: '附件', anchorLabel: 'erp.png · 105 KB', note: '',
            viewport: null, annotation: null, anchors: [], diagnostics: null, createdAt: '2026-12-08T08:56:58.113Z',
            asset: { id: 'ast_erp2', kind: 'attachment', ext: 'png', mime: 'image/png', originalName: 'erp.png', sizeBytes: 107_159, createdAt: '2026-12-08T08:56:58.113Z' },
          },
        ],
      },
    ],
  };
}

describe('multi-attachment triage, worker inline media, and replyOnShip delivery', () => {
  const harness = createTestHarness();
  afterEach(() => harness.cleanupAll());

  test('ACP triage sends both initial screenshot and uploaded follow-up image (deduped by content hash) with manifest', async () => {
    const dir = harness.makeTempDir('triage-multi-att');
    const store = new DaemonStore(path.join(dir, 'daemon.db'));
    const fb = makeMultiAttachmentFeedback();
    const frameBytes = webpBytes(1);
    const erpBytes = pngBytes(42);
    const downloadedIds: string[] = [];

    const inbox: InboxAdminClient = {
      getFeedback: async () => fb,
      downloadAssetBytes: async id => {
        downloadedIds.push(id);
        if (id === 'ast_frame1') return { bytes: frameBytes, mime: 'image/webp' };
        if (id === 'ast_erp1' || id === 'ast_erp2') return { bytes: erpBytes, mime: 'image/png' };
        return null;
      },
      downloadScreenshotBytes: async () => null,
      replyFeedback: async () => true,
      updateFeedbackStatus: async () => true,
    };

    let capturedBlocks: readonly AcpContentBlock[] = [];
    const mockPool = {
      prompt: async (input: { readonly blocks: readonly AcpContentBlock[] }) => {
        capturedBlocks = input.blocks;
        return {
          text: JSON.stringify({
            route: 'auto_acp',
            track: 'B',
            title: '排档右侧加入Acme客情分析',
            reason: 'Image #2 已包含Acme ERP 客情分析截图，目标清晰可开发',
            acceptance: '排档右侧详情展示Acme客情重点摘要',
          }),
          costCny: 0.03,
          sessionId: 's_multi',
        };
      },
    } as unknown as AcpTriageSessionPool;

    const event: DaemonEvent = {
      id: 99,
      eventType: 'feedback.replied',
      appId: 'demo-hub',
      threadId: fb.id,
      payload: { role: 'reporter', author: 'Ben Li', bodyPreview: '1. erp.png · 105 KB' },
      createdAt: fb.updatedAt,
    };

    const res = await runSingleFeedbackTriage({
      event,
      store,
      logger: noopLogger,
      homeDir: dir,
      loadGlobalConfig: () => globalCfg,
      loadDaemonConfig: () => ({
        ...daemonCfg,
        mode: 'acp-triage',
        repoPaths: { 'demo-hub': dir },
        triage: { ...daemonCfg.triage, engine: 'agy-acp' },
      }),
      triagePool: mockPool,
      inbox,
      skillsCatalog: [],
    });

    expect(res.verdict.route).toBe('auto_acp');
    expect(downloadedIds).toContain('ast_frame1');
    expect(downloadedIds).toContain('ast_erp1');
    expect(downloadedIds).toContain('ast_erp2');
    // 1 text block + 2 deduplicated image blocks (frame1 + erp)
    expect(capturedBlocks).toHaveLength(3);
    expect(capturedBlocks[0]?.type).toBe('text');
    expect(capturedBlocks[1]).toEqual({ type: 'image', mimeType: 'image/webp', data: Buffer.from(frameBytes).toString('base64') });
    expect(capturedBlocks[2]).toEqual({ type: 'image', mimeType: 'image/png', data: Buffer.from(erpBytes).toString('base64') });
    const promptText = (capturedBlocks[0] as { type: 'text'; text: string }).text;
    expect(promptText).toContain('attachedImages (2 image block(s)');
    expect(promptText).toContain('Image #1: [首次反馈 · 页面标注截图]');
    expect(promptText).toContain('Image #2: [首次反馈 + 最新用户补充 · 上传文件] erp.png');
    expect(promptText).toContain('[附件: file "erp.png"');
    store.close();
  });

  test('fetchThreadImageBlocks caps count prioritizing initial + latest images, tracks non-image PDFs and oversized files', async () => {
    const fb = makeMultiAttachmentFeedback();
    const manyEvidences = [
      ...Array.from({ length: 8 }, (_, idx) => ({
        id: `ev_img_${idx + 1}`,
        kind: 'file' as const,
        route: '/schedule',
        pageTitle: '附件',
        anchorLabel: `pic-${idx + 1}.png`,
        note: '',
        viewport: null,
        annotation: null,
        anchors: [],
        diagnostics: null,
        createdAt: `2026-12-08T05:${String(idx).padStart(2, '0')}:00.000Z`,
        asset: {
          id: `ast_img_${idx + 1}`,
          kind: 'attachment' as const,
          ext: 'png' as const,
          mime: 'image/png',
          originalName: `pic-${idx + 1}.png`,
          sizeBytes: 1200,
          createdAt: `2026-12-08T05:${String(idx).padStart(2, '0')}:00.000Z`,
        },
      })),
      {
        id: 'ev_pdf',
        kind: 'file' as const,
        route: '/schedule',
        pageTitle: '附件',
        anchorLabel: 'spec.pdf',
        note: '',
        viewport: null,
        annotation: null,
        anchors: [],
        diagnostics: null,
        createdAt: '2026-12-08T05:10:00.000Z',
        asset: {
          id: 'ast_pdf_1',
          kind: 'attachment' as const,
          ext: 'pdf' as const,
          mime: 'application/pdf',
          originalName: 'spec.pdf',
          sizeBytes: 50_000,
          createdAt: '2026-12-08T05:10:00.000Z',
        },
      },
    ];

    const multiFb: FeedbackDetailRecord = {
      ...fb,
      messages: [{ ...fb.messages![0]!, evidences: manyEvidences }],
    };

    const media = await fetchThreadImageBlocks(
      {
        downloadAssetBytes: async id => {
          const n = Number(id.replace('ast_img_', ''));
          if (n === 7) return { bytes: pngBytes(n, 2_000_000), mime: 'image/png' }; // oversized
          return { bytes: pngBytes(n, 128), mime: 'image/png' };
        },
        downloadScreenshotBytes: async () => null,
      },
      multiFb.id,
      multiFb,
      noopLogger,
      { maxImages: 4 },
    );

    // Selected: #1 + newest 3 (#6, #7, #8); #7 is oversized -> 3 inline image blocks (#1, #6, #8)
    expect(media.imageBlocks).toHaveLength(3);
    expect(media.hasNonInlineAttachments).toBe(true);
    const manifest = media.manifestLines.join('\n');
    expect(manifest).toContain('pic-1.png');
    expect(manifest).toContain('pic-6.png');
    expect(manifest).toContain('pic-8.png');
    expect(manifest).toContain('omittedImages:');
    expect(manifest).toContain('pic-7.png');
    expect(manifest).toContain('exceeded max 4 inline images');
  });

  test('prepareWorkerPromptContext attaches inline images, full conversation, operatorPrompt; shipWorkOrder replyPrimaryThread posts apology cleanly', async () => {
    const dir = harness.makeTempDir('worker-media-ship');
    const repoRoot = path.join(dir, 'repo');
    mkdirSync(repoRoot, { recursive: true });
    await defaultExecCmd('git', ['init', '-b', 'main'], { cwd: repoRoot });
    await defaultExecCmd('git', ['config', 'user.email', 'test@shipbox.local'], { cwd: repoRoot });
    await defaultExecCmd('git', ['config', 'user.name', 'Shipbox Test'], { cwd: repoRoot });
    writeFileSync(path.join(repoRoot, 'README.md'), '# demo\n', 'utf8');
    await defaultExecCmd('git', ['add', '.'], { cwd: repoRoot });
    await defaultExecCmd('git', ['commit', '-m', 'init'], { cwd: repoRoot });

    const store = new DaemonStore(path.join(dir, 'daemon.db'));
    const fb = makeMultiAttachmentFeedback();
    const wo = store.upsertWorkOrder({
      id: 'wo_att_ship',
      appId: 'demo-hub',
      title: '排档右侧加入Acme客情',
      status: 'in_progress',
      track: 'B',
      primaryThreadId: fb.id,
      threadIds: [fb.id],
      triageRoute: 'auto_acp',
    });

    const replies: Array<{ id: string; body: string; status?: string }> = [];
    const statusUpdates: Array<{ id: string; status?: string; resolutionNote?: string | null }> = [];
    const inbox: InboxAdminClient = {
      getFeedback: async () => fb,
      downloadAssetBytes: async id =>
        id === 'ast_frame1'
          ? { bytes: webpBytes(1), mime: 'image/webp' }
          : { bytes: pngBytes(42), mime: 'image/png' },
      downloadScreenshotBytes: async () => null,
      replyFeedback: async (id, input) => {
        replies.push({ id, body: input.body, status: input.status });
        return true;
      },
      updateFeedbackStatus: async (id, input) => {
        statusUpdates.push({ id, status: input.status, resolutionNote: input.resolutionNote });
        return true;
      },
    };

    const ctx = await prepareWorkerPromptContext({
      wo,
      worktreePath: path.join(dir, 'wt'),
      repoRoot,
      branchName: sanitizeWorktreeBranch(wo.id),
      allowAutoShip: true,
      operatorPrompt: '完成后务必先诚恳致歉说明之前没看到图，再用白话交代已上线功能。',
      homeDir: dir,
      catalog: [],
      store,
      inbox,
      logger: noopLogger,
    });

    expect(ctx.promptBlocks).toHaveLength(3);
    expect(ctx.promptText).toContain('conversationMessages:');
    expect(ctx.promptText).toContain('attachments (3):');
    expect(ctx.promptText).toContain('attachedImages (2 image block(s)');
    expect(ctx.promptText).toContain('ATTACHMENTS RULE:');
    expect(ctx.promptText).toContain('operatorInstructions:');
    expect(ctx.promptText).toContain('完成后务必先诚恳致歉说明之前没看到图');

    const apologyNote = extractUserFacingResolutionNote(
      'USER_SUMMARY: 非常抱歉让您等了这么久！之前我们这边确实没收到您发来的Acme客情图，才反复让您重发、耽误了时间。现在已经把Acme里的顾客客情重点（摄影、门市和客服档期备注）接入到排档右侧详情里了，刷新页面就能看到。',
      wo.title,
      true,
    );
    expect(apologyNote.startsWith('非常抱歉让您等了这么久')).toBe(true);
    expect(apologyNote).not.toContain('已上线：非常抱歉');

    const wt = resolveWorktreePath(dir, wo.appId, wo.id);
    await ensureWorktree(repoRoot, wt, sanitizeWorktreeBranch(wo.id), defaultExecCmd);
    writeFileSync(path.join(wt, 'feature.ts'), 'export const kq = true;\n', 'utf8');
    await defaultExecCmd('git', ['add', 'feature.ts'], { cwd: wt });
    await defaultExecCmd('git', ['commit', '-m', 'feat: add customer insights'], { cwd: wt });
    const woReady = store.upsertWorkOrder({ ...wo, status: 'ready_review', worktreePath: wt });

    replies.length = 0;
    statusUpdates.length = 0;
    const shipped = await shipWorkOrder({
      workOrder: woReady,
      repoRoot,
      store,
      homeDir: dir,
      shipCommand: 'echo ok',
      inbox,
      replyPrimaryThread: true,
      resolutionNote: apologyNote,
      logger: noopLogger,
    });

    expect(shipped.ok).toBe(true);
    expect(statusUpdates).toEqual([{ id: fb.id, status: 'resolved', resolutionNote: apologyNote }]);
    expect(replies).toEqual([{ id: fb.id, status: 'resolved', body: apologyNote }]);
    store.close();
  });

  test('toCloudFeedbackDetailLite preserves evidence asset metadata and buildDetailShots filters non-images cleanly', () => {
    const fb = makeMultiAttachmentFeedback();
    const withPdf: FeedbackDetailRecord = {
      ...fb,
      messages: [
        {
          ...fb.messages![0]!,
          evidences: [
            ...fb.messages![0]!.evidences,
            {
              id: 'ev_pdf_only',
              kind: 'file',
              route: '/schedule',
              pageTitle: '附件',
              anchorLabel: 'notes.pdf',
              note: '',
              viewport: null,
              annotation: null,
              anchors: [],
              diagnostics: null,
              createdAt: '2026-12-08T05:06:00.000Z',
              asset: {
                id: 'ast_pdf_only',
                kind: 'attachment',
                ext: 'pdf',
                mime: 'application/pdf',
                originalName: 'notes.pdf',
                sizeBytes: 32_768,
                createdAt: '2026-12-08T05:06:00.000Z',
              },
            },
          ],
        },
        ...fb.messages!.slice(1),
      ],
    };

    const lite = toCloudFeedbackDetailLite(withPdf);
    const evs = lite.messages![0]!.evidences!;
    expect(evs.find(e => e.assetId === 'ast_erp1')).toMatchObject({
      ext: 'png',
      originalName: 'erp.png',
      sizeBytes: 107_159,
    });
    expect(evs.find(e => e.assetId === 'ast_pdf_only')).toMatchObject({
      ext: 'pdf',
      originalName: 'notes.pdf',
      sizeBytes: 32_768,
    });

    const shots = buildDetailShots('http://127.0.0.1:4195', lite, lite.id);
    expect(shots.map(s => s.label)).toEqual(['反馈截图 #1', '上传图片 #2', '上传图片 #3']);
    expect(shots.some(s => s.url.includes('ast_pdf_only'))).toBe(false);
  });
});
