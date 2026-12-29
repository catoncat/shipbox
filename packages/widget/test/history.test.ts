import { expect, test } from 'bun:test';
import { selectActiveRequirements } from '../src/sheet-requirement-view';
import { assertion, browser, detail, event, flush, override, row } from './browser';

test('polling emits once per change, reading clears the badge and resolution never asks for a reply', async () => {
  using fx = browser();
  const timers = new Set<() => void>();
  using _interval = override(fx.window, 'setInterval', (fn: () => void) => {
    timers.add(fn);
    return fn;
  });
  using _clear = override(fx.window, 'clearInterval', (fn: () => void) => timers.delete(fn));
  async function poll() {
    expect(timers.size).toBe(1);
    for (const fn of timers) fn();
    await flush();
  }
  const events: string[] = [];
  const ask = row('fb_ask', { status: 'needs_info', messageCount: 2, unread: true });
  fx.state.threads = [ask];
  fx.state.details[ask.id] = detail(ask, {
    messages: [...detail(ask).messages, {
      ...detail(ask).messages[0]!, id: 'msg_2', role: 'agent', author: 'Support',
      body: 'Which export fails?', quickReplies: ['Monthly export', 'Daily export'],
    }],
  });
  const handle = await fx.mount({ pollIntervalMs: 30_000, onNotification: n => events.push(n.threadId) });
  await poll();
  expect(events).toEqual([ask.id]);
  const card = fx.get('.sb-notif');
  expect(card.textContent).toContain('待你回复');
  expect(fx.get('[data-fdot="needs_info"]').classList.contains('show')).toBe(true);
  card.click();
  await flush();
  expect(fx.active('detail')).toBe(true);
  expect(handle.getState().unreadCount).toBe(0);
  const reply = fx.get('.sb-composer-box textarea');
  const answers = fx.get('.sb-quick-replies').children;
  reply.value = 'Since Monday';
  answers[0]!.click();
  answers[1]!.click();
  await flush();
  expect(reply.value).toBe('Since Monday\nDaily export');
  expect(fx.requests('/v1/me/feedback/fb_ask/messages')).toEqual([]);
  reply.value += ', only for May';
  fx.role('fu-send').click();
  await flush();
  expect(fx.requests('/v1/me/feedback/fb_ask/messages')).toMatchObject([{ payload: { body: 'Since Monday\nDaily export, only for May' } }]);
  expect(reply.value).toBe('');
  handle.close();

  const done = row(ask.id, { status: 'resolved', unread: true, messageCount: 3, updatedAt: '2026-12-07T00:00:00Z' });
  const wip = row('fb_wip', { status: 'in_progress', progressNote: 'Checking reports' });
  fx.state.threads = [done, wip];
  fx.state.details[done.id] = detail(done, { resolutionNote: 'Fixed export' });
  const later = Date.now() + 120_000;
  using _clock = override(Date, 'now', () => later);
  await poll();
  expect(card.textContent).toContain('反馈已解决');
  expect(events).toEqual([ask.id, ask.id]);
  await handle.open('history');
  expect(fx.get('[data-fdot="needs_info"]').classList.contains('show')).toBe(false);
  expect(fx.get('.sb-hist-row.unread-row').textContent).toContain(done.id);
  await handle.openThread(done.id);
  expect(fx.get('.sb-entry.system .sb-sys-body').textContent).toBe('Fixed export');
  await handle.openThread(wip.id);
  expect(fx.get('.sb-entry.system .sb-sys-body').textContent).toBe('Checking reports');
  fx.state.threads = [row(wip.id, { updatedAt: '2026-12-08T12:35:40Z', unread: true, progressNote: '负责人确认中' })];
  using _later = override(Date, 'now', () => later + 120_000);
  await poll();
  expect(fx.get('.sb-entry.system .sb-sys-body').textContent).toBe('负责人确认中');
  expect(handle.getState().unreadCount).toBe(0);
  handle.destroy();
  expect(timers.size).toBe(0);
});

