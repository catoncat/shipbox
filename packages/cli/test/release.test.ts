import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig, saveGlobalConfig, upsertReleaseNote } from '@shipbox/core';
import { DaemonStore, resolveDaemonDbPath } from '@shipbox/daemon';
import {
  ADMIN_TOKEN, buildIsolatedEnv, DEV_COST_BIN, INSTALL_SCRIPT, project,
  REAL_PNG_BYTES, runGit, seedAgy, seedMultiAgentHome,
} from './helpers';

type Project = ReturnType<typeof project>;
const appId = 'demo-app';
const check = ['release', 'check'];
const cost = { bin: DEV_COST_BIN };
const write = (slug: string, ...flags: string[]) => [
  'release', 'write', '--date', '2026-12-06', '--slug', slug, '--title', slug, '--item', 'New UI', ...flags,
];

function file(ctx: Project, relative: string, contents: string) {
  const target = path.join(ctx.repoDir, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, contents);
}

function commit(dir: string, message: string) {
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', message]);
}

function setup(ctx: Project, overrides = {}) {
  ctx.git('init', '-b', 'main');
  file(ctx, '.shipbox.json', JSON.stringify({
    appId, cost: { matchWorkspaces: [path.basename(ctx.repoDir)] },
    releaseNotes: { dir: 'release-notes', watchPaths: ['web/src'] }, ...overrides,
  }));
  file(ctx, 'web/src/view.ts', 'export const v = 1;\n');
  saveGlobalConfig({ ...createDefaultGlobalConfig(), usdToCny: 10 }, ctx.configPath);
  commit(ctx.repoDir, 'init');
}

test('watched commits require a note and scoped costs cannot overlap even when a note is waived', async () => {
  using ctx = project();
  setup(ctx);
  seedMultiAgentHome(ctx.homeDir, ctx.repoDir);
  file(ctx, 'web/src/view.ts', 'export const v = 2;\n');
  commit(ctx.repoDir, 'feat: checkout');
  const head = ctx.git('rev-parse', 'HEAD');
  const required = await ctx.run(check, { code: 1 });
  expect(required.stderr).toContain('web/src/view.ts');
  expect(required.stderr).toContain('feat: checkout');
  const waive = [...check, '--no-note', '--reason', 'internal', '--strict-cost'];
  expect(await ctx.json(waive)).toMatchObject({ ok: true, skipped: true, skipReason: 'internal' });
  await ctx.run(write('unspecified'), { code: 1 });
  await ctx.run(write('implicit', '--since-last'), { code: 1 });

  const preview = await ctx.json(write('agy', '--dry-run', '--since-last'), {
    extraEnv: { ANTIGRAVITY_CONVERSATION_ID: 'root-1' },
  });
  expect(preview.draft.costCny).toBe(65);
  const agy = await ctx.json(write('agy'), { extraEnv: { AGY_CONVERSATION_ID: 'root-1' } });
  expect(agy.entry).toMatchObject({
    commit: head, costCny: 65, costDetail: { claimedSessions: [{ sessionId: 'child-1' }, { sessionId: 'root-1' }] },
  });
  const remaining = await ctx.json(write('rest', '--all-sessions'));
  expect(remaining.entry).toMatchObject({
    costCny: 122.5, costDetail: { claimedSessions: [{ sessionId: 'claude-1' }, { sessionId: 'codex-1' }] },
  });
  await ctx.run(check);
  expect(await ctx.json(['release', 'list'])).toMatchObject({ count: 2, totalCostCny: 187.5 });
  const audit = ['release', 'audit'];
  expect(await ctx.json(audit)).toMatchObject({ ok: true, totalCostCny: 187.5, overlaps: [] });

  await upsertReleaseNote(path.join(ctx.repoDir, 'release-notes'), {
    date: '2026-12-06', slug: 'dup-claim', title: 'Duplicate', items: ['Dup'], costCny: 40,
    costDetail: { claimedSessions: [
      { sessionId: 'root-1', sinceIso: '2026-12-06T01:00:00Z', untilIso: '2026-12-06T01:00:00Z' },
    ] },
  });
  expect((await ctx.json(audit, { code: 1 })).overlaps).toHaveLength(1);
  const waived = await ctx.json(waive, { code: 1 });
  expect(waived).toMatchObject({ ok: false, skipped: true, skipReason: 'internal' });
  expect(waived.costOverlaps).toHaveLength(1);
}, 30_000);

