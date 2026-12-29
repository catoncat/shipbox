import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { backUpDaemon, listDaemonBackups, restoreDaemon } from '../src/daemon-backup';
import { forgetDeletedFeedback, rememberDeletion } from '../src/forget';
import { ERASED_TITLE } from '../src/store-erase';
import { DaemonStore, resolveDaemonDbPath } from '../src/store';
import { claimWorkOrderExecution, transitionWorkOrder } from '../src/work-order-transitions';
import { defaultExecCmd } from '../src/exec';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { silentLogger } from './worker-fixture';

const harness = createTestHarness();
const stores: DaemonStore[] = [];
afterEach(() => {
  while (stores.length) stores.pop()!.close();
  harness.cleanupAll();
});

const SESSION = '0f0e8a54-1111-4222-8333-abcdefabcdef', CHILD = '1f0e8a54-1111-4222-8333-abcdefabcdef';

function setup() {
  const homeDir = harness.makeTempDir('forget'), repoRoot = path.join(homeDir, 'repo');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe', encoding: 'utf8' }).trim();
  mkdirSync(repoRoot);
  git('init', '-b', 'main');
  git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '--allow-empty', '-m', 'start');
  const store = new DaemonStore(resolveDaemonDbPath(homeDir));
  stores.push(store);
  /** Long ago, so that no agent seems to be writing it. */
  const write = (file: string, text: string) => {
    const target = path.join(homeDir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
    utimesSync(target, 1, 1);
  };
  const cancelled: string[] = [];
  const workerManager = { isRunning: (id: string) => !!store.getWorkOrder(id)?.activeRunId, cancelWorkOrder: async (id: string) => {
    cancelled.push(id);
    const { appId, title, track, executionEpoch } = store.getWorkOrder(id)!;
    const workOrder = transitionWorkOrder(store, { id, appId, title, track, status: 'needs_human' }, { expectedEpoch: executionEpoch, cancelled: true });
    return { cancelled: true, workOrder, message: '' };
  } };
  const order = (id: string, threads: string[], more = {}) => transitionWorkOrder(store, {
    id, appId: 'shop', track: 'A', title: `zebra ${id}`, status: 'needs_human', primaryThreadId: threads[0], threadIds: threads,
    triageSummary: 'zebra summary', acceptance: 'zebra acceptance', ...more,
  });
  const remember = (threadId: string, payload = {}) => rememberDeletion(store, { id: 1, eventType: 'feedback.deleted', appId: 'shop', threadId, payload, createdAt: '' });
  const forget = () => forgetDeletedFeedback({ store, homeDir, workerManager, resolveRepoRoot: () => repoRoot, logger: silentLogger });
  const filesWith = (text: string) => readdirSync(homeDir, { recursive: true, encoding: 'utf8' })
    .filter(file => statSync(path.join(homeDir, file)).isFile() && readFileSync(path.join(homeDir, file)).includes(text));
  return { homeDir, repoRoot, git, store, write, order, remember, forget, filesWith, cancelled };
}