test('a question or result keeps its card until it is opened, closed or listed', async () => {
  using fx = browser();
  const events: string[] = [];
  const mount = () => fx.mount({ onNotification: n => events.push(n.threadId) });
  const card = () => fx.get('.sb-notif');
  const shown = () => card().classList.contains('show');
  const ask = row('fb_ask', { status: 'needs_info', messageCount: 2, unread: true, excerpt: 'Which export fails?' });
  const done = row('fb_done', { status: 'resolved', messageCount: 2, unread: true, excerpt: 'Totals are fixed' });
  fx.state.threads = [done, ask];

  await mount();
  expect(card().textContent).toContain('Which export fails?');
  let handle = await mount();
  expect(shown()).toBe(true);
  expect(events.sort()).toEqual(['fb_ask', 'fb_done']);

  card().click();
  await flush();
  expect(shown()).toBe(false);
  fx.state.threads = [done, { ...ask, unread: false }];
  handle.close();
  expect(card().textContent).toContain('Totals are fixed');
  expect(shown()).toBe(true);

  fx.get('.sb-notif-close').click();
  handle = await mount();
  expect(shown()).toBe(false);

  fx.state.threads = [{ ...done, messageCount: 3, updatedAt: '2026-12-08T00:00:00Z' }];
  handle = await mount();
  expect(shown()).toBe(true);
  await handle.open('history');
  await flush();
  handle.close();
  expect(shown()).toBe(false);
  expect(handle.getState().unreadCount).toBe(1);
});

test('marking all as read clears the badge, and a failure keeps what is still unread', async () => {
  using fx = browser();
  const threads = Array.from({ length: 6 }, (_, i) => row('fb_' + i, { status: 'resolved', unread: true, messageCount: 2 }));
  fx.state.threads = [...threads, row('fb_read')];
  const handle = await fx.mount();
  await handle.open('history');
  await flush();
  const fetch = fx.window.fetch;
  let broken = true;
  using _inbox = override(fx.window, 'fetch', async (input: string, init?: RequestInit) => {
    const id = new URL(input).pathname.split('/')[4];
    if (id === 'fb_5' && broken) return Response.json({ ok: false, error: 'down' }, { status: 503 });
    const res = await fetch(input, init);
    if (id) fx.state.threads = fx.state.threads.map(t => t.id === id ? { ...t, unread: false } : t);
    return res;
  });
  async function markAll() {
    fx.get('.sb-unread-bar button').click();
    for (let i = 0; i < 8; i++) await flush();
  }
  await markAll();
  expect(handle.getState().unreadCount).toBe(1);
  expect(fx.get('.sb-hist-row.unread-row').textContent).toContain('fb_5');
  broken = false;
  await markAll();
  expect(handle.getState().unreadCount).toBe(0);
  expect(fx.shadow().querySelector('.sb-unread-bar button')).toBeNull();
  expect(fx.active('history')).toBe(true);
  expect(fx.requests('/v1/me/feedback/fb_read')).toHaveLength(0);
});