test('release costs follow each turn through takeover, children and reuse without transferring earlier claims', async () => {
  using ctx = project();
  setup(ctx);
  const time = (hour: number) => `2026-12-06T0${hour}:00:00.000Z`;
  const model = 'gemini-3.1-pro';
  seedAgy(ctx.homeDir, ctx.repoDir, [
    { id: 'shared', model, time: time(1) },
    { id: 'child', model, time: time(3), parent: 'shared', tokens: 500_000 },
    { id: 'solo', model, time: time(1) },
  ]);
  const log = path.join(ctx.homeDir, '.gemini/antigravity-cli/brain/shared/.system_generated/logs/transcript.jsonl');
  const turn = (hour: number) => appendFileSync(log, JSON.stringify({ model, input_tokens: 1_000_000, created_at: time(hour) }) + '\n');
  turn(2);
  const store = new DaemonStore(resolveDaemonDbPath(ctx.homeDir));
  try {
    for (const [epoch, id, ownerKind, hour] of [[1, 'wo_a', 'sidecar', 1], [2, 'wo_a', 'rex', 2], [1, 'wo_b', 'sidecar', 5]] as const) {
      const runId = `${id}-${epoch}`;
      store.upsertWorkOrder({ id, appId, title: id, track: 'B', status: 'shipped', acpSessionId: 'shared' });
      store.runs.save({ runId, workOrderId: id, epoch, ownerKind, ownerRef: null, trigger: 'initial', status: 'shipped',
        model, accountSlot: null, acpSessionId: 'shared', costCny: null, error: null,
        startedAt: time(hour), endedAt: time(hour === 2 ? 4 : hour + 1) });
      if (ownerKind === 'rex') {
        store.recordWorkOrderEvent({ workOrderId: id, runId, kind: 'rex_attached', fromStatus: 'in_progress', toStatus: 'in_progress',
          model, accountSlot: null, acpSessionId: 'shared', summary: null, error: null, costCny: null });
        store.promptLedger.trackRexResume(runId);
      }
    }
  } finally { store.close(); }
  const first = await ctx.json(write('first', '--conv', 'shared'));
  expect(first.entry).toMatchObject({ workOrderId: 'wo_a', costCny: 100, costDetail: { turns: 3, claimedSessions: [
    { sessionId: 'child', attribution: { kind: 'takeover', workOrderId: 'wo_a', cny: 20 } },
    { sessionId: 'shared', attribution: { kind: 'automatic', workOrderId: 'wo_a', cny: 40 } },
    { sessionId: 'shared', attribution: { kind: 'takeover', workOrderId: 'wo_a', cny: 40 } },
  ] } });
  expect(first.entry.costDetail.note).toContain('人工接管');
  turn(5);
  const wrong = await ctx.run(write('first', '--conv', 'shared', '--append'), { code: 1 });
  expect(wrong.stderr).toContain('work order');
  const next = await ctx.json(write('next', '--conv', 'shared', '--append'));
  expect(next.mode).toBe('created');
  expect(next.entry).toMatchObject({ workOrderId: 'wo_b', costCny: 40 });
  turn(7);
  const rest = await ctx.json(write('rest', '--all-sessions'), { extraEnv: { SHIPBOX_WORK_ORDER_ID: 'wo_b' } });
  expect(rest.entry.workOrderId).toBeUndefined();
  expect(rest.entry.costDetail.claimedSessions).toMatchObject([
    { attribution: { kind: 'unassigned' } }, { attribution: { kind: 'independent' } },
  ]);
  expect(await ctx.json(['release', 'audit'])).toMatchObject({ ok: true, totalCostCny: 220,
    byOwnerCny: { automatic: 80, takeover: 60, independent: 40, unassigned: 40 }, overlaps: [] });
});

