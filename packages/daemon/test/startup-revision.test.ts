import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ExecCmdFn } from '../src/exec';
import { readStartupRevision } from '../src/startup-revision';
import { createTestHarness } from './helpers';
import { initGitRepo } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

test('readStartupRevision returns null outside a source checkout and never reads the current directory', async () => {
  const installed = harness.makeTempDir('startup-revision-installed');
  writeFileSync(path.join(installed, 'release.json'), JSON.stringify({ version: '1.0.0' }));
  mkdirSync(path.join(installed, 'packages'), { recursive: true });
  let gitCalls = 0;
  const spy: ExecCmdFn = async () => { gitCalls++; return { exitCode: 0, stdout: 'should not be used\n', stderr: '' }; };
  expect(await readStartupRevision({ root: installed, execCmd: spy })).toBeNull();
  expect(gitCalls).toBe(0);

  const plain = harness.makeTempDir('startup-revision-plain');
  expect(await readStartupRevision({ root: plain })).toBeNull();

  const repoDir = harness.makeTempDir('startup-revision-repo');
  const head = initGitRepo(repoDir);
  const nested = path.join(repoDir, 'packages', 'daemon');
  mkdirSync(nested, { recursive: true });
  expect(await readStartupRevision({ root: nested })).toBeNull();
  expect(await readStartupRevision({ root: repoDir })).toBe(head);
});
