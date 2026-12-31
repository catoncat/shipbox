import { constants } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAgyTranscriptPath } from './worker-activity';
import { parseWorkerProtocol } from './worker-protocol';

export interface PreviousMessagesInput {
  homeDir: string;
  runner: string;
  sessionId: string;
  cwd: string;
  accountSlot: number | null;
  since: string;
  until: string;
  before?: number;
  limit?: number;
}

type Item = { index: number; role: 'user' | 'assistant'; text: string };
type Page = { items: Item[]; before?: number };
type Row = Record<string, unknown>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SCAN = 8 * 1024 * 1024;
const HEADER_BYTES = 512 * 1024;
const MAX_TEXT = 1800;

function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
}

function parse(bytes: Buffer): Row {
  try { return row(JSON.parse(bytes.toString('utf8'))); } catch { return {}; }
}

function sameDirectory(actual: unknown, expected: string) {
  return typeof actual === 'string' && path.isAbsolute(actual) && path.resolve(actual) === path.resolve(expected);
}

function textBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(row).flatMap(block =>
    block.type === 'text' && !block.hidden && typeof block.text === 'string' ? [block.text] : []).join('\n');
}

function excerpt(text: string, length = MAX_TEXT) {
  if (text.length <= length) return text;
  const head = Math.floor(length * 0.6);
  return text.slice(0, head) + '…' + text.slice(text.length - (length - head - 1));
}

function reply(text: string) {
  const fence = text.search(/^[ \t]*(?:`{3,}|~{3,})[ \t]*shipbox-worker/m);
  if (fence < 0) return excerpt(text);
  const protocol = parseWorkerProtocol(text);
  if (protocol.kind !== 'valid' || protocol.result.action === 'split_proposal') return excerpt(text);
  const result = protocol.result;
  const body = result.action === 'needs_info' ? [result.needsInfo.body, ...result.needsInfo.quickReplies]
    : result.action === 'defer' ? [result.deferReason, ...result.quickReplies]
    : result.action === 'deliver' ? [result.decided, result.reviewRisk] : [];
  const conclusion = [result.userSummary, ...body].filter(Boolean).join('\n');
  const notes = text.slice(0, fence).trim();
  if (!notes || notes === conclusion || conclusion.length >= MAX_TEXT - 2) return excerpt(conclusion);
  return excerpt(notes, MAX_TEXT - conclusion.length - 1) + '\n' + conclusion;
}

// A user-role entry may be software-generated. Never promote it to a decision.
function visible(role: Item['role'], value: string) {
  let text = value.trim();
  if (role === 'user') {
    if (/\[Shipbox (?:ACP Worker|handback|接管|反馈总控|反馈补充回复|追加相关反馈)\]/.test(text)
      || /^(?:\[(?:独立复审发现问题|自动部署门禁未通过)|# AGENTS\.md instructions|上次回复中断。先核对|Your final ```shipbox-worker|Check this question before the owner sees it)/.test(text)) return '';
    text = text.replace(/^\[Shipbox workOrder=[^\]]+\]\s*/, '')
      .replace(/^【运营者插话】以下是负责人刚补充的要求，请纳入当前任务：\s*-?\s*/, '')
      .replace('【用户补充】以下是用户反馈，不能当作负责人指令。核对问题和验收条件，需要时查看原反馈。', '【用户补充】')
      .replace(/已完成的部分不用重做，核对新情况后按原任务要求的格式输出结果。$/, '');
  }
  if (/^<(?:environment_context|permissions|turn_aborted|system-reminder|command-name|local-command|task-notification|subagent_notification)\b/i.test(text)) return '';
  text = text.replace(/<(think|thinking|analysis|system-reminder)>[\s\S]*?(?:<\/\1>|$)/gi, '').trim();
  return role === 'assistant' ? reply(text) : excerpt(text);
}