test('offline claims and retro read committed WAL charges without recreating sidecars in the ledger directory', async () => {
  using ctx = project();
  setup(ctx);
  const time = new Date(Date.now() - 60_000).toISOString();
  seedAgy(ctx.homeDir, ctx.repoDir, [{ id: 'paid', model: 'gemini-3.1-pro', time }]);
  const live = resolveDaemonDbPath(ctx.homeDir);
  const offline = ctx.makeTempDir('offline');
  const store = new DaemonStore(live);
  try {
    store.upsertWorkOrder({ id: 'wo_paid', appId, title: 'Paid', track: 'B', status: 'shipped', workerTier: 'economy' });
    const prompt = store.promptLedger.start('wo_paid', 'paid', 'worker', Date.parse(time));
    store.promptLedger.post(prompt, { turns: 1, cny: 40 }, { end: Date.parse(time) + 500, estimate: null });
    for (const suffix of ['', '-wal']) copyFileSync(live + suffix, path.join(offline, 'pending.db' + suffix));
  } finally { store.close(); }
  copyFileSync(live, path.join(offline, 'closed.db'));
  const files = () => readdirSync(offline).sort().map(name => [name, readFileSync(path.join(offline, name))]);
  const before = files();
  chmodSync(offline, 0o500);
  try {
    for (const [envKey, name] of [['SHIPBOX_DAEMON_DB', 'closed.db'], ['SHIPBOX_LEDGER_DB', 'pending.db']] as const) {
      const options = { extraEnv: { [envKey]: path.join(offline, name) } };
      const { draft } = await ctx.json(write('preview', '--conv', 'paid', '--dry-run'), options);
      expect(draft).toMatchObject({ workOrderId: 'wo_paid', costDetail: { note: '自动反馈（经济档）',
        claimedSessions: [{ attribution: { kind: 'automatic', cny: 40 } }] } });
      const { summary } = await ctx.json(['cost', 'retro', '--app', appId], options);
      expect(summary).toMatchObject({ automaticCny: 40, unassignedCny: 0, totalWorkerCny: 40 });
    }
    expect(files()).toEqual(before);
  } finally { chmodSync(offline, 0o700); }
});

test('fresh takeover tags only its current session and preserves earlier claims when appending', async () => {
  using ctx = project();
  setup(ctx);
  seedMultiAgentHome(ctx.homeDir, ctx.repoDir);
  const extraEnv = { SHIPBOX_REX_WORK_ORDER_ID: 'wo_new', AGY_CONVERSATION_ID: 'root-1' };
  const fresh = await ctx.json(write('rex'), { extraEnv });
  expect(fresh.entry).toMatchObject({ workOrderId: 'wo_new', costCny: 65, costDetail: { claimedSessions: [
    { attribution: { kind: 'takeover', cny: 25 } }, { attribution: { kind: 'takeover', cny: 40 } },
  ] } });
  const other = await ctx.json(write('other', '--conv', 'claude-1'), { extraEnv });
  expect(other.entry.workOrderId).toBeUndefined();
  expect(other.entry.costDetail.claimedSessions[0].attribution.kind).toBe('unassigned');
  await ctx.json(write('rex', '--append'), { extraEnv: { SHIPBOX_WORK_ORDER_ID: 'wo_new', SHIPBOX_CONV_ID: 'codex-1' } });
  expect(await ctx.json(['release', 'audit'])).toMatchObject({ ok: true, totalCostCny: 187.5,
    byOwnerCny: { automatic: 35, takeover: 65, independent: 0, unassigned: 87.5 }, legacyCny: 0 });
});