test('deleted feedback leaves no text, files or sessions, while costs and deliveries stay', async () => {
  const p = setup();
  p.order('wo_fb_1', ['fb_1'], { triageCostCny: 1.5 });
  p.order('wo_fb_1_2', ['fb_other'], { title: 'giraffe', triageSummary: 'giraffe', acceptance: 'giraffe' });
  p.store.operatorNotes.add('wo_fb_1', 'zebra note');
  p.store.enqueueOutbox({ workOrderId: 'wo_fb_1', threadId: 'fb_1', action: 'reply', payload: { body: 'zebra reply' } });
  const run = claimWorkOrderExecution(p.store, 'wo_fb_1', { ownerKind: 'acp', trigger: 'initial', expectedEpoch: 0, status: 'in_progress', acpSessionId: SESSION });
  const cwd = resolveWorktreePath(p.homeDir, 'shop', 'wo_fb_1');
  await ensureWorktree(p.repoRoot, cwd, sanitizeWorktreeBranch('wo_fb_1'), defaultExecCmd, silentLogger);
  writeFileSync(path.join(cwd, 'draft'), 'zebra draft');
  const state = '.local/state/shipbox', agy = '.gemini/antigravity-cli';
  for (const file of [
    `${state}/proofs/wo_fb_1/a.png`, `${state}/note-files/wo_fb_1/a.txt`, `${state}/failed-output/wo_fb_1.log`, `${state}/incidents/incident-1-wo_fb_1.md`,
    '.cache/shipbox/shots/fb_1.png', '.cache/shipbox/shots/ast_1.png', `.claude/projects/-x/${SESSION}.jsonl`, `.codex/sessions/2026/12/29/rollout-x-${SESSION}.jsonl`,
    `.pi/agent/sessions/--x--/x_${SESSION}.jsonl`, `${agy}/conversations/${SESSION}.db`, `.agy-2/${agy}/brain/${CHILD}/notes.md`,
  ]) p.write(file, 'zebra');
  p.write(`.agy-2/${agy}/brain/${SESSION}/.system_generated/logs/transcript.jsonl`, JSON.stringify({ content: `zebra ~/.gemini/antigravity-cli/brain/${CHILD}/.system_generated/logs/transcript.jsonl` }) + '\n');
  p.write(`${state}/requirements-brief-1.md`, 'zebra fb_1');
  for (const file of [`${state}/requirements-brief-2.md`, `${state}/proofs/wo_fb_1_2/a.png`, `.claude/projects/-x/${CHILD.replace('1f', '2f')}.jsonl`]) p.write(file, 'giraffe');
  backUpDaemon(p.homeDir, '1');
  expect(p.filesWith('zebra').length).toBeGreaterThan(14);

  p.remember('fb_1', { assetIds: ['ast_1'] });
  expect(await p.forget()).toBe(1);
  expect(p.cancelled).toEqual(['wo_fb_1']);
  expect(p.filesWith('zebra')).toEqual([]);
  expect(p.filesWith('giraffe').length).toBe(5);
  expect(existsSync(cwd)).toBe(false);
  expect(p.git('branch', '--list')).toBe('* main');
  expect(p.store.getWorkOrder('wo_fb_1')).toMatchObject({ title: ERASED_TITLE, status: 'dropped', triageCostCny: 1.5, threadIds: [], primaryThreadId: null });
  expect(p.store.runs.get(run.activeRunId!)).toMatchObject({ status: 'cancelled' });
  expect(p.store.getWorkOrder('wo_fb_1_2')).toMatchObject({ title: 'giraffe', status: 'needs_human' });
  expect(await p.forget()).toBe(0);
});

test('an order that other people still need finishes first', async () => {
  const p = setup();
  p.order('wo_fb_1', ['fb_1', 'fb_2']);
  p.order('wo_fb_3', ['fb_3']);
  p.remember('fb_1');
  p.remember('fb_3', { remains: true });
  expect(await p.forget()).toBe(0);
  expect(['wo_fb_1', 'wo_fb_3'].map(id => p.store.getWorkOrder(id)!.status)).toEqual(['needs_human', 'needs_human']);
  for (const id of ['wo_fb_1', 'wo_fb_3']) transitionWorkOrder(p.store, { id, appId: 'shop', track: 'A', title: `zebra ${id}`, status: 'shipped', resolutionKind: 'manual_closed' });
  expect(await p.forget()).toBe(2);
  expect(p.filesWith('zebra')).toEqual([]);
  expect(p.store.getWorkOrder('wo_fb_1')).toMatchObject({ status: 'shipped', primaryThreadId: 'fb_2', threadIds: ['fb_2'] });
  // Only a comment was deleted here, so the order still belongs to its feedback.
  expect(p.store.getWorkOrder('wo_fb_3')).toMatchObject({ primaryThreadId: 'fb_3', threadIds: ['fb_3'] });
});

test('a session that is still being written is left until it is quiet', async () => {
  const p = setup();
  p.order('wo_fb_1', ['fb_1'], { acpSessionId: SESSION });
  const file = `.claude/projects/-x/${SESSION}.jsonl`;
  p.write(file, 'zebra');
  utimesSync(path.join(p.homeDir, file), new Date(), new Date());
  p.remember('fb_1');
  expect(await p.forget()).toBe(0);
  expect(p.store.getWorkOrder('wo_fb_1')!.title).toContain('zebra');
  utimesSync(path.join(p.homeDir, file), 1, 1);
  expect(await p.forget()).toBe(1);
  expect(p.filesWith('zebra')).toEqual([]);
});

test('orders and settings come back from a backup', () => {
  const p = setup();
  p.order('wo_fb_1', ['fb_1']);
  const config = path.join(p.homeDir, '.config/shipbox/config.json');
  writeFileSync(config, '{"before":true}');
  backUpDaemon(p.homeDir, '1');
  p.order('wo_fb_2', ['fb_2']);
  writeFileSync(config, '{}');
  stores.pop()!.close();
  restoreDaemon(p.homeDir, listDaemonBackups(p.homeDir)[0]!.dir);
  const store = new DaemonStore(resolveDaemonDbPath(p.homeDir));
  stores.push(store);
  expect(store.listWorkOrders().map(order => order.id)).toEqual(['wo_fb_1']);
  expect(readFileSync(config, 'utf8')).toBe('{"before":true}');
});
