import { Database } from 'bun:sqlite';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function writeJsonl(filePath: string, rows: readonly unknown[]): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

export function runTestGit(cwd: string, args: readonly string[]): string {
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

export function buildMultiAgentFixtures(root: string): {
  agyRoot: string;
  agyCorrupt: string;
  claudeDir: string;
  codexDir: string;
} {
  const agyRoot = path.join(root, 'agy-slot');
  const agyCorrupt = path.join(root, 'agy-corrupt');
  const claudeDir = path.join(root, 'claude-projects');
  const codexDir = path.join(root, 'codex-sessions');

  mkdirSync(agyRoot, { recursive: true });
  mkdirSync(agyCorrupt, { recursive: true });
  writeFileSync(path.join(agyCorrupt, 'conversation_summaries.db'), 'not a sqlite db', 'utf8');

  const db = new Database(path.join(agyRoot, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT, last_modified_time TEXT);
    CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT);
  `);
  const ins = db.query('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
  ins.run('root-1', 'Demo App Feature', JSON.stringify(['file:///Users/dev/demo%20app']), '', '2026-12-06T03:30:00Z');
  ins.run('child-1', 'Child worker', '[]', 'root-1', '2026-12-06T03:40:00Z');
  ins.run('grand-1', 'Grandchild worker', '[]', '', '2026-12-06T03:50:00Z');
  db.query('INSERT INTO conversation_parents VALUES (?, ?)').run('grand-1', 'child-1');
  db.close();

  writeJsonl(path.join(agyRoot, 'brain', 'root-1', '.system_generated', 'logs', 'transcript.jsonl'), [
    { model: 'gemini-3.1-pro', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-11-30T15:00:00Z' },
    { model: 'gemini-3.1-pro', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-11-30T16:30:00Z' },
  ]);
  writeJsonl(path.join(agyRoot, 'brain', 'child-1', '.system_generated', 'logs', 'transcript.jsonl'), [
    { model: 'gemini-2.5-pro', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-12-06T02:00:00Z' },
  ]);
  writeJsonl(path.join(agyRoot, 'brain', 'grand-1', '.system_generated', 'logs', 'transcript.jsonl'), [
    { model: 'mystery-custom-model', input_tokens: 1_000_000, cache_read_tokens: 0, output_tokens: 0, created_at: '2026-12-06T04:00:00Z' },
  ]);

  const claudeProj = path.join(claudeDir, '-Users-dev-demo-app');
  writeJsonl(path.join(claudeProj, 'claude-sess-1.jsonl'), [
    { type: 'user', cwd: '/Users/dev/demo app', sessionId: 'claude-sess-1', timestamp: '2026-12-06T03:00:00Z', message: { role: 'user', content: 'Build billing view' } },
    {
      type: 'assistant',
      cwd: '/Users/dev/demo app',
      sessionId: 'claude-sess-1',
      timestamp: '2026-12-06T03:05:00Z',
      message: { id: 'msg_dup_1', model: 'custom-gateway/auto/claude-opus-4-6', usage: { input_tokens: 500_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000_000, output_tokens: 100_000 } },
    },
    {
      type: 'assistant',
      cwd: '/Users/dev/demo app',
      sessionId: 'claude-sess-1',
      timestamp: '2026-12-06T03:05:02Z',
      message: { id: 'msg_dup_1', model: 'custom-gateway/auto/claude-opus-4-6', usage: { input_tokens: 500_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000_000, output_tokens: 200_000 } },
    },
  ]);

  const usageSnap = { input_tokens: 1_500_000, cached_input_tokens: 500_000, output_tokens: 200_000 };
  writeJsonl(path.join(codexDir, '2026', '12', '06', 'rollout-1.jsonl'), [
    { type: 'session_meta', timestamp: '2026-12-06T03:10:00Z', payload: { id: 'codex-sess-1', cwd: '/Users/dev/demo app' } },
    { type: 'turn_context', timestamp: '2026-12-06T03:10:01Z', payload: { cwd: '/Users/dev/demo app', model: 'gpt-5-codex' } },
    { type: 'event_msg', timestamp: '2026-12-06T03:15:00Z', payload: { type: 'token_count', info: { last_token_usage: usageSnap, total_token_usage: usageSnap } } },
    { type: 'event_msg', timestamp: '2026-12-06T03:15:01Z', payload: { type: 'token_count', info: { last_token_usage: usageSnap, total_token_usage: usageSnap } } },
  ]);

  return { agyRoot, agyCorrupt, claudeDir, codexDir };
}