test('built-in thread text follows the widget language and leaves written text alone', async () => {
  using fx = browser();
  const working = row('fb_working', {
    status: 'in_progress', source: 'delegated', unread: true,
    progressNote: '已收到你的回复，继续处理中', excerpt: '已收到你的回复，继续处理中',
  });
  const offered = row('fb_offered', {
    status: 'needs_info', isMine: true,
    excerpt: '「Export」的修改已上线。 公共部分已处理。需要「Sales (daily)」的话，可在下方创建或调整个人方案。',
  });
  const message = detail(working).messages[0]!;
  fx.state.threads = [working, offered];
  fx.state.details[working.id] = detail(working, { messages: [
    { ...message, body: '已收到你的回复，继续处理中' },
    { ...message, id: 'msg_2', role: 'agent', author: '研发助手', body: '导出按钮已找到。' },
    { ...message, id: 'msg_3', role: 'system', author: '系统', body: '已转为需求资料收录，可随时在此继续补充文字或附件。' },
  ] });
  fx.state.details[offered.id] = detail(offered, {
    messages: [{
      ...message, role: 'agent', author: '工作台', replyAction: 'request_public',
      body: 'Export fixed.\n\n公共部分已处理。需要「Sales (daily)」的话，可在下方创建或调整个人方案。',
    }],
  });
  const bodies = () => [...fx.shadow().querySelectorAll('.sb-entry-body, .sb-sys-body')].map(el => el.textContent);

  let handle = await fx.mount({ locale: 'en' });
  await handle.open('history');
  const list = fx.role('hist-list').textContent;
  expect(list).toContain('Your reply was received. Work continues.');
  expect(list).toContain('Reported by assistant');
  expect(list).toContain('The change for "Export" is live. The shared part is done. If you need "Sales (daily)", create or adjust a personal app below.');
  await handle.openThread(working.id);
  expect(bodies()).toEqual([
    '已收到你的回复，继续处理中', '导出按钮已找到。',
    'Converted to requirement. You can keep adding notes or files here.', 'Your reply was received. Work continues.',
  ]);
  expect(fx.get('.sb-pane.active').textContent).toContain('Support');
  await handle.openThread(offered.id);
  expect(fx.get('.sb-pane.active').textContent).not.toMatch(/\p{Script=Han}/u);

  handle = await fx.mount({ locale: 'zh' });
  await handle.openThread(working.id);
  expect(bodies().slice(2)).toEqual(['已转为需求资料收录，可随时在此继续补充文字或附件。', '已收到你的回复，继续处理中']);
  expect(fx.get('.sb-pane.active').textContent).toContain('研发助手');
});

test('team scope filters legacy shops and groups without counting another reporter’s pending reply as mine', async () => {
  using fx = browser();
  fx.state.viewScope = 'group';
  fx.state.team = [
    row('fb_west', { author: 'Maya', group: 'West', isMine: false, status: 'needs_info' }),
    row('fb_east', { author: 'Liam', shop: 'East', isMine: false }),
  ];
  const handle = await fx.mount({ locale: 'en', reporterAssertion: assertion('lead') });
  await handle.open('history');
  const button = fx.get('[data-scope="team"]');
  expect(button.textContent).toBe('Group');
  button.click();
  await flush();
  expect(fx.shadow().querySelectorAll('.sb-hist-row')).toHaveLength(2);
  expect(fx.shadow().querySelectorAll('.sb-hist-row.needs-you')).toHaveLength(0);
  expect(handle.getState()).toEqual({ cartCount: 0, threadCount: 0, unreadCount: 0 });
  const filter = fx.role('shop-filter');
  expect(filter.querySelectorAll('option').map(el => el.textContent)).toEqual(['All groups', 'East', 'West']);
  for (const [group, author] of [['West', 'Maya'], ['East', 'Liam']] as const) {
    filter.value = group;
    filter.dispatchEvent(event('change'));
    expect(fx.shadow().querySelectorAll('.sb-hist-row')).toHaveLength(1);
    fx.get('.sb-hist-row').click();
    await flush();
    expect(fx.get('.sb-author-chip').textContent).toBe(author + ' · ' + group);
    fx.get('.sb-back').click();
  }
  fx.state.team = [row('req_team', { kind: 'requirement', isMine: false })];
  await handle.openRequirements();
  await flush();
  expect(fx.get('.sb-req-row').textContent).toContain('req_team');
  fx.state.viewScope = 'self';
  handle.setReporterAssertion(assertion('employee'));
  await flush();
  expect(fx.role('hist-scope-bar').style.display).toBe('none');
  expect(fx.role('hist-list').textContent).not.toContain('Maya');
});

