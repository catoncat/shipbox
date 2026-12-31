import { expect, test } from 'bun:test';
import { AcpRpcClient } from '../src/acp-client';
import { WorkerAccounts, workerAccountPicker, WorkerProviderError } from '../src/acp-worker-accounts';
import type { ExecutionResolverFn } from '../src/execution';
import { agyLauncher } from '../src/interactive-agent';
import { planWorker } from '../src/model-plan';
import { resolvePolicyForApp } from '../src/policy';
import { createSidecarSpec } from '../src/worker-sidecar';
import { mockAcp } from './mock-acp';
import { silentLogger, TestStore } from './worker-fixture';

const original = 'agy-thread';
const model = 'gemini-example';
const request = { cwd: '/worktree', model, agyResume: original };

test('AGY resumes before setting the model and sends the next prompt only to the requested thread', async () => {
  const fake = mockAcp(() => ({ text: 'done' }), { onResume: () => ({}) });
  const client = new AcpRpcClient({ spawnImpl: fake.spawnImpl, agyBin: '/mock/agy', homeDir: '/mock' });
  try {
    expect(await client.openSession(request)).toBe(original);
    await client.prompt([{ type: 'text', text: 'continue' }]);
    expect(fake.frames.map(f => f.method)).toEqual(['initialize', 'session/resume', 'session/set_model', 'session/prompt']);
    expect(fake.frames[1]?.params).toMatchObject({ cwd: request.cwd, sessionId: original, mcpServers: [] });
    expect(fake.frames[2]?.params).toMatchObject({ sessionId: original, modelId: model });
    expect(fake.prompts).toEqual([{ sessionId: original, promptText: 'continue' }]);
  } finally { await client.close(); }
});

test('AGY can rebuild only for an unsupported resume or a definite miss, never for another ID or an ambiguous failure', async () => {
  for (const problem of ['unsupported', 'conversation not found: agy-thread', 'session not found: another',
    'authentication required', 'permission denied', 'file not found', 'busy', 'different session']) {
    const fake = mockAcp(() => ({}), {
      onResume: problem === 'unsupported' ? undefined : () => {
        if (problem === 'different session') return { sessionId: 'different' };
        throw new Error(problem);
      },
    });
    const client = new AcpRpcClient({ spawnImpl: fake.spawnImpl, agyBin: '/mock/agy' });
    try {
      if (problem === 'unsupported' || problem === 'conversation not found: agy-thread') {
        expect(await client.openSession(request)).toBe('acp_sess_1');
        expect(fake.sessions).toHaveLength(1);
      } else {
        await expect(client.openSession(request)).rejects.toThrow();
        expect(fake.sessions).toHaveLength(0);
      }
      expect(fake.spawns).toHaveLength(1);
      expect(fake.prompts).toHaveLength(0);
    } finally { await client.close(); }
  }
});

test('handback pins the original AGY slot through sidecar dispatch and refuses quota failover or a mismatched hook', async () => {
  using store = new TestStore();
  const wo = store.seed('test', 'in_progress', { workerRunner: 'agy-acp', accountSlot: 7, workerModel: model, acpSessionId: original });
  const { dispatch } = resolvePolicyForApp({});
  const plan = planWorker(dispatch, wo, { handback: true });
  expect(plan).toMatchObject({ runner: 'agy-acp', resumeWorkerSession: original, resumeAccountSlot: 7 });
  expect(planWorker(dispatch, wo, { handback: true, runner: 'pi' }).resumeWorkerSession).toBeUndefined();
  expect(planWorker(dispatch, wo, { handback: true, model: 'gemini-other' }).resumeWorkerSession).toBeUndefined();
  const executionResolver: ExecutionResolverFn = ({ requiredSlot }) => ({ slot: requiredSlot ?? 8, launcherPath: '/mock/agy' });
  const opts = { ...plan, homeDir: '/mock', repoRoot: request.cwd, logger: silentLogger, store, executionResolver };
  const spec = createSidecarSpec(wo, opts, { dbPath: ':memory:' });
  expect(JSON.parse(JSON.stringify(spec))).toMatchObject({ resumeWorkerSession: original, resumeAccountSlot: 7 });
  const ctx = { wo, opts, accounts: new WorkerAccounts(), check: () => {} };
  const pick = workerAccountPicker(ctx);
  const account = await pick();
  expect(account.slot).toBe(7);
  await expect(pick({ account, error: new Error('authentication required') })).rejects.toThrow('authentication required');
  await expect(pick({ account, error: new WorkerProviderError('quota exceeded') })).rejects.toThrow('quota exceeded');
  expect((await workerAccountPicker(ctx, { purpose: 'review' })()).slot).toBe(8);
  expect(await agyLauncher(opts, { model, resumeSlot: 7 })).toBe('/mock/agy');
  const other = { ...opts, executionResolver: () => ({ slot: 8 }) };
  await expect(workerAccountPicker({ ...ctx, opts: other })()).rejects.toThrow('原 AGY 账号');
  await expect(agyLauncher(other, { model, resumeSlot: 7 })).rejects.toThrow('原 AGY 账号');
});

test('legacy slot hooks select the pinned AGY account for takeover and handback without touching account configuration', async () => {
  using store = new TestStore();
  const wo = store.seed('legacy', 'in_progress', { workerRunner: 'agy-acp', accountSlot: 7, workerModel: model, acpSessionId: original });
  const { dispatch } = resolvePolicyForApp({});
  const plan = planWorker(dispatch, wo, { handback: true });
  const executionResolver: ExecutionResolverFn = ({ excludeSlots }) => {
    const slot = [12, 7, 5].find(candidate => !excludeSlots?.has(candidate));
    return slot ? { slot, launcherPath: '/mock/account-' + slot } : { exhausted: true };
  };
  const opts = { ...plan, homeDir: '/mock', repoRoot: request.cwd, logger: silentLogger, store, executionResolver };
  const ctx = { wo, opts, accounts: new WorkerAccounts(), check: () => {} };
  expect((await workerAccountPicker(ctx)()).slot).toBe(7);
  expect(await agyLauncher(opts, { model, resumeSlot: 7 })).toBe('/mock/account-7');
  expect(await agyLauncher(opts, { model })).toBe('/mock/account-12');
  await expect(agyLauncher(opts, { model, resumeSlot: null })).rejects.toThrow('原 AGY 账号');
  await expect(workerAccountPicker({ ...ctx, opts: { ...opts, resumeAccountSlot: null } })()).rejects.toThrow('原 AGY 账号');
  await expect(workerAccountPicker({ ...ctx, opts: { ...opts, resumeAccountSlot: 44 } })()).rejects.toThrow();
});
