import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { FeedbackKind, ReporterThreadDetail, ReporterThreadSummary } from '../../core/src/types.ts';
import { createWidgetI18n } from '../src/i18n.ts';
import { resolveReporterAuthorLabel } from '../src/sheet-detail-view.ts';
import { selectActiveRequirements } from '../src/sheet-requirement-view.ts';
import { getStatusLabel } from '../src/sheet-views.ts';
import { buildFileCartItems } from '../src/submit-flow.ts';
import { FakeElement, FakeEvent, type FakeShadowRoot, installDomEnv, type InstalledDomEnv } from './dom-shim.ts';

let captureCalls = 0;

mock.module('modern-screenshot', () => ({
  domToCanvas: () => {
    captureCalls += 1;
    return Promise.resolve(null);
  },
}));

const { mountShipboxFeedback } = await import('../src/index.ts');

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function getShadow(env: InstalledDomEnv): FakeShadowRoot {
  const host = env.document.body.querySelector('[data-shipbox-root="true"]');
  if (!host?.shadowRoot) throw new Error('Expected mounted shipbox shadow root');
  return host.shadowRoot;
}

function mustFind(root: FakeShadowRoot | FakeElement, selector: string): FakeElement {
  const el = root.querySelector(selector);
  if (!el) throw new Error(`Expected element matching ${selector}`);
  return el;
}

function makeSummary(overrides: Partial<ReporterThreadSummary> & { id: string }): ReporterThreadSummary {
  return {
    id: overrides.id,
    title: overrides.title ?? '示例条目',
    status: overrides.status ?? 'open',
    route: overrides.route ?? '/dashboard',
    pageTitle: overrides.pageTitle ?? '工作台',
    excerpt: overrides.excerpt ?? '说明内容',
    progressNote: overrides.progressNote ?? null,
    unread: overrides.unread ?? false,
    messageCount: overrides.messageCount ?? 1,
    evidenceCount: overrides.evidenceCount ?? 0,
    thumbAssetId: overrides.thumbAssetId ?? null,
    thumbAnnotation: overrides.thumbAnnotation ?? null,
    updatedAt: overrides.updatedAt ?? '2026-12-09T08:00:00.000Z',
    createdAt: overrides.createdAt ?? '2026-12-09T07:00:00.000Z',
    ...(overrides.kind !== undefined ? { kind: overrides.kind } : {}),
    ...(overrides.author !== undefined ? { author: overrides.author } : {}),
    ...(overrides.shop !== undefined ? { shop: overrides.shop } : {}),
    ...(overrides.isMine !== undefined ? { isMine: overrides.isMine } : {}),
    ...(overrides.contributors !== undefined ? { contributors: overrides.contributors } : {}),
  };
}

function makePointerEvent(
  type: string,
  props: { clientX?: number; clientY?: number; button?: number; target?: unknown } = {},
): FakeEvent {
  return Object.assign(new FakeEvent(type, { bubbles: true }), {
    clientX: props.clientX ?? 0,
    clientY: props.clientY ?? 0,
    button: props.button ?? 0,
    ...(props.target ? { target: props.target } : {}),
  });
}