test('request conversion preserves contributor names, escaped overrides and the request-only history filter', async () => {
  using fx = browser();
  const request = row('req_1', {
    kind: 'requirement', status: 'needs_info', isMine: true, author: 'Alice',
    contributors: ['Alice', 'Bob'], messageCount: 3,
  });
  const base = detail(request).messages[0]!;
  fx.state.threads = [row('fb_other', { kind: 'feedback' }), request];
  fx.state.details[request.id] = detail(request, {
    messages: [
      { ...base, author: 'Alice' }, { ...base, id: 'm2', author: 'Bob' },
      { ...base, id: 'm3', role: 'system', body: 'Converted to requirement. Add notes or files here anytime.' },
    ],
  });
  const handle = await fx.mount({
    mode: 'pill', locale: 'en', getContext: () => ({ user: 'Alice' }), strings: { launcherMark: 'Snap & <Tag>' },
  });
  expect(fx.get('[data-act="launcher-mark"]').textContent).toContain('Snap & <Tag>');
  expect(fx.shadow().querySelector('[data-act="launcher-mark"] tag')).toBeNull();
  fx.get('[data-act="launcher-req"]').click();
  await flush();
  const card = fx.get('.sb-req-row');
  expect(card.textContent).toContain('2 people');
  expect(card.textContent).toContain('Needs detail');
  card.click();
  await flush();
  expect(fx.shadow().querySelectorAll('.sb-entry-head strong').map(el => el.textContent)).toEqual(['Me', 'Bob']);
  fx.get('[data-act="view-in-requirements"]').click();
  await flush();
  expect(fx.active('history')).toBe(true);
  expect(fx.get('[data-kind-filter="requirement"]').classList.contains('active')).toBe(true);
  expect(fx.shadow().querySelectorAll('.sb-hist-row')).toHaveLength(1);
  expect(fx.role('hist-list').textContent).toContain(request.id);
  fx.get('[data-kind-filter="feedback"]').click();
  expect(fx.role('hist-list').textContent).toContain('fb_other');
  expect(handle.getState().threadCount).toBe(2);
});

test('active request window merges by id and freshest update before truncating', () => {
  const team = Array.from({ length: 15 }, (_, i) => row('req_' + i, {
    kind: 'requirement', status: 'in_progress', updatedAt: new Date(1000 * i).toISOString(),
  }));
  const mine = [row('req_10', { kind: 'requirement' }), row('feedback'), row('req_done', { kind: 'requirement', status: 'resolved' })];
  expect(selectActiveRequirements(mine, team).map(item => item.id)).toEqual([
    'req_10', 'req_14', 'req_13', 'req_12', 'req_11', 'req_9', 'req_8', 'req_7', 'req_6', 'req_5', 'req_4', 'req_3',
  ]);
});

test('history fetches only visible thumbnails, limits concurrency to four and releases cached URLs on sign-out', async () => {
  using fx = browser();
  const visible = new Map<Element, () => void>();
  using _observer = override(globalThis, 'IntersectionObserver', class {
    constructor(private cb: (entries: object[]) => void) {}
    observe(target: Element) { visible.set(target, () => this.cb([{ target, isIntersecting: true }])); }
    unobserve(target: Element) { visible.delete(target); }
    disconnect() { visible.clear(); }
  });
  fx.state.threads = Array.from({ length: 45 }, (_, i) => row('fb_' + i, { thumbAssetId: 'ast_' + i, evidenceCount: 1 }));
  fx.state.pause = 'asset';
  const handle = await fx.mount({ reporterAssertion: assertion('A') });
  await handle.open('history');
  await flush();
  expect(visible.size).toBe(45);
  expect(fx.state.assets).toBe(0);
  for (const enter of [...visible.values()].slice(0, 12)) enter();
  await flush();
  expect(fx.pending.size).toBe(4);
  fx.resume();
  await flush();
  expect(fx.state.assets).toBe(12);
  expect(fx.shadow().querySelectorAll('.sb-hist-thumb img')).toHaveLength(12);
  handle.setReporterAssertion(undefined);
  await flush();
  expect(new Set(fx.revoked).size).toBe(12);
});

