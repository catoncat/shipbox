import { afterEach, expect, test } from 'bun:test';
import type { InboxAdminClient } from '../src/inbox-client';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { claimWorkOrderExecution } from '../src/work-order-transitions';
import { prepareWorkerPromptContext } from '../src/worker-prompt';
import { createTestHarness, REAL_PNG_BYTES } from './helpers';
import { mockAcp } from './mock-acp';
import { attachment, inbox, initGitRepo, makeFeedback, report, silentLogger, TestStore } from './worker-fixture';

const { makeTempDir, cleanupAll } = createTestHarness();
afterEach(cleanupAll);
type Context = Awaited<ReturnType<typeof prepareWorkerPromptContext>>;

function session(store: TestStore, client: InboxAdminClient | null = null) {
  const homeDir = makeTempDir('worker-handback');
  const { id } = store.seed('returns', 'queued', client ? { primaryThreadId: 'main', threadIds: ['main', 'linked'] } : {});
  const wo = claimWorkOrderExecution(store, id, {
    ownerKind: 'sidecar', trigger: 'initial', expectedEpoch: 0, status: 'in_progress', acpSessionId: 'original',
  });
  const prepare = (resumeWorkerSession = 'original') => prepareWorkerPromptContext({
    wo, homeDir, store, repoRoot: homeDir, worktreePath: homeDir, branchName: 'test', allowAutoShip: false,
    catalog: [], inbox: client, resumeWorkerSession,
  });
  const accept = ({ handback, noteIds }: Context) => {
    store.runs.recordExecution(wo.activeRunId!, {
      runner: 'pi', transport: 'cli', requested: 'test', model: 'test', accountRef: null,
      cwd: homeDir, mode: 'worker', inputHash: 'input', cursor: handback.cursor, continuity: 'resumed',
    });
    for (const noteId of noteIds) store.operatorNotes.markDelivered(noteId, 'next_round');
  };
  return { id, prepare, accept };
}

function delta({ handback }: Context) {
  const first = handback.delta?.[0];
  if (first?.type !== 'text') throw new Error('Missing handback text');
  return first.text;
}

test('only the acknowledged conversation gets a delta, including corrections and answers arriving after preparation', async () => {
  using store = new TestStore();
  const { prepare, accept, id } = session(store);
  const notes = store.operatorNotes;
  const long = '细节'.repeat(450) + '旧决定按周统计。';
  notes.add(id, long, undefined, undefined, ['weekly.pdf']);
  const proposal = store.discussions.ask({ workOrderId: id, question: '只讨论能否按月统计。' });
  const first = await prepare();
  expect(first.handback.delta).toBeUndefined();
  expect(first.promptText).toContain(long);
  expect(JSON.stringify(first.handback.cursor)).not.toMatch(/旧决定|weekly.pdf|只讨论/);

  const correction = notes.add(id, '更正为每两周统计。', undefined, undefined, ['fortnight.pdf']);
  notes.markSending([correction], true);
  store.discussions.answer(proposal.id, { answer: '按月是提议，未采纳。' });
  accept(first);
  const pending = await prepare();
  expect(pending.noteIds).toEqual([correction.id]);
  const text = delta(pending);
  expect(text).toContain(correction.body);
  expect(text).toContain('fortnight.pdf');
  expect(text).toContain('送达未确认');
  expect(text).toContain('只讨论能否按月统计。');
  expect(text).toContain('按月是提议，未采纳。');
  expect(text).not.toMatch(/旧决定|weekly.pdf|RUNTIME OVERRIDE/);
  expect(delta(await prepare())).toContain(correction.body);
  accept(pending);
  expect(delta(await prepare())).not.toMatch(/每两周|按月|fortnight.pdf/);

  const fresh = await prepare('other-session');
  expect(fresh.handback.delta).toBeUndefined();
  expect(fresh.promptText).toContain(long);
  expect(fresh.promptText).toContain('weekly.pdf');
  expect(fresh.promptText).toContain(correction.body);
  expect(fresh.promptText).toContain('fortnight.pdf');
});