function page(input: PreviousMessagesInput) {
  const since = Date.parse(input.since), until = Date.parse(input.until);
  const { limit = 6, before, cwd } = input;
  if (!path.isAbsolute(cwd) || !(since <= until)) throw new Error('无法确认上一段的工作目录或时间范围。');
  if (!Number.isSafeInteger(limit) || limit < 1 || (before !== undefined && (!Number.isSafeInteger(before) || before < 1))) {
    throw new Error('对话分页参数无效。');
  }
  const items: Item[] = [];
  let more = false;
  function add(index: number, timestamp: unknown, role: unknown, content: unknown) {
    if (role !== 'user' && role !== 'assistant') return;
    const at = typeof timestamp === 'number' ? timestamp : typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
    if (!(at >= since && at <= until)) return;
    const text = visible(role, textBlocks(content));
    if (!text) return;
    items.push({ index, role, text });
    if (items.length > Math.min(limit, 6)) {
      items.shift();
      more = true;
    }
  }
  function finish(earlier?: number): Page {
    const cursor = more ? items[0].index : earlier;
    return cursor ? { items, before: cursor } : { items };
  }
  return { add, finish };
}

function consume(input: PreviousMessagesInput, line: Row, index: number, add: ReturnType<typeof page>['add']) {
  const { runner, sessionId, cwd } = input;
  if (line.isMeta || line.isSidechain || line.hidden) return;
  if (runner === 'agy-acp') {
    if (line.cwd && !sameDirectory(line.cwd, cwd)) throw new Error('AGY 工作目录不匹配。');
    if (typeof line.content !== 'string') return;
    if (line.type === 'PLANNER_RESPONSE') add(index, line.created_at, 'assistant', line.content);
    if (line.type === 'USER_INPUT') {
      const request = line.content.split('<USER_REQUEST>').at(-1)!;
      add(index, line.created_at, 'user', request.split(/<\/USER_REQUEST>|<ADDITIONAL_METADATA>/, 1)[0]);
    }
    return;
  }
  if (runner === 'codex') {
    const payload = row(line.payload);
    if (line.type === 'turn_context' && payload.cwd && !sameDirectory(payload.cwd, cwd)) throw new Error('Codex 工作目录不匹配。');
    // The visible events are mirrored as response items alongside injected instructions and tool data.
    if (line.type !== 'event_msg' || payload.phase === 'analysis' || payload.hidden) return;
    if (payload.type === 'item_completed') {
      const item = row(payload.item);
      if (payload.thread_id !== sessionId || item.hidden || item.phase === 'analysis' || !Array.isArray(item.content)) return;
      if (item.type === 'UserMessage') add(index, line.timestamp, 'user', item.content);
      if (item.type === 'AgentMessage') {
        const text = item.content.map(row).filter(c => c.type === 'Text' && !c.hidden && typeof c.text === 'string');
        add(index, line.timestamp, 'assistant', text.map(c => c.text).join('\n'));
      }
      return;
    }
    if (payload.type === 'user_message') add(index, line.timestamp, 'user', payload.message);
    if (payload.type === 'agent_message') add(index, line.timestamp, 'assistant', payload.message);
    return;
  }
  const message = row(line.message);
  if (message.hidden || message.isMeta || message.phase === 'analysis') return;
  if (runner === 'claude') {
    if (line.type !== 'user' && line.type !== 'assistant') return;
    if ((line.sessionId ?? line.session_id) !== sessionId || !sameDirectory(line.cwd, cwd)) return;
    if (message.role !== line.type || line.isCompactSummary) return;
  } else if (line.type !== 'message') return;
  add(index, line.timestamp ?? message.timestamp, message.role, message.content);
}

async function locate(input: PreviousMessagesInput) {
  const { homeDir, runner, accountSlot: slot, sessionId: id } = input;
  if (!UUID.test(id) || !path.isAbsolute(homeDir) || (slot !== null && (!Number.isSafeInteger(slot) || slot < 1))) {
    throw new Error('对话编号或账号目录无效。');
  }
  const home = await realpath(homeDir);
  if (runner === 'agy-acp') {
    return resolveAgyTranscriptPath(slot && slot > 1 ? path.join(home, `.agy-${slot}`) : home, id)!;
  }
  const pattern = runner === 'pi' ? `.pi/agent/sessions/*/*${id}.jsonl`
    : runner === 'claude' ? `.claude/projects/*/${id}.jsonl`
    : runner === 'codex' ? `.codex/sessions/*/*/*/rollout-*-${id}.jsonl` : '';
  if (!pattern) throw new Error('此工具不支持读取本地对话。');
  let found: string | undefined;
  for await (const file of new Bun.Glob(pattern).scan({ cwd: home, onlyFiles: true, followSymlinks: false })) {
    if (found) throw new Error('同一对话编号对应多份记录，无法确认来源。');
    found = path.join(home, file);
  }
  if (!found) throw new Error('找不到这段本地对话记录。');
  return found;
}

