import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildIsolatedEnv, createTestHarness, SHIPBOX_BIN } from '../../daemon/test/helpers';

const harness = createTestHarness();
afterEach(harness.cleanupAll);

test('an agent connects projects without questions, and a later project keeps the agent of the first', async () => {
  const homeDir = harness.makeTempDir('setup-cli'), bin = path.join(homeDir, 'bin');
  mkdirSync(bin);
  for (const [name, answer] of [['claude', '{ "loggedIn": true }'], ['codex', 'Logged in'], ['amp', '{"models":[]}']]) {
    writeFileSync(path.join(bin, name!), `#!/bin/sh\necho '${answer}'\n`);
    chmodSync(path.join(bin, name!), 0o755);
  }
  for (const name of ['shop', 'blog']) {
    execFileSync('git', ['init', '-q', path.join(homeDir, name)]);
    execFileSync('git', ['-C', path.join(homeDir, name), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']);
  }
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = String(probe.port);
  probe.stop(true);
  const env = buildIsolatedEnv(homeDir, { PATH: `${bin}:${process.env.PATH}`, SHIPBOX_DAEMON_HTTP_PORT: port });
  const daemon = Bun.spawn([process.execPath, SHIPBOX_BIN, 'daemon', 'run', '--no-rex'], { env, cwd: homeDir, stdout: 'ignore', stderr: 'ignore' });
  try {
    for (let i = 0; i < 100 && !await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => null); i++) await Bun.sleep(100);
    const setup = async (project: string, ...args: string[]) => {
      const proc = Bun.spawn([process.execPath, SHIPBOX_BIN, 'setup', '--json', ...args], { env, cwd: path.join(homeDir, project), stdout: 'pipe', stderr: 'pipe' });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code, ...JSON.parse(out || JSON.stringify({ err })) };
    };

    // Which inbox to use is the person's decision, so nothing is created without the flag.
    expect(await setup('shop')).toMatchObject({ code: 1, ok: false, project: null });
    const first = await setup('shop', '--local-inbox', '--agent', 'claude');
    expect(first).toMatchObject({ code: 0, ok: true, project: { appId: 'shop', reported: false } });
    expect(first.project.code).toContain('data-app="shop"');
    expect(await setup('blog', '--agent', 'codex')).toMatchObject({ code: 0, ok: true, project: { appId: 'blog' } });
    expect((await setup('shop')).project.code).toBe(first.project.code);
    const read = () => JSON.parse(readFileSync(path.join(homeDir, '.config/shipbox/daemon.json'), 'utf8'));
    const saved = read();
    expect([saved.dispatch.runner, saved.perApp.blog.dispatch.runner, saved.perApp.shop]).toEqual(['claude', 'codex', undefined]);

    const state = await (await fetch(`http://127.0.0.1:${port}/api/setup`)).json() as { agents: { runner: string; command: string }[] };
    expect(state.agents.filter(a => a.command === 'amp').map(a => a.runner)).toEqual(['amp']);
    for (const [runner, label] of [['amp-orb', 'Amp Orb (remote)'], ['amp', 'Amp (local)']] as const) {
      const result = await setup('blog', '--agent', runner);
      expect(result.ok).toBe(true);
      expect(result.checks.find((c: { name: string }) => c.name === 'Agent').detail).toContain(label);
      expect(read().perApp.blog.dispatch.runner).toBe(runner);
    }
  } finally {
    daemon.kill();
    await daemon.exited;
  }
}, 30_000);