test('new charges cannot overwrite a legacy balance or be counted twice on retry', async () => {
  using ctx = project();
  setup(ctx);
  const { filePath } = await upsertReleaseNote(path.join(ctx.repoDir, 'release-notes'), {
    date: '2026-12-06', slug: 'old', title: 'Existing', items: ['Existing'], costCny: 12.34,
    costDetail: { claimedSessions: [{ sessionId: 'shared', sinceIso: '2026-12-06T01:00:00Z', untilIso: '2026-12-06T02:00:00Z' }] },
  });
  const before = readFileSync(filePath, 'utf8');
  seedAgy(ctx.homeDir, ctx.repoDir, [{ id: 'shared', model: 'gemini-3.1-pro', time: '2026-12-06T03:00:00Z' }]);
  const blocked = await ctx.run(write('old', '--append', '--conv', 'shared'), { code: 1 });
  expect(blocked.stderr).toContain('legacy');
  expect(readFileSync(filePath, 'utf8')).toBe(before);
  await ctx.json(write('new', '--conv', 'shared'));
  await ctx.json(write('new', '--append', '--conv', 'shared'));
  expect(await ctx.json(['release', 'audit'])).toMatchObject({ ok: true, totalCostCny: 52.34,
    legacyCny: 12.34, byOwnerCny: { unassigned: 40 }, overlaps: [] });
});

test('a half-cent split across parent and child reconciles to the release total', async () => {
  using ctx = project();
  setup(ctx);
  const turn = { model: 'gemini-3.1-pro', time: '2026-12-06T03:00:00Z' };
  seedAgy(ctx.homeDir, ctx.repoDir, [
    { ...turn, id: 'parent', tokens: 8 },
    { ...turn, id: 'child', parent: 'parent', tokens: 242 },
  ]);
  await ctx.json(write('tiny', '--conv', 'parent'));
  expect(await ctx.json(['release', 'audit'])).toMatchObject({ totalCostCny: 0.01, byOwnerCny: { unassigned: 0.01 } });
});

test('unbilled notes and appends preserve unclaimed turns and never introduce a wildcard cutoff', async () => {
  using ctx = project();
  setup(ctx);
  seedAgy(ctx.homeDir, ctx.repoDir, [
    { id: 'paid', model: 'gemini-3.1-pro', time: '2026-12-06T10:15:00Z', tokens: 1_000_500 },
  ]);
  const free = await ctx.json(write('copy', '--no-cost'));
  expect(free.entry.watermarkIso).toBeTruthy();
  expect(free.entry.costDetail.claimedSessions).toEqual([]);
  const paid = await ctx.json(write('paid', '--all-sessions'));
  expect(paid.entry).toMatchObject({ costCny: 40.02, costDetail: { claimedSessions: [{ sessionId: 'paid' }] } });
  const appended = await ctx.json(write('copy', '--append', '--all-sessions'));
  expect(appended.mode).toBe('appended');
  expect(appended.entry.costDetail.claimedSessions).toEqual([]);
  const follow = await ctx.json(write('follow', '--all-sessions'));
  expect(follow.entry.costCny).toBeUndefined();
  expect(follow.entry.costDetail.claimedSessions).toEqual([]);
  expect(await ctx.json(['release', 'audit'])).toMatchObject({ ok: true, count: 3, totalCostCny: 40.02, overlaps: [] });
});

