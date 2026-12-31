import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultGlobalConfig } from '@shipbox/core';
import { runCliAgentPrompt, type CliRunnerSpawnFn } from '../src/agent-runner';
import { resolveExecution } from '../src/execution';
import { createDaemonHooksPlugin, loadDaemonHooks } from '../src/hooks';
import { buildSystemdUserUnit } from '../src/systemd';
import { createAcpTriagePlugin, runSingleFeedbackTriage } from '../src/plugin-acp-triage';
import { AcpWorkerManager } from '../src/plugin-acp-worker';
import { createInboxAdminClient } from '../src/inbox-client';
import { PluginBus } from '../src/plugin-bus';
import { normalizeRunnerModel, resolveEffectiveWorkerTier, resolvePolicyForApp, saveDaemonLocalConfig, selectWorkerModel } from '../src/policy';
import { resolveWorkerModel } from '../src/acp-worker-accounts';
import { attachWorkOrderRex, triggerWorkOrderAcpWorker } from '../src/runner';
import { resolveWorktreePath, sanitizeWorktreeBranch } from '../src/worktree';
import { isPidAlive } from '../src/process-lock';
import { createTestHarness } from './helpers';
import { git, initGitRepo, makeEvent, makeFeedback, report, silentLogger, TestStore, triagePool } from './worker-fixture';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());

type CliRun = {
  cwd?: string;
  cmd: readonly string[];
  prompt: string;
  push(event: object): void;
};

function cliSpawn(run: (input: CliRun) => string | Promise<string>): CliRunnerSpawnFn {
  return (cmd, { cwd }) => {
    const done = Promise.withResolvers<number>();
    let output!: ReadableStreamDefaultController<Uint8Array>;
    const stdout = new ReadableStream<Uint8Array>({ start(c) { output = c; } });
    const write = (line: string) => output.enqueue(new TextEncoder().encode(line + '\n'));
    const push = (event: object) => write(JSON.stringify(event));
    let prompt = '';
    return {
      stdout, exited: done.promise,
      stdin: {
        write(chunk) { prompt += String(chunk); },
        end() {
          Promise.resolve(run({ cmd, prompt, push, cwd })).then(text => {
            write(text);
            output.close();
            done.resolve(0);
          }).catch(done.reject);
        },
      },
      kill() { done.resolve(143); },
    };
  };
}

test('fresh installs require explicit write access, including in resumed CLI sessions', async () => {
  expect(resolvePolicyForApp({})).toMatchObject({
    mode: 'notify', autoWakeRex: false,
    triage: { engine: 'heuristic', autoCloseNoise: false, autoReplyNeedsInfo: false, autoRunBugfix: false, autonomousDefault: false },
    dispatch: { runner: 'claude', allowAutoShip: false },
  });
  const unit = buildSystemdUserUnit({ homeDir: '/home/dev', bunPath: '/usr/local/bin/bun', cliMainPath: '/opt/shipbox/cli.ts' });
  expect(unit).toContain('ExecStart=/usr/local/bin/bun /opt/shipbox/cli.ts daemon run');
  expect(unit).toContain('WorkingDirectory=/home/dev');

  const commands: Array<readonly string[]> = [];
  const updates: string[] = [];
  const spawnImpl = cliSpawn(async ({ cmd, push, prompt }) => {
    commands.push(cmd);
    if (cmd[1] === 'exec') {
      const image = cmd[cmd.indexOf('-i') + 1]!;
      expect(readFileSync(image, 'base64')).toBe('aW1hZ2U=');
      expect(prompt).toContain(image);
      return 'Read only';
    }
    push({ type: 'system', subtype: 'init', session_id: 'save-1' });
    await Bun.sleep(45);
    push({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'pnpm build' } }] } });
    await Bun.sleep(45);
    return JSON.stringify({ type: 'result', result: 'Fixed', session_id: 'save-1', total_cost_usd: 0.123 });
  });
  const options = {
    cwd: '/tmp', usdToCny: 7, timeoutMs: 3000, spawnImpl,
    blocks: [{ type: 'text', text: 'Review' }, { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }],
  } as const;
  expect((await runCliAgentPrompt({ ...options, runner: 'codex' })).text).toBe('Read only');
  expect(commands[0]).not.toContain('--full-auto');
  const result = await runCliAgentPrompt({
    ...options, runner: 'claude', allowWrite: true, resumeSessionId: 'save-1', idleTimeoutMs: 80,
    onSessionId: id => updates.push(id), onActivity: line => updates.push(line),
  });
  expect(result).toMatchObject({ text: 'Fixed', sessionId: 'save-1', costCny: 0.861 });
  expect(commands[1]?.slice(-3)).toEqual(['--resume', 'save-1', '--dangerously-skip-permissions']);
  expect(updates[0]).toBe('save-1');
  expect(updates).toContain('Bash: pnpm build');
});