describe('widget requirement collection mode, mild status labels, and multi-author display', () => {
  let env: InstalledDomEnv;
  const cleanups: Array<() => void> = [];
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  let createdUrls: string[] = [];
  let revokedUrls: string[] = [];
  let urlSeq = 0;

  beforeEach(() => {
    captureCalls = 0;
    createdUrls = [];
    revokedUrls = [];
    urlSeq = 0;
    URL.createObjectURL = (() => {
      urlSeq += 1;
      const url = `blob:req-test-${urlSeq}`;
      createdUrls.push(url);
      return url;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => {
      revokedUrls.push(url);
    }) as typeof URL.revokeObjectURL;
  });

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    env?.uninstall();
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  });

  test('getStatusLabel maps calm labels for requirement and preserves exact feedback labels', () => {
    const zh = createWidgetI18n('zh');
    expect(getStatusLabel('open', 'requirement', undefined, zh)).toBe('已收录');
    expect(getStatusLabel('in_progress', 'requirement', undefined, zh)).toBe('推进中');
    expect(getStatusLabel('needs_info', 'requirement', undefined, zh)).toBe('待补充');
    expect(getStatusLabel('needs_info', 'requirement', true, zh)).toBe('待补充');
    expect(getStatusLabel('resolved', 'requirement', undefined, zh)).toBe('已落地');
    expect(getStatusLabel('wontfix', 'requirement', undefined, zh)).toBe('暂缓');

    expect(getStatusLabel('open', 'feedback', undefined, zh)).toBe('已收到');
    expect(getStatusLabel('in_progress', 'feedback', undefined, zh)).toBe('处理中');
    expect(getStatusLabel('needs_info', 'feedback', undefined, zh)).toBe('待你回复');
    expect(getStatusLabel('needs_info', 'feedback', true, zh)).toBe('待回复');
    expect(getStatusLabel('resolved', 'feedback', undefined, zh)).toBe('已上线');
    expect(getStatusLabel('wontfix', 'feedback', undefined, zh)).toBe('暂不调整');
    expect(getStatusLabel('open', undefined, undefined, zh)).toBe('已收到');
  });

  test('accepts .md, .markdown, .docx, .pptx files and rejects unsupported extensions', () => {
    env = installDomEnv((async () => Response.json({ ok: true, items: [], unreadCount: 0 })) as unknown as typeof fetch);
    const warnings: string[] = [];
    const items = buildFileCartItems(
      [
        new File(['# spec'], 'spec.md', { type: 'text/markdown' }),
        new File(['# notes'], 'notes.markdown', { type: 'text/markdown' }),
        new File(['PK\x03\x04doc'], 'proposal.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }),
        new File(['PK\x03\x04ppt'], 'deck.pptx', { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }),
        new File(['bin'], 'bad.exe', { type: 'application/octet-stream' }),
        new File(['noext'], 'README', { type: 'text/plain' }),
      ],
      (msg) => warnings.push(msg),
      createWidgetI18n('zh'),
    );
    expect(items.map(i => i.ext)).toEqual(['MD', 'MD', 'DOCX', 'PPTX']);
    expect(warnings).toEqual(['不支持 .exe 文件', '不支持 .unknown 文件']);
  });

  test('pill launcher renders 标注 | 提需求 | 记录 and clicking 提需求 or openRequirements() never triggers screenshot capture', async () => {
    env = installDomEnv((async () => Response.json({ ok: true, items: [], unreadCount: 0 })) as unknown as typeof fetch);
    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-req-entry',
      ingestKey: 'key-1',
      mode: 'pill',
      locale: 'zh',
      pollIntervalMs: 0,
    });
    cleanups.push(() => handle.destroy());
    await flushMicrotasks();

    const shadow = getShadow(env);
    const markBtn = mustFind(shadow, '[data-act="launcher-mark"]');
    const reqBtn = mustFind(shadow, '[data-act="launcher-req"]');
    const sheetBtn = mustFind(shadow, '[data-act="launcher-sheet"]');
    expect(markBtn.textContent).toContain('标注');
    expect(reqBtn.textContent).toContain('提需求');
    expect(reqBtn.getAttribute('data-tip')).toBe('提交需求或补充资料（不触发截屏）');
    expect(sheetBtn.textContent).toContain('记录');

    for (const sel of ['[data-role="cart-file"]', '[data-role="fu-file-in"]', '[data-role="req-file"]']) {
      const accept = mustFind(shadow, sel).getAttribute('accept') ?? '';
      for (const ext of ['.md', '.markdown', '.docx', '.pptx']) {
        expect(accept).toContain(ext);
      }
    }

    reqBtn.click();
    await flushMicrotasks();
    expect(captureCalls).toBe(0);
    expect(mustFind(shadow, '.sb-sheet').classList.contains('show')).toBe(true);
    expect(mustFind(shadow, '[data-pane="req"]').classList.contains('active')).toBe(true);
    expect(mustFind(shadow, '[data-tab="req"]').classList.contains('active')).toBe(true);
    expect(mustFind(shadow, '.sb-stage').classList.contains('show')).toBe(false);
    expect(mustFind(shadow, '.sb-dock').classList.contains('show')).toBe(false);

    handle.close();
    await handle.openRequirements();
    await flushMicrotasks();
    expect(captureCalls).toBe(0);
    expect(mustFind(shadow, '[data-pane="req"]').classList.contains('active')).toBe(true);

    handle.close();
    markBtn.click();
    await flushMicrotasks();
    expect(captureCalls).toBe(1);
    expect(mustFind(shadow, '.sb-stage').classList.contains('show')).toBe(true);
  });

  test('window.ShipboxFeedback.openRequirements() works before and after DOMContentLoaded without capture', async () => {
    env = installDomEnv((async () => Response.json({ ok: true, items: [], unreadCount: 0 })) as unknown as typeof fetch);
    const script = env.document.createElement('script');
    script.src = 'https://fb.example.test/widget.js';
    script.dataset.app = 'app-auto-req';
    script.dataset.key = 'key-1';
    script.dataset.mode = 'menu';
    env.document.currentScript = script as never;
    env.document.readyState = 'loading';

    const tag = 'req-open-test';
    await import(`../src/auto-script.ts?${tag}`);
    cleanups.push(() => env.window.ShipboxFeedback?.destroy());
    await env.window.ShipboxFeedback!.openRequirements();
    env.document.readyState = 'interactive';
    env.document.dispatchEvent(new FakeEvent('DOMContentLoaded'));
    await flushMicrotasks();

    const shadow = getShadow(env);
    expect(captureCalls).toBe(0);
    expect(mustFind(shadow, '.sb-sheet').classList.contains('show')).toBe(true);
    expect(mustFind(shadow, '[data-pane="req"]').classList.contains('active')).toBe(true);
  });

  test('submits requirement with kind=requirement, uploads .md/.docx/pasted image, supports annotation, and opens detail', async () => {
    const uploadedNames: string[] = [];
    const submittedPayloads: Array<Record<string, unknown>> = [];
    const teamThreads: ReporterThreadSummary[] = [
      makeSummary({
        id: 'req_existing_1',
        kind: 'requirement',
        status: 'open',
        title: '季度财务报表一键导出',
        messageCount: 5,
        contributors: ['张三', '李四', '王五'],
        author: '李四',
        isMine: false,
        updatedAt: '2026-12-09T09:00:00.000Z',
      }),
      makeSummary({
        id: 'req_closed',
        kind: 'requirement',
        status: 'resolved',
        title: '已落地的旧需求',
        updatedAt: '2026-12-09T09:30:00.000Z',
      }),
      makeSummary({
        id: 'fb_active',
        kind: 'feedback',
        status: 'open',
        title: '普通 Bug 工单',
        updatedAt: '2026-12-09T09:45:00.000Z',
      }),
    ];
    const details: Record<string, ReporterThreadDetail> = {
      req_existing_1: {
        id: 'req_existing_1',
        kind: 'requirement',
        status: 'open',
        title: '季度财务报表一键导出',
        route: '/reports',
        pageTitle: '财务报表',
        progressNote: '已收录至需求池，可随时继续补充资料',
        releaseNoteId: null,
        author: '李四',
        isMine: false,
        createdAt: '2026-12-09T07:00:00.000Z',
        updatedAt: '2026-12-09T09:00:00.000Z',
        messages: [
          {
            id: 'm1',
            role: 'reporter',
            author: '李四',
            body: '希望支持按季度导出 Excel',
            quickReplies: [],
            evidences: [],
            createdAt: '2026-12-09T07:00:00.000Z',
          },
          {
            id: 'm2',
            role: 'reporter',
            author: '王五',
            body: '顺便带上门店汇总 sheet',
            quickReplies: [],
            evidences: [],
            createdAt: '2026-12-09T08:00:00.000Z',
          },
          {
            id: 'm3',
            role: 'reporter',
            author: '张三',
            body: '我补充一份模板文件',
            quickReplies: [],
            evidences: [],
            createdAt: '2026-12-09T09:00:00.000Z',
          },
        ],
      },
    };

    let assetSeq = 0;
    env = installDomEnv((async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'GET' && url.pathname === '/v1/me/feedback') {
        const scope = url.searchParams.get('scope');
        const items = scope === 'team' ? teamThreads : [];
        return Response.json({ ok: true, items, unreadCount: 0, viewScope: 'all' });
      }
      if (method === 'GET' && url.pathname === '/v1/me/feedback/req_existing_1') {
        return Response.json({ ok: true, thread: details.req_existing_1 });
      }
      if (method === 'POST' && url.pathname === '/v1/assets') {
        assetSeq += 1;
        if (init?.body instanceof FormData) {
          const f = init.body.get('file') as File | null;
          uploadedNames.push(f?.name ?? 'unknown');
        } else {
          uploadedNames.push('screenshot.webp');
        }
        return Response.json({
          ok: true,
          asset: {
            id: `ast_${assetSeq}`,
            kind: 'attachment',
            ext: 'md',
            mime: 'text/markdown; charset=utf-8',
            originalName: uploadedNames[uploadedNames.length - 1],
            sizeBytes: 12,
            createdAt: '2026-12-09T10:00:00.000Z',
          },
        }, { status: 201 });
      }
      if (method === 'POST' && url.pathname === '/v1/feedback') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        submittedPayloads.push(body);
        const thread: ReporterThreadDetail = {
          id: 'req_new_1',
          kind: (body.kind as FeedbackKind | undefined) ?? 'feedback',
          status: 'open',
          title: String(body.title ?? ''),
          route: String(body.route ?? '/dashboard'),
          pageTitle: String(body.pageTitle ?? '工作台'),
          progressNote: '已收录至需求池，可随时继续补充资料',
          releaseNoteId: null,
          author: '张三',
          isMine: true,
          createdAt: '2026-12-09T10:00:00.000Z',
          updatedAt: '2026-12-09T10:00:00.000Z',
          messages: [
            {
              id: 'm_new_1',
              role: 'reporter',
              author: '张三',
              body: String(body.message ?? ''),
              quickReplies: [],
              evidences: [],
              createdAt: '2026-12-09T10:00:00.000Z',
            },
          ],
        };
        return Response.json({ ok: true, id: thread.id, thread }, { status: 201 });
      }
      return Response.json({ ok: false }, { status: 404 });
    }) as unknown as typeof fetch);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-req-submit',
      ingestKey: 'key-1',
      mode: 'menu',
      locale: 'zh',
      pollIntervalMs: 0,
      getContext: () => ({ user: '张三' }),
    });
    cleanups.push(() => handle.destroy());
    await flushMicrotasks();

    await handle.openRequirements();
    await flushMicrotasks();
    const shadow = getShadow(env);

    expect(mustFind(shadow, '.sb-req-banner').textContent).toContain('作为需求资料长期收录');
    const existingRows = shadow.querySelectorAll('.sb-req-row');
    expect(existingRows).toHaveLength(1);
    expect(existingRows[0]!.textContent).toContain('季度财务报表一键导出');
    expect(existingRows[0]!.textContent).toContain('已收录');
    expect(existingRows[0]!.textContent).toContain('3人');
    expect(existingRows[0]!.textContent).toContain('5条');

    // Clicking existing requirement opens detail immediately, showing real author names & '我' for viewer 张三
    existingRows[0]!.click();
    await flushMicrotasks();
    expect(mustFind(shadow, '[data-pane="detail"]').classList.contains('active')).toBe(true);
    expect(mustFind(shadow, '.sb-detail-sub').textContent).toContain('需求资料');
    expect(mustFind(shadow, '.sb-composer-box textarea').placeholder).toContain('继续补充需求说明');
    const authorEls = shadow.querySelectorAll('.sb-entry-head strong').map(el => el.textContent);
    expect(authorEls).toEqual(['李四', '王五', '我']);

    // Back returns to requirement pane
    mustFind(shadow, '.sb-back').click();
    await flushMicrotasks();
    expect(mustFind(shadow, '[data-pane="req"]').classList.contains('active')).toBe(true);

    // Empty submit blocked
    mustFind(shadow, '[data-role="req-send"]').click();
    await flushMicrotasks();
    expect(submittedPayloads).toHaveLength(0);
    expect(mustFind(shadow, '.sb-toast').textContent).toContain('需求说明');

    // Attach .md + .docx and paste an image while on req pane
    const reqFileIn = mustFind(shadow, '[data-role="req-file"]');
    reqFileIn.files = [
      new File(['# PRD'], 'prd.md', { type: 'text/markdown' }),
      new File(['PK\x03\x04'], 'spec.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }),
    ];
    reqFileIn.dispatchEvent(new FakeEvent('change', { bubbles: true }));

    const pasteImg = new File(['img-bytes'], 'wireframe.png', { type: 'image/png' });
    const pasteEv = Object.assign(new FakeEvent('paste', { bubbles: true }), {
      clipboardData: {
        items: [{ type: 'image/png', getAsFile: () => pasteImg }],
      },
    });
    env.window.dispatchEvent(pasteEv);
    expect(handle.getState().cartCount).toBe(0);
    expect(shadow.querySelectorAll('[data-role="req-staged"] .sb-staged-item')).toHaveLength(3);
    expect(createdUrls).toEqual(['blob:req-test-1']);

    // Also annotate current page directly into req staged without affecting cart
    mustFind(shadow, '[data-act="req-mark"]').click();
    await flushMicrotasks();
    expect(captureCalls).toBe(1);
    const stageEl = mustFind(shadow, '.sb-stage');
    stageEl.dispatchEvent(makePointerEvent('pointerdown', { clientX: 80, clientY: 80, button: 0, target: stageEl }));
    env.window.dispatchEvent(makePointerEvent('pointermove', { clientX: 240, clientY: 200 }));
    env.window.dispatchEvent(makePointerEvent('pointerup', { clientX: 240, clientY: 200 }));
    mustFind(shadow, '[data-act="finish-target"]').click();
    await flushMicrotasks();
    expect(handle.getState().cartCount).toBe(0);
    expect(mustFind(shadow, '[data-pane="req"]').classList.contains('active')).toBe(true);
    expect(shadow.querySelectorAll('[data-role="req-staged"] .sb-staged-item')).toHaveLength(4);

    // Fill title + body and submit
    const titleIn = mustFind(shadow, '[data-role="req-title"]');
    const bodyIn = mustFind(shadow, '[data-role="req-body"]');
    titleIn.value = '支持自定义客户标签';
    bodyIn.value = '希望门店顾问可以按消费偏好打标签并筛选';
    mustFind(shadow, '[data-role="req-send"]').click();
    await flushMicrotasks();

    expect(uploadedNames).toEqual(['prd.md', 'spec.docx', 'wireframe.png']);
    expect(submittedPayloads).toHaveLength(1);
    expect(submittedPayloads[0]!.kind).toBe('requirement');
    expect(submittedPayloads[0]!.title).toBe('支持自定义客户标签');
    expect(submittedPayloads[0]!.message).toBe('希望门店顾问可以按消费偏好打标签并筛选');
    expect((submittedPayloads[0]!.items as unknown[]).length).toBe(4);
    expect(mustFind(shadow, '.sb-toast').textContent).toBe('已收录至需求池，可随时继续补充');
    expect(titleIn.value).toBe('');
    expect(bodyIn.value).toBe('');
    expect(revokedUrls).toEqual(['blob:req-test-1']);
    expect(mustFind(shadow, '[data-pane="detail"]').classList.contains('active')).toBe(true);
  });

  test('history kind filter filters all/feedback/requirement, shows 需求 badge + contributor count, and conversion card switches to requirement list', async () => {
    const threads: ReporterThreadSummary[] = [
      makeSummary({
        id: 'fb_1',
        kind: 'feedback',
        status: 'open',
        title: '保存按钮点击无响应',
        updatedAt: '2026-12-09T09:00:00.000Z',
      }),
      makeSummary({
        id: 'req_1',
        kind: 'requirement',
        status: 'open',
        title: '会员积分过期提醒',
        contributors: ['婷婷', '阿哲'],
        updatedAt: '2026-12-09T08:00:00.000Z',
      }),
      makeSummary({
        id: 'req_2',
        kind: 'requirement',
        status: 'resolved',
        title: '支持批量打印取件单',
        updatedAt: '2026-12-09T07:00:00.000Z',
      }),
    ];
    const convertedDetail: ReporterThreadDetail = {
      id: 'req_1',
      kind: 'requirement',
      status: 'open',
      title: '会员积分过期提醒',
      route: '/members',
      pageTitle: '会员中心',
      progressNote: '已收录至需求池，可随时继续补充资料',
      releaseNoteId: null,
      author: '婷婷',
      isMine: true,
      createdAt: '2026-12-09T07:00:00.000Z',
      updatedAt: '2026-12-09T08:00:00.000Z',
      messages: [
        {
          id: 'm1',
          role: 'reporter',
          author: '婷婷',
          body: '希望提前 7 天发提醒',
          quickReplies: [],
          evidences: [],
          createdAt: '2026-12-09T07:00:00.000Z',
        },
        {
          id: 'm2',
          role: 'reporter',
          author: '阿哲',
          body: '我也需要这个功能',
          quickReplies: [],
          evidences: [],
          createdAt: '2026-12-09T07:30:00.000Z',
        },
        {
          id: 'm3',
          role: 'system',
          author: '系统',
          body: '已转为需求资料收录，可随时在此继续补充文字或附件。',
          quickReplies: [],
          evidences: [],
          createdAt: '2026-12-09T08:00:00.000Z',
        },
        {
          id: 'm4',
          role: 'system',
          author: '系统',
          body: '已同步至团队列表。',
          quickReplies: [],
          evidences: [],
          createdAt: '2026-12-09T08:05:00.000Z',
        },
      ],
    };

    env = installDomEnv((async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/v1/me/feedback/req_1')) {
        return Response.json({ ok: true, thread: convertedDetail });
      }
      return Response.json({ ok: true, items: threads, unreadCount: 0 });
    }) as unknown as typeof fetch);

    const handle = mountShipboxFeedback({
      endpoint: 'https://fb.example.test',
      appId: 'app-hist-kind',
      ingestKey: 'key-1',
      mode: 'menu',
      locale: 'zh',
      pollIntervalMs: 0,
    });
    cleanups.push(() => handle.destroy());
    await flushMicrotasks();

    await handle.open('history');
    await flushMicrotasks();
    const shadow = getShadow(env);

    expect(shadow.querySelectorAll('.sb-hist-row')).toHaveLength(3);
    expect(mustFind(shadow, '[data-fcnt="all"]').textContent).toBe('3');

    // Filter to feedback only
    mustFind(shadow, '[data-kind-filter="feedback"]').click();
    expect(shadow.querySelectorAll('.sb-hist-row')).toHaveLength(1);
    expect(mustFind(shadow, '.sb-hist-row').textContent).toContain('保存按钮点击无响应');
    expect(mustFind(shadow, '.sb-hist-row').textContent).toContain('已收到');
    expect(mustFind(shadow, '[data-fcnt="all"]').textContent).toBe('1');

    // Filter to requirement only
    mustFind(shadow, '[data-kind-filter="requirement"]').click();
    const reqRows = shadow.querySelectorAll('.sb-hist-row');
    expect(reqRows).toHaveLength(2);
    expect(reqRows[0]!.querySelector('[data-kind-badge="requirement"]')?.textContent).toBe('需求');
    expect(reqRows[0]!.textContent).toContain('已收录');
    expect(reqRows[0]!.textContent).toContain('2人参与');
    expect(reqRows[1]!.textContent).toContain('已落地');
    expect(mustFind(shadow, '[data-fcnt="all"]').textContent).toBe('2');

    // Switch back to all and open converted thread detail
    mustFind(shadow, '[data-kind-filter="all"]').click();
    expect(shadow.querySelectorAll('.sb-hist-row')).toHaveLength(3);
    shadow.querySelectorAll('.sb-hist-row')[1]!.click();
    await flushMicrotasks();

    // Multi-author without context.user: own thread creator 婷婷 -> 我, teammate 阿哲 -> 阿哲
    const authors = shadow.querySelectorAll('.sb-entry-head strong').map(el => el.textContent);
    expect(authors).toEqual(['我', '阿哲']);

    // Only the conversion system message gets the inline action button
    const actionBtns = shadow.querySelectorAll('[data-act="view-in-requirements"]');
    expect(actionBtns).toHaveLength(1);
    expect(actionBtns[0]!.textContent).toBe('在需求列表中查看');

    const prevPath = env.window.location.pathname;
    actionBtns[0]!.click();
    await flushMicrotasks();
    expect(env.window.location.pathname).toBe(prevPath);
    expect(mustFind(shadow, '[data-pane="history"]').classList.contains('active')).toBe(true);
    expect(mustFind(shadow, '[data-kind-filter="requirement"]').classList.contains('active')).toBe(true);
    expect(shadow.querySelectorAll('.sb-hist-row')).toHaveLength(2);
  });

  test('resolveReporterAuthorLabel handles own, teammate, anonymous, and viewerName cases', () => {
    const zh = createWidgetI18n('zh');
    expect(resolveReporterAuthorLabel('张三', { isMine: true, author: '张三' }, undefined, zh)).toBe('我');
    expect(resolveReporterAuthorLabel('李四', { isMine: true, author: '张三' }, undefined, zh)).toBe('李四');
    expect(resolveReporterAuthorLabel('婷婷', { isMine: false, author: '婷婷' }, undefined, zh)).toBe('婷婷');
    expect(resolveReporterAuthorLabel('王五', { isMine: false, author: '婷婷' }, undefined, zh)).toBe('王五');
    expect(resolveReporterAuthorLabel('', { isMine: false, author: '婷婷' }, undefined, zh)).toBe('团队成员');
    expect(resolveReporterAuthorLabel('', { isMine: true, author: '张三' }, undefined, zh)).toBe('我');
    expect(resolveReporterAuthorLabel('张三', { isMine: false, author: '婷婷' }, '张三', zh)).toBe('我');
    expect(resolveReporterAuthorLabel('婷婷', { isMine: false, author: '婷婷' }, '张三', zh)).toBe('婷婷');
    expect(resolveReporterAuthorLabel('我', { isMine: undefined, author: undefined }, undefined, zh)).toBe('我');
  });

  test('selectActiveRequirements deduplicates self/team, excludes closed/feedback, and caps at 12 sorted by updatedAt DESC', () => {
    const many = Array.from({ length: 15 }, (_, i) =>
      makeSummary({
        id: `req_${i}`,
        kind: 'requirement',
        status: i % 3 === 0 ? 'in_progress' : 'open',
        updatedAt: `2026-12-09T00:${String(i).padStart(2, '0')}:00.000Z`,
      }),
    );
    const selected = selectActiveRequirements(
      [many[0]!, makeSummary({ id: 'fb_x', kind: 'feedback', status: 'open' })],
      [...many, makeSummary({ id: 'req_done', kind: 'requirement', status: 'wontfix' })],
    );
    expect(selected).toHaveLength(12);
    expect(selected[0]!.id).toBe('req_14');
    expect(selected[11]!.id).toBe('req_3');
  });
});
