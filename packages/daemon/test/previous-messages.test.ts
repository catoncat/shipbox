import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { previousAmpMessages, readPreviousMessages, type PreviousMessagesInput } from '../src/previous-messages';
import { createTestHarness } from './helpers';

const harness = createTestHarness();
afterEach(() => harness.cleanupAll());
const id = '11111111-2222-7333-8444-555555555555';
const at = (sec: number) => new Date(Date.UTC(2027, 0, 1, 12, 0, sec)).toISOString();
function input(runner: string): PreviousMessagesInput {
  return { homeDir: harness.makeTempDir('previous'), runner, sessionId: id, cwd: '/orders/demo',
    accountSlot: null, since: at(1), until: at(30) };
}

function fixture(opts: PreviousMessagesInput, relative: string, lines: unknown[]) {
  const file = path.join(opts.homeDir, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  return file;
}

const pi = `.pi/agent/sessions/--orders-demo--/2027-01-01_${id}.jsonl`;
const message = (text: string, second: number) => ({ type: 'message', timestamp: at(second),
  message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text },
    { type: 'toolCall', text: 'tool data' }] } });

test('Pi pages only visible messages inside the bound round, even when the session grows', async () => {
  const opts = input('pi');
  const file = fixture(opts, pi, [
    { type: 'session', id, cwd: opts.cwd },
    message('old', 0),
    { type: 'message', message: { role: 'user', timestamp: Date.parse(at(1)), content: '原要求' } },
    { type: 'message', timestamp: at(2), message: { role: 'toolResult', content: 'private' } },
    ...Array.from({ length: 7 }, (_, i) => message('答' + i, 3 + i)),
    message('later', 31), { type: 'message', message: { role: 'user', content: 'no time' } },
  ]);
  const page = await readPreviousMessages(opts);
  expect(page.items.map(item => item.text)).toEqual(['答1', '答2', '答3', '答4', '答5', '答6']);
  expect(page.before).toBe(page.items[0].index);
  appendFileSync(file, JSON.stringify(message('new', 15)));
  const older = await readPreviousMessages({ ...opts, before: page.before });
  expect(older.items.map(item => [item.role, item.text])).toEqual([['user', '原要求'], ['assistant', '答0']]);
  expect(older.before).toBeUndefined();
  await expect(readPreviousMessages({ ...opts, cwd: '/orders/another' })).rejects.toThrow('工作目录');
});

test('Codex ignores injected prompts, reasoning, tool returns and mirrors, leaving the steer text', async () => {
  const opts = input('codex');
  const completed = (type: string, content: string, thread_id = id, phase?: string) => ({
    type: 'event_msg', timestamp: at(3), payload: { type: 'item_completed', thread_id, item: {
      type, phase, content: [{ type: type === 'UserMessage' ? 'text' : 'Text', text: content }, { type: 'Reasoning', text: 'hidden' }],
    } },
  });
  const event = (type: string, message: string) => ({ type: 'event_msg', payload: { type, message }, timestamp: at(2) });
  fixture(opts, `.codex/sessions/2027/01/01/rollout-2027-01-01-${id}.jsonl`, [
    { type: 'session_meta', payload: { id, cwd: opts.cwd } },
    event('user_message', 'Continuation\n[Shipbox ACP Worker] large prompt'),
    event('user_message', '[Shipbox handback] another prompt'),
    event('agent_reasoning', 'private'), event('exec_command_end', 'private'),
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'private' }] }, timestamp: at(2) },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'visible' }] }, timestamp: at(2) },
    event('user_message', '【运营者插话】以下是负责人刚补充的要求，请纳入当前任务：\n- 只看不改\n\n已完成的部分不用重做，核对新情况后按原任务要求的格式输出结果。'),
    event('agent_message', 'visible'),
    completed('UserMessage', 'later request'), completed('AgentMessage', 'later reply', id, 'final_answer'),
    completed('CommandExecution', 'stdout'), completed('AgentMessage', 'wrong thread', 'other'),
    completed('AgentMessage', 'hidden', id, 'analysis'),
  ]);
  expect((await readPreviousMessages(opts)).items.map(m => m.text)).toEqual(['只看不改', 'visible', 'later request', 'later reply']);
});

test('AGY isolates account slots and discards metadata and nested outputs', async () => {
  const opts = input('agy-acp');
  const file = `.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript.jsonl`;
  const step = (type: string, content: string) => ({ type, created_at: at(3), content });
  fixture(opts, file, [step('USER_INPUT', 'other slot')]);
  fixture(opts, '.agy-2/' + file, [
    step('USER_INPUT', 'Created At: demo\n<USER_REQUEST>查看进度</USER_REQUEST>\n<ADDITIONAL_METADATA>private'),
    step('SYSTEM_MESSAGE', 'system'), step('RUN_COMMAND', 'tool output'),
    { ...step('PLANNER_RESPONSE', '检查中'), tool_calls: [{ args: { body: 'private' } }] },
  ]);
  expect((await readPreviousMessages({ ...opts, accountSlot: 2 })).items.map(m => m.text)).toEqual(['查看进度', '检查中']);
  await expect(readPreviousMessages({ ...opts, accountSlot: 3 })).rejects.toThrow('记录');
  await expect(readPreviousMessages({ ...opts, accountSlot: -1 })).rejects.toThrow();
});

