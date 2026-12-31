import { expect, test } from 'bun:test';
import { parseFeedbackSubmission } from '../../core/src/validation';
import { assertion, browser, event, flush, image, row } from './browser';

type Browser = ReturnType<typeof browser>;
const pointer = (type: string, clientX: number, clientY: number) => event(type, { clientX, clientY, button: 0 });
function mark(fx: Browser) {
  fx.get('.sb-stage').dispatchEvent(pointer('pointerdown', 100, 100));
  fx.window.dispatchEvent(pointer('pointermove', 260, 220));
  fx.window.dispatchEvent(pointer('pointerup', 260, 220));
}
function submission(fx: Browser) {
  return parseFeedbackSubmission(fx.requests('/v1/feedback').at(-1)?.payload);
}

test('blank cards and unannotated images stay local until a meaningful batch can cross the intake boundary', async () => {
  using fx = browser();
  const handle = await fx.mount();
  await handle.open('cart');
  fx.get('[data-act="text"]').click();
  fx.role('cart-send').click();
  expect(fx.get('.sb-cart-note').classList.contains('sb-invalid')).toBe(true);
  fx.attach('cart-file', image());
  fx.role('cart-send').click();
  await flush();
  expect(fx.uploads).toEqual([]);
  expect(fx.requests('/v1/feedback')).toHaveLength(0);

  const note = fx.shadow().querySelectorAll('.sb-cart-note')[1]!;
  note.value = 'Tomorrow’s schedule is blank';
  note.dispatchEvent(event('input'));
  fx.role('cart-send').click();
  await flush();
  expect(fx.uploads).toEqual(['bug.png']);
  expect(submission(fx)).toMatchObject({
    route: '/dashboard', message: note.value, items: [{ kind: 'file', assetId: 'ast_1' }],
  });
  expect(handle.getState().cartCount).toBe(0);
  expect(fx.revoked).toEqual(['blob:preview-1']);
  expect(fx.active('detail')).toBe(true);

  Object.assign(fx.window.location, { search: '?id=92&tab=by_person&token=private', hash: '#list?key=private' });
  await handle.open('cart');
  fx.get('[data-act="text"]').click();
  const text = 'Please add a photographer filter';
  fx.input('[data-role="overall"]', text);
  fx.role('cart-send').click();
  await flush();
  const route = '/dashboard?tab=by_person#list';
  expect(submission(fx)).toMatchObject({ message: text, route, items: [{ kind: 'text', route, note: text }] });
});

test('default placeholder and punctuation cannot create feedback, requirements or replies', async () => {
  using fx = browser();
  fx.state.threads = [row('fb_existing')];
  const handle = await fx.mount();
  const placeholder = '1. 纯文字想法';
  await handle.open('cart');
  fx.get('[data-act="text"]').click();
  fx.input('.sb-cart-note', placeholder);
  fx.input('[data-role="overall"]', '...');
  fx.role('cart-send').click();
  await handle.openRequirements();
  fx.input('[data-role="req-body"]', placeholder);
  fx.role('req-send').click();
  await handle.openThread('fb_existing');
  fx.input('.sb-composer-box textarea', placeholder);
  fx.role('fu-send').click();
  await flush();
  expect(fx.requests('/v1/feedback')).toHaveLength(0);
  expect(fx.requests('/v1/me/feedback/fb_existing/messages')).toHaveLength(0);
  expect(fx.get('.sb-toast').textContent).toContain('补充说明');
});

