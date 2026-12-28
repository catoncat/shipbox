import '../../../scripts/test-preload';
import { expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInboxApp } from '@shipbox/server';

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const SHIPBOX_BIN = path.join(REPO_ROOT, 'packages/cli/src/main.ts');
export const DEV_COST_BIN = path.join(REPO_ROOT, 'packages/cli/src/dev-cost-bin.ts');
export const INSTALL_SCRIPT = path.join(REPO_ROOT, 'scripts/install-local.ts');

export const ADMIN_TOKEN = 'cli-test-admin-token-778899';
const REAL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
export const REAL_PNG_BYTES = new Uint8Array(Buffer.from(REAL_PNG_BASE64, 'base64'));

export function buildIsolatedEnv(homeDir: string, extraEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: homeDir,
  };
  const testGuardHome = process.env.SHIPBOX_TEST_GUARD_REAL_HOME;
  for (const key of Object.keys(env)) {
    if (key.startsWith('SHIPBOX_')) delete env[key];
  }
  if (testGuardHome) env.SHIPBOX_TEST_GUARD_REAL_HOME = testGuardHome;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.AGY_CONVERSATION_ID;
  delete env.AMP_CURRENT_THREAD_ID;
  delete env.PI_SESSION_ID;
  delete env.AGY_COST_EXTRA_DIRS;
  return extraEnv ? { ...env, ...extraEnv } : env;
}

export function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Shipbox Test',
      GIT_AUTHOR_EMAIL: 'test@shipbox.local',
      GIT_COMMITTER_NAME: 'Shipbox Test',
      GIT_COMMITTER_EMAIL: 'test@shipbox.local',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeJsonl(filePath: string, rows: readonly unknown[]): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

interface AgySession {
  id: string;
  model: string;
  time: string;
  parent?: string;
  tokens?: number;
}

export function seedAgy(home: string, workspace: string, sessions: AgySession[]) {
  const root = path.join(home, '.gemini', 'antigravity-cli');
  mkdirSync(root, { recursive: true });
  using db = new Database(path.join(root, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, last_modified_time TEXT
    );
    CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT);
  `);
  const insert = db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
  for (const { id, model, time, parent = '', tokens = 1_000_000 } of sessions) {
    insert.run(id, id, JSON.stringify(parent ? [] : ['file://' + workspace]), parent, time);
    writeJsonl(path.join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), [
      { model, input_tokens: tokens, cache_read_tokens: 0, output_tokens: 0, created_at: time },
    ]);
  }
}

export function seedMultiAgentHome(homeDir: string, workspacePath: string): void {
  seedAgy(homeDir, workspacePath, [
    { id: 'root-1', model: 'gemini-3.1-pro', time: '2026-12-06T01:00:00Z' },
    { id: 'child-1', model: 'gemini-2.5-pro', time: '2026-12-06T03:35:00Z', parent: 'root-1' },
  ]);

  const claudeFile = path.join(homeDir, '.claude', 'projects', '-demo-app', 'claude-1.jsonl');
  writeJsonl(claudeFile, [
    {
      type: 'user', cwd: workspacePath, sessionId: 'claude-1',
      timestamp: '2026-12-06T03:00:00Z', message: { role: 'user', content: 'Fix layout' },
    },
    {
      type: 'assistant',
      cwd: workspacePath,
      sessionId: 'claude-1',
      timestamp: '2026-12-06T03:20:00Z',
      message: {
        id: 'm1', model: 'claude-opus-4-6',
        usage: { input_tokens: 500_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100_000 },
      },
    },
  ]);
  const claudeTime = new Date('2026-12-06T03:20:00Z');
  utimesSync(claudeFile, claudeTime, claudeTime);

  const usage = { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 100_000 };
  const codexFile = path.join(homeDir, '.codex', 'sessions', '2026', '12', '06', 'rollout-1.jsonl');
  writeJsonl(codexFile, [
    { type: 'session_meta', timestamp: '2026-12-06T04:00:00Z', payload: { id: 'codex-1', cwd: workspacePath } },
    { type: 'turn_context', timestamp: '2026-12-06T04:00:01Z', payload: { cwd: workspacePath, model: 'gpt-5' } },
    {
      type: 'event_msg', timestamp: '2026-12-06T04:10:00Z',
      payload: { type: 'token_count', info: { last_token_usage: usage, total_token_usage: usage } },
    },
  ]);
  const codexTime = new Date('2026-12-06T04:10:00Z');
  utimesSync(codexFile, codexTime, codexTime);
}

interface RunOptions {
  bin?: string;
  code?: number;
  cwd?: string;
  extraEnv?: Record<string, string>;
  stdin?: string;
}

export function project() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'shipbox-cli-'));
  const makeTempDir = (prefix: string) => mkdtempSync(path.join(root, prefix + '-'));
  const homeDir = makeTempDir('home');
  const repoDir = makeTempDir('repo');
  const configPath = path.join(homeDir, '.config', 'shipbox', 'config.json');
  const git = (...args: string[]) => runGit(repoDir, args);
  const cleanups = new Set<() => void>();

  function startInboxServer() {
    const dataDir = makeTempDir('inbox');
    const instance = createInboxApp({ dataDir, adminToken: ADMIN_TOKEN });
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: instance.app.fetch });
    const stop = () => {
      cleanups.delete(stop);
      server.stop(true);
      instance.close();
    };
    cleanups.add(stop);
    return { dataDir, baseUrl: `http://127.0.0.1:${server.port}`, instance, stop };
  }

  async function run(args: string[], options: RunOptions = {}) {
    const proc = Bun.spawn([process.execPath, 'run', options.bin ?? SHIPBOX_BIN, ...args], {
      cwd: options.cwd ?? repoDir,
      env: buildIsolatedEnv(homeDir, options.extraEnv),
      stdin: options.stdin ? new Response(options.stdin) : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    expect(code, [args.join(' '), stderr, stdout].join('\n').slice(0, 900)).toBe(options.code ?? 0);
    return { stdout, stderr };
  }

  async function json(args: string[], options: RunOptions = {}) {
    const { stdout } = await run([...args, '--json'], options);
    return JSON.parse(stdout);
  }

  return {
    makeTempDir, startInboxServer, homeDir, repoDir, configPath, git, run, json,
    [Symbol.dispose]() {
      for (const cleanup of cleanups) cleanup();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
