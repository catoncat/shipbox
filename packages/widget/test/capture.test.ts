import { expect, test } from 'bun:test';
import { browser, image, options } from './browser';
import { WidgetApiClient, WidgetApiError } from '../src/api-client';
import { compressImageFileForUpload } from '../src/image-compress';
import { createWidgetI18n } from '../src/i18n';
import { computePopoverPosition, POPOVER_DEFAULT_WIDTH } from '../src/stage-geometry';
import { buildFileCartItems, uploadCartItemsToEvidences } from '../src/submit-flow';

const { captureViewportWithMeta, createViewportNodeFilter } = await import('../src/capture');
const { resolveVisibleImagesForCapture } = await import('../src/capture-images');
const { captureLayout } = await import('../src/capture-layout');
const { resolveVisualStyleProperties } = await import('../src/capture-styles');

test('image budget reduces quality then dimensions, falls back to JPEG and never inflates originals', async () => {
  const large = new File([new Uint8Array(2_400_000)], 'report.PNG', { type: 'image/png' });
  let disposed = 0;
  const decode = async () => ({ width: 3840, height: 2160, draw() {}, dispose() { disposed++; } });
  const attempts: Array<[number, number, string, number]> = [];
  const compressed = await compressImageFileForUpload(large, {
    decode,
    encode: async (_, width, height, type, quality) => {
      attempts.push([width, height, type, quality]);
      const kb = attempts.length === 3 ? 210 : 420;
      return new Blob([new Uint8Array(kb * 1024)], { type });
    },
  });
  expect(attempts).toEqual([
    [1440, 810, 'image/webp', 0.68],
    [1440, 810, 'image/webp', 0.54],
    [1152, 648, 'image/webp', 0.48],
  ]);
  expect(compressed.file.name).toBe('report.webp');
  expect(compressed.outputBytes).toBe(210 * 1024);
  const jpeg = await compressImageFileForUpload(large, {
    decode,
    encode: async (_, _w, _h, type) => type === 'image/webp' ? null : new Blob(['encoded'], { type }),
  });
  expect(jpeg.file.name).toBe('report.jpg');
  expect(jpeg.file.type).toBe('image/jpeg');
  const tallSizes: string[] = [];
  for (const [width, height] of [[1170, 2532], [2880, 12_000], [1170, 16_000]] as const) {
    await compressImageFileForUpload(large, {
      decode: async () => ({ ...await decode(), width, height }),
      encode: async (_, w, h, type) => { tallSizes.push(`${w}x${h}`); return new Blob([new Uint8Array(500 * 1024)], { type }); },
    });
  }
  expect(tallSizes).toEqual(['1170x2532', '1440x6000', '585x8000']);
  const tiny = image();
  const kept = await compressImageFileForUpload(tiny, {
    decode: async () => ({ ...await decode(), width: 8, height: 4 }),
    encode: async () => new Blob(['larger than source'], { type: 'image/webp' }),
  });
  expect(kept.file).toBe(tiny);
  expect(disposed).toBe(6);
});

test('20 MB raw image budget is distinct from the 5 MB upload limit and the document allowlist', async () => {
  using fx = browser();
  const mb = 1024 * 1024;
  const warnings: string[] = [];
  const files = [
    new File([new Uint8Array(20 * mb)], 'raw.PNG'),
    new File([new Uint8Array(20 * mb + 1)], 'huge.png'),
    new File([new Uint8Array(5 * mb + 1)], 'spec.pdf'),
    ...['notes.md', 'spec.markdown', 'plan.docx', 'slides.pptx', 'bad.exe', 'README'].map(name => new File(['doc'], name)),
  ];
  const items = buildFileCartItems(files, msg => warnings.push(msg), createWidgetI18n('zh'));
  expect(items.map(item => item.ext)).toEqual(['PNG', 'MD', 'MD', 'DOCX', 'PPTX']);
  expect(warnings.map(text => text.match(/20 MB|5 MB|\.exe|\.unknown/)?.[0])).toEqual(['20 MB', '5 MB', '.exe', '.unknown']);
  const api = new WidgetApiClient({ ...options, getAssertion: () => undefined });
  await expect(uploadCartItemsToEvidences(api, items)).rejects.toBeInstanceOf(WidgetApiError);
  expect(fx.uploads).toHaveLength(0);
});