test('the selected triage tool handles a report, follow-up and digest without falling through to the project pool', async () => {
  const homeDir = harness.makeTempDir('stage-routing');
  using store = new TestStore();
  const commands: (readonly string[])[] = [];
  let poolCalls = 0;
  const pool = triagePool(() => { poolCalls++; return { text: '{"aiSummary":"wrong tool"}' }; });
  const cliSpawnImpl = cliSpawn(({ cmd, prompt, push }) => {
    commands.push(cmd);
    const answer = prompt.includes('Target Requirement')
      ? { aiSummary: 'Prepare pricing options' }
      : { route: 'needs_human', title: 'Checkout', track: 'B', reason: 'Review' };
    push({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } });
    return '';
  });
  const run = (id: number, kind: 'feedback' | 'requirement', reply = false) => {
    const threadId = 'fb_' + kind;
    return runSingleFeedbackTriage({
      event: makeEvent(id, { threadId, eventType: reply ? 'feedback.replied' : 'feedback.created' }),
      feedback: makeFeedback(threadId, { kind, messages: [report('m' + id, 'Checkout details')] }),
      store, logger: silentLogger, homeDir, cliSpawnImpl, triagePool: pool, skillsCatalog: [],
      loadGlobalConfig: createDefaultGlobalConfig,
      loadDaemonConfig: () => ({
        mode: 'acp-triage', triage: { engine: 'agy-acp' }, repoPaths: { 'shop-web': homeDir },
        dispatch: { runner: 'agy-acp', modelRoutes: { triage: { runner: 'codex', model: 'gpt-example' } } },
      }),
    });
  };
  await run(1, 'feedback');
  await run(2, 'feedback', true);
  const collected = await run(3, 'requirement');
  expect(poolCalls).toBe(0);
  expect(commands).toHaveLength(3);
  for (const args of commands) expect(args).toEqual(expect.arrayContaining(['exec', '-m', 'gpt-example', '--sandbox', 'read-only']));
  expect(collected.workOrder).toMatchObject({ status: 'collected', triageModel: 'gpt-example', triageSummary: 'Prepare pricing options' });
});

test('codex reports usage from its recorded session, also after a timeout, and never turns a missing record into zero', async () => {
  const homeDir = harness.makeTempDir('codex-cost');
  const usage: [number, number | null][] = [];
  const run = (id: string, finish: boolean) => runCliAgentPrompt({
    runner: 'codex', cwd: '/tmp', homeDir, blocks: [{ type: 'text', text: 'Fix' }], allowWrite: true, usdToCny: 10, timeoutMs: 60,
    pricing: { ...createDefaultGlobalConfig(), usdToCny: 10, models: [{ match: 'gpt-example', label: 'Example', inputUsdPer1m: 1, cacheReadUsdPer1m: 0.1, outputUsdPer1m: 0 }] },
    onUsage: (turns, cny) => usage.push([turns, cny]),
    spawnImpl: cliSpawn(async ({ cmd, push }) => {
      expect(cmd).toContain('--json');
      expect(cmd).not.toContain('--full-auto'); // Removed from the Codex CLI.
      push({ type: 'thread.started', thread_id: id });
      if (id !== 'lost') {
        const tokens = { input_tokens: 3_000_000, cached_input_tokens: 1_000_000, output_tokens: 5 };
        const dir = path.join(homeDir, '.codex/sessions/2026/01/01');
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, `rollout-2026-${id}.jsonl`), [
          { type: 'session_meta', payload: { id } }, { type: 'turn_context', payload: { model: 'gpt-example' } },
          { type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'token_count', info: { last_token_usage: tokens, total_token_usage: tokens } } },
        ].map(line => JSON.stringify(line)).join('\n'));
      }
      if (!finish) await new Promise(() => {});
      push({ type: 'item.completed', item: { type: 'agent_message', text: 'Done' } });
      return JSON.stringify({ type: 'turn.completed', usage: {} });
    }),
  });
  expect(await run('done', true)).toEqual({ text: 'Done', sessionId: 'done', costCny: 21 });
  expect(await run('lost', true)).toMatchObject({ costCny: null });
  await expect(run('slow', false)).rejects.toThrow('timed out');
  expect(usage).toEqual([[1, 21], [0, null], [1, 21]]);
});

test('pi runner streams JSON events, defaults the model, and maps thinking by purpose', async () => {
  const homeDir = harness.makeTempDir('pi-runner');
  using store = new TestStore();
  const appId = 'demo-app';
  const triageCommands: Array<readonly string[]> = [];
  const cliSpawnImpl: CliRunnerSpawnFn = cliSpawn(({ cmd, push }) => {
    triageCommands.push(cmd);
    push({ type: 'session', id: 'pi-triage-1' });
    push({
      type: 'message_end',
      message: {
        role: 'assistant', stopReason: 'stop', usage: { cost: { total: 0.01 } },
        content: [{ type: 'text', text: JSON.stringify({ route: 'needs_human', title: '保存异常', track: 'B', reason: '检查' }) }],
      },
    });
    return '';
  });
  const triage = await runSingleFeedbackTriage({
    event: makeEvent(1, { appId, payload: { title: '保存异常' } }),
    store, logger: silentLogger, homeDir, cliSpawnImpl, triagePool: null, skillsCatalog: [],
    loadGlobalConfig: () => ({ ...createDefaultGlobalConfig(), usdToCny: 7 }),
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [appId]: homeDir },
      triage: { engine: 'runner', model: 'gemini-example-low' }, dispatch: { runner: 'pi' },
    }),
  });
  expect(triageCommands[0]).toEqual(expect.arrayContaining([
    '--mode', 'json', '--thinking', 'low',
  ]));
  expect(triageCommands[0]).not.toContain('--model');
  expect(triage.costCny).toBeCloseTo(0.07, 5);

  const workerCommands: Array<readonly string[]> = [];
  const spawnImpl = cliSpawn(({ cmd, push }) => {
    workerCommands.push(cmd);
    push({ type: 'session', id: 'pi-worker-1' });
    push({
      type: 'message_end',
      message: {
        role: 'assistant', stopReason: 'stop', usage: { cost: { total: 0.01 } },
        content: [{ type: 'text', text: 'Done' }],
      },
    });
    return '';
  });
  const result = await runCliAgentPrompt({
    runner: 'pi', cwd: homeDir, usdToCny: 7, timeoutMs: 3000, blocks: [{ type: 'text', text: 'Fix it' }],
    model: 'example/custom-model', allowWrite: true, resumeSessionId: 'pi-worker-0', spawnImpl,
  });
  expect(workerCommands[0]).toEqual(expect.arrayContaining([
    '--mode', 'json', '--model', 'example/custom-model', '--thinking', 'high', '--session', 'pi-worker-0', '--approve',
  ]));
  expect(result).toMatchObject({ text: 'Done', sessionId: 'pi-worker-1', costCny: 0.07 });
  expect(resolveWorkerModel('pi', 'gemini-example-medium', 'A')).toBe('');
  expect(resolveWorkerModel('agy-acp', 'example/sample-model', 'A')).toBe('');
});

