import { afterEach, describe, expect, test } from 'bun:test';
import type { ReporterThreadDetail, ReporterThreadSummary } from '../../core/src/types.ts';
import { WidgetApiClient, WidgetApiError } from '../src/api-client.ts';
import { createWidgetI18n } from '../src/i18n.ts';
import {
  AI_IMAGE_COMPRESS_PASSES,
  compressImageFileForUpload,
  computeFitDimensions,
  isImageUploadFile,
  MAX_RAW_IMAGE_INPUT_BYTES,
  replaceImageExtension,
  type DecodedImageSource,
} from '../src/image-compress.ts';
import { renderThreadDetailView } from '../src/sheet-detail-view.ts';
import { renderHistoryView } from '../src/sheet-history-view.ts';
import { buildFileCartItems, uploadCartItemsToEvidences } from '../src/submit-flow.ts';
import type { HistoryState } from '../src/types-local.ts';
import { installDomEnv, type InstalledDomEnv } from './dom-shim.ts';

function fakeImageSource(width: number, height: number): DecodedImageSource & { disposed: boolean } {
  const src = {
    width,
    height,
    disposed: false,
    draw() {},
    dispose() {
      src.disposed = true;
    },
  };
  return src;
}

describe('widget client-side AI image compression & uploaded screenshot preview', () => {
  let env: InstalledDomEnv | null = null;

  afterEach(() => {
    env?.uninstall();
    env = null;
  });

  test('compressImageFileForUpload steps down edge & quality until within budget, renames ext to .webp, and disposes source', async () => {
    const rawFile = new File([new Uint8Array(2_400_000)], 'erp-screenshot.PNG', { type: 'image/png' });
    const src = fakeImageSource(3840, 2160);
    const attempts: Array<{ w: number; h: number; mime: string; q: number }> = [];

    const res = await compressImageFileForUpload(rawFile, {
      decode: async () => src,
      encode: async (_source, w, h, mime, q) => {
        attempts.push({ w, h, mime, q });
        if (attempts.length === 1) return new Blob([new Uint8Array(420 * 1024)], { type: mime });
        if (attempts.length === 2) return new Blob([new Uint8Array(390 * 1024)], { type: mime });
        return new Blob([new Uint8Array(210 * 1024)], { type: mime });
      },
    });

    expect(src.disposed).toBe(true);
    expect(res.compressed).toBe(true);
    expect(res.originalBytes).toBe(2_400_000);
    expect(res.outputBytes).toBe(210 * 1024);
    expect(res.file.name).toBe('erp-screenshot.webp');
    expect(res.file.type).toBe('image/webp');
    expect(attempts).toEqual([
      { w: 1440, h: 810, mime: 'image/webp', q: AI_IMAGE_COMPRESS_PASSES[0]!.webpQuality },
      { w: 1440, h: 810, mime: 'image/webp', q: AI_IMAGE_COMPRESS_PASSES[1]!.webpQuality },
      { w: 1152, h: 648, mime: 'image/webp', q: AI_IMAGE_COMPRESS_PASSES[2]!.webpQuality },
    ]);
  });

  test('compressImageFileForUpload falls back to JPEG when WebP is unavailable and renames ext to .jpg', async () => {
    const rawFile = new File([new Uint8Array(1_200_000)], 'screen.png', { type: 'image/png' });
    const src = fakeImageSource(2000, 1000);
    const mimes: string[] = [];

    const res = await compressImageFileForUpload(rawFile, {
      decode: async () => src,
      encode: async (_source, _w, _h, mime) => {
        mimes.push(mime);
        if (mime === 'image/webp') return null;
        return new Blob([new Uint8Array(180 * 1024)], { type: 'image/jpeg' });
      },
    });

    expect(res.compressed).toBe(true);
    expect(res.file.name).toBe('screen.jpg');
    expect(res.file.type).toBe('image/jpeg');
    expect(mimes).toEqual(['image/webp', 'image/jpeg']);
  });

  test('compressImageFileForUpload never inflates small already-fitted images and skips non-images', async () => {
    const smallWebp = new File([new Uint8Array(40 * 1024)], 'tiny.webp', { type: 'image/webp' });
    const src = fakeImageSource(800, 600);
    const kept = await compressImageFileForUpload(smallWebp, {
      decode: async () => src,
      encode: async (_s, _w, _h, mime) => new Blob([new Uint8Array(55 * 1024)], { type: mime }),
    });
    expect(kept.compressed).toBe(false);
    expect(kept.file).toBe(smallWebp);

    const pdf = new File([new Uint8Array(120 * 1024)], 'report.pdf', { type: 'application/pdf' });
    let decodedCalled = false;
    const pdfRes = await compressImageFileForUpload(pdf, {
      decode: async () => {
        decodedCalled = true;
        return fakeImageSource(100, 100);
      },
    });
    expect(decodedCalled).toBe(false);
    expect(pdfRes.compressed).toBe(false);
    expect(pdfRes.file).toBe(pdf);

    expect(isImageUploadFile({ name: 'clipboard.PNG', type: '' })).toBe(true);
    expect(isImageUploadFile({ name: 'paste', type: 'image/jpeg' })).toBe(true);
    expect(isImageUploadFile({ name: 'doc.pdf', type: 'application/pdf' })).toBe(false);
    expect(replaceImageExtension('foo.jpeg', 'webp')).toBe('foo.webp');
    expect(replaceImageExtension('clipboard', 'jpg')).toBe('clipboard.jpg');
    expect(computeFitDimensions(2880, 1800, 1440)).toEqual({ width: 1440, height: 900 });
    expect(computeFitDimensions(800, 600, 1440)).toEqual({ width: 800, height: 600 });
  });

  test('buildFileCartItems accepts raw images up to 20 MB with empty MIME, rejects >20 MB images and >5 MB docs', async () => {
    env = installDomEnv((async () => new Response(null, { status: 200 })) as unknown as typeof fetch);
    const warnings: string[] = [];
    const okRawImg = new File([new Uint8Array(6 * 1024 * 1024)], 'big-shot.png', { type: '' });
    const hugeImg = new File([new Uint8Array(MAX_RAW_IMAGE_INPUT_BYTES + 1)], 'huge.png', { type: 'image/png' });
    const hugePdf = new File([new Uint8Array(6 * 1024 * 1024)], 'big.pdf', { type: 'application/pdf' });

    const items = buildFileCartItems([okRawImg, hugeImg, hugePdf], msg => warnings.push(msg), createWidgetI18n('zh'));
    expect(items).toHaveLength(1);
    expect(items[0]!.pageTitle).toBe('上传图片');
    expect(items[0]!.previewUrl).toBeTruthy();
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('20 MB');
    expect(warnings[1]).toContain('5 MB');

    // If compression cannot run (no browser canvas in shim), >5 MB file is rejected before upload
    const mockApi = {
      uploadFile: async () => {
        throw new Error('should not upload >5 MB');
      },
      uploadScreenshotDataUrl: async () => ({ id: 'ast_s' }),
    } as unknown as WidgetApiClient;
    await expect(uploadCartItemsToEvidences(mockApi, items)).rejects.toBeInstanceOf(WidgetApiError);
  });

  test('renderThreadDetailView renders uploaded PNG as clickable thumbnail card and strips redundant filename-only body', async () => {
    env = installDomEnv((async () => new Response(null, { status: 200 })) as unknown as typeof fetch);
    const host = env.document.createElement('div');
    env.document.body.appendChild(host);
    const titleEl = env.document.createElement('div');
    const subEl = env.document.createElement('div');
    const timelineEl = env.document.createElement('div');
    host.append(titleEl, subEl, timelineEl);

    const openedLightbox: string[] = [];
    const downloaded: Array<{ id: string; name: string }> = [];
    const mockApi = {
      fetchAssetObjectUrl: async (assetId: string) => `blob:mock/${assetId}`,
      downloadAssetFile: async (assetId: string, filename: string) => {
        downloaded.push({ id: assetId, name: filename });
      },
    } as unknown as WidgetApiClient;

    const thread: ReporterThreadDetail = {
      id: 'fb_img_preview',
      status: 'open',
      title: 'Acme CRM schedule integration',
      route: '/schedule',
      pageTitle: '排档与选片',
      progressNote: null,
      resolutionNote: null,
      releaseNoteId: null,
      createdAt: '2026-12-09T03:00:00.000Z',
      updatedAt: '2026-12-09T03:10:00.000Z',
      messages: [
        {
          id: 'm_1',
          role: 'reporter',
          author: 'Ben Li',
          body: '1. f4c8d6de-1234-5678-9abc-def012345678.png · 105 KB',
          quickReplies: [],
          createdAt: '2026-12-09T03:05:00.000Z',
          evidences: [
            {
              id: 'ev_img',
              kind: 'file',
              route: '/schedule',
              pageTitle: '上传图片',
              anchorLabel: 'f4c8d6de-1234-5678-9abc-def012345678.png · 105 KB',
              note: '',
              annotation: null,
              asset: {
                id: 'ast_erp_png',
                kind: 'attachment',
                ext: 'png',
                mime: 'image/png',
                originalName: 'f4c8d6de-1234-5678-9abc-def012345678.png',
                sizeBytes: 107_520,
                createdAt: '2026-12-09T03:05:00.000Z',
              },
            },
            {
              id: 'ev_pdf',
              kind: 'file',
              route: '/schedule',
              pageTitle: '附件',
              anchorLabel: 'spec.pdf · 20 KB',
              note: '',
              annotation: null,
              asset: {
                id: 'ast_spec_pdf',
                kind: 'attachment',
                ext: 'pdf',
                mime: 'application/pdf',
                originalName: 'spec.pdf',
                sizeBytes: 20_480,
                createdAt: '2026-12-09T03:05:00.000Z',
              },
            },
          ],
        },
      ],
    };

    renderThreadDetailView(
      {
        titleEl: titleEl as unknown as HTMLElement,
        subEl: subEl as unknown as HTMLElement,
        timelineEl: timelineEl as unknown as HTMLElement,
      },
      mockApi,
      thread,
      {
        onNavigateRoute: () => {},
        onOpenLightbox: src => openedLightbox.push(src),
        onQuickReply: () => {},
        i18n: createWidgetI18n('zh'),
      },
    );

    await Promise.resolve();
    await Promise.resolve();

    // Redundant auto-generated filename body is omitted
    expect(timelineEl.querySelector('.sb-entry-body')).toBeNull();

    // Uploaded PNG renders as a thumbnail card (.sb-ev-shot) with clean caption & loaded <img>
    const shotCards = timelineEl.querySelectorAll('.sb-ev-shot');
    expect(shotCards).toHaveLength(1);
    expect(shotCards[0]!.textContent).toBe('上传图片 · 105 KB');
    const img = shotCards[0]!.querySelector('img');
    expect(img).not.toBeNull();
    expect(img!.getAttribute('src')).toBe('blob:mock/ast_erp_png');
    expect(img!.getAttribute('loading')).toBe('lazy');
    expect(img!.getAttribute('decoding')).toBe('async');
    expect(img!.getAttribute('width')).toBe('136');
    expect(img!.getAttribute('height')).toBe('86');

    // Clicking the thumbnail opens the lightbox
    shotCards[0]!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(openedLightbox).toEqual(['blob:mock/ast_erp_png']);

    // Non-image PDF still renders as .sb-ev-file download chip
    const fileBtns = timelineEl.querySelectorAll('.sb-ev-file');
    expect(fileBtns).toHaveLength(1);
    expect(fileBtns[0]!.textContent).toContain('spec.pdf');
    fileBtns[0]!.click();
    expect(downloaded).toEqual([{ id: 'ast_spec_pdf', name: 'spec.pdf' }]);
  });

  test('drawer history lazy-loads 45 thumbnails via IntersectionObserver and caps concurrent asset fetches at 4', async () => {
    let inflight = 0;
    let peakInflight = 0;
    const resolvers: Array<() => void> = [];
    env = installDomEnv((async () => {
      inflight += 1;
      peakInflight = Math.max(peakInflight, inflight);
      await new Promise<void>(r => { resolvers.push(r); });
      inflight -= 1;
      return new Response(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' }), { status: 200 });
    }) as unknown as typeof fetch);

    const savedIO = (globalThis as Record<string, unknown>).IntersectionObserver;
    const observed: Array<{ target: unknown; callback: (entries: Array<{ target: unknown; isIntersecting: boolean; intersectionRatio: number }>) => void }> = [];
    let ioDisconnected = false;
    class FakeIO {
      constructor(private readonly cb: (entries: Array<{ target: unknown; isIntersecting: boolean; intersectionRatio: number }>) => void) {}
      observe(target: unknown): void { observed.push({ target, callback: this.cb }); }
      unobserve(): void {}
      disconnect(): void { ioDisconnected = true; }
    }
    (globalThis as Record<string, unknown>).IntersectionObserver = FakeIO;

    try {
      const container = env.document.createElement('div');
      env.document.body.appendChild(container);
      const fetchedIds: string[] = [];
      const mockApi = {
        getCachedAssetObjectUrl: () => null,
        fetchAssetObjectUrl: async (assetId: string) => {
          fetchedIds.push(assetId);
          return `blob:lazy/${assetId}`;
        },
      } as unknown as WidgetApiClient;

      const items: ReporterThreadSummary[] = Array.from({ length: 45 }, (_, i) => ({
        id: `fb_${i}`,
        status: 'open',
        title: `反馈 #${i}`,
        route: '/schedule',
        pageTitle: '排档',
        excerpt: `详情 ${i}`,
        progressNote: null,
        unread: false,
        messageCount: 1,
        evidenceCount: 1,
        thumbAssetId: `ast_${i}`,
        thumbAnnotation: null,
        createdAt: '2026-12-09T01:00:00.000Z',
        updatedAt: '2026-12-09T01:00:00.000Z',
      }));
      const hist: HistoryState = {
        loading: false, error: null, items, unreadCount: 0, viewScope: 'self', scope: 'self',
        teamLoading: false, teamError: null, teamItems: [], shopFilter: 'all',
        activeThread: null, detailLoading: false, filter: 'all', kindFilter: 'all', sort: 'created',
      };

      renderHistoryView(container as unknown as HTMLElement, mockApi, hist, { filter: 'all', sort: 'created' }, {
        onOpenThread: () => {},
        onRetry: () => {},
      });
      await Promise.resolve();
      await Promise.resolve();

      // Zero eager fetches for off-screen rows before intersection fires
      expect(observed).toHaveLength(45);
      expect(fetchedIds).toHaveLength(0);

      // Simulate first 3 visible rows entering viewport
      for (let i = 0; i < 3; i += 1) {
        const entry = observed[i]!;
        entry.callback([{ target: entry.target, isIntersecting: true, intersectionRatio: 1 }]);
      }
      await Promise.resolve();
      await Promise.resolve();
      expect(fetchedIds).toEqual(['ast_0', 'ast_1', 'ast_2']);
      const imgs = container.querySelectorAll('.sb-hist-thumb img');
      expect(imgs).toHaveLength(3);
      expect(imgs[0]!.getAttribute('loading')).toBe('lazy');
      expect(imgs[0]!.getAttribute('decoding')).toBe('async');
      expect(imgs[0]!.getAttribute('width')).toBe('56');
      expect(imgs[0]!.getAttribute('height')).toBe('40');

      // Re-rendering cleanly disconnects previous observer
      renderHistoryView(container as unknown as HTMLElement, mockApi, { ...hist, items: [] }, { filter: 'all', sort: 'created' }, {
        onOpenThread: () => {},
        onRetry: () => {},
      });
      expect(ioDisconnected).toBe(true);

      // Real WidgetApiClient caps concurrent asset fetches at 4 even under a burst of 12 requests
      const api = new WidgetApiClient({
        endpoint: 'https://fb.example.test',
        appId: 'demo-hub',
        ingestKey: 'key_1',
        getAssertion: () => 'tok',
      });
      const jobs = Array.from({ length: 12 }, (_, i) => api.fetchAssetObjectUrl(`ast_burst_${i}`));
      await Promise.resolve();
      expect(peakInflight).toBe(4);
      expect(resolvers).toHaveLength(4);
      while (resolvers.length > 0) {
        const batch = resolvers.splice(0, resolvers.length);
        for (const r of batch) r();
        for (let k = 0; k < 6; k += 1) await Promise.resolve();
      }
      const urls = await Promise.all(jobs);
      expect(urls.every(u => typeof u === 'string' && u.length > 0)).toBe(true);
      expect(peakInflight).toBe(4);
      api.dispose();
    } finally {
      if (savedIO === undefined) delete (globalThis as Record<string, unknown>).IntersectionObserver;
      else (globalThis as Record<string, unknown>).IntersectionObserver = savedIO;
    }
  });
});
