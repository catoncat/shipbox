import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assertRemotePolicyPatch } from '../src/http-helpers';
import { mergeDaemonConfig, resolveDaemonConfigPath, sanitizeDaemonConfigPatch, saveDaemonLocalConfig } from '../src/policy';
import { prepareWorkerPromptContext } from '../src/worker-prompt';
import { createTestHarness } from './helpers';
import { inbox, makeFeedback, report, TestStore } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

test('a worker queries its own checkout and only the workspace bound to the app, even on shared code', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('worker-index');
  const worktreePath = path.join(homeDir, 'order checkout');
  for (const name of ['north', 'south', 'order checkout']) mkdirSync(path.join(homeDir, name));
  const apps = sanitizeDaemonConfigPatch({ agentFind: { north: '~/north', south: '~/south', shared: true } });
  expect(() => assertRemotePolicyPatch(apps)).toThrow();
  saveDaemonLocalConfig(mergeDaemonConfig(apps, { mode: 'notify' }), resolveDaemonConfigPath(homeDir));
  const argsFile = path.join(worktreePath, 'args.json');
  const script = path.join(worktreePath, 'lookup.ts');
  writeFileSync(path.join(worktreePath, 'package.json'), JSON.stringify({ scripts: { 'agent:find': 'bun lookup.ts' } }));
  writeFileSync(script, `
    import path from 'node:path';
    const args = process.argv.slice(2);
    await Bun.write('args.json', JSON.stringify(args));
    const tenant = args.includes('--workspace') ? path.basename(args[args.indexOf('--workspace')+1]) : null;
    console.log(JSON.stringify({
      action: { id: 'sales', label: 'Sales', files: [{ path:'src/sales.ts', line:7 }], checks:[{ path:'tests/sales.ts', line:5 }] },
      customer: tenant && { title: tenant + ' store',
        inquiries: [{ id:'store-check', status:'已关联', read:'research/map/replay.md:21' }],
        cases: [{ title: tenant + ' policy', path:'cases/billing/findings.md', line:3, evidence:[{ path: 'cases/rules.md', snapshot:'private value' }] }] }
    }));
  `);
  async function worker(appId: string, hasFeedback = true) {
    const feedback = makeFeedback('fb_' + appId, {
      appId, message: 'Check /sales?tab=orders&auth=private', route: '/sales?tab=orders&auth=private',
      messages: [report('last', 'latest note')],
    });
    const wo = store.seed('wo_' + appId, 'in_progress', {
      appId, title: '--workspace $(touch injected)', triageSummary: 'Failed on returns',
      ...(hasFeedback ? { primaryThreadId: feedback.id, threadIds: [feedback.id] } : {}),
    });
    return prepareWorkerPromptContext({
      wo, worktreePath, repoRoot: homeDir, branchName: 'orders/test', allowAutoShip: false,
      homeDir, catalog: [], store, inbox: inbox({ getFeedback: async () => feedback }),
    });
  }
  expect((await worker('unconfigured')).promptText).not.toContain('agent:find');
  expect(existsSync(argsFile)).toBe(false);
  const north = await worker('north');
  expect(north.feedbackRoute).toBe('/sales?tab=orders');
  expect(north.promptText).toContain('north store');
  expect(north.promptText).toContain('north policy');
  expect(north.promptText).toContain('cases/billing/findings.md:3');
  expect(north.promptText).toContain('cases/rules.md');
  expect(north.promptText).not.toMatch(/private value|store-check|replay\.md/);
  expect(north.promptText).toContain('src/sales.ts:7');
  expect(north.promptText).toContain('tests/sales.ts:5');
  expect(north.promptText).toContain('bun run agent:find --changed');
  expect(JSON.parse(readFileSync(argsFile, 'utf8'))).toEqual([
    '--json', '--route', '/sales?tab=orders', '--workspace', path.join(homeDir, 'north'),
    '--', '--workspace $(touch injected) Checkout latest note Check /sales?tab=orders',
  ]);
  expect(existsSync(path.join(worktreePath, 'injected'))).toBe(false);
  const south = await worker('south');
  expect(south.promptText).toContain('south policy');
  expect(south.promptText).not.toContain('north');
  expect((await worker('shared', false)).promptText).toContain('src/sales.ts:7');
  expect(JSON.parse(readFileSync(argsFile, 'utf8'))).toEqual(['--json', '--', '--workspace $(touch injected) Failed on returns']);
  writeFileSync(script, 'console.log("invalid JSON");');
  expect((await worker('north')).promptText).not.toContain('agent:find');
});