test('Pi worker usage is attached to its actual prompt once, including an interrupted session', async () => {
  const homeDir = harness.makeTempDir('pi-bill');
  const repoRoot = path.join(homeDir,'repo');
  initGitRepo(repoRoot);
  using store = new TestStore();
  const manager = new AcpWorkerManager({store, homeDir, logger:silentLogger});
  try {
    for (const id of ['complete','interrupted']) {
      const spawnImpl = cliSpawn(({push}) => {
        push({type:'session',id:'session-'+id});
        for (const stopReason of ['toolUse', id === 'complete'?'stop':'aborted']) {
          push({type:'message_end',message:{role:'assistant',stopReason,usage:{cost:{total:0.1}},
            content:[{type:'text',text:'done'}]}});
        }
        return '';
      });
      const result = await manager.runWorkOrder(store.seed(id,'queued'),
        {store, homeDir, repoRoot, logger:silentLogger, runner:'pi', spawnImpl});
      const [prompt] = store.promptLedger.recent(0,Date.now()).filter(p=>p.orderId===id);
      expect(prompt).toMatchObject({sessionId:'session-'+id,turns:2});
      const expected = 0.2 * createDefaultGlobalConfig().usdToCny;
      expect(result.workOrder.workerCostCny).toBeCloseTo(expected,4);
      expect(store.runs.list(id)[0]?.costCny).toBeCloseTo(expected,4);
      expect(store.promptLedger.post(prompt!.id,{turns:2,cny:expected})).toBe(false);
    }
  } finally {await manager.dispose();}
});

test('pi runner treats an auto-retried provider error as recovered when the final turn succeeds', async () => {
  const homeDir = harness.makeTempDir('pi-retry');
  const spawnImpl = cliSpawn(({ push }) => {
    push({ type: 'session', id: 'pi-retry-1' });
    push({
      type: 'message_end',
      message: {
        role: 'assistant', stopReason: 'error', errorMessage: 'Remote example: connection lost mid-reply (http2: client connection lost)',
        content: [], usage: { cost: { total: 0.01 } },
      },
    });
    push({
      type: 'message_end',
      message: {
        role: 'assistant', stopReason: 'stop', usage: { cost: { total: 0.02 } },
        content: [{ type: 'text', text: 'Recovered and delivered' }],
      },
    });
    return '';
  });
  const result = await runCliAgentPrompt({
    runner: 'pi', cwd: homeDir, usdToCny: 7, timeoutMs: 3000,
    blocks: [{ type: 'text', text: 'Fix it' }], spawnImpl,
  });
  expect(result).toMatchObject({ text: 'Recovered and delivered', sessionId: 'pi-retry-1' });
  expect(result.costCny).toBeCloseTo(0.21, 3);
});

test('pi runner bills token usage from the Shipbox price table and isolates tools and system prompt', async () => {
  const homeDir = harness.makeTempDir('pi-pricing');
  using store = new TestStore();
  const appId = 'demo-app';
  const pricing = {
    ...createDefaultGlobalConfig(),
    usdToCny: 7,
    models: [{
      match: 'sample-model', label: 'DeepSeek', inputUsdPer1m: 0.3,
      cacheReadUsdPer1m: 0.006, outputUsdPer1m: 1.2,
    }],
  };
  let triageCmd: readonly string[] = [];
  let systemPromptText = '';
  let triageStdin = '';
  const cliSpawnImpl: CliRunnerSpawnFn = cliSpawn(({ cmd, push, prompt }) => {
    triageCmd = cmd;
    triageStdin = prompt;
    const idx = cmd.indexOf('--append-system-prompt');
    systemPromptText = idx >= 0 ? readFileSync(cmd[idx + 1]!, 'utf8') : '';
    push({
      type: 'message_end',
      message: {
        role: 'assistant', stopReason: 'stop', model: 'example/sample-model',
        usage: {
          input: 1_000_000, output: 500_000, cacheRead: 2_000_000, cacheWrite: 0,
          cost: { total: 0.01 },
        },
        content: [{ type: 'text', text: JSON.stringify({ route: 'needs_human', title: '保存异常', track: 'B', reason: '检查' }) }],
      },
    });
    return '';
  });
  const triage = await runSingleFeedbackTriage({
    event: makeEvent(1, { appId, payload: { title: '保存异常' } }),
    store, logger: silentLogger, homeDir, cliSpawnImpl, triagePool: null, skillsCatalog: [],
    loadGlobalConfig: () => pricing,
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [appId]: homeDir },
      triage: { engine: 'runner', model: 'example/sample-model' },
      dispatch: { runner: 'pi' },
    }),
  });
  expect(triageCmd).toContain('--no-tools');
  expect(triageCmd).toContain('--append-system-prompt');
  expect(systemPromptText).toContain('Shipbox DEMAND-MANAGER MINDSET');
  expect(triageStdin).not.toContain('Shipbox DEMAND-MANAGER MINDSET');
  expect(triage.costCny).toBeCloseTo(6.384, 3);

  const imageCmd: { cmd?: readonly string[]; prompt?: string; image?: string } = {};
  const imageSpawn: CliRunnerSpawnFn = cliSpawn(({ cmd, push, prompt }) => {
    imageCmd.cmd = cmd;
    imageCmd.prompt = prompt;
    const arg = cmd.find(item => item.startsWith('@') && item.endsWith('.png'));
    imageCmd.image = arg ? readFileSync(arg.slice(1), 'base64') : '';
    push({
      type: 'message_end',
      message: {
        role: 'assistant', stopReason: 'stop', model: 'example/sample-model',
        usage: { input: 1000, output: 1000, cost: { total: 0 } },
        content: [{ type: 'text', text: 'Done' }],
      },
    });
    return '';
  });
  await runCliAgentPrompt({
    runner: 'pi', cwd: homeDir, usdToCny: 7, pricing, tools: 'readonly', timeoutMs: 3000,
    blocks: [{ type: 'text', text: 'Review' }, { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }],
    model: 'example/sample-model', spawnImpl: imageSpawn,
  });
  expect(imageCmd.cmd).toEqual(expect.arrayContaining(['--tools', 'read,grep,find,ls']));
  expect(imageCmd.cmd).not.toContain('--approve');
  const imageArg = imageCmd.cmd!.find(arg => arg.startsWith('@') && arg.endsWith('.png'));
  expect(imageArg).toBeTruthy();
  expect(imageCmd.image).toBe('aW1hZ2U=');
  expect(imageCmd.prompt).not.toContain(imageArg!.slice(1));
});

