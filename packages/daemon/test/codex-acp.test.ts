import { expect, test } from 'bun:test';
import { CodexSteering, missingCodexThread, openCodexSession, type CodexReply } from '../src/codex-acp';
import { startOperatorNotePump } from '../src/operator-note-pump';
import { AcpRpcClient } from '../src/acp-client';
import { stopsForOwner } from '../src/worker-protocol';
import { mockAcp } from './mock-acp';
import { TestStore } from './worker-fixture';

test('a steer receipt is not delivery, even across prompt completion, until the exact thread and steer match', async () => {
  using store = new TestStore();
  const notes = store.operatorNotes;
  const steering = new CodexSteering();
  const sent = Promise.withResolvers<string>();
  const first = notes.add('job', 'one');
  let requests = 0;
  const stop = startOperatorNotePump({
    notes, workOrderId: 'job', intervalMs: 1,
    steer: blocks => steering.send(async (method, params) => {
      expect(method).toBe('_lody/session/steer');
      requests++;
      sent.resolve(String(params.steerId));
      return { outcome: 'injected' };
    }, 'session', blocks),
  });
  const id = await sent.promise;
  expect(id).toBeTruthy();
  steering.acknowledge('other', id);
  steering.acknowledge('session', 'other');
  const second = notes.add('job', 'two');
  await Bun.sleep(10);
  const drained = stop();
  expect(requests).toBe(1);
  expect(notes.pending('job')).toMatchObject([{ id: first.id, unconfirmed: true }, { id: second.id }]);
  steering.acknowledge('session', id);
  await drained;
  expect(notes.list('job')).toMatchObject([{ delivery: 'live' }, { delivery: null }]);
});

test('turn ended, uncertain result and early steer notification have different replay semantics', async () => {
  const steering = new CodexSteering();
  expect(await steering.send(async () => { throw new Error('No active Codex turn to steer'); }, 's', [])).toBe(false);
  await expect(steering.send(async (_, params) => {
    steering.acknowledge('s', String(params.steerId));
    return { outcome: 'unexpected' };
  }, 's', [])).rejects.toThrow('未确认');
  const unknown = steering.send(async () => { throw new Error('disconnected'); }, 's', []);
  steering.cancel();
  await expect(unknown).rejects.toThrow('未确认');
  expect(await steering.send(async (_, params) => {
    steering.acknowledge('s', String(params.steerId));
    return { outcome: 'injected' };
  }, 's', [])).toBe(true);
});

test('a changed account or directory cannot open a native thread, a missing rollout can rebuild, a lock cannot', async () => {
  const calls: string[] = [];
  let user = 'one@example.invalid';
  let problem = '';
  const request = async (method: string): Promise<CodexReply> => {
    calls.push(method);
    if (method === 'auth/status') return { state: 'authenticated', accounts: [{ active: true, email: user }] };
    if (method === 'session/resume' && problem) throw new Error(problem);
    return {
      sessionId: method === 'session/new' ? 'new' : undefined,
      configOptions: [{ id: 'model', currentValue: 'chosen' }, { id: 'mode', currentValue: 'read-only' }],
    };
  };
  const caps = { sessionCapabilities: { resume: {} } };
  const opts = { cwd: '/worktree', model: 'chosen' };
  const first = await openCodexSession(request, caps, opts);
  const resume = { sessionId: 'old', accountRef: first.accountRef };
  calls.length = 0;
  await expect(openCodexSession(request, caps, { ...opts, cwd: '/other', resume })).rejects.toThrow('账号');
  user = 'two@example.invalid';
  await expect(openCodexSession(request, caps, { ...opts, resume })).rejects.toThrow('账号');
  expect(calls).not.toContain('session/resume');
  expect(calls).not.toContain('session/new');
  user = 'one@example.invalid';
  problem = 'session locked';
  await expect(openCodexSession(request, caps, { ...opts, resume })).rejects.toThrow(problem);
  expect(calls).not.toContain('session/new');
  problem = 'no rollout found for thread id old';
  expect(await openCodexSession(request, caps, { ...opts, resume })).toMatchObject({ continuity: 'rebuilt', sessionId: 'new' });
  expect(missingCodexThread(new Error('ACP RPC error: thread not found: old'), 'old')).toBe(true);
  expect(missingCodexThread(new Error('ACP RPC error: thread not found: other'), 'old')).toBe(false);
});

test('Codex progress before a tool cannot hide a streamed request to stop for the owner', async () => {
  const fake = mockAcp(({ sendUpdate, sendToolCall }) => {
    sendUpdate('正在检查', undefined, 'progress');
    sendToolCall('git status');
    sendUpdate('```shipbox-', undefined, 'result');
    sendUpdate('worker\n{"version":1,"action":"needs_info","needsInfo":{"audience":"owner","body":"还需窄屏验证。"}}\n```', undefined, 'result');
    return {};
  }, { configOptions: [{ id: 'model', currentValue: 'chosen' }, { id: 'mode', currentValue: 'read-only' }] });
  const original = process.env.SHIPBOX_CODEX_BIN;
  process.env.SHIPBOX_CODEX_BIN = process.execPath;
  const client = new AcpRpcClient({ spawnImpl: fake.spawnImpl, codexAdapter: '/mock/adapter' });
  try {
    await client.openSession({ cwd: '/worktree', model: 'chosen' });
    const reply = await client.prompt([{ type: 'text', text: 'check' }]);
    expect(stopsForOwner(reply.text)).toBe(true);
  } finally {
    if (original === undefined) delete process.env.SHIPBOX_CODEX_BIN;
    else process.env.SHIPBOX_CODEX_BIN = original;
    await client.close();
  }
});

test('only Codex writers receive the paired customer root, including resume and rebuild', async () => {
  const seen: unknown[] = [];
  const request = async (method: string, params: Record<string, unknown>): Promise<CodexReply> => {
    if (method === 'auth/status') return { state: 'authenticated', accounts: [{ active: true, email: 'test@example.invalid' }] };
    if (method === 'session/resume' || method === 'session/new') seen.push([method, params._meta]);
    return { sessionId: 's', configOptions: [
      { id: 'model', currentValue: 'chosen' }, { id: 'mode', currentValue: params._meta ? 'agent' : 'read-only' },
    ] };
  };
  const caps = { sessionCapabilities: { resume: {} } };
  const opts = { cwd: '/worktree', model: 'chosen', customerWorkspace: '/customer/order' };
  await openCodexSession(request, caps, opts);
  const writer = { ...opts, writable: true };
  const resume = await openCodexSession(request, caps, writer);
  await openCodexSession(request, caps, { ...writer, resume });
  await openCodexSession(request, caps, { ...writer, resume: { ...resume, rebuild: true } });
  const meta = { additionalRoots: [opts.customerWorkspace] };
  expect(seen).toEqual([['session/new', undefined], ['session/new', meta], ['session/resume', meta], ['session/new', meta]]);
});