test('file metadata controls image preview versus authenticated download', async () => {
  using fx = browser();
  const report = row('fb_image');
  const evidence = (ext: 'png' | 'pdf', mime: string) => ({
    id: 'ev_' + ext, kind: 'file' as const, route: '/', pageTitle: '附件', anchorLabel: 'spec.' + ext + ' · 105 KB',
    note: '', annotation: null, asset: {
      id: 'ast_' + ext, kind: 'attachment' as const, ext, mime,
      originalName: ext === 'png' ? 'image.png' : 'spec.pdf', sizeBytes: 107_520, createdAt: report.createdAt,
    },
  });
  fx.state.threads = [report];
  fx.state.details[report.id] = detail(report, {
    messages: [{
      ...detail(report).messages[0]!, body: '1. image.png · 105 KB',
      evidences: [evidence('png', 'image/png'), evidence('pdf', 'application/pdf')],
    }],
  });
  const auth = assertion('A');
  const handle = await fx.mount({ reporterAssertion: auth });
  await handle.openThread(report.id);
  await flush();
  expect(fx.get('.sb-ev-shot').textContent).toBe('上传图片 · 105 KB');
  expect(fx.shadow().querySelector('.sb-entry-body')).toBeNull();
  expect(fx.get('.sb-ev-shot img').getAttribute('loading')).toBe('lazy');
  expect(fx.requests('/v1/me/assets/ast_pdf')).toHaveLength(0);
  fx.get('.sb-ev-shot').click();
  await flush();
  expect(fx.get('.sb-lightbox img').src).toBe('blob:preview-1');
  fx.get('.sb-lightbox').click();
  fx.get('.sb-ev-file').click();
  await flush();
  for (const type of ['png', 'pdf']) {
    expect(fx.requests('/v1/me/assets/ast_' + type).map(c => c.assertion)).toEqual([auth]);
  }
});

test('source filter lives in the toolbar popover and release-note links work bidirectionally', async () => {
  using fx = browser();
  const userThread = row('fb_user', { source: 'user', status: 'resolved', releaseNoteId: '2026-12-15-schedule-kpi', title: '档期考核口径' });
  const delegatedThread = row('fb_agent', { source: 'delegated', status: 'open', title: '助手代报问题' });
  fx.state.threads = [userThread, delegatedThread];
  fx.state.details[userThread.id] = detail(userThread, { releaseNoteId: '2026-12-15-schedule-kpi' });

  const openedNotes: Array<{ noteId: string; threadId: string }> = [];
  const handle = await fx.mount({
    mode: 'menu',
    locale: 'zh',
    onOpenReleaseNote: (noteId, threadId) => openedNotes.push({ noteId, threadId }),
    resolveReleaseNote: (noteId) => noteId === '2026-12-15-schedule-kpi'
      ? { title: '示例分组汇总调整', date: '2026-12-15' }
      : null,
  });

  await handle.open('history');
  await flush();
  // No raw <select> inside the scrollable list
  expect(fx.role('hist-list').querySelector('select')).toBeNull();
  expect(fx.role('hist-source-wrap').style.display).toBe('inline-flex');
  expect(fx.shadow().querySelectorAll('.sb-hist-row')).toHaveLength(2);

  // Open source popover and filter to delegated
  fx.get('[data-act="hist-source"]').click();
  expect(fx.role('hist-source-menu').classList.contains('show')).toBe(true);
  const opts = fx.role('hist-source-menu').querySelectorAll('.sb-source-opt');
  expect(opts).toHaveLength(3);
  opts[2]!.click();
  expect(fx.shadow().querySelectorAll('.sb-hist-row')).toHaveLength(1);
  expect(fx.role('hist-list').textContent).toContain('助手代报问题');
  expect(fx.role('hist-source-label').textContent).toBe('助手代报');

  // Bidirectional release-note links
  const linked = handle.getReleaseNoteThreads();
  expect(linked['2026-12-15-schedule-kpi']?.map(t => t.id)).toEqual(['fb_user']);

  await handle.openThread(userThread.id);
  await flush();
  const linkBtn = fx.get('[data-act="open-release-note"]');
  expect(linkBtn.textContent).toContain('示例分组汇总调整');
  linkBtn.click();
  expect(openedNotes).toEqual([{ noteId: '2026-12-15-schedule-kpi', threadId: 'fb_user' }]);
});