test('capture filters the widget, hidden nodes and offscreen descendants but keeps layout shells', () => {
  using fx = browser();
  const filter = createViewportNodeFilter(1440, 900);
  function node(tag: string, top: number, height: number) {
    const el = fx.document.createElement(tag) as unknown as HTMLElement;
    el.getBoundingClientRect = () => ({
      top, bottom: top + height, height, width: height, x: 0, y: top, left: 0, right: height, toJSON() {},
    });
    return el;
  }
  const popover = node('div', 40, 100);
  popover.setAttribute('popover', 'manual');
  popover.matches = () => false;
  expect(filter(popover)).toBe(false);
  popover.matches = selector => selector === ':popover-open';
  expect(filter(popover)).toBe(true);
  for (const attr of ['data-shipbox-root', 'hidden']) {
    const el = node('div', 0, 80);
    el.setAttribute(attr, 'true');
    expect(filter(el)).toBe(false);
  }
  const shell = node('div', -320, 120);
  const child = node('span', -300, 20);
  shell.appendChild(child);
  expect(filter(shell)).toBe(true);
  expect(filter(child)).toBe(false);
  expect(filter(node('div', 0, 0))).toBe(true);
  expect(filter(node('img', 0, 0))).toBe(false);
  expect(filter(node('div', 1000, 120))).toBe(false);

  const pos = computePopoverPosition({ x: 0.1, y: 0.85, w: 0.6, h: 0.1 }, 393, 793, 300);
  expect(pos.left + POPOVER_DEFAULT_WIDTH).toBeLessThanOrEqual(393 - 12);
  expect(pos.top + 300).toBeLessThanOrEqual(793 - 64);
  const topBoxDesktop = computePopoverPosition({ x: 0.2, y: 0.01, w: 0.15, h: 0.05 }, 1280, 800, 240);
  expect(topBoxDesktop.top).toBeGreaterThanOrEqual(64);
  const topBoxPhone = computePopoverPosition({ x: 0.1, y: 0.01, w: 0.5, h: 0.05 }, 393, 793, 240);
  expect(topBoxPhone.top).toBeGreaterThanOrEqual(60);
});

test('a stalled capture is a timeout, an empty result on immediate retry is distinct', async () => {
  using fx = browser();
  fx.state.pause = 'capture';
  const timeout = await captureViewportWithMeta({ timeoutMs: 10 });
  expect(timeout).toMatchObject({ canvas: null, timedOut: true, failureReason: 'timeout' });
  fx.resume();
  const retry = await captureViewportWithMeta({ timeoutMs: 100 });
  expect(retry).toMatchObject({ canvas: null, timedOut: false, failureReason: 'empty' });
});