test('in menu mode the host button marks the page in one tap, without a floating button, and blank space can be marked', async () => {
  using fx = browser();
  const handle = await fx.mount({ mode: 'menu' });
  expect(fx.get('.sb-launcher').style.display).toBe('none');
  await handle.open('mark');
  await flush();
  expect(fx.get('.sb-stage').classList.contains('show')).toBe(true);
  // Before any annotation is added, the top dock hides the drafts button and shows a clear cancel label.
  expect(fx.get('.sb-dock [data-act="sheet"]').style.display).toBe('none');
  expect(fx.get('.sb-dock [data-act="close"]').textContent).toContain('取消');
  // Pressing Escape with no drafts closes marking cleanly instead of leaving a lingering toolbar.
  fx.window.dispatchEvent(event('keydown', { key: 'Escape' }));
  expect(fx.get('.sb-dock').classList.contains('show')).toBe(false);
  expect(fx.get('.sb-stage').classList.contains('show')).toBe(false);

  await handle.open('mark');
  await flush();
  fx.get('.sb-stage').dispatchEvent(pointer('pointerdown', 5, 5));
  fx.window.dispatchEvent(pointer('pointerup', 5, 5));
  fx.input('.sb-pop textarea', 'The totals row is missing');
  fx.get('[data-act="send-now"]').click();
  await flush();
  expect(submission(fx)).toMatchObject({ route: '/dashboard', message: 'The totals row is missing', items: [{ kind: 'frame' }] });
});

test('marking toolbar drafts button only tracks current annotations while pill keeps my-feedback separate', async () => {
  using fx = browser();
  const handle = await fx.mount({ mode: 'pill' });
  expect(fx.get('[data-act="launcher-sheet"]').textContent).toContain('我的反馈');
  await handle.open('mark');
  await flush();
  expect(fx.get('.sb-dock [data-act="sheet"]').style.display).toBe('none');
  mark(fx);
  fx.input('.sb-pop textarea', 'Button misaligned');
  fx.get('[data-act="save"]').click();
  await flush();
  expect(fx.get('.sb-dock [data-act="sheet"]').style.display).toBe('inline-flex');
  expect(fx.get('.sb-dock [data-act="sheet"]').textContent).toContain('待发送');
  fx.get('.sb-dock [data-act="sheet"]').click();
  expect(fx.active('cart')).toBe(true);
  fx.get('.sb-close-x').click();
  fx.get('.sb-dock [data-act="close"]').click();
  // Even with a pending draft, the launcher's "我的反馈" entry stays dedicated to history.
  expect(fx.get('[data-act="launcher-sheet"]').textContent).toContain('我的反馈');
  fx.get('[data-act="launcher-sheet"]').click();
  expect(fx.active('history')).toBe(true);
});

test('requirement attachments and markup stay separate from feedback, admins-only applies to one request', async () => {
  using fx = browser();
  const handle = await fx.mount({
    mode: 'pill', reporterAssertion: assertion('A', { memberOf: ['Network'] }),
  });
  await handle.openRequirements();
  expect(fx.state.captures).toBe(0);
  const audience = fx.get('[data-pane="req"] [data-role="audience"]');
  expect(audience.hidden).toBe(false);
  audience.click();
  expect(audience.getAttribute('aria-pressed')).toBe('true');

  fx.attach('req-file', new File(['# plan'], 'plan.md'), new File(['PK'], 'spec.docx'));
  fx.window.dispatchEvent(event('paste', {
    clipboardData: { items: [{ type: 'image/png', getAsFile: () => image('diagram.png') }] },
  }));
  fx.get('[data-act="req-mark"]').click();
  await flush();
  mark(fx);
  fx.get('[data-act="finish-target"]').click();
  await flush();
  expect(handle.getState().cartCount).toBe(0);
  expect(fx.active('req')).toBe(true);
  expect(fx.shadow().querySelectorAll('[data-role="req-staged"] .sb-staged-item')).toHaveLength(4);
  fx.input('[data-role="req-title"]', 'Custom labels');
  fx.input('[data-role="req-body"]', 'Filter clients by purchase preference');
  fx.role('req-send').click();
  await flush();
  expect(fx.uploads).toEqual(['plan.md', 'spec.docx', 'diagram.png']);
  expect(submission(fx)).toMatchObject({
    kind: 'requirement', adminsOnly: true, title: 'Custom labels', message: 'Filter clients by purchase preference',
  });
  expect(submission(fx).items?.[3]?.annotation).toBeDefined();
  expect(fx.active('detail')).toBe(true);
  expect(fx.role('req-body').value).toBe('');
  expect(fx.revoked).toEqual(['blob:preview-1']);
  expect(audience.getAttribute('aria-pressed')).toBe('false');
  handle.setReporterAssertion(assertion('boss', { viewScope: 'all', memberOf: [] }));
  expect(audience.hidden).toBe(true);
});

