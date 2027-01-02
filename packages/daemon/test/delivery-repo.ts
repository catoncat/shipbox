import { afterAll, beforeAll } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createTestHarness } from './helpers';

export function gitForHome(homeDir: string) {
  const env = { HOME: homeDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, env: { ...process.env, ...env }, stdio: 'pipe', encoding: 'utf8',
  }).trim();
  return { env, git };
}

export function repoTemplate(files: Readonly<Record<string, string>>) {
  const harness = createTestHarness();
  afterAll(harness.cleanupAll);
  let root: string, head: string;
  beforeAll(() => {
    root = harness.makeTempDir('delivery-template');
    const { git } = gitForHome(root);
    git(root, 'init', '-b', 'main');
    git(root, 'config', 'user.email', 'test@example.com');
    git(root, 'config', 'user.name', 'Test');
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(root, file);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
    git(root, 'add', '.');
    git(root, 'commit', '-m', 'init');
    head = git(root, 'rev-parse', 'HEAD');
  });
  return (destination: string) => {
    cpSync(root, destination, { recursive: true });
    return head;
  };
}

export function pairedRepos() {
  const appId = 'shop-one', product = 'hub', customerId = 'one';
  const copyProduct = repoTemplate({
    'index.ts': 'export const ok = true;\n',
    'product.json': JSON.stringify({ id: product, shipbox: { requireCustomer: true } }),
    'package.json': JSON.stringify({ scripts: {
      'customer:adopt': 'bun adopt', 'customer:check': 'bun check', 'agent:find': 'bun lookup.ts',
    } }),
    'lookup.ts': `
      const workspace = process.env.SHIPBOX_CUSTOMER_WORKSPACE;
      const customer = await Bun.file(workspace + '/customer.json').json();
      console.log(JSON.stringify({ metadata: { root: process.cwd() }, customer: {
        ...customer, title: customer.name, workspace, cases: [],
      }}));
    `,
  });
  const copyCustomer = repoTemplate({
    'index.ts': 'export const ok = true;\n',
    'customer.json': JSON.stringify({ appId, id: customerId, name: 'One', product }),
  });
  return (homeDir: string) => {
    const repoRoot = path.join(homeDir, 'product'), workspace = path.join(homeDir, 'customer');
    const revision = copyProduct(repoRoot), customerRevision = copyCustomer(workspace);
    const { git } = gitForHome(homeDir);
    for (const repo of [repoRoot, workspace]) {
      git(repo, 'clone', '--bare', '.', repo + '.git');
      git(repo, 'remote', 'add', 'origin', repo + '.git');
    }
    return { appId, product, customerId, repoRoot, workspace, revision, customerRevision };
  };
}
