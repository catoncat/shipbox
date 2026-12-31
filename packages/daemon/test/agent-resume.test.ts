import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MissingRunnerSession, runCliAgentPrompt, type RunnerPromptInput } from '../src/agent-runner';

const id = '4ab8a94a-bdce-44c4-a428-a9d751dd45ec';
const other = '7b840872-b59b-451d-b1aa-31e036aa4af8';
const pi = `No session found matching '${id}'`;
const codex = `Error: thread/resume: thread/resume failed: no rollout found for thread id ${id} (code -32600)`;
const claude = `No conversation found with session ID: ${id}`;
const failure = {
  type: 'result', subtype: 'error_during_execution', is_error: true, session_id: id,
  startup_failure_reason: 'resume_target_not_found', num_turns: 0, total_cost_usd: 0, errors: [claude],
};

async function attempt(runner: RunnerPromptInput['runner'], stderr: string, stdout = '', opts: {
  session?: string; timeout?: boolean; existing?: boolean; exit?: number;
} = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'shipbox-resume-'));
  const sessions: string[] = [];
  let starts = 0;
  try {
    if (opts.existing) {
      const project = path.join(cwd, 'projects', realpathSync(cwd).replace(/[^a-zA-Z0-9-]/g, '-'));
      mkdirSync(project, { recursive: true });
      writeFileSync(runner === 'pi' ? path.join(cwd, `2026-01-01_${id}.jsonl`) : path.join(project, `${id}.jsonl`), 'bad header');
    }
    const run = runCliAgentPrompt({
      runner, cwd, env: { HOME: cwd, PI_CODING_AGENT_SESSION_DIR: cwd, CLAUDE_CONFIG_DIR: cwd }, allowWrite: true,
      resumeSessionId: opts.session ?? id, timeoutMs: opts.timeout ? 30 : 1000, usdToCny: 7,
      blocks: [{ type: 'text', text: 'continue' }], onSessionId: sid => sessions.push(sid),
      spawnImpl: () => {
        starts++;
        const exit = Promise.withResolvers<number>();
        if (!opts.timeout) exit.resolve(opts.exit ?? 1);
        return {
          stdin: { write() {} }, stdout: new Response(stdout).body!, stderr: new Response(stderr + '\n').body!,
          exited: exit.promise, kill() { exit.resolve(143); },
        };
      },
    });
    const error: unknown = await run.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    return { error, starts, sessions };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('only an exact missing startup result for this session signals a rebuild, without publishing a session or retrying', async () => {
  for (const [runner, diagnostic, output] of [
    ['pi', pi, ''], ['codex', codex, ''], ['claude', claude, JSON.stringify(failure)],
  ] as const) {
    const missing = await attempt(runner, diagnostic, output);
    expect(missing.error).toBeInstanceOf(MissingRunnerSession);
    expect(missing.error).toMatchObject({ runner, sessionId: id });
    expect(missing.sessions).toEqual([]);
    expect(missing.starts).toBe(1);
    for (const bad of [diagnostic.replace(id, other), 'Permission denied\n' + diagnostic,
      'Login required' + ' '.repeat(500) + diagnostic, 'Database locked', 'Session not found']) {
      expect((await attempt(runner, bad, output)).error).not.toBeInstanceOf(MissingRunnerSession);
    }
    const activity = '{"type":"tool_execution_start","toolName":"write"}\n';
    expect((await attempt(runner, diagnostic, activity + output)).error).not.toBeInstanceOf(MissingRunnerSession);
    expect((await attempt(runner, diagnostic, output, { exit: 2 })).error).not.toBeInstanceOf(MissingRunnerSession);
  }
});

test('a timeout, unreadable records, ambiguous Amp response or conflicting Claude receipt must stop', async () => {
  expect(String((await attempt('codex', codex, '', { timeout: true })).error)).toContain('timed out');
  expect((await attempt('pi', pi, '', { existing: true })).error).not.toBeInstanceOf(MissingRunnerSession);
  expect((await attempt('claude', claude, JSON.stringify(failure), { existing: true })).error).not.toBeInstanceOf(MissingRunnerSession);
  const amp = await attempt('amp', "Thread not found or you don't have access", '', { session: 'T-' + id });
  expect(amp.error).not.toBeInstanceOf(MissingRunnerSession);
  expect(String(amp.error)).toContain("don't have access");
  for (const conflict of [{ session_id: other }, { num_turns: 1 }, { errors: [claude, 'permission denied'] }]) {
    const result = await attempt('claude', claude, JSON.stringify({ ...failure, ...conflict }));
    expect(result.error).not.toBeInstanceOf(MissingRunnerSession);
    expect(result.sessions).toEqual([]);
  }
});

test('do not launch Pi with writable paths or CLI options, or Codex with a thread name', async () => {
  for (const session of ['../target', 'folder\\target', 'new.jsonl', '--continue', '', ' ' + id]) {
    const stopped = await attempt('pi', '', '', { session });
    expect(stopped.starts).toBe(0);
    expect(stopped.error).not.toBeInstanceOf(MissingRunnerSession);
  }
  expect((await attempt('codex', '', '', { session: 'last' })).starts).toBe(0);
});