test('stale captures and delayed screenshots cannot replace the new view or re-enable the current mark button', async () => {
  using fx = browser();
  const handle = await fx.mount();
  await handle.open();
  expect(fx.active('history')).toBe(true);
  expect(fx.state.captures).toBe(0);
  fx.state.pause = 'capture';
  fx.get('[data-act="hist-mark"]').click();
  // Normal mark opens the live transparent stage immediately (<1 frame) while capture runs behind it.
  expect(fx.get('.sb-stage').classList.contains('show')).toBe(true);
  await handle.open('history');
  expect(fx.get('.sb-stage').classList.contains('show')).toBe(false);

  // When an ephemeral popup/menu is open, stage waits for freeze capture first so the popup cannot close prematurely.
  const popupMenu = fx.document.createElement('div');
  popupMenu.setAttribute('role', 'menu');
  popupMenu.getBoundingClientRect = () => ({
    left: 200, top: 120, right: 360, bottom: 260, width: 160, height: 140, x: 200, y: 120, toJSON() {},
  });
  fx.document.body.appendChild(popupMenu);

  fx.get('[data-act="hist-mark"]').click();
  expect(fx.pending.size).toBe(2);
  const [stale] = fx.pending;
  stale!();
  await flush();
  expect(fx.get('[data-mode="mark"]').disabled).toBe(true);
  expect(fx.get('.sb-stage').classList.contains('show')).toBe(false);
  fx.resume();
  await flush();
  expect(fx.get('.sb-stage').classList.contains('show')).toBe(true);
  expect(fx.get('[data-mode="mark"]').disabled).toBe(false);
  popupMenu.remove();

  fx.get('[data-act="delay"]').click();
  expect(fx.get('.sb-countdown').classList.contains('show')).toBe(true);
  await handle.open();
  for (const selector of ['.sb-countdown', '.sb-stage', '.sb-dock']) {
    expect(fx.get(selector).classList.contains('show')).toBe(false);
  }
});

test('hover highlight, single-click snap on frozen popups, and one-click send-now submit directly', async () => {
  using fx = browser();
  const menu = fx.document.createElement('div');
  menu.setAttribute('role', 'menu');
  menu.getBoundingClientRect = () => ({
    left: 180, top: 100, right: 360, bottom: 240, width: 180, height: 140, x: 180, y: 100, toJSON() {},
  });
  const item = fx.document.createElement('button');
  item.setAttribute('role', 'menuitem');
  item.textContent = '导出月度报表';
  item.getBoundingClientRect = () => ({
    left: 190, top: 120, right: 340, bottom: 156, width: 150, height: 36, x: 190, y: 120, toJSON() {},
  });
  menu.appendChild(item);
  fx.document.body.appendChild(menu);

  const handle = await fx.mount();
  await handle.open('mark');
  // Simulate the live dropdown closing right after the screen is frozen.
  menu.remove();

  const stage = fx.get('.sb-stage');
  stage.dispatchEvent(event('pointermove', { target: stage, clientX: 240, clientY: 135 }));
  expect(fx.get('.sb-hover-target').classList.contains('show')).toBe(true);
  expect(fx.get('.sb-hover-target').textContent).toContain('导出月度报表');

  // Single-click without dragging snaps a box around the frozen menu item and opens the popover.
  stage.dispatchEvent(event('pointerdown', { target: stage, clientX: 240, clientY: 135, button: 0 }));
  fx.window.dispatchEvent(pointer('pointerup', 240, 135));
  expect(fx.get('.sb-pop').classList.contains('show')).toBe(true);
  expect(fx.get('.sb-pop-anchor').textContent).toBe('导出月度报表');

  // Empty send-now highlights invalid textarea without losing the box; filled send-now submits in one click.
  fx.get('[data-act="send-now"]').click();
  expect(fx.get('.sb-pop textarea').classList.contains('sb-invalid')).toBe(true);
  expect(fx.requests('/v1/feedback')).toHaveLength(0);

  fx.input('.sb-pop textarea', '点导出没有反应');
  fx.get('[data-act="send-now"]').click();
  await flush();
  expect(fx.requests('/v1/feedback')).toHaveLength(1);
  expect(submission(fx)).toMatchObject({
    message: '点导出没有反应',
    items: [{ anchorLabel: '导出月度报表', note: '点导出没有反应' }],
  });
  expect(handle.getState().cartCount).toBe(0);
  expect(fx.active('detail')).toBe(true);
  expect(fx.get('.sb-entry.system .sb-sys-body').textContent).toContain('反馈已保存');
});