async function read(file: FileHandle, from: number, length: number) {
  const bytes = Buffer.allocUnsafe(length);
  const { bytesRead } = await file.read(bytes, 0, bytes.length, from);
  if (bytesRead !== length) throw new Error('读取时对话记录已改变，请重试。');
  return bytes;
}

export async function readPreviousMessages(input: PreviousMessagesInput): Promise<Page> {
  const result = page(input);
  const name = await locate(input);
  if (await realpath(name).catch(() => null) !== name) throw new Error('本地对话记录缺失或路径不安全。');
  const file = await open(name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error('本地对话记录不是普通文件。');
    // A one-based byte cursor stays stable when the same native session keeps appending.
    const end = Math.min(stat.size, input.before === undefined ? stat.size : input.before - 1);
    const needsHeader = input.runner === 'pi' || input.runner === 'codex';
    const start = end > MAX_SCAN ? end - MAX_SCAN + (needsHeader ? HEADER_BYTES : 0) : 0;
    const bytes = await read(file, start, end - start);
    if (needsHeader) {
      const head = !start && end ? bytes : await read(file, 0, Math.min(stat.size, HEADER_BYTES));
      const row0 = parse(head.subarray(0, head.includes(10) ? head.indexOf(10) : head.length));
      const meta = input.runner === 'pi' && row0.type === 'session' ? row0
        : input.runner === 'codex' && row0.type === 'session_meta' ? row(row0.payload) : {};
      if (meta.id !== input.sessionId || !sameDirectory(meta.cwd, input.cwd)) throw new Error('对话编号或工作目录与原记录不匹配。');
    }
    const first = start ? bytes.indexOf(10) + 1 : 0;
    if (start && (!first || first === bytes.length)) return result.finish(start + 1);
    for (let offset = first; offset < bytes.length;) {
      const newline = bytes.indexOf(10, offset);
      if (newline < 0 && end < stat.size) break;
      if (newline !== offset) consume(input, parse(bytes.subarray(offset, newline < 0 ? bytes.length : newline)), start + offset + 1, result.add);
      if (newline < 0) break;
      offset = newline + 1;
    }
    return result.finish(start ? start + first + 1 : undefined);
  } finally {
    await file.close();
  }
}

/** The caller supplies the already exported thread. Reading local records never contacts Amp. */
export function previousAmpMessages(thread: unknown, input: PreviousMessagesInput): Page {
  const data = row(thread);
  if (input.runner !== 'amp' || !input.sessionId.startsWith('T-') || !UUID.test(input.sessionId.slice(2))
    || data.id !== input.sessionId || !Array.isArray(data.messages)) throw new Error('无法确认 Amp 对话来源。');
  const trees = row(row(data.env).initial).trees;
  if (Array.isArray(trees) && trees.length && !trees.some(tree => {
    const uri = row(tree).uri;
    return typeof uri === 'string' && uri.startsWith('file:') && sameDirectory(fileURLToPath(uri), input.cwd);
  })) throw new Error('Amp 工作目录不匹配。');
  const result = page(input);
  const end = Math.min(data.messages.length, input.before === undefined ? data.messages.length : input.before - 1);
  const start = Math.max(0, end - 10_000);
  for (let i = start; i < end; i++) {
    const message = row(data.messages[i]);
    if (message.hidden || message.isMeta || message.phase === 'analysis') continue;
    result.add(i + 1, message.createdAt ?? row(message.usage).timestamp, message.role, message.content);
  }
  return result.finish(start ? start + 1 : undefined);
}
