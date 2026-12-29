import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaultExecCmd, type ExecCmdFn } from '../src/exec';
import { shipWorkOrder } from '../src/ship';
import { DaemonStore } from '../src/store';
import { orderUndo, undoWorkOrder, type UndoWorkOrderOptions } from '../src/undo';
import { awaitsRestart } from '../src/work-order-state';
import { transitionWorkOrder } from '../src/work-order-transitions';
import { ensureWorktree, resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { createTestHarness } from './helpers';
import { silentLogger } from './worker-fixture';

const harness = createTestHarness();
const stores: DaemonStore[] = [];
afterEach(() => {
  while (stores.length) stores.pop()!.close();
  harness.cleanupAll();
});

const LINES = ['title: old', '', '', '', 'price: 10', '', '', '', 'footer: old'];

/** A project whose deployment copies main to `live`, with a probe that reads the live version. */
function project() {
  const homeDir = harness.makeTempDir('undo'), repoRoot = path.join(homeDir, 'repo'), live = path.join(homeDir, 'live');
  const env = { HOME: homeDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: { ...process.env, ...env }, stdio: 'pipe', encoding: 'utf8' }).trim();
  const execCmd: ExecCmdFn = (cmd, args, opts) => defaultExecCmd(cmd, args, { ...opts, env });
  const commit = (cwd: string, files: Record<string, string>) => {
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(cwd, name), content);
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-m', Object.keys(files).join(' '));
    return git(cwd, 'rev-parse', 'HEAD');
  };
  mkdirSync(repoRoot);
  mkdirSync(live);
  git(repoRoot, 'init', '-b', 'main');
  git(repoRoot, 'config', 'user.email', 'test@example.com');
  git(repoRoot, 'config', 'user.name', 'Test');
  commit(repoRoot, { page: LINES.join('\n'), built: LINES.join('|'), '.gitattributes': 'built linguist-generated\n' });
  git(homeDir, 'init', '--bare', '-b', 'main', 'origin.git');
  git(repoRoot, 'remote', 'add', 'origin', path.join(homeDir, 'origin.git'));
  git(repoRoot, 'push', '-u', 'origin', 'main');
  const probe = path.join(homeDir, 'live-version');
  writeFileSync(probe, `#!/bin/sh\ncat ${live}/sha\n`, { mode: 0o700 });
  const store = new DaemonStore(':memory:');
  stores.push(store);
  const project = {
    store, repoRoot, homeDir, execCmd, logger: silentLogger,
    shipCommand: `git push origin HEAD:main && test ! -e ${homeDir}/offline && cp page built ${live}/ && git rev-parse HEAD > ${live}/sha`,
    deploymentCheckCommand: probe, generateCommand: "tr '\\n' '|' < page > built",
  } satisfies Omit<UndoWorkOrderOptions, 'workOrder'>;
  const page = () => readFileSync(path.join(repoRoot, 'page'), 'utf8');
  /** An agent changes one line, and the change goes live. */
  const ship = async (id: string, from: string, to: string) => {
    const worktreePath = resolveWorktreePath(homeDir, 'shop', id), known = store.getWorkOrder(id);
    const order = { id, appId: 'shop', track: 'A', title: `Change ${from}`, primaryThreadId: `fb_${id}`, threadIds: [`fb_${id}`] } as const;
    await ensureWorktree(repoRoot, worktreePath, sanitizeWorktreeBranch(id), execCmd, silentLogger);
    const next = readFileSync(path.join(worktreePath, 'page'), 'utf8').replace(from, to);
    commit(worktreePath, { page: next, built: next.replaceAll('\n', '|') });
    const workOrder = transitionWorkOrder(store, { ...order, status: 'ready_review', worktreePath }, known ? { reopen: true } : {});
    const res = await shipWorkOrder({ ...project, workOrder });
    expect(res).toMatchObject({ ok: true, deployed: true });
  };
  const undo = (id: string, more: Partial<UndoWorkOrderOptions> = {}) => undoWorkOrder({ ...project, workOrder: store.getWorkOrder(id)!, ...more });
  const at = (name: string) => readFileSync(path.join(live, name), 'utf8').trim();
  const main = () => git(homeDir, '--git-dir=origin.git', 'rev-parse', 'main');
  /** Nothing of an undo stays behind. */
  const leftovers = () => [
    ...git(repoRoot, 'branch', '--list', '*undo-*').split('\n').filter(Boolean),
    ...(existsSync(path.join(homeDir, '.local/state/shipbox/worktrees/shop')) ? readdirSync(path.join(homeDir, '.local/state/shipbox/worktrees/shop')).filter(name => name.startsWith('undo-')) : []),
  ];
  return { ...project, homeDir, store, git, page, ship, undo, at, main, leftovers };
}