test('feedback deltas survive inbox read-ahead, a temporary outage and edits under an existing message ID', async () => {
  using store = new TestStore();
  const messages = [report('m1', '原始报告', { evidences: [attachment('first', 'png')] })];
  const linked = [report('l1', '关联问题')];
  let offline = false;
  const { id, prepare, accept } = session(store, inbox({
    getFeedback: async key => offline ? null : makeFeedback(key, {
      message: key === 'main' ? '原始报告' : '关联问题', messages: key === 'main' ? messages : linked,
    }),
    downloadAssetBytes: async key => ({
      bytes: key === 'first' ? REAL_PNG_BYTES : Uint8Array.of(1, 2, 3), mime: 'image/png',
    }),
  }));
  const first = await prepare();
  expect(first.promptBlocks).toHaveLength(2);
  accept(first);
  offline = true;
  const outage = await prepare();
  expect(delta(outage)).toContain('unavailable');
  expect(delta(outage)).not.toContain('(removed)');
  accept(outage);

  messages.push(report('m2', '补充规则', { evidences: [attachment('second', 'png'), attachment('spec', 'pdf')] }));
  linked.push(report('l2', '关联补充'));
  store.recordThreadMessage(id, 'main', 'm2');
  const queued = store.operatorNotes.add(id, '关联补充', undefined, 'linked');
  offline = false;
  const restored = await prepare();
  expect(delta(restored)).not.toMatch(/原始报告|关联问题/);
  expect(delta(restored)).toContain('补充规则');
  expect(delta(restored).split('关联补充')).toHaveLength(2);
  expect(restored.noteIds).toEqual([queued.id]);
  expect(delta(restored)).toContain('spec.pdf');
  expect(restored.handback.delta).toHaveLength(2);
  expect(restored.handback.delta?.slice(1)).toEqual(restored.promptBlocks.slice(2));
  expect(JSON.stringify(restored.handback.cursor)).not.toMatch(/原始报告|关联补充|iVBORw0KGgo/);
  accept(restored);
  const unchanged = await prepare();
  expect(unchanged.handback.delta).toHaveLength(1);
  expect(delta(unchanged)).not.toMatch(/补充规则|关联补充|spec.pdf/);

  linked[1] = report('l2', '关联更正');
  const edited = await prepare();
  expect(delta(edited)).toContain('关联更正');
  expect(delta(edited)).toContain('corrected');
  expect(delta(edited)).not.toMatch(/关联补充|补充规则|原始报告/);
  expect(edited.handback.delta).toHaveLength(1);
});

