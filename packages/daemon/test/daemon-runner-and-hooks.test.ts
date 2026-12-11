import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { runCliAgentPrompt, type CliRunnerSpawnFn } from '../src/agent-runner';
import { defaultExecCmd } from '../src/exec';
import { resolveExecution } from '../src/execution';
import { createDaemonHooksPlugin, loadDaemonHooks } from '../src/hooks';
import { buildSystemdUserUnit, LAUNCH_AGENT_LABEL } from '../src/launchd';
import { runSingleFeedbackTriage } from '../src/plugin-acp-triage';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { PluginBus } from '../src/plugin-bus';
import { resolvePolicyForApp, saveDaemonLocalConfig } from '../src/policy';
import { attachWorkOrderRex } from '../src/runner';
import { DaemonStore } from '../src/store';
import type { DaemonEvent, DaemonLogger } from '../src/types';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

const silentLogger: DaemonLogger = { info() {}, warn() {}, error() {} };

function makeStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function makeMockCliSpawn(
  handler: (cmd: readonly string[], cwd: string | undefined, env: Readonly<Record<string, string | undefined>> | undefined, stdinText: string) => {
    readonly stdout?: string;
    readonly stderr?: string;
    readonly exitCode?: number;
  },
): CliRunnerSpawnFn {
  return (cmd, opts) => {
    let stdinAcc = '';
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>(r => { resolveExit = r; });
    let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
    let stderrCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
    const stderr = new ReadableStream<Uint8Array>({ start(c) { stderrCtrl = c; } });
    const enc = new TextEncoder();
    const finish = () => {
      const res = handler(cmd, opts.cwd, opts.env, stdinAcc);
      if (res.stdout) stdoutCtrl.enqueue(enc.encode(res.stdout));
      if (res.stderr) stderrCtrl.enqueue(enc.encode(res.stderr));
      stdoutCtrl.close();
      stderrCtrl.close();
      resolveExit(res.exitCode ?? 0);
    };
    return {
      stdin: {
        write(chunk: string | Uint8Array) {
          stdinAcc += typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
        },
        end() { finish(); },
      },
      stdout,
      stderr,
      exited,
      kill() {
        try { stdoutCtrl.close(); } catch {}
        try { stderrCtrl.close(); } catch {}
        resolveExit(143);
      },
    };
  };
}