test('an undo takes only its own change off the live site and tells the reporter', async () => {
  const p = project();
  await p.ship('wo_price', 'price: 10', 'price: 20');
  await p.ship('wo_title', 'title: old', 'title: new');

  const running = p.undo('wo_price');
  expect(orderUndo('wo_price')).toMatchObject({ state: 'running' });
  expect(await p.undo('wo_price')).toMatchObject({ ok: false });
  expect(await running).toEqual({ ok: true });

  const expected = LINES.join('\n').replace('title: old', 'title: new');
  // Both changes touch the one line of the built file, so only writing it again can be right.
  expect([p.at('page'), p.at('built')]).toEqual([expected, expected.replaceAll('\n', '|')]);
  expect(p.at('sha')).toBe(p.main());
  expect(p.store.getWorkOrder('wo_price')).toMatchObject({ status: 'dropped', resolutionKind: 'undone' });
  expect(p.store.getWorkOrder('wo_title')).toMatchObject({ status: 'shipped', resolutionKind: 'deployed' });
  expect(p.store.listOutbox().filter(row => row.threadId === 'fb_wo_price').at(-1)!.payload).toMatchObject({ status: 'wontfix', resolutionNote: '此前的修改已撤回。' });
  expect(p.git(p.repoRoot, 'log', '--format=%(trailers:key=Shipbox-Undo,valueonly)', 'origin/main')).toContain('wo_price');
  expect(p.leftovers()).toEqual([]);

  // Reworked and live again, only the new change counts.
  await p.ship('wo_price', 'price: 10', 'price: 30');
  expect(p.at('page')).toContain('price: 30');
  expect(await p.undo('wo_price')).toEqual({ ok: true });
  expect(p.at('page')).toBe(expected);
}, 60_000);

test('an undo that later work or a failed check stands against changes nothing', async () => {
  const p = project();
  await p.ship('wo_price', 'price: 10', 'price: 20');
  const before = p.main();
  p.store.operatorNotes.add('wo_price', 'And make it bold');
  expect(await p.undo('wo_price', { verifyCommand: 'echo broken page; exit 1' })).toMatchObject({ ok: false, error: expect.stringContaining('broken page') });
  expect([p.main(), p.at('sha')]).toEqual([before, before]);
  // Words written meanwhile start the order when the undo has ended.
  expect(awaitsRestart(p.store, p.store.getWorkOrder('wo_price')!)).toBe(true);

  await p.ship('wo_later', 'price: 20', 'price: 25');
  const after = p.main();
  const res = await p.undo('wo_price');
  expect(res).toMatchObject({ ok: false, error: expect.stringContaining('page') });
  expect([p.main(), p.at('sha')]).toEqual([after, after]);
  expect(p.store.getWorkOrder('wo_price')).toMatchObject({ status: 'shipped', resolutionKind: 'deployed' });
  expect(orderUndo('wo_price', p.store.listWorkOrderEvents('wo_price'))).toMatchObject({ state: 'failed', error: res.error });
  expect(p.leftovers()).toEqual([]);

  // Newest first, both can be taken back.
  expect(await p.undo('wo_later')).toEqual({ ok: true });
  expect(await p.undo('wo_price')).toEqual({ ok: true });
  expect(p.at('page')).toBe(LINES.join('\n'));
}, 60_000);

test('an undo that was pushed but not deployed only deploys on the next try', async () => {
  const p = project();
  await p.ship('wo_price', 'price: 10', 'price: 20');
  writeFileSync(path.join(p.homeDir, 'offline'), '');
  expect(await p.undo('wo_price')).toMatchObject({ ok: false });
  expect(p.at('page')).toContain('price: 20');
  expect(p.store.getWorkOrder('wo_price')).toMatchObject({ status: 'shipped', resolutionKind: 'deployed' });
  const pushed = p.main();
  expect(p.git(p.repoRoot, 'show', `${pushed}:page`)).toContain('price: 10');

  rmSync(path.join(p.homeDir, 'offline'));
  expect(await p.undo('wo_price')).toEqual({ ok: true });
  expect([p.main(), p.at('sha')]).toEqual([pushed, pushed]);
  expect(p.at('page')).toBe(LINES.join('\n'));
}, 60_000);