test.skipIf(process.platform === 'win32')('cancellation reaps descendants even when they ignore TERM and close their pipes', async () => {
  const cwd = harness.makeTempDir('runner-cancel');
  const controller = new AbortController();
  let pids: number[] = [];
  const run = runCliAgentPrompt({
    runner: 'command', cwd, blocks: [{ type: 'text', text: 'cancel this' }],
    usdToCny: 7, timeoutMs: 3000, signal: controller.signal,
    runnerCommand: `sh -c 'trap "" TERM; sleep 5 >/dev/null 2>&1 & echo "$$ $!" > pids; echo ready; exec >/dev/null 2>&1; wait' & wait`,
    onActivity(line) {
      if (line !== 'ready') return;
      pids = readFileSync(path.join(cwd, 'pids'), 'utf8').trim().split(' ').map(Number);
      if (pids.every(isPidAlive)) controller.abort();
    },
  });
  await expect(run).rejects.toThrow('Aborted by signal');
  expect(pids).toHaveLength(2);
  for (let i = 0; i < 50 && pids.some(isPidAlive); i++) await Bun.sleep(10);
  expect(pids.filter(isPidAlive)).toEqual([]);
});

test('a malformed paid response and a successful retry produce one triage bill, including on duplicate links', async () => {
  const homeDir = harness.makeTempDir('triage-receipt');
  using store = new TestStore();
  const appId = 'demo-app';
  let calls = 0;
  const cliSpawnImpl = cliSpawn(() => {
    const result = ++calls === 1 ? 'not JSON' : JSON.stringify({
      route: calls === 2 ? 'needs_human' : 'merge', title: '订单无法保存', track: 'B', reason: '重复扣款',
      ...(calls === 3 ? { mergeIntoWorkOrderId: 'wo_fb_1' } : {}),
    });
    return JSON.stringify({ result, session_id: 'try-' + calls, total_cost_usd: calls * 0.01 });
  });
  const triage = (id: number) => runSingleFeedbackTriage({
    event: makeEvent(id, { appId, payload: { title: '保存异常' } }),
    store, logger: silentLogger, homeDir, cliSpawnImpl, triagePool: null, skillsCatalog: [],
    loadGlobalConfig: () => ({ ...createDefaultGlobalConfig(), usdToCny: 7 }),
    loadDaemonConfig: () => ({
      mode: 'acp-triage', repoPaths: { [appId]: homeDir },
      triage: { engine: 'runner', maxAttempts: 2 }, dispatch: { runner: 'claude' },
    }),
  });
  const first = await triage(1);
  expect(first.costCny).toBe(0.21);
  const duplicate = await triage(2);
  expect(duplicate.decision.action).toBe('link_existing');
  expect(duplicate.workOrder.id).toBe(first.workOrder.id);
  expect(duplicate.workOrder.triageCostCny).toBe(0.42);
  const events = store.listWorkOrderEvents(first.workOrder.id).filter(e => e.costCny != null);
  expect(events.map(e => [e.kind, e.acpSessionId, e.costCny])).toEqual([
    ['triage_completed', 'try-2', 0.21], ['triage_completed', 'try-3', 0.21],
  ]);
});