test('the worker records follow-up receipts, resumes with changes and rebuilds once with the complete order', async () => {
  using store = new TestStore();
  const homeDir = makeTempDir('handback-ack');
  const repoRoot = homeDir + '/repo';
  initGitRepo(repoRoot);
  const { id } = store.seed('refund', 'queued', { triageRoute: 'auto_acp' });
  store.operatorNotes.add(id, '退款按自然日统计。');
  let available = true;
  const fake = mockAcp(({ turn }) => {
    if (turn === 3) return { text: '⚠ UNAVAILABLE (code 503): temporary outage' };
    if (turn === 1) store.operatorNotes.add(id, '中途补充，排除未付款单。');
    const needsInfo = { audience: 'owner', body: '需确认退款时间范围。', quickReplies: ['本周', '上周'] };
    return { text: ['```shipbox-worker', JSON.stringify({ version: 1, action: 'needs_info', needsInfo }), '```'].join('\n') };
  }, {
    onResume(sessionId) {
      if (!available) throw new Error('conversation not found: ' + sessionId);
      return { sessionId };
    },
  });
  const manager = new AcpWorkerManager({
    homeDir, logger: silentLogger, spawnImpl: fake.spawnImpl, executionResolver: () => ({ slot: 1, bin: 'agy' }),
  });
  const run = async (resumeWorkerSession?: string) => {
    const result = await manager.runWorkOrder(store.getWorkOrder(id)!, {
      repoRoot, store, logger: silentLogger, resumeWorkerSession, resumeAccountSlot: resumeWorkerSession ? 1 : undefined,
    });
    expect(result.workOrder.workerError).toBeNull();
    expect(result.workOrder.status).toBe('needs_human');
    return result.workOrder.acpSessionId!;
  };
  try {
    const original = await run();
    expect(fake.prompts).toHaveLength(2);
    expect(fake.prompts[1]?.promptText).toContain('排除未付款单');
    expect(store.operatorNotes.pending(id)).toHaveLength(0);
    store.operatorNotes.add(id, '本周，仅看华南。');
    expect(await run(original)).toBe(original);
    const next = fake.prompts[2]!.promptText;
    expect(next).toContain('本周，仅看华南。');
    const retry = fake.prompts[3]!;
    expect(retry.sessionId).toBe(original);
    expect(retry.promptText).toContain('上次回复中断');
    expect(retry.promptText).not.toMatch(/仅看华南|按自然日|RUNTIME OVERRIDE/);
    expect(next).not.toMatch(/按自然日|排除未付款单|确认退款时间范围|RUNTIME OVERRIDE/);
    expect(store.runs.executionForSession(id, original)).toMatchObject({ continuity: 'resumed', inputKind: 'delta' });

    available = false;
    const rebuilt = await run(original);
    expect(rebuilt).not.toBe(original);
    expect(fake.prompts).toHaveLength(5);
    expect(fake.prompts[4]?.promptText).toContain('按自然日');
    expect(fake.prompts[4]?.promptText).toContain('排除未付款单');
    expect(fake.prompts[4]?.promptText).toContain('仅看华南');
    expect(store.runs.executionForSession(id, rebuilt)).toMatchObject({ continuity: 'rebuilt', inputKind: 'full' });
  } finally { await manager.dispose(); }
});

test('an account replacement gets a decision delivered during the failed attempt', async () => {
  using store = new TestStore();
  const homeDir = makeTempDir('handback-account');
  const repoRoot = homeDir + '/repo';
  initGitRepo(repoRoot);
  const order = store.seed('refund', 'queued', { triageRoute: 'auto_acp' });
  const fake = mockAcp(({ turn }) => {
    if (turn === 1) {
      const correction = store.operatorNotes.add(order.id, '仅保留已确认的退款。');
      store.operatorNotes.markDelivered(correction.id, 'live');
      return { text: '⚠ Third-party quota reached. Please switch to Gemini models.' };
    }
    const needsInfo = { audience: 'owner', body: '统计哪一天？', quickReplies: ['今天', '昨天'] };
    return { text: ['```shipbox-worker', JSON.stringify({ version: 1, action: 'needs_info', needsInfo }), '```'].join('\n') };
  });
  const manager = new AcpWorkerManager({
    homeDir, logger: silentLogger, spawnImpl: fake.spawnImpl,
    executionResolver: ctx => ({ slot: ctx.excludeSlots?.has(1) ? 2 : 1, bin: 'agy', model: 'gemini-2.5-flash' }),
  });
  try {
    const { workOrder } = await manager.runWorkOrder(order, { repoRoot, store, logger: silentLogger });
    expect(workOrder.workerError).toBeNull();
    expect(fake.prompts).toHaveLength(2);
    expect(fake.prompts[1]?.sessionId).not.toBe(fake.prompts[0]?.sessionId);
    expect(fake.prompts[1]?.promptText).toContain('仅保留已确认的退款。');
    expect(store.runs.executionForSession(order.id, workOrder.acpSessionId!)?.cursor?.note).toBeGreaterThan(0);
  } finally { await manager.dispose(); }
});