test('keyboard save never submits, abandoning a resize or drag releases listeners and the draft stays local', async () => {
  using fx = browser();
  const handle = await fx.mount({ mode: 'pill' });
  await handle.open();
  mark(fx);
  const popover = fx.input('.sb-pop textarea', 'Missing orders');
  popover.dispatchEvent(event('keydown', { key: 'Enter', metaKey: true }));
  await flush();
  expect(fx.get('.sb-pop').classList.contains('show')).toBe(false);
  expect(handle.getState().cartCount).toBe(1);
  expect(fx.requests('/v1/feedback')).toHaveLength(0);
  const box = fx.get('.sb-box');
  box.dispatchEvent(event('pointerdown', { target: fx.get('.sb-resize-se'), clientX: 260, clientY: 220, button: 0 }));
  expect(fx.listenerCount('pointermove')).toBe(1);
  fx.get('[data-mode="browse"]').click();
  expect(fx.listenerCount('pointermove')).toBe(0);
  await handle.open('mark');
  fx.get('.sb-box').dispatchEvent(pointer('pointerdown', 110, 110));
  fx.window.dispatchEvent(pointer('pointermove', 150, 170));
  expect(fx.listenerCount('pointermove')).toBe(1);
  handle.destroy();
  for (const type of ['pointermove', 'pointerup', 'pointercancel', 'paste', 'keydown', 'focus', 'error', 'unhandledrejection']) {
    expect(fx.listenerCount(type)).toBe(0);
  }
});

test('a rejected request keeps its id for retries, edits invalidate it and double-click cannot submit twice', async () => {
  using fx = browser();
  const handle = await fx.mount({ reporterAssertion: assertion('A') });
  await handle.openRequirements();
  const send = fx.role('req-send');
  const body = fx.input('[data-role="req-body"]', 'Report broken export');
  fx.state.rejectSubmission = 403;
  send.click();
  await flush();
  expect(fx.get('.sb-toast').textContent).toContain('身份校验失败');
  expect(body.value).toBe('Report broken export');
  const first = submission(fx);
  expect(first.clientMessageId).toBeTruthy();
  expect(first.viewport).toMatchObject({ width: 1280, height: 800, dpr: 1 });

  fx.state.rejectSubmission = 429;
  send.click();
  await flush();
  expect(submission(fx).clientMessageId).toBe(first.clientMessageId);
  fx.state.rejectSubmission = 0;
  fx.input('[data-role="req-body"]', 'Only PDF export is broken');
  send.click();
  send.click();
  await flush();
  expect(fx.requests('/v1/feedback')).toHaveLength(3);
  expect(submission(fx).message).toBe('Only PDF export is broken');
  expect(submission(fx).clientMessageId).not.toBe(first.clientMessageId);
  expect(body.value).toBe('');
});