test('a reporter correction during work and an operator note share one resumed session and one final answer', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('correction');
  const repoRoot = path.join(homeDir, 'repo');
  initGitRepo(repoRoot);
  const logger = silentLogger;
  const manager = new AcpWorkerManager({ store, logger, homeDir });
  const appId = 'demo-app';
  const threadId = 'fb_save';
  const wo = store.upsertWorkOrder({
    id: 'wo_save', appId, title: '如何保存订单', track: 'A', status: 'queued',
    primaryThreadId: threadId, threadIds: [threadId],
  });
  const prompts: string[] = [];
  const commands: string[][] = [];
  const report = '手机端保存后出现两笔订单';
  const device = '手机是华为';
  const instruction = '保留原订单';
  const inbox = createInboxAdminClient('https://example.invalid', 'test', (async (_url, init) => {
    if (!prompts.length) return Response.json({ feedback: null });
    if (init?.method) return new Response('{}');
    const messages = [report, device].map((body, i) => ({ id: 'msg_' + i, role: 'reporter', body }));
    return Response.json({ feedback: { status: 'open', messages } });
  }) as typeof fetch);
  const bus = new PluginBus({ store, logger, inbox, plugins: [createAcpTriagePlugin({
    homeDir, loadGlobalConfig: createDefaultGlobalConfig,
    loadDaemonConfig: () => ({ mode: 'acp-triage', repoPaths: { [appId]: repoRoot } }),
  })] });
  const initial = '在右上角选择保存。';
  const corrected = '请先核对两笔订单的编号，保留原订单。';
  const spawnImpl = cliSpawn(async ({ cmd, prompt }) => {
    commands.push([...cmd]);
    prompts.push(prompt);
    const userSummary = prompts.length === 1 ? initial : corrected;
    const result = ['```shipbox-worker', JSON.stringify({ version: 1, action: 'no_code', userSummary }), '```'].join('\n');
    if (prompts.length === 1) {
      for (const [index, bodyPreview] of [report, device].entries()) {
        await bus.enqueue({
          id: index + 2, eventType: 'feedback.replied', appId, threadId,
          payload: { role: 'reporter', bodyPreview, messageId: 'msg_' + index }, createdAt: new Date().toISOString(),
        });
      }
      store.operatorNotes.add(wo.id, instruction);
    }
    return JSON.stringify({ result, session_id: 'save-1', total_cost_usd: 0.01 });
  });
  try {
    const { workOrder } = await manager.runWorkOrder(wo, {
      repoRoot, store, logger, homeDir, runner: 'claude', spawnImpl, allowAutoShip: true, highRiskReview: false, inbox,
    });
    expect(prompts).toHaveLength(2);
    expect(commands[1]!.join(' ')).toContain('--resume save-1');
    expect(prompts[1]).toContain('【运营者插话】');
    expect(prompts[1]).toContain(instruction);
    expect(prompts[1]).toContain('【用户补充】');
    expect(prompts[1]).toContain(report);
    expect(prompts[1]).toContain(device);
    expect(store.operatorNotes.list(wo.id).map(n => n.body)).toEqual([instruction]);
    expect(store.operatorNotes.pending(wo.id)).toHaveLength(0);
    expect(store.runs.list(wo.id)).toHaveLength(1);
    expect(workOrder.resolutionKind).toBe('answered_no_code');
    const receipts = JSON.stringify(store.listOutbox().map(x => x.payload));
    expect(receipts).toContain(corrected);
    expect(receipts).not.toContain(initial);
  } finally {
    await manager.dispose();
  }
});

test('Amp Orb pushes its branch from a separate clone and Shipbox retrieves the edit', async () => {
  using store = new TestStore();
  const homeDir = harness.makeTempDir('amp-orb-e2e');
  const originDir = path.join(homeDir, 'origin.git');
  const repoRoot = path.join(homeDir, 'repo');
  const orbDir = path.join(homeDir, 'orb-checkout');
  initGitRepo(repoRoot);
  git(homeDir, 'init', '--bare', '-b', 'main', originDir);
  git(repoRoot, 'remote', 'add', 'origin', originDir);
  git(repoRoot, 'push', '-q', 'origin', 'main');

  const session_id = 'T-22222222-3333-7444-8555-666666666666';
  let seenCmd: readonly string[] = [];
  const orbSpawn = cliSpawn(({ cmd, prompt, push }) => {
    seenCmd = cmd;
    const branch = /git checkout -B (\S+) ([0-9a-f]{40})/.exec(prompt);
    if (!branch) throw new Error('prompt does not name the orb branch');
    git(homeDir, 'clone', '-q', originDir, orbDir);
    git(orbDir, 'config', 'user.email', 'orb@example.com');
    git(orbDir, 'config', 'user.name', 'Orb');
    git(orbDir, 'checkout', '-q', '-B', branch[1]!, branch[2]!);
    expect(git(orbDir, 'rev-parse', 'HEAD')).toBe(branch[2]!);
    writeFileSync(path.join(orbDir, 'index.ts'), 'export const fixed = true;\n');
    git(orbDir, 'commit', '-qam', 'fix');
    git(orbDir, 'push', '-q', 'origin', `HEAD:refs/heads/${branch[1]}`);
    push({ type: 'system', subtype: 'init', session_id });
    return JSON.stringify({ type: 'result', subtype: 'success', result: 'USER_SUMMARY: 已修好。', session_id });
  });
  const mgr = new AcpWorkerManager({
    homeDir, logger: silentLogger, highRiskReview: false,
    executionResolver: () => { throw new Error('amp-orb must not reserve an agy account slot'); },
  });
  const prevAmpBin = process.env.SHIPBOX_AMP_BIN;
  process.env.SHIPBOX_AMP_BIN = 'false'; // Never run the real Amp cost lookup.
  try {
    const wo = store.seed('wo_orb', 'queued', { threadIds: ['fb_orb'], triageRoute: 'auto_acp' });
    const res = await mgr.runWorkOrder(wo, {
      repoRoot, store, logger: silentLogger, homeDir, runner: 'amp-orb', spawnImpl: orbSpawn,
      workerModel: 'gemini-example-high',
    });

    expect(seenCmd.slice(1, 3)).toEqual(['-ox', '--stream-json']);
    expect(seenCmd).not.toContain('--model'); // use the CLI default, never a hardcoded paid model
    expect(res.workOrder.workerError).toBeNull();
    expect(res.outcome).toBe('completed');
    expect(res.acpSessionId).toBe(session_id);
    expect(readFileSync(path.join(res.worktreePath!, 'index.ts'), 'utf8')).toContain('fixed = true');
    expect(git(originDir, 'branch', '--list')).toBe('* main');
  } finally {
    if (prevAmpBin === undefined) delete process.env.SHIPBOX_AMP_BIN;
    else process.env.SHIPBOX_AMP_BIN = prevAmpBin;
    await mgr.dispose();
  }
});

