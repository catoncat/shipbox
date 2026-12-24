import { expect, test } from 'bun:test';
import { assertion, browser, event, flush, image, options, row } from './browser';

const note = '[data-role="cart-list"] textarea';
const composer = '.sb-composer-box textarea';
const userA = assertion('A');
const userB = assertion('B');

for (const target of ['cart', 'reply']) {
  test(`switching account during ${target} upload discards the result and clears private UI`, async () => {
    using fx = browser();
    fx.state.accounts.A = [row('fb_A', { unread: true })];
    fx.state.accounts.B = [row('fb_B')];
    fx.state.pause = 'upload';
    const handle = await fx.mount({ reporterAssertion: userA });

    if (target === 'cart') {
      await handle.open('cart');
      fx.attach('cart-file', image(), image('another.png'));
      fx.input('[data-role="overall"]', 'A private note');
      fx.get('[data-role="cart-list"] .sb-thumb').click();
      expect(fx.get('.sb-lightbox img').getAttribute('src')).toBeTruthy();
      fx.role('cart-send').click();
    } else {
      await handle.openThread('fb_A');
      fx.attach('fu-file-in', image());
      fx.input(composer, 'A private reply');
      fx.role('fu-send').click();
    }
    await flush();
    expect(fx.pending.size).toBe(1);
    handle.setReporterAssertion(userB);
    fx.resume();
    await flush();

    expect(fx.requests('/v1/assets').map(call => call.assertion)).toEqual([userA]);
    expect(fx.requests('/v1/feedback')).toHaveLength(0);
    expect(fx.requests('/v1/me/feedback/fb_A/messages')).toHaveLength(0);
    expect(fx.get('.sb-lightbox img').getAttribute('src')).toBeNull();
    expect(fx.role('overall').value).toBe('');
    expect(fx.get(composer).value).toBe('');
    expect(handle.getState()).toEqual({ cartCount: 0, unreadCount: 0, threadCount: 1 });
    await handle.open('history');
    expect(fx.role('hist-list').textContent).toContain('fb_B');
    expect(fx.role('hist-list').textContent).not.toContain('fb_A');
  });
}

test('drafts survive remount and signed token refresh, isolated by app and reporter', async () => {
  using fx = browser();
  fx.state.accounts.A = [row('fb_A')];
  const a = await fx.mount({ reporterAssertion: userA });
  await a.open('cart');
  fx.get('[data-act="text"]').click();
  fx.input(note, 'A private note');
  a.setReporterAssertion(userB);
  expect(a.getState().cartCount).toBe(0);
  a.setReporterAssertion(userA);
  expect(fx.get(note).value).toBe('A private note');

  const other = await fx.mount({ appId: 'other', reporterAssertion: userA });
  expect(other.getState().cartCount).toBe(0);
  const back = await fx.mount({ reporterAssertion: userA });
  await back.open('cart');
  expect(fx.get(note).value).toBe('A private note');
  await back.openThread('fb_A');
  fx.get('[data-act="fu-mark"]').click();
  await flush();
  fx.get('[data-act="finish-target"]').click();
  await flush();
  expect(fx.active('detail')).toBe(true);
  fx.input(composer, 'More details');
  const refreshed = assertion('A', { ttlSeconds: 600 });
  const count = fx.calls.length;
  back.setReporterAssertion(refreshed);
  expect(fx.calls).toHaveLength(count);
  expect(fx.active('detail')).toBe(true);
  expect(fx.get(composer).value).toBe('More details');
  fx.role('fu-send').click();
  await flush();
  expect(fx.requests('/v1/me/feedback/fb_A/messages')).toMatchObject([
    { assertion: refreshed, token: null, payload: { body: 'More details' } },
  ]);
});

test('anonymous upload, submit and history share a token only up to sign-in when storage is unavailable', async () => {
  using fx = browser();
  Object.defineProperty(fx.window, 'localStorage', { get() { throw new Error('SecurityError'); } });
  const handle = await fx.mount();
  await handle.open('cart');
  fx.attach('cart-file', image());
  fx.input(note, 'Private browsing');
  fx.role('cart-send').click();
  await flush();
  expect(fx.requests('/v1/assets')[0]?.token).toBeNull();
  expect(fx.requests('/v1/feedback')[0]?.token).toBe('anonymous-token');
  expect(fx.requests('/v1/me/feedback').at(-1)?.token).toBe('anonymous-token');
  expect(fx.active('detail')).toBe(true);
  handle.setReporterAssertion(userA);
  await flush();
  expect(fx.requests('/v1/me/feedback').at(-1)).toMatchObject({ assertion: userA, token: null });
  handle.setReporterAssertion(undefined);
  await flush();
  expect(fx.requests('/v1/me/feedback').at(-1)).toMatchObject({ assertion: null, token: null });
});