test('installed CLI merges duplicate agent slots and bills only post-watermark turns', async () => {
  using ctx = project();
  ctx.git('init');
  await ctx.json(['init', '--app', 'billing-web', '--inbox', 'https://inbox.example.test']);
  const config = JSON.parse(readFileSync(path.join(ctx.repoDir, '.shipbox.json'), 'utf8'));
  expect(config.appId).toBe('billing-web');
  expect(config).not.toHaveProperty('adminToken');
  expect(config).not.toHaveProperty('ingestKey');
  seedMultiAgentHome(ctx.homeDir, ctx.repoDir);
  await ctx.run(['pricing', '--set-rate', '10'], cost);
  const binDir = ctx.makeTempDir('bin');
  await ctx.run(['--bin-dir', binDir], { bin: INSTALL_SCRIPT });
  const installed = (name: string, ...args: string[]) => execFileSync(path.join(binDir, name), args, {
    cwd: ctx.repoDir, env: buildIsolatedEnv(ctx.homeDir), encoding: 'utf8',
  }).trim();
  expect(installed('dev-cost', 'pricing', '--path')).toBe(ctx.configPath);
  expect(await ctx.json(['conv', 'root-1'], cost)).toMatchObject({ total: { turns: 2, cny: 65 } });
  expect(await ctx.json(['current'], cost)).toMatchObject({ selectedAgent: 'codex', seedIds: ['codex-1'], total: { cny: 35 } });
  const external = ctx.makeTempDir('slot');
  seedAgy(external, ctx.repoDir, [{ id: 'root-1', model: 'gemini-2.5-pro', time: '2026-12-06T10:00:00+08:00' }]);
  for (const name of ['.agy-11', '.agy-11-dup']) symlinkSync(external, path.join(ctx.homeDir, name));
  expect(await ctx.json(['project'], cost)).toMatchObject({
    total: { turns: 5, cny: 212.5 },
    releaseNoteCost: { costDetail: { sinceIso: '2026-12-06T01:00:00.000Z', untilIso: '2026-12-06T04:10:00.000Z' } },
  });
  await upsertReleaseNote(path.join(ctx.repoDir, 'release-notes'), {
    date: '2026-12-06', slug: 'midday', title: 'Midday', items: ['Checkpoint'], watermarkIso: '2026-12-06T03:30:00Z',
  });
  expect(await ctx.json(['project', '--since-last'], cost)).toMatchObject({ project: 'billing-web', total: { turns: 2, cny: 60 } });

  commit(ctx.repoDir, 'midday');
  const paid = JSON.parse(installed('shipbox', ...write('after-midday', '--all-sessions'), '--json'));
  expect(paid.entry).toMatchObject({ costCny: 60, costDetail: { turns: 2 } });
});

test('concurrent same-minute notes merge without clobbering other worktrees or local entries', async () => {
  using ctx = project();
  setup(ctx);
  const note = (title: string, date = '2026-12-07') => [
    'release', 'write', '--no-cost', '--date', date, '--time', '15:45', '--title', title, '--item', title + '完成',
  ];
  for (const date of ['2026-2-1', '2026-02-29']) {
    const bad = await ctx.run([...note('预览', date), '--dry-run'], { code: 1 });
    expect(bad.stderr).toContain('--date');
  }
  const first = await ctx.json(note('新增订单导出'));
  const second = await ctx.json(note('优化收银台'));
  expect(first.entry.id).toBe('2026-12-07-update-1545');
  expect(second.entry.id).toBe(first.entry.id + '-2');
  expect(JSON.parse(readFileSync(first.filePath, 'utf8')).title).toBe('新增订单导出');
  const preview = await ctx.json([...note('预览'), '--dry-run']);
  expect(preview.draft.slug).toBe('update-1545-3');
  await ctx.run([...note('重复'), '--slug', 'update-1545'], { code: 1 });
  commit(ctx.repoDir, 'local notes');

  async function branch(key: string, title: string) {
    const dir = ctx.makeTempDir(key);
    ctx.git('worktree', 'add', '-b', 'shipbox/' + key, dir, 'HEAD');
    const { entry } = await ctx.json(note(title), { cwd: dir });
    commit(dir, title);
    return entry.id;
  }
  const [schedule, finance] = await Promise.all([branch('wo_sched', '排档提速'), branch('wo_fin', '财务报表分批加载')]);
  expect(schedule).not.toBe(finance);
  for (const key of ['wo_sched', 'wo_fin']) ctx.git('merge', '--no-ff', 'shipbox/' + key, '-m', key);
  expect((await ctx.json(['release', 'list'])).count).toBe(4);
});

test('text-only releases ignore stale image arguments without capturing or reading files', async () => {
  using ctx = project();
  setup(ctx, {
    releaseNotes: { dir: 'release-notes', watchPaths: ['web/src'], screenshotPaths: [] },
    proof: { command: 'exit 1', uiPaths: ['web/src'] },
  });
  file(ctx, 'web/src/new.ts', 'export const added = true;');
  commit(ctx.repoDir, 'feat: new');
  await ctx.run(write('text', '--no-cost', '--capture-route', '/new', '--public-screenshot', 'missing.png',
    '--no-screenshot-reason', 'x'.repeat(201)));
  const { notes } = await ctx.json(['release', 'list']);
  expect(notes).toHaveLength(1);
  expect(notes[0].screenshot).toBeUndefined();
  expect(notes[0].screenshotOmittedReason).toBeUndefined();
  await ctx.run(check);
});