test('single-file hooks.ts handles resolveExecution, onFeedbackReceived, onHandoff, and onShipped without Rex', async () => {
  const homeDir = harness.makeTempDir('hooks-e2e');
  const repoRoot = path.join(homeDir, 'repo');
  mkdirSync(repoRoot, { recursive: true });
  const logPath = path.join(homeDir, 'hook-calls.json');
  const hooksPath = path.join(homeDir, 'hooks.ts');
  writeFileSync(hooksPath, `
    import { appendFileSync } from 'node:fs';
    const record = hook => appendFileSync(${JSON.stringify(logPath)}, hook + '\\n');
    export default {
      onFeedbackReceived() { record('received'); },
      resolveExecution() {
        record('execution');
        return { model: 'custom-model-1', bin: '/custom/bin/agent', env: { CUSTOM_SLOT: '3' }, slot: 3 };
      },
      onHandoff() {
        record('handoff');
        return { handled: true, targetRef: 'tmux:shipbox:1' };
      },
      onShipped() { record('shipped'); },
    };
  `);
  const hooks = await loadDaemonHooks(hooksPath);
  const execRes = await resolveExecution({
    purpose: 'worker', model: 'default', homeDir,
  }, hooks?.resolveExecution);
  expect(execRes).toMatchObject({ model: 'custom-model-1', bin: '/custom/bin/agent', env: { CUSTOM_SLOT: '3' }, slot: 3, source: 'hook' });

  const cfgPath = path.join(homeDir, '.config', 'shipbox', 'daemon.json');
  saveDaemonLocalConfig({ mode: 'notify', hooksModule: hooksPath, repoPaths: { 'demo-app': repoRoot } }, cfgPath);

  using store = new TestStore();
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
  await bus.enqueue(makeEvent(1, { appId: 'demo-app', threadId: 'fb_h1' }));
  await bus.drain();
  const wo = store.seed('handoff', 'needs_human', { appId: 'demo-app', threadIds: ['fb_h1'] });
  const handoff = await attachWorkOrderRex({ workOrderId: wo.id, store, homeDir, logger: silentLogger });
  expect(handoff.rexBlockId).toBe('tmux:shipbox:1');
  expect(store.getWorkOrder(wo.id)?.sessionRef).toBe('tmux:shipbox:1');

  await bus.notifyShipped({ ...wo, status: 'shipped' });
  expect(readFileSync(logPath, 'utf8').trim().split('\n')).toEqual(['execution', 'received', 'handoff', 'shipped']);
});

test('runner profiles keep each runner models separate when switching runner', () => {
  const profiles = {
    pi: {
      triageModel: 'example/pi-triage',
      workerModelByTrack: { A: 'example/pi-a', B: 'example/pi-b', C: 'example/pi-c' },
      highRiskReviewModel: 'example/pi-review',
      selfHealModel: 'example/pi-heal',
    },
    'agy-acp': {
      triageModel: 'gemini-example-low',
      workerModelByTrack: { A: 'gemini-example-medium', B: 'gemini-example-medium', C: 'gemini-example-medium' },
      highRiskReviewModel: 'claude-sonnet-5-5-medium',
      selfHealModel: 'gemini-example-xhigh',
    },
  };
  const cfg = { dispatch: { runner: 'pi' as const, runnerProfiles: profiles }, selfHeal: { model: 'legacy' } };
  expect(resolvePolicyForApp(cfg)).toMatchObject({
    triage: { model: 'example/pi-triage' },
    dispatch: { runner: 'pi', workerModelByTrack: { A: 'example/pi-a' }, highRiskReviewModel: 'example/pi-review' },
    selfHeal: { model: 'example/pi-heal' },
  });
  expect(resolvePolicyForApp({ ...cfg, dispatch: { ...cfg.dispatch, runner: 'agy-acp' } })).toMatchObject({
    triage: { model: 'gemini-example-low' },
    dispatch: { runner: 'agy-acp', workerModelByTrack: { A: 'gemini-example-medium' }, highRiskReviewModel: 'claude-sonnet-5-5-medium' },
    selfHeal: { model: 'gemini-example-xhigh' },
  });
});