test('unsent idea text survives a reload, stays with its reporter and is gone once sent', async () => {
  using fx = browser();
  let handle = await fx.mount({ reporterAssertion: assertion('A') });
  await handle.openRequirements();
  fx.input('[data-role="req-title"]', 'Birthday list');
  fx.input('[data-role="req-body"]', 'Show clients with a birthday this week');
  handle = await fx.mount({ reporterAssertion: assertion('A') });
  expect(fx.role('req-body').value).toBe('Show clients with a birthday this week');
  handle.setReporterAssertion(assertion('B'));
  expect(fx.role('req-title').value + fx.role('req-body').value).toBe('');
  handle.setReporterAssertion(assertion('A'));
  expect(fx.role('req-title').value).toBe('Birthday list');

  await handle.openRequirements();
  fx.state.pause = 'submit';
  fx.role('req-send').click();
  await flush();
  handle.setReporterAssertion(assertion('B'));
  fx.input('[data-role="req-body"]', 'B is still writing');
  fx.resume();
  await flush();
  expect(fx.role('req-body').value).toBe('B is still writing');
  handle.setReporterAssertion(assertion('A'));
  expect(fx.role('req-body').value).toBe('');
});

test('undo and redo own preview URLs until the last reference is gone', async () => {
  using fx = browser();
  const handle = await fx.mount({ reporterAssertion: userA });
  await handle.open('cart');
  const undo = (shiftKey = false) => fx.window.dispatchEvent(event('keydown', { key: 'z', metaKey: true, shiftKey }));
  const addText = () => fx.get('[data-act="text"]').click();
  fx.attach('cart-file', image());
  undo();
  expect(handle.getState().cartCount).toBe(0);
  undo(true);
  expect(fx.get('.sb-thumb img').getAttribute('src')).toBe('blob:preview-1');
  undo();
  expect(fx.revoked).toEqual([]);
  addText();
  expect(fx.revoked).toEqual(['blob:preview-1']);

  fx.attach('cart-file', image());
  fx.shadow().querySelectorAll('[data-role="cart-list"] .sb-link-btn.danger').at(-1)!.click();
  expect(fx.revoked).toHaveLength(1);
  for (let i = 0; i < 51; i++) addText();
  expect(fx.revoked).toEqual(['blob:preview-1', 'blob:preview-2']);
  fx.attach('cart-file', image());
  handle.setReporterAssertion(userB);
  await handle.open('cart');
  fx.attach('cart-file', image());
  undo();
  handle.destroy();
  expect(fx.revoked).toEqual(['blob:preview-1', 'blob:preview-2', 'blob:preview-3', 'blob:preview-4']);
});

test('script boot honours cancellation and queued identity, explicit remount drops it and preserves subscriptions', async () => {
  using fx = browser();
  const script = fx.document.createElement('script');
  script.src = options.endpoint + '/widget.js';
  Object.assign(script.dataset, { app: options.appId, key: 'key', assertion: userA, mode: 'menu', locale: 'en' });
  fx.document.currentScript = script as never;
  fx.document.readyState = 'loading';
  const load = (key: string) => import(`../src/auto-script.ts?${key}`);
  await load('cancelled');
  fx.window.ShipboxFeedback!.destroy();
  fx.document.dispatchEvent(event('DOMContentLoaded'));
  expect(fx.calls).toHaveLength(0);

  fx.state.accounts.B = [row('fb_B', { unread: true })];
  const { resolveScriptEndpoint } = await load('identity');
  expect(resolveScriptEndpoint({ src: options.endpoint + '/proxy/widget.js?v=1', dataset: {} }))
    .toBe(options.endpoint + '/proxy');
  const api = fx.window.ShipboxFeedback!;
  const unread: number[] = [];
  const unsubscribe = api.subscribe(state => unread.push(state.unreadCount));
  api.setReporterAssertion(userB);
  await api.open();
  await api.openRequirements();
  fx.document.readyState = 'interactive';
  fx.document.dispatchEvent(event('DOMContentLoaded'));
  await flush();
  expect(fx.active('req')).toBe(true);
  expect(fx.state.captures).toBe(0);
  expect(fx.calls[0]?.assertion).toBe(userB);
  expect(unread.at(-1)).toBe(1);

  api.setReporterAssertion(userA);
  await api.open('cart');
  expect(fx.active('cart')).toBe(true);
  api.mount(options);
  await flush();
  expect(fx.calls.at(-1)?.assertion).toBeNull();
  expect(unread.at(-1)).toBe(0);
  unsubscribe();
  api.destroy();
  expect(fx.document.body.querySelector('[data-shipbox-root]')).toBeNull();
});

test('a late acknowledgement only consumes the submitted account’s draft, even with opaque credentials', async () => {
  using fx = browser();
  const handle = await fx.mount({ reporterAssertion: 'opaque-private-A' });
  fx.state.pause = 'submit';
  await handle.open('history');
  fx.get('[data-act="hist-text"]').click();
  fx.input(note, 'First account');
  fx.role('cart-send').click();
  await flush();
  expect(fx.pending.size).toBe(1);
  handle.setReporterAssertion('opaque-private-B');
  await handle.open('cart');
  fx.get('[data-act="text"]').click();
  fx.input(note, 'Second account');
  fx.resume();
  await flush();
  expect(fx.active('cart')).toBe(true);
  expect(fx.get(note).value).toBe('Second account');
  expect([...fx.localStorage.keys()].join()).not.toContain('opaque-private');
  handle.setReporterAssertion('opaque-private-A');
  expect(handle.getState().cartCount).toBe(0);
  handle.setReporterAssertion('opaque-private-B');
  expect(fx.get(note).value).toBe('Second account');
});