test('L2 requires route proof, checks the public image across commits and reminds only about other open work', async () => {
  using ctx = project();
  const { baseUrl, instance } = ctx.startInboxServer();
  const { store } = instance;
  store.upsertApp({ appId, name: 'Demo', allowedOrigins: ['*'] });
  const open = (kind: 'feedback' | 'requirement') => {
    const { id } = store.createFeedback({
      submission: { appId, kind, message: '跨店排控', route: '/schedule', viewport: { width: 1280, height: 800, dpr: 1 } },
    });
    store.updateFeedback(id, { status: 'in_progress' });
    return id;
  };
  const other = open('requirement');
  const self = open('feedback');
  setup(ctx, {
    inboxUrl: baseUrl,
    releaseNotes: {
      dir: 'release-notes', watchPaths: ['web/src'], detailPaths: ['web/src/shell'], l2Paths: ['web/src/shell'],
      screenshotPaths: ['web/src/shell/**/*.tsx'],
    },
    proof: { command: 'node scripts/proof.mjs', defaultRole: 'boss', l1Viewports: ['1280x800'] },
  });
  file(ctx, 'scripts/proof.mjs', `
    import { writeFileSync, mkdirSync } from 'node:fs';
    import path from 'node:path';
    const arg = name => process.argv[process.argv.indexOf(name) + 1];
    if (arg('--route') !== '/finance' || arg('--role') !== 'boss') process.exit(1);
    const dir = arg('--out-dir');
    const shot = path.join(dir, 'proof.png');
    mkdirSync(dir, { recursive: true });
    writeFileSync(shot, Buffer.from('${Buffer.from(REAL_PNG_BYTES).toString('base64')}', 'base64'));
    const capture = {
      viewport: '1280x800', screenshotPath: shot, overflowX: 0, blankScreen: false,
      consoleErrors: [], pageErrors: [], httpErrors: [], ok: true,
    };
    console.log(JSON.stringify({ ok: true, route: arg('--route'), role: arg('--role'), primaryScreenshot: shot, captures: [capture] }));
  `);
  mkdirSync(path.join(ctx.repoDir, 'web/public'));
  file(ctx, 'release-notes/2026-12-12-init.json', JSON.stringify({ date: '2026-12-12', title: 'init', items: ['init'] }));
  commit(ctx.repoDir, 'initial note');
  file(ctx, 'web/src/shell/StatusBar.tsx', 'export const StatusBar = () => null;\n'.repeat(20));
  commit(ctx.repoDir, 'feat: status bar');
  const args = ['release', 'write', '--no-cost', '--date', '2026-12-13', '--title', '状态栏', '--item', '断网提醒收至顶部'];
  const blocked = await ctx.run(args, { code: 1 });
  for (const flag of ['--why', '--usage', '--public-screenshot']) expect(blocked.stderr).toContain(flag);
  const extraEnv = { SHIPBOX_ADMIN_TOKEN: ADMIN_TOKEN, SHIPBOX_WORK_ORDER_ID: 'wo_' + self };
  const result = await ctx.run([
    ...args, '--why', '避免重复提醒遮挡正文。', '--usage', '断网时在顶部查看当前状态。',
    '--unchanged', '原有权限和操作入口保持不变。', '--capture-route', '/finance', '--capture-role', 'boss',
  ], { extraEnv });
  expect(result.stdout).toContain(other);
  expect(result.stdout).not.toContain(self);
  const { notes } = await ctx.json(['release', 'list']);
  const entry = notes.find((it: { tier: string }) => it.tier === 'L2');
  expect(entry.screenshot).toMatch(/^\/updates\/[0-9a-f]{24}\.png$/);
  const bytes = readFileSync(path.join(ctx.repoDir, 'web/public', entry.screenshot));
  expect(new Uint8Array(bytes)).toEqual(REAL_PNG_BYTES);
  const required = { ok: true, requiredTier: 'L2', needsScreenshot: true };
  expect(await ctx.json(check)).toMatchObject(required);
  commit(ctx.repoDir, 'release: status bar');
  expect(await ctx.json(check)).toMatchObject(required);
});