test('tainted cross-origin images never poison later same-origin images and recover via CORS refetch', async () => {
  using fx = browser();
  const corsUrl = 'https://cdn.example.com/photo-1.jpg?sig=ok';
  const sameUrl = 'https://app.example.com/local-2.png';
  const blockedUrl = 'https://blocked.example.com/private-3.jpg';

  function mountImg(src: string, top: number) {
    const raw = fx.document.createElement('img');
    const el = raw as unknown as HTMLImageElement;
    el.setAttribute('src', src);
    Object.defineProperty(el, 'src', { value: src, configurable: true });
    Object.defineProperty(el, 'currentSrc', { value: src, configurable: true });
    Object.defineProperty(el, 'complete', { value: true, configurable: true });
    Object.defineProperty(el, 'naturalWidth', { value: 400, configurable: true });
    Object.defineProperty(el, 'naturalHeight', { value: 500, configurable: true });
    el.getBoundingClientRect = () => ({
      top, left: 20, right: 220, bottom: top + 250, width: 200, height: 250, x: 20, y: top, toJSON() {},
    });
    fx.document.body.appendChild(raw);
    return el;
  }

  mountImg(corsUrl, 20);
  mountImg(sameUrl, 300);
  mountImg(blockedUrl, 560);

  // Simulate HTML5 permanent canvas taint when drawing any cross-origin image without CORS.
  const origCreate = fx.document.createElement.bind(fx.document);
  fx.document.createElement = ((tag: string) => {
    const el = origCreate(tag);
    if (tag.toLowerCase() === 'canvas') {
      let tainted = false;
      let drawn = '';
      const origCtx = (el as unknown as HTMLCanvasElement).getContext?.('2d');
      (el as unknown as HTMLCanvasElement).getContext = (() => ({
        clearRect() {},
        drawImage(src: unknown) {
          const url = typeof src === 'object' && src !== null && 'src' in src ? String((src as { src: string }).src) : 'bitmap';
          drawn = url;
          if (url === corsUrl || url === blockedUrl) tainted = true;
        },
        ...(origCtx ? {} : {}),
      })) as unknown as HTMLCanvasElement['getContext'];
      (el as unknown as HTMLCanvasElement).toDataURL = (type?: string) => {
        if (tainted) throw new Error('SecurityError: Tainted canvases may not be exported.');
        return `data:${type || 'image/webp'};base64,${Buffer.from(drawn).toString('base64')}`;
      };
    }
    return el;
  }) as typeof fx.document.createElement;

  const origCreateBitmap = globalThis.createImageBitmap;
  (globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = async () => ({
    close() {},
  });

  const fetched: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    fetched.push({ url, init });
    if (url === corsUrl) {
      return new Response(new Blob(['fake-image'], { type: 'image/jpeg' }), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    }
    throw new TypeError('Failed to fetch');
  }) as unknown as typeof fetch;

  try {
    const map = await resolveVisibleImagesForCapture(1280, 900, 1, { fetchTimeoutMs: 500, fetchImpl });
    // Same-origin image drawn AFTER tainted cross-origin image still succeeded synchronously.
    expect(map.get(sameUrl)).toStartWith('data:image/webp;base64,');
    // Cross-origin image recovered via CORS refetch with cache: no-store & credentials: same-origin.
    expect(map.get(corsUrl)).toStartWith('data:image/webp;base64,');
    // Blocked third-party image failed cleanly without throwing.
    expect(map.has(blockedUrl)).toBe(false);
    expect(fetched.map(f => f.url)).toEqual([corsUrl, blockedUrl]);
    expect(fetched[0]?.init).toMatchObject({ mode: 'cors', credentials: 'same-origin', cache: 'no-store' });
  } finally {
    (globalThis as unknown as { createImageBitmap: unknown }).createImageBitmap = origCreateBitmap;
  }
});

