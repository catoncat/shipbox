import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { classifyProofTier, parseProofTarget, resolveProofConfig, resolveWorkOrderProofsDir, runHarnessProofGate } from '../src/proof-gate';
import { createTestHarness, REAL_PNG_BYTES } from './helpers';
import { TestStore } from './worker-fixture';

const { makeTempDir, cleanupAll } = createTestHarness();
afterEach(cleanupAll);

test('both worker formats pass every requested label to page verification', () => {
  const expectTexts = ['当日排名', '当月排名', '其他门店合计', '一店', '二店'];
  const result = { version: 1, action: 'deliver', userSummary: '已更新排名。', proofTarget: { expectTexts } };
  const legacy = expectTexts.map(label => 'PROOF_EXPECT_TEXT: ' + label).join('\n');
  expect(parseProofTarget(['```shipbox-worker', JSON.stringify(result), '```'].join('\n')).expectTexts).toEqual(expectTexts);
  expect(parseProofTarget(legacy).expectTexts).toEqual(expectTexts);
});

test('a page check requires fresh evidence from every requested viewport', async () => {
  const tmp = makeTempDir('proof-');
  using store = new TestStore();
  const workOrder = store.seed('wo_proof', 'in_progress');
  const homeDir = path.join(tmp, 'home');
  const repoDir = path.join(tmp, 'repo');
  mkdirSync(repoDir);
  symlinkSync(repoDir, homeDir, 'dir');
  const dir = resolveWorkOrderProofsDir(homeDir, workOrder.id);
  mkdirSync(dir, { recursive: true });
  const proof = { command: 'capture', uiPaths: ['web/src'], l2Paths: ['web/src/shell'] };
  const config = path.join(repoDir, '.shipbox.json');
  writeFileSync(config, JSON.stringify({ appId: workOrder.appId, proof }));

  const l1 = 'web/src/apps/Schedule.tsx';
  const l2 = 'web/src/shell/Drawer.tsx';
  const run = (diff: string, captures: { screenshotPath: string | ((tag: string) => string); [key: string]: unknown }[],
    exitCode = 0, ok = true) => runHarnessProofGate({
    workOrder, worktreePath: repoDir, homeDir, commitSha: 'candidate',
    plan: {
      config: resolveProofConfig(repoDir, repoDir), scope: { tier: classifyProofTier([diff], proof) },
      target: parseProofTarget('PROOF_ROUTE: /schedule\nPROOF_ROLE: sales_dir\nPROOF_EXPECT: 正常显示列表'),
    },
    execCmd: async (_, args) => {
      const tag = /'--name'\s+'([^']+)'/.exec(args[1])![1];
      const files = captures.map(({ screenshotPath: shot, ...fields }) => ({
        ...fields, screenshotPath: typeof shot === 'function' ? shot(tag) : shot,
      }));
      return { exitCode, stdout: JSON.stringify({ ok, captures: files }), stderr: '' };
    },
  });

  const png = (file: string, content: Uint8Array | string = REAL_PNG_BYTES) => (tag: string) => {
    const full = path.join(realpathSync(dir), tag + '-' + file);
    writeFileSync(full, content);
    return full;
  };
  const shot = { screenshotPath: png('proof.png'), viewport: '1280x800' };
  const desktop = { ...shot, viewport: '1440x900' };
  const mobile = { screenshotPath: png('phone.png'), viewport: '390x844' };
  expect(classifyProofTier(['server/domains/misc.ts'], proof)).toBe('L0');
  const dom = await run(l1, [{ ...shot, overflowX: 24, consoleErrors: ['TypeError: boom'] }], 1, false);
  expect(dom.outcome).toBe('failed_dom');
  expect(dom.reason).toContain('横向溢出');
  expect((await run(l1, [])).outcome).toBe('failed_dom');
  expect((await run(l1, [shot], 1)).outcome).toBe('failed_dom');
  expect((await run(l1, [{ ...shot, ok: false }])).outcome).toBe('failed_dom');
  expect((await run(l2, [desktop, { ...mobile, viewport: desktop.viewport }])).reason).toContain('390x844');
  expect((await run(l2, [desktop, { ...mobile, screenshotPath: desktop.screenshotPath }])).outcome).toBe('failed_dom');

  const outside = path.join(tmp, 'proof.png');
  writeFileSync(outside, REAL_PNG_BYTES);
  const linked = (tag: string) => {
    const full = path.join(dir, tag + '-link.png');
    symlinkSync(outside, full);
    return full;
  };
  const previous = path.join(dir, 'proof-previous.png');
  writeFileSync(previous, REAL_PNG_BYTES);
  for (const screenshotPath of [previous, outside, linked, png('empty.png', ''), png('bad.png', 'not an image')]) {
    expect(await run(l1, [{ ...shot, screenshotPath }])).toMatchObject({ outcome: 'failed_dom', screenshots: [] });
  }
  const passed = await run(l1, [{ screenshotPath: shot.screenshotPath }]);
  expect(passed).toMatchObject({ outcome: 'passed', commitSha: 'candidate', screenshots: [{ file: expect.stringMatching(/-proof\.png$/) }] });
  expect((await run(l2, [desktop, mobile])).screenshots.map(s => s.viewport)).toEqual(['1440x900', '390x844']);
});

test('capture failures strip long command echoes and preserve the actual stderr error', async () => {
  const tmp = makeTempDir('proof-err-');
  using store = new TestStore();
  const workOrder = store.seed('wo_err', 'in_progress');
  const proof = { command: 'bun run sandbox:proof -- --dev', uiPaths: ['web/src'] };
  const echoLine = `$ bun scripts/sandbox-proof.ts --dev --route /finance --role boss --out-dir "${tmp}/proofs/${workOrder.id}" --name "proof-12345678-1234-1234-1234-1234567890ab" --viewport "1440x900" --viewport "390x844"`;
  const res = await runHarnessProofGate({
    workOrder, worktreePath: tmp, homeDir: tmp, commitSha: 'abc123',
    plan: { config: proof, scope: { tier: 'L2' }, target: { route: '/finance', role: 'boss', expectTexts: [], clicks: [] } },
    execCmd: async () => ({
      exitCode: 1,
      stdout: '',
      stderr: `${echoLine}\nerror: Cannot find package 'postgres' from '${tmp}/scripts/sandbox-sync.ts'\n`,
    }),
  });
  expect(res.outcome).toBe('error_bypassed');
  expect(res.reason).toContain("Cannot find package 'postgres'");
  expect(res.reason).not.toContain('$ bun scripts/sandbox-proof.ts');
});