test('runner/model boundary strips foreign models and selects models from the target runner profile', () => {
  const agyPolicy = resolvePolicyForApp({
    dispatch: {
      runner: 'agy-acp',
      runnerProfiles: { 'agy-acp': { selfHealModel: '' } },
    },
    selfHeal: { model: 'example/sample-model' },
  });

  const piPolicy = resolvePolicyForApp({
    dispatch: {
      runner: 'pi',
      runnerProfiles: {
        pi: { workerModelByTrack: { A: 'example/pi-a', B: 'example/pi-b', C: 'example/pi-c' } },
        'agy-acp': { workerModelByTrack: { A: 'gemini-example-medium', B: 'gemini-example-high', C: 'claude-sonnet-5-5-medium' } },
      },
    },
  });
  const order = { track: 'A' as const, workerTier: null };

  expect({
    normalized: {
      agyGpt: normalizeRunnerModel('agy-acp', 'gpt-example'),
      agyCodex: normalizeRunnerModel('agy-acp', 'codex'),
      agyPi: normalizeRunnerModel('agy-acp', 'example/x'),
      agyNative: normalizeRunnerModel('agy-acp', 'gemini-example-medium'),
      claudeGemini: normalizeRunnerModel('claude', 'gemini-example-high'),
      claudeNative: normalizeRunnerModel('claude', 'claude-opus-5-5-high'),
      codexClaude: normalizeRunnerModel('codex', 'claude-opus-5-5-high'),
      codexNative: normalizeRunnerModel('codex', 'gpt-example'),
      ampOrbGemini: normalizeRunnerModel('amp-orb', 'gemini-example-high'),
      ampOrbNative: normalizeRunnerModel('amp-orb', 'anthropic/claude-sonnet-5-5'),
    },
    agySelfHealModel: agyPolicy.selfHeal.model,
    selectedAgyUnderPi: selectWorkerModel(piPolicy.dispatch, order, 'agy-acp'),
    selectedPiUnderPi: selectWorkerModel(piPolicy.dispatch, order, 'pi'),
  }).toEqual({
    normalized: {
      agyGpt: '',
      agyCodex: '',
      agyPi: '',
      agyNative: 'gemini-example-medium',
      claudeGemini: '',
      claudeNative: 'claude-opus-5-5-high',
      codexClaude: '',
      codexNative: 'gpt-example',
      ampOrbGemini: '',
      ampOrbNative: 'anthropic/claude-sonnet-5-5',
    },
    agySelfHealModel: '',
    selectedAgyUnderPi: 'gemini-example-medium',
    selectedPiUnderPi: 'example/pi-a',
  });
});