test('captureLayout resets table and tbody heights when offscreen rows are pruned and preserves nowrap styles', () => {
  using fx = browser();
  const makeEl = (tag: string, display: string, height: number, top: number) => {
    const el = fx.document.createElement(tag) as unknown as HTMLElement;
    el.style.display = display;
    el.style.height = `${height}px`;
    el.style.minHeight = `${height}px`;
    el.getBoundingClientRect = () => ({
      top, bottom: top + height, height, width: 600, x: 0, y: top, left: 0, right: 600, toJSON() {},
    });
    return el;
  };

  // Pruned offscreen <tr> clears explicit height on ancestor tbody + table, leaving visible <tr> untouched.
  const layout = captureLayout(createViewportNodeFilter(1440, 900));
  const table = makeEl('table', 'table', 24000, 0);
  const tbody = makeEl('tbody', 'table-row-group', 24000, 0);
  const visibleRow = makeEl('tr', 'table-row', 42, 40);
  const offscreenRow = makeEl('tr', 'table-row', 42, 1800);
  const tableClone = makeEl('table', 'table', 24000, 0);
  const tbodyClone = makeEl('tbody', 'table-row-group', 24000, 0);
  const visibleRowClone = makeEl('tr', 'table-row', 42, 40);

  expect(layout.filter(table)).toBe(true);
  expect(layout.filter(tbody)).toBe(true);
  expect(layout.filter(visibleRow)).toBe(true);
  layout.onCloneEachNode(visibleRowClone);
  expect(layout.filter(offscreenRow)).toBe(false);
  layout.onCloneEachNode(tbodyClone);
  layout.onCloneEachNode(tableClone);

  expect(visibleRowClone.style.height).toBe('42px');
  expect(tbodyClone.style.height).toBe('auto');
  expect(tbodyClone.style.minHeight).toBe('auto');
  expect(tableClone.style.height).toBe('auto');
  expect(tableClone.style.minHeight).toBe('auto');

  // When only zero-height hidden nodes are pruned, explicit table height is preserved.
  const shortLayout = captureLayout(createViewportNodeFilter(1440, 900));
  const shortTable = makeEl('table', 'table', 300, 0);
  const hiddenNode = makeEl('div', 'none', 0, 0);
  hiddenNode.setAttribute('hidden', '');
  const shortClone = makeEl('table', 'table', 300, 0);
  expect(shortLayout.filter(shortTable)).toBe(true);
  expect(shortLayout.filter(hiddenNode)).toBe(false);
  shortLayout.onCloneEachNode(shortClone);
  expect(shortClone.style.height).toBe('300px');

  const visualProps = resolveVisualStyleProperties();
  expect(visualProps).toContain('white-space-collapse');
  expect(visualProps).toContain('text-wrap');
  expect(visualProps).toContain('text-wrap-mode');
  expect(visualProps).toContain('background-position');
  expect(visualProps).toContain('mask-image');
  expect(visualProps).toContain('appearance');

  // Above-viewport layout-shell <tr> gets a height-preserving spacer <td> so scrolled tables stay aligned.
  const scrolledLayout = captureLayout(createViewportNodeFilter(1440, 900));
  const aboveRow = makeEl('tr', 'table-row', 42, -500);
  const aboveCell = makeEl('td', 'table-cell', 42, -500);
  aboveRow.appendChild(aboveCell);
  const aboveRowClone = makeEl('tr', 'table-row', 42, -500);
  expect(scrolledLayout.filter(aboveRow)).toBe(true);
  expect(scrolledLayout.filter(aboveCell)).toBe(false);
  scrolledLayout.onCloneEachNode(aboveRowClone);
  expect(aboveRowClone.children.length).toBe(1);
  expect((aboveRowClone.children[0] as HTMLElement).style.cssText).toContain('height:42px');

  // Open [popover]:popover-open nodes are pinned to their viewport rect and hoisted to the end of cloned <body>.
  const popLayout = captureLayout(createViewportNodeFilter(390, 844));
  const bodySrc = document.createElement('body');
  const popSrc = document.createElement('div');
  popSrc.setAttribute('popover', 'auto');
  popSrc.matches = (sel: string) => sel === ':popover-open';
  popSrc.getBoundingClientRect = () =>
    ({ top: 320, bottom: 844, left: 0, right: 390, width: 390, height: 524, x: 0, y: 320, toJSON: () => ({}) }) as DOMRect;
  const origGetComputedStyle = window.getComputedStyle;
  window.getComputedStyle = ((el: Element, pseudo?: string | null) => {
    if (el === popSrc && pseudo === '::backdrop') {
      return { backgroundColor: 'rgba(0, 0, 0, 0.35)' } as CSSStyleDeclaration;
    }
    return origGetComputedStyle.call(window, el, pseudo);
  }) as typeof window.getComputedStyle;
  try {
    const bodyClone = document.createElement('body');
    const mainClone = document.createElement('main');
    const popClone = document.createElement('div');
    popClone.setAttribute('popover', 'auto');
    mainClone.appendChild(popClone);
    bodyClone.appendChild(mainClone);

    expect(popLayout.filter(bodySrc)).toBe(true);
    expect(popLayout.filter(popSrc)).toBe(true);
    popLayout.onCloneEachNode(popClone);
    popLayout.onCloneEachNode(bodyClone);

    expect(popClone.hasAttribute('popover')).toBe(false);
    expect(popClone.style.position).toBe('fixed');
    expect(popClone.style.top).toBe('320px');
    expect(popClone.style.height).toBe('524px');
    expect(bodyClone.children[bodyClone.children.length - 1]).toBe(popClone);
    const scrim = bodyClone.children[bodyClone.children.length - 2] as HTMLElement;
    expect(scrim.style.cssText).toContain('rgba(0, 0, 0, 0.35)');
  } finally {
    window.getComputedStyle = origGetComputedStyle;
  }
});