test('Claude excludes sidechains, other workspaces, command blocks and hidden text', async () => {
  const opts = input('claude');
  const user = { type: 'user', sessionId: id, timestamp: at(2), cwd: opts.cwd, message: { role: 'user', content: 'hello' } };
  fixture(opts, `.claude/projects/-orders-demo/${id}.jsonl`, [
    user, { ...user, cwd: '/another' }, { ...user, sessionId: 'wrong' }, { ...user, isMeta: true }, { ...user, isSidechain: true },
    { ...user, message: { role: 'user', content: [{ type: 'tool_result', content: 'private' }] } },
    { ...user, type: 'assistant', message: { role: 'assistant', content: [
      { type: 'thinking', text: 'private' }, { type: 'text', text: '<think>private</think>hi' }] } },
  ]);
  expect((await readPreviousMessages(opts)).items.map(m => m.text)).toEqual(['hello', 'hi']);
});

test('Amp requires the exact export, times, and only displays text from the selected roles', () => {
  const opts = { ...input('amp'), sessionId: 'T-' + id };
  const thread = { id: opts.sessionId, env: { initial: { trees: [{ uri: 'file:///orders/demo' }] } }, messages: [
    { role: 'user', content: [{ type: 'text', text: 'request' }], createdAt: at(2) },
    { role: 'user', content: 'wrong time', createdAt: at(0) },
    { role: 'assistant', content: 'no time' },
    { role: 'assistant', content: [{ type: 'thinking', text: 'private' }, { type: 'text', text: 'done' }], usage: { timestamp: at(3) } },
  ] };
  const page = previousAmpMessages(thread, { ...opts, limit: 1 });
  expect(page.items.map(m => m.text)).toEqual(['done']);
  expect(previousAmpMessages(thread, { ...opts, before: page.before }).items.map(m => m.text)).toEqual(['request']);
  expect(() => previousAmpMessages({ ...thread, id: undefined }, opts)).toThrow();
  expect(() => previousAmpMessages(thread, { ...opts, cwd: '/other' })).toThrow();
});

test('show the worker’s actual summary and question when its report is long, keeping unrecognized replies', async () => {
  const opts = input('pi');
  const summary = '已核对。';
  const question = '还要继续吗？';
  const protocol = { version: 1, action: 'needs_info', userSummary: summary, needsInfo: { body: question, audience: 'owner' } };
  const content = ['已完成的工作'.repeat(1000), '```shipbox-worker', JSON.stringify(protocol), '```'].join('\n');
  const irregular = '```shipbox-worker\n{"action":"unknown"}\n```';
  fixture(opts, pi, [{ type: 'session', id, cwd: opts.cwd }, message(content, 2), message(irregular, 3)]);
  const { items } = await readPreviousMessages(opts);
  expect(items[0].text).toHaveLength(1800);
  expect(items[0].text.endsWith(summary + '\n' + question)).toBe(true);
  expect(items[0].text).not.toContain('shipbox-worker');
  expect(items[1].text).toBe(irregular);
});

test('oversized tool data does not block bounded paging to earlier messages', async () => {
  const opts = input('pi');
  fixture(opts, pi, [{ type: 'session', id, cwd: opts.cwd }, message('before', 1),
    { type: 'toolResult', data: 'x'.repeat(9 * 1024 * 1024) }, message('后'.repeat(3000), 3)]);
  const recent = await readPreviousMessages(opts);
  expect(recent.items).toHaveLength(1);
  expect(recent.items[0].text).toHaveLength(1800);
  expect(recent.items[0].text).toContain('…');
  const skipped = await readPreviousMessages({ ...opts, before: recent.before });
  expect(skipped.items).toEqual([]);
  expect(skipped.before).toBeLessThan(recent.before!);
  expect((await readPreviousMessages({ ...opts, before: skipped.before })).items.map(m => m.text)).toEqual(['before']);
});

test('fail closed on missing, unsafe or ambiguous native files and invalid bounds', async () => {
  const opts = input('pi');
  await expect(readPreviousMessages(opts)).rejects.toThrow();
  await expect(readPreviousMessages({ ...opts, sessionId: '../*' })).rejects.toThrow();
  await expect(readPreviousMessages({ ...opts, runner: 'command' })).rejects.toThrow('不支持');
  await expect(readPreviousMessages({ ...opts, until: at(0) })).rejects.toThrow();
  const target = fixture(opts, 'elsewhere', [{ type: 'session', id, cwd: opts.cwd }, message('private', 3)]);
  const dir = path.dirname(path.join(opts.homeDir, pi));
  mkdirSync(dir, { recursive: true });
  symlinkSync(target, path.join(opts.homeDir, pi));
  await expect(readPreviousMessages(opts)).rejects.toThrow();
  fixture(opts, pi.replace('2027-', '2028-'), [{ type: 'session', id: 'other', cwd: opts.cwd }]);
  fixture(opts, pi.replace('2027-', '2029-'), [{ type: 'session', id, cwd: opts.cwd }]);
  await expect(readPreviousMessages(opts)).rejects.toThrow('多份记录');
});