test('backfills missing workerTier symmetrically without overwriting existing tiers', async () => {
  const homeDir = harness.makeTempDir('tier-backfill');
  const repoRoot = path.join(homeDir, 'repo');
  mkdirSync(repoRoot, { recursive: true });
  initGitRepo(repoRoot);
  saveDaemonLocalConfig({
    repoPaths: { app: repoRoot },
    dispatch: {
      runner: 'pi',
      economyWorkerModel: 'example/eco',
      heavyWorkerModel: 'example/heavy',
      workerModelByTrack: { A: 'example/std-a', B: 'example/std-b', C: 'example/std-c' },
      runnerProfiles: {
        'agy-acp': {
          triageModel: 'gemini-example-triage',
          economyWorkerModel: 'gemini-example-eco',
          heavyWorkerModel: 'gemini-example-heavy',
          workerModelByTrack: { A: 'gemini-example-std', B: 'gemini-example-std', C: 'gemini-example-std' },
          highRiskReviewModel: 'gemini-example-heavy',
          selfHealModel: 'gemini-example-triage',
        },
      },
    },
  }, path.join(homeDir, '.config', 'shipbox', 'daemon.json'));
  const policy = resolvePolicyForApp({
    dispatch: {
      runner: 'pi',
      economyWorkerModel: 'example/eco',
      heavyWorkerModel: 'example/heavy',
      workerModelByTrack: { A: 'example/std-a', B: 'example/std-b', C: 'example/std-c' },
      runnerProfiles: {
        'agy-acp': {
          triageModel: 'gemini-example-triage',
          economyWorkerModel: 'gemini-example-eco',
          heavyWorkerModel: 'gemini-example-heavy',
          workerModelByTrack: { A: 'gemini-example-std', B: 'gemini-example-std', C: 'gemini-example-std' },
          highRiskReviewModel: 'gemini-example-heavy',
          selfHealModel: 'gemini-example-triage',
        },
      },
    },
  }, 'app');
  expect(resolveEffectiveWorkerTier(policy.dispatch, { track: 'A', workerTier: null }, 'example/eco')).toBe('economy');
  expect(resolveEffectiveWorkerTier(policy.dispatch, { track: 'A', workerTier: null }, 'example/heavy')).toBe('heavy');
  expect(resolveEffectiveWorkerTier(policy.dispatch, { track: 'A', workerTier: null }, 'example/custom')).toBe('standard');
  expect(resolveEffectiveWorkerTier(policy.dispatch, { track: 'A', workerTier: 'heavy' }, 'example/eco')).toBe('heavy');
  // Disjointness symmetry: shared model across tiers must resolve to standard.
  const ecoEqualsTrack = { ...policy.dispatch, economyWorkerModel: 'example/std-a' };
  expect(resolveEffectiveWorkerTier(ecoEqualsTrack, { track: 'A', workerTier: null }, 'example/std-a')).toBe('standard');
  const ecoEqualsHeavy = { ...policy.dispatch, economyWorkerModel: 'example/shared', heavyWorkerModel: 'example/shared' };
  expect(resolveEffectiveWorkerTier(ecoEqualsHeavy, { track: 'A', workerTier: null }, 'example/shared')).toBe('standard');
  // Runner override uses the overridden profile's tier mapping.
  expect(resolveEffectiveWorkerTier(policy.dispatch, { track: 'A', workerTier: null }, 'gemini-example-eco', 'agy-acp')).toBe('economy');
  expect(resolveEffectiveWorkerTier(policy.dispatch, { track: 'A', workerTier: null }, 'gemini-example-heavy', 'agy-acp')).toBe('heavy');

  const store = new TestStore();
  try {
    const nullStd = store.upsertWorkOrder({
      id: 'wo_tier_null_std', appId: 'app', title: 'manual approved std', track: 'B', status: 'needs_human', workerTier: null,
    });
    const nullEco = store.upsertWorkOrder({
      id: 'wo_tier_null_eco', appId: 'app', title: 'manual approved eco', track: 'A', status: 'needs_human', workerTier: null,
    });
    const presetTier = store.upsertWorkOrder({
      id: 'wo_tier_eco', appId: 'app', title: 'preset eco', track: 'A', status: 'queued', workerTier: 'economy',
    });
    const manager = new AcpWorkerManager({
      homeDir,
      runner: 'pi',
      spawnImpl: cliSpawn(({ push }) => {
        push({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
        return '';
      }),
    });
    await triggerWorkOrderAcpWorker({
      workOrderId: nullStd.id, homeDir, store, logger: silentLogger, workerManager: manager,
    });
    expect(store.getWorkOrder(nullStd.id)?.workerTier).toBe('standard');

    await triggerWorkOrderAcpWorker({
      workOrderId: nullEco.id, homeDir, store, logger: silentLogger, workerManager: manager, model: 'example/eco',
    });
    expect(store.getWorkOrder(nullEco.id)?.workerTier).toBe('economy');

    await manager.runWorkOrder(presetTier, { repoRoot, store, logger: silentLogger, workerModel: 'example/std-a', workerTier: 'heavy' });
    expect(store.getWorkOrder(presetTier.id)?.workerTier).toBe('economy');
  } finally {
    store.close();
  }
});

const handoffExample = { title: 'Shipment count', acceptance: 'Keep only completed rows', summary: 'Found a duplicate route', decision: 'Keep the export columns' };
for (const next of ['codex', 'claude'] as const) {
  test('operator hands Codex work to ' + next + ' with the same files, decisions and only compatible sessions', async () => {
    const homeDir = harness.makeTempDir('mixed-handoff');
    const repoRoot = path.join(homeDir, 'repo');
    initGitRepo(repoRoot);
    const rex = path.join(homeDir, '.local/bin/rex');
    mkdirSync(path.dirname(rex), { recursive: true });
    writeFileSync(rex, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    saveDaemonLocalConfig({ repoPaths: { demo: repoRoot }, dispatch: { runner: 'pi', modelRoutes: {
      bug: { runner: 'codex', model: 'gpt-example' },
    } } }, path.join(homeDir, '.config/shipbox/daemon.json'));
    using store = new TestStore();
    const data = handoffExample;
    const sid = 'b5725a48-baa4-4207-bbd0-53be17525b63';
    const id = 'wo_transfer';
    const worktreePath = resolveWorktreePath(homeDir, 'demo', id);
    git(repoRoot, 'worktree', 'add', '-b', sanitizeWorktreeBranch(id), worktreePath, 'main');
    store.seed(id, 'needs_info', { appId: 'demo', worktreePath, title: data.title, acceptance: data.acceptance,
      workerRunner: 'codex', workerModel: 'gpt-example', acpSessionId: sid, workerSummary: data.summary });
    const commands: string[][] = [];
    const execCmd = async (_bin: string, args: readonly string[]) => {
      if (args[0] === 'window') commands.push([...args]);
      const json = args[0] === 'ls' ? { sessions: [{ session_id: 'session:1' }] }
        : args[0] === 'block' ? { blocks: [] } : { block_id: 'block:1' };
      return { exitCode: 0, stdout: JSON.stringify(json), stderr: '' };
    };
    const seen: CliRun[] = [];
    const manager = new AcpWorkerManager({ homeDir,
      executionResolver: () => { throw new Error('native CLI must use its own login'); },
      spawnImpl: cliSpawn(turn => {
        seen.push(turn);
        const answer = ['```shipbox-worker', JSON.stringify({ version: 1, action: 'no_code', userSummary: 'Checked' }), '```'].join('\n');
        if (next === 'codex') {
          turn.push({ type: 'thread.started', thread_id: sid });
          return JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: answer } });
        }
        return JSON.stringify({ type: 'result', result: answer, session_id: 'fresh' });
      }),
    });
    const opts = { workOrderId: id, store, homeDir, workerManager: manager, logger: silentLogger, execCmd };
    try {
      await attachWorkOrderRex(opts);
      expect(commands[0]).toContain(sid);
      writeFileSync(path.join(worktreePath, 'manual.txt'), 'human edit');
      const note = store.operatorNotes.add(id, data.decision);
      store.operatorNotes.markDelivered(note.id, 'live');
      await expect(triggerWorkOrderAcpWorker(opts)).rejects.toThrow('人工接管');
      const res = await triggerWorkOrderAcpWorker({ ...opts, handback: true,
        ...(next === 'claude' ? { runner: next, model: 'claude-example' } : {}) });
      expect(res.started).toBeTrue();
      expect(seen.length).toBe(1);
      const { cmd, prompt, cwd } = seen[0]!;
      expect(cwd).toBe(worktreePath);
      expect(readFileSync(path.join(cwd!, 'manual.txt'), 'utf8')).toBe('human edit');
      expect(cmd.includes(sid)).toBe(next === 'codex');
      expect(cmd.includes('resume')).toBe(next === 'codex');
      expect(cmd).toContain(next === 'codex' ? 'gpt-example' : 'claude-example');
      for (const value of [data.title, data.acceptance, data.summary.slice(0, 22), JSON.stringify(data.decision.slice(0, 500))]) {
        expect(prompt.includes(value)).toBeTrue();
      }
      expect(res.workOrder.manualControl).toBeFalse();
      expect(res.workOrder.workerRunner).toBe(next);
      // The simulated worker falsely declares no changes. Protect the operator's uncommitted file.
      expect(res.workOrder.workerError).toContain('工作区仍有改动');
      await expect(triggerWorkOrderAcpWorker({ ...opts, handback: true })).rejects.toThrow('已变化');
    } finally {
      await manager.dispose();
    }
  });
}