describe('Shipbox open-source daemon: Safe by Default, AgentRunner, and Hooks', () => {
  test('empty daemon config resolves strictly Safe by Default and neutral service label', () => {
    const policy = resolvePolicyForApp({});
    expect(LAUNCH_AGENT_LABEL).toBe('dev.shipbox.daemon');
    expect(policy.mode).toBe('notify');
    expect(policy.autoWakeRex).toBe(false);
    expect(policy.hooksModule).toBeNull();
    expect(policy.triage).toMatchObject({
      engine: 'heuristic',
      model: '',
      autoCloseNoise: false,
      autoReplyNeedsInfo: false,
      autoRunBugfix: false,
      autonomousDefault: false,
    });
    expect(policy.dispatch).toMatchObject({
      runner: 'claude',
      runnerCommand: null,
      allowAutoShip: false,
      maxConcurrentWorkers: 3,
    });
    for (const skills of Object.values(policy.dispatch.injectSkillsByRoute)) {
      expect(skills).toEqual([]);
    }
    const unit = buildSystemdUserUnit({ homeDir: '/home/dev', bunPath: '/usr/local/bin/bun', cliMainPath: '/opt/shipbox/cli.ts' });
    expect(unit).toContain('ExecStart=/usr/local/bin/bun /opt/shipbox/cli.ts daemon run');
    expect(unit).toContain('WorkingDirectory=/home/dev');
  });

  test('runCliAgentPrompt supports claude, codex, and custom command presets', async () => {
    const seen: Array<{ cmd: readonly string[]; promptFile?: string }> = [];
    const spawn = makeMockCliSpawn((cmd, _cwd, env, stdinText) => {
      seen.push({ cmd, promptFile: env?.SHIPBOX_PROMPT_FILE });
      if (cmd[0] === 'claude') {
        expect(stdinText).toContain('Fix header alignment');
        return { stdout: JSON.stringify({ result: 'Patched CSS grid.', session_id: 'claude-sid-1', total_cost_usd: 0.042 }) };
      }
      if (cmd[0] === 'codex') {
        return { stdout: 'Applied patch in codex.' };
      }
      const promptFromFile = env?.SHIPBOX_PROMPT_FILE ? readFileSync(env.SHIPBOX_PROMPT_FILE, 'utf8') : '';
      expect(promptFromFile).toContain('Custom prompt body');
      return { stdout: JSON.stringify({ text: 'Custom runner ok', sessionId: 'custom-sid-7', costUsd: 0.01 }) };
    });

    const claudeRes = await runCliAgentPrompt({
      runner: 'claude', cwd: '/tmp', prompt: 'Fix header alignment', model: 'claude-sonnet-4-6',
      resumeSessionId: 'prev-1', allowWrite: true, timeoutMs: 5000, spawnImpl: spawn,
    });
    expect(claudeRes).toMatchObject({ text: 'Patched CSS grid.', sessionId: 'claude-sid-1', costUsd: 0.042, exitCode: 0 });
    expect(seen[0]!.cmd).toEqual(['claude', '-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-4-6', '--resume', 'prev-1', '--dangerously-skip-permissions']);

    const codexRes = await runCliAgentPrompt({
      runner: 'codex', cwd: '/tmp', prompt: 'Fix login', model: 'gpt-5', allowWrite: true, timeoutMs: 5000, spawnImpl: spawn,
    });
    expect(codexRes).toMatchObject({ text: 'Applied patch in codex.', sessionId: null, exitCode: 0 });
    expect(seen[1]!.cmd).toEqual(['codex', 'exec', '-C', '/tmp', '-m', 'gpt-5', '--full-auto', '-']);

    const cmdRes = await runCliAgentPrompt({
      runner: 'command', runnerCommand: 'my-agent --batch', cwd: '/tmp', prompt: 'Custom prompt body',
      timeoutMs: 5000, spawnImpl: spawn,
    });
    expect(cmdRes).toMatchObject({ text: 'Custom runner ok', sessionId: 'custom-sid-7', costUsd: 0.01, exitCode: 0 });
    expect(seen[2]!.cmd).toEqual(['sh', '-lc', 'my-agent --batch']);
  });

  test('claude stream-json resets idle watchdog, emits early sessionId and readable activity, and honors probeActivity', async () => {
    const activities: string[] = [];
    const seenSessionIds: string[] = [];
    const enc = new TextEncoder();

    const streamingSpawn: CliRunnerSpawnFn = () => {
      let resolveExit!: (code: number) => void;
      const exited = new Promise<number>(r => { resolveExit = r; });
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      const stderr = makeStream('');
      const push = (obj: unknown) => stdoutCtrl.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
      const run = async () => {
        push({ type: 'system', subtype: 'init', session_id: 'claude-stream-42' });
        await Bun.sleep(45);
        push({
          type: 'assistant',
          session_id: 'claude-stream-42',
          message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: '/tmp/wt/src/compare-align.ts' } }] },
        });
        await Bun.sleep(45);
        push({
          type: 'assistant',
          session_id: 'claude-stream-42',
          message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'pnpm build' } }] },
        });
        await Bun.sleep(45);
        push({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Alignment fixed.',
          session_id: 'claude-stream-42',
          total_cost_usd: 0.123,
        });
        stdoutCtrl.close();
        resolveExit(0);
      };
      return {
        stdin: { write() {}, end() { void run(); } },
        stdout,
        stderr,
        exited,
        kill() {
          try { stdoutCtrl.close(); } catch {}
          resolveExit(143);
        },
      };
    };

    // Total runtime ~135ms exceeds idleTimeoutMs (80ms), but streaming NDJSON keeps resetting idle watchdog.
    const streamRes = await runCliAgentPrompt({
      runner: 'claude',
      cwd: '/tmp',
      prompt: 'Fix alignment',
      timeoutMs: 5000,
      idleTimeoutMs: 80,
      onSessionId: sid => seenSessionIds.push(sid),
      onActivity: snippet => activities.push(snippet),
      spawnImpl: streamingSpawn,
    });
    expect(streamRes).toMatchObject({ text: 'Alignment fixed.', sessionId: 'claude-stream-42', costUsd: 0.123, exitCode: 0 });
    expect(seenSessionIds).toEqual(['claude-stream-42']);
    expect(activities).toContain('Write compare-align.ts');
    expect(activities).toContain('Bash: pnpm build');

    // Silent buffered runner survives past idleTimeoutMs when external probeActivity reports fresh worktree edits.
    let probeCalls = 0;
    const silentActiveSpawn: CliRunnerSpawnFn = () => {
      let resolveExit!: (code: number) => void;
      const exited = new Promise<number>(r => { resolveExit = r; });
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      return {
        stdin: {
          write() {},
          end() {
            setTimeout(() => {
              stdoutCtrl.enqueue(enc.encode(JSON.stringify({ text: 'Done silently' })));
              stdoutCtrl.close();
              resolveExit(0);
            }, 130);
          },
        },
        stdout,
        stderr: makeStream(''),
        exited,
        kill() {
          try { stdoutCtrl.close(); } catch {}
          resolveExit(143);
        },
      };
    };
    const probedRes = await runCliAgentPrompt({
      runner: 'command',
      runnerCommand: 'silent-agent',
      cwd: '/tmp',
      prompt: 'Work silently',
      timeoutMs: 5000,
      idleTimeoutMs: 60,
      probeActivity: () => {
        probeCalls += 1;
        return { lastActivityMs: Date.now(), activity: 'worktree 文件更新 (compare-align.ts)' };
      },
      spawnImpl: silentActiveSpawn,
    });
    expect(probedRes.text).toBe('Done silently');
    expect(probeCalls).toBeGreaterThanOrEqual(1);

    // Truly stalled runner with no stdout and no external activity still fails with idle timeout.
    const stalledSpawn: CliRunnerSpawnFn = () => {
      let resolveExit!: (code: number) => void;
      const exited = new Promise<number>(r => { resolveExit = r; });
      let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
      return {
        stdin: { write() {}, end() {} },
        stdout,
        stderr: makeStream(''),
        exited,
        kill() {
          try { stdoutCtrl.close(); } catch {}
          resolveExit(143);
        },
      };
    };
    await expect(
      runCliAgentPrompt({
        runner: 'command',
        runnerCommand: 'hang-agent',
        cwd: '/tmp',
        prompt: 'Hang',
        timeoutMs: 5000,
        idleTimeoutMs: 50,
        probeActivity: () => null,
        spawnImpl: stalledSpawn,
      }),
    ).rejects.toThrow('Runner idle timed out after 50ms');

    // Claude stream-json error result surfaces as failure even with exit code 0.
    const errResultSpawn = makeMockCliSpawn(() => ({
      stdout: `${JSON.stringify({ type: 'result', is_error: true, result: 'API overloaded', session_id: 'claude-err-1' })}\n`,
      exitCode: 0,
    }));
    await expect(
      runCliAgentPrompt({
        runner: 'claude',
        cwd: '/tmp',
        prompt: 'Fail',
        timeoutMs: 5000,
        spawnImpl: errResultSpawn,
      }),
    ).rejects.toThrow("Runner 'claude' failed: API overloaded");
  });

  test('triage and worktree worker run end-to-end with non-AGY CLI runner and stay in ready_review by default', async () => {
    const homeDir = harness.makeTempDir('cli-runner-e2e');
    const repoRoot = path.join(homeDir, 'demo-repo');
    mkdirSync(repoRoot, { recursive: true });
    writeFileSync(path.join(repoRoot, 'app.ts'), 'export const ok = false;\n', 'utf8');
    await defaultExecCmd('git', ['init', '-b', 'main'], { cwd: repoRoot });
    await defaultExecCmd('git', ['config', 'user.email', 'dev@example.com'], { cwd: repoRoot });
    await defaultExecCmd('git', ['config', 'user.name', 'Dev'], { cwd: repoRoot });
    await defaultExecCmd('git', ['add', '.'], { cwd: repoRoot });
    await defaultExecCmd('git', ['commit', '-m', 'init'], { cwd: repoRoot });

    const store = new DaemonStore(':memory:');
    try {
      const triageSpawn = makeMockCliSpawn(() => ({
        stdout: JSON.stringify({
          result: JSON.stringify({ route: 'auto_acp', track: 'A', title: 'Fix ok flag', reason: 'Clear boolean inversion' }),
          session_id: 'claude-triage-1',
          total_cost_usd: 0.005,
        }),
      }));
      const ev: DaemonEvent = {
        id: 1, eventType: 'feedback.created', appId: 'demo-app', threadId: 'fb_runner_1',
        payload: { title: 'ok flag inverted' }, createdAt: '2026-12-10T00:00:00Z',
      };
      const triaged = await runSingleFeedbackTriage({
        event: ev, store, logger: silentLogger, homeDir, triagePool: null, cliSpawnImpl: triageSpawn,
        loadGlobalConfig: createDefaultGlobalConfig,
        loadDaemonConfig: () => ({
          mode: 'acp-triage',
          repoPaths: { 'demo-app': repoRoot },
          triage: { engine: 'runner', autoRunBugfix: true },
          dispatch: { runner: 'claude' },
        }),
      });
      expect(triaged.decision.route).toBe('auto_acp');
      expect(triaged.workOrder.status).toBe('queued');

      const workerSpawn: CliRunnerSpawnFn = (_cmd, opts) => {
        const cwd = opts.cwd!;
        const exited = (async () => {
          writeFileSync(path.join(cwd, 'app.ts'), 'export const ok = true;\n', 'utf8');
          await defaultExecCmd('git', ['add', 'app.ts'], { cwd });
          await defaultExecCmd('git', ['commit', '-m', 'fix: set ok = true'], { cwd });
          return 0;
        })();
        return {
          stdin: { write() {}, end() {} },
          stdout: makeStream(JSON.stringify({ result: 'USER_SUMMARY: Fixed ok flag.', session_id: 'claude-wo-1', total_cost_usd: 0.02 })),
          stderr: makeStream(''),
          exited,
          kill() {},
        };
      };

      const mgr = new AcpWorkerManager({
        homeDir, logger: silentLogger, runner: 'claude', cliSpawnImpl: workerSpawn, highRiskReview: false,
      });
      const res = await mgr.runWorkOrder(triaged.workOrder, {
        repoRoot, store, logger: silentLogger, homeDir, runner: 'claude', cliSpawnImpl: workerSpawn,
      });
      expect(res.outcome).toBe('completed');
      expect(res.workOrder.status).toBe('ready_review'); // Safe by Default: no auto-ship
      expect(res.acpSessionId).toBe('claude-wo-1');
    } finally {
      store.close();
    }
  });

  test('amp-orb worker runs the fix in an Amp orb and brings its pushed branch back for the normal ship path', async () => {
    const homeDir = harness.makeTempDir('amp-orb-e2e');
    const originDir = path.join(homeDir, 'origin.git');
    const repoRoot = path.join(homeDir, 'repo');
    const orbDir = path.join(homeDir, 'orb-checkout');
    const git = (cwd: string, ...args: string[]) => defaultExecCmd('git', args, { cwd });
    mkdirSync(repoRoot, { recursive: true });
    await defaultExecCmd('git', ['init', '--bare', '-b', 'main', originDir]);
    writeFileSync(path.join(repoRoot, 'app.ts'), 'export const ok = false;\n', 'utf8');
    await git(repoRoot, 'init', '-b', 'main');
    await git(repoRoot, 'config', 'user.email', 'dev@example.com');
    await git(repoRoot, 'config', 'user.name', 'Dev');
    await git(repoRoot, 'add', '.');
    await git(repoRoot, 'commit', '-m', 'init');
    await git(repoRoot, 'remote', 'add', 'origin', originDir);
    await git(repoRoot, 'push', '-q', 'origin', 'main');

    const prevAmpBin = process.env.SHIPBOX_AMP_BIN;
    process.env.SHIPBOX_AMP_BIN = 'false'; // cost lookup must not reach the real Amp CLI
    const store = new DaemonStore(':memory:');
    try {
      const wo = store.upsertWorkOrder({
        id: 'wo_fb_orb_1', appId: 'demo-app', title: 'Fix ok flag', status: 'queued', track: 'A',
        primaryThreadId: 'fb_orb_1', threadIds: ['fb_orb_1'], triageRoute: 'auto_acp',
      });
      let seenCmd: readonly string[] = [];
      // Stands in for `amp -ox`: the orb works in its own clone and pushes the branch the prompt names.
      const orbSpawn: CliRunnerSpawnFn = (cmd) => {
        seenCmd = cmd;
        let prompt = '';
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>(r => { resolveExit = r; });
        let stdoutCtrl!: ReadableStreamDefaultController<Uint8Array>;
        const stdout = new ReadableStream<Uint8Array>({ start(c) { stdoutCtrl = c; } });
        const run = async () => {
          const branch = /git checkout -B (\S+) (\S+)/.exec(prompt);
          if (!branch) throw new Error('prompt does not name the orb branch');
          await defaultExecCmd('git', ['clone', '-q', originDir, orbDir]);
          await git(orbDir, 'config', 'user.email', 'orb@example.com');
          await git(orbDir, 'config', 'user.name', 'Orb');
          await git(orbDir, 'checkout', '-q', '-B', branch[1]!, branch[2]!);
          writeFileSync(path.join(orbDir, 'app.ts'), 'export const ok = true;\n', 'utf8');
          await git(orbDir, 'commit', '-qam', 'fix: set ok = true (orb)');
          await git(orbDir, 'push', '-q', '-f', 'origin', `HEAD:refs/heads/${branch[1]}`);
          stdoutCtrl.enqueue(new TextEncoder().encode([
            JSON.stringify({ type: 'system', subtype: 'init', session_id: 'T-01a265db-cd6c-7762-82aa-489597984778' }),
            JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'USER_SUMMARY: 已修好。', session_id: 'T-01a265db-cd6c-7762-82aa-489597984778' }),
          ].join('\n') + '\n'));
          stdoutCtrl.close();
          resolveExit(0);
        };
        return {
          stdin: { write(chunk: string | Uint8Array) { prompt += String(chunk); }, end() { void run(); } },
          stdout, stderr: makeStream(''), exited, kill() {},
        };
      };
      const mgr = new AcpWorkerManager({
        homeDir, logger: silentLogger, highRiskReview: false,
        accountResolver: () => { throw new Error('amp-orb must not reserve an agy account slot'); },
      });
      const res = await mgr.runWorkOrder(wo, {
        repoRoot, store, logger: silentLogger, homeDir, runner: 'amp-orb', cliSpawnImpl: orbSpawn,
        workerModel: 'gemini-4-neon-high',
      });

      expect(seenCmd.slice(1, 3)).toEqual(['-ox', '--stream-json']);
      expect(seenCmd).toContain('anthropic/claude-opus-5-5');
      expect(res.outcome).toBe('completed');
      expect(res.acpSessionId).toBe('T-01a265db-cd6c-7762-82aa-489597984778');
      expect(readFileSync(path.join(res.worktreePath!, 'app.ts'), 'utf8')).toBe('export const ok = true;\n');
      expect((await git(originDir, 'branch', '--list')).stdout.trim()).toBe('* main');
    } finally {
      if (prevAmpBin === undefined) delete process.env.SHIPBOX_AMP_BIN; else process.env.SHIPBOX_AMP_BIN = prevAmpBin;
      store.close();
    }
  });

  test('single-file hooks.ts handles resolveExecution, onFeedbackReceived, onHandoff, and onShipped without Rex', async () => {
    const homeDir = harness.makeTempDir('hooks-e2e');
    const repoRoot = path.join(homeDir, 'repo');
    mkdirSync(repoRoot, { recursive: true });
    const logPath = path.join(homeDir, 'hook-calls.json');
    const hooksPath = path.join(homeDir, 'hooks.ts');
    writeFileSync(hooksPath, `
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      const logPath = ${JSON.stringify(logPath)};
      const record = (entry) => {
        const cur = existsSync(logPath) ? JSON.parse(readFileSync(logPath, 'utf8')) : [];
        cur.push(entry);
        writeFileSync(logPath, JSON.stringify(cur), 'utf8');
      };
      export default {
        onFeedbackReceived(ctx) { record({ hook: 'onFeedbackReceived', threadId: ctx.event.threadId }); },
        resolveExecution(ctx) {
          record({ hook: 'resolveExecution', purpose: ctx.purpose, model: ctx.model });
          return { model: 'custom-model-1', bin: '/custom/bin/agent', env: { CUSTOM_SLOT: '3' }, slot: 3 };
        },
        onHandoff(ctx) {
          record({ hook: 'onHandoff', workOrderId: ctx.workOrder.id });
          return { handled: true, targetRef: 'tmux:shipbox:1', message: 'Opened in tmux' };
        },
        onShipped(ctx) { record({ hook: 'onShipped', workOrderId: ctx.workOrder.id }); },
      };
    `, 'utf8');

    const hooks = await loadDaemonHooks(hooksPath);
    expect(hooks?.resolveExecution).toBeFunction();

    const execRes = await resolveExecution({
      purpose: 'worker', model: 'default', homeDir,
    }, hooks?.resolveExecution);
    expect(execRes).toMatchObject({ model: 'custom-model-1', bin: '/custom/bin/agent', env: { CUSTOM_SLOT: '3' }, slot: 3, source: 'hook' });

    const cfgPath = path.join(homeDir, '.config', 'shipbox', 'daemon.json');
    saveDaemonLocalConfig({ mode: 'notify', hooksModule: hooksPath, repoPaths: { 'demo-app': repoRoot } }, cfgPath);

    const store = new DaemonStore(':memory:');
    try {
      const bus = new PluginBus({
        store, logger: silentLogger,
        plugins: [
          createDaemonHooksPlugin({
            resolvePolicy: appId => resolvePolicyForApp({ mode: 'notify', hooksModule: hooksPath }, appId),
            resolveRepoRoot: () => repoRoot,
            logger: silentLogger,
          }),
        ],
      });
      await bus.enqueue({
        id: 1, eventType: 'feedback.created', appId: 'demo-app', threadId: 'fb_h1',
        payload: { title: 'Need help' }, createdAt: '2026-12-10T00:00:00Z',
      });
      await bus.drain();

      const wo = store.upsertWorkOrder({
        id: 'wo_handoff_hook', appId: 'demo-app', title: 'Custom handoff', status: 'needs_human', track: 'B',
        primaryThreadId: 'fb_h1', threadIds: ['fb_h1'],
      });
      const handoff = await attachWorkOrderRex({ workOrderId: wo.id, store, homeDir, logger: silentLogger });
      expect(handoff.rexBlockId).toBe('tmux:shipbox:1');
      expect(store.getWorkOrder(wo.id)?.sessionRef).toBe('tmux:shipbox:1');

      await bus.notifyShipped({ ...wo, status: 'shipped' });
      const calls = JSON.parse(readFileSync(logPath, 'utf8')) as Array<{ hook: string }>;
      expect(calls.map(c => c.hook)).toEqual(['resolveExecution', 'onFeedbackReceived', 'onHandoff', 'onShipped']);
    } finally {
      store.close();
    }
  });
});
