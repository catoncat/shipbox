import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInboxApp, type InboxAppInstance } from '@shipbox/server';

export const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
export const SHIPBOX_BIN = path.join(REPO_ROOT, 'packages/cli/src/main.ts');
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
  delete env.SHIPBOX_CONFIG_PATH;
  delete env.SHIPBOX_CACHE_DIR;
  delete env.SHIPBOX_INBOX_URL;
  delete env.SHIPBOX_ADMIN_TOKEN;
  delete env.SHIPBOX_CONV_ID;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.AGY_CONVERSATION_ID;
  delete env.AMP_CURRENT_THREAD_ID;
  delete env.AGY_COST_EXTRA_DIRS;
  return extraEnv ? { ...env, ...extraEnv } : env;
}

export function createTestHarness() {
  const cleanups: Array<() => void> = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), `shipbox-cli-${prefix}-`));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  const startInboxServer = (): { baseUrl: string; instance: InboxAppInstance; stop: () => void } => {
    const dataDir = makeTempDir('inbox-data');
    const instance = createInboxApp({ dataDir, adminToken: ADMIN_TOKEN });
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: instance.app.fetch });
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      server.stop(true);
      instance.close();
    };
    cleanups.push(stop);
    return { baseUrl: `http://127.0.0.1:${server.port}`, instance, stop };
  };

  const cleanupAll = () => {
    while (cleanups.length > 0) cleanups.pop()!();
  };

  return { makeTempDir, startInboxServer, cleanupAll };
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

export function seedMultiAgentHome(homeDir: string, workspacePath: string): void {
  const agyRoot = path.join(homeDir, '.gemini', 'antigravity-cli');
  mkdirSync(agyRoot, { recursive: true });
  const db = new Database(path.join(agyRoot, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_uris TEXT,
      parent_conversation_id TEXT,
      last_modified_time TEXT
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT
    );
  `);
  const ins = db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
  ins.run('root-1', 'Demo App Work', JSON.stringify([`file://${workspacePath}`]), '', '2026-12-06T03:30:00Z');
  ins.run('child-1', 'Sub worker', '[]', 'root-1', '2026-12-06T03:40:00Z');
  db.close();

  writeJsonl(path.join(agyRoot, 'brain', 'root-1', '.system_generated', 'logs', 'transcript.jsonl'), [
    { model: 'gemini-3.1-pro', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-12-06T01:00:00Z' },
  ]);
  writeJsonl(path.join(agyRoot, 'brain', 'child-1', '.system_generated', 'logs', 'transcript.jsonl'), [
    { model: 'gemini-2.5-pro', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-12-06T03:35:00Z' },
  ]);

  const claudeFile = path.join(homeDir, '.claude', 'projects', '-demo-app', 'claude-1.jsonl');
  writeJsonl(claudeFile, [
    { type: 'user', cwd: workspacePath, sessionId: 'claude-1', timestamp: '2026-12-06T03:00:00Z', message: { role: 'user', content: 'Fix layout' } },
    {
      type: 'assistant',
      cwd: workspacePath,
      sessionId: 'claude-1',
      timestamp: '2026-12-06T03:20:00Z',
      message: { id: 'm1', model: 'claude-opus-4-6', usage: { input_tokens: 500_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 100_000 } },
    },
  ]);
  const claudeTime = new Date('2026-12-06T03:20:00Z');
  utimesSync(claudeFile, claudeTime, claudeTime);

  const usage = { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 100_000 };
  const codexFile = path.join(homeDir, '.codex', 'sessions', '2026', '12', '06', 'rollout-1.jsonl');
  writeJsonl(codexFile, [
    { type: 'session_meta', timestamp: '2026-12-06T04:00:00Z', payload: { id: 'codex-1', cwd: workspacePath } },
    { type: 'turn_context', timestamp: '2026-12-06T04:00:01Z', payload: { cwd: workspacePath, model: 'gpt-5' } },
    { type: 'event_msg', timestamp: '2026-12-06T04:10:00Z', payload: { type: 'token_count', info: { last_token_usage: usage, total_token_usage: usage } } },
  ]);
  const codexTime = new Date('2026-12-06T04:10:00Z');
  utimesSync(codexFile, codexTime, codexTime);
}

export async function runBin(
  binPath: string,
  args: readonly string[],
  options: { cwd?: string; homeDir: string; extraEnv?: Record<string, string> },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, 'run', binPath, ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: buildIsolatedEnv(options.homeDir, options.extraEnv),
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

export function frameContentLength(obj: unknown): string {
  const json = JSON.stringify(obj);
  return `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`;
}

export function parseContentLengthStream(raw: Buffer): unknown[] {
  const messages: unknown[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const sep = raw.indexOf('\r\n\r\n', offset);
    if (sep === -1) break;
    const header = raw.subarray(offset, sep).toString('ascii');
    const m = /content-length:\s*(\d+)/i.exec(header);
    if (!m) break;
    const len = Number(m[1]);
    const start = sep + 4;
    messages.push(JSON.parse(raw.subarray(start, start + len).toString('utf8')));
    offset = start + len;
  }
  return messages;
}
