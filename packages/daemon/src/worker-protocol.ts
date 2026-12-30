import { cleanOneLine } from './feedback-media';
import { parseSplitProposal } from './work-order-split';
import type { OwnerLanguage, SplitProposalItem } from './types';

/** The only decisions that wait for the owner. Workers, recovery and repair share this text. */
export const OWNER_DECISION_RULE = [
  'DECIDE AND DELIVER: when the request leaves something open that has no standard in use yet (a report definition, a default, wording, layout, which of two readings), follow how the product already works, choose the reading that best serves the reporter’s goal, build it, and name the choice in "decided".',
  'Return defer only when solving the request requires one of these: (1) someone could see or operate data they cannot today, (2) real payments or receipts change, or salary, commission or performance pay is calculated differently, (3) an operation on real data cannot be undone. Removing access, fixing a number that contradicts its own documented rule, and report definitions that feed none of these are yours to do. An operatorInstructions entry that answers the question, or tells you to follow your recommendation, settles it: go ahead.',
  'Before defer, finish the investigation and commit the parts that need no decision. Then ask one question.',
].join('\n');

/** Sent once in the worker's own session when its result would stop the order for the owner. */
export const OWNER_QUESTION_CHECK = [
  'Check this question before the owner sees it. It may go out only if one of these is true:',
  '(a) the request itself needs an owner decision under the defer rule: wider data access, real payments or pay, or an operation on real data that cannot be undone;',
  '(b) the owner or the reporter asked to see a plan, a design or an answer before you build.',
  'If (and only if) (a) or (b) genuinely holds, reply with only `KEEP` to send your previous shipbox-worker block unchanged without repeating it.',
  'Otherwise the decision is yours, including how to get past a failing check or an unrelated file that blocks the merge: take the option you would recommend, finish and commit the work, and deliver with the choice in "decided".',
].join('\n');

/** People read what the agent writes, so each text follows its reader. `auto` has no fixed owner language. */
export const languageRule = (language: OwnerLanguage) => [
  'LANGUAGE: Write what the reporter reads (userSummary, replies, questions and quick replies for the reporter, a personal app plan) in the language of the reporter\'s own latest message.',
  `Write what the owner reads (titles, reasons, acceptance, decisions, progress notes, summaries, reports) in ${language === 'zh' ? 'Chinese' : language === 'en' ? 'English' : 'that language too'}.`,
  `Without a message from a reporter, use ${language === 'zh' ? 'Chinese' : language === 'en' ? 'English' : 'the language of the project\'s own docs'} for both.`,
  'The language of these instructions does not matter. Keep JSON keys, enum values and quoted markers exactly as given.',
].join(' ');

export const WORKER_PROTOCOL_PROMPT = [
  'End your reply with exactly one ```shipbox-worker JSON block using version 1. Put any implementation and verification notes before it.',
  '```shipbox-worker',
  '{"version":1,"action":"deliver","userSummary":"<1–2 plain sentences for the reporter>"}',
  '```',
  'Pick one action. deliver and no_code require userSummary (1–2 plain sentences for the reporter, without internal details). no_code requires zero commits. deliver takes an optional "decided": one plain sentence for the owner with what the request left open and what you chose. Omit it when nothing was open or the owner already answered it.',
  'needs_info requires needsInfo: {"audience":"reporter"|"owner","body":"<question>","quickReplies":["<optional short answer>"],"standard":"<only for UNSTATED STANDARD: its name>"}. "reporter" is sent to the external submitter (plain words, zero internal discussion, max 4000 chars). "owner" is shown only to the owner: use it to answer or clarify operatorInstructions, or to show a design (up to 16000 chars, supports Markdown). A decision for the owner uses defer. Leave the change unshipped.',
  'defer requires userSummary and deferReason (up to 16000 chars, supports Markdown), and takes "quickReplies":["<short answer>"] with up to 4 answers the owner can pick, your recommendation first. The owner answers deferReason in one line: state the request, then start a line with the marker 待决策点： (keep it in every language) and give one question, the option you recommend and why, and what the other option changes for the people who use the product. Put file names, field names, commit ids and how you investigated before the block instead.',
  'For deliver, if the actual changes introduce a material risk (e.g. relaxing a lookup limit), include reviewRisk with one sentence naming the changed behavior and its consequence for independent review. Otherwise omit it.',
  'Default: keep all related work in this single work order and implement it here; do not split small UI/style items or checklist entries into separate orders.',
  'Decide whether to split before editing. With existing commits or local edits, keep the work and never split or reset. For independent delivery units in an untouched worktree, immediately return action split_proposal with userSummary and splitItems: [{localKey, action, title, acceptance, scopePaths, mergeRejectionReason, dependsOn?, dedupeKey?, acceptanceSource?, targetWorkOrderId?, brief?}].',
  'Actions: spawn_ticket (max 3; every item needs non-empty acceptance, non-overlapping scopePaths and mergeRejectionReason), route_to_backlog (aggregate policy/decision items by theme, max 2), link_existing (targetWorkOrderId required), drop (audit only). Parallel is allowed only when scopePaths do not overlap and dependsOn is empty. Make zero code changes; Shipbox creates the orders from splitItems.',
].join('\n');

export const WORKER_DELIVER_BLOCK = [
  'End your reply with exactly one ```shipbox-worker JSON block, with your notes before it:',
  '```shipbox-worker',
  '{"version":1,"action":"deliver","userSummary":"<1–2 plain sentences for the reporter, in the language they wrote in>"}',
  '```',
].join('\n');

export interface ProofTarget {
  readonly route: string;
  readonly role: string;
  readonly expectTexts: readonly string[];
  readonly clicks: readonly string[];
}

interface WorkerNeedsInfo {
  readonly audience?: 'reporter' | 'owner';
  /** The business standard that the question asks the reporter to state. */
  readonly standard?: string;
  readonly body: string;
  readonly quickReplies: readonly string[];
}

interface WorkerProtocolBase {
  readonly version: 1;
  readonly proofTarget?: Partial<ProofTarget>;
  readonly topic?: string;
}

export type WorkerProtocolResult = WorkerProtocolBase & (
  | { readonly action: 'deliver'; readonly userSummary: string; readonly reviewRisk?: string; readonly decided?: string }
  | { readonly action: 'no_code'; readonly userSummary: string }
  | { readonly action: 'needs_info'; readonly needsInfo: WorkerNeedsInfo; readonly userSummary?: string }
  | { readonly action: 'defer'; readonly userSummary: string; readonly deferReason: string; readonly quickReplies: readonly string[] }
  | { readonly action: 'split_proposal'; readonly userSummary: string; readonly splitItems: readonly SplitProposalItem[] }
);

export type WorkerProtocolParseResult =
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid'; readonly reason: string }
  | { readonly kind: 'valid'; readonly result: WorkerProtocolResult };

const WORKER_FENCE_CANDIDATE = /^(?:`{3,}|~{3,})\s*shipbox-worker/i;
const WORKER_FENCE = /^(`{3,}|~{3,})[ \t]*shipbox-worker$/;
const JSON_TOKENS = /"(?:[^"\\]|\\[\s\S])*"|[{}[\]:,]/g;
export const PLACEHOLDER = /^(?:<[^<>]+>|none|null|n\/a|无|tbd|todo)$/i;

function readObject(value: unknown, field: string, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${field} must be an object`);
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !keys.includes(key))) throw new Error(`${field} has an unknown field`);
  return record;
}

function readText(value: unknown, field: string, maxLength = Infinity): string {
  if (typeof value !== 'string') throw new Error(`Invalid ${field}: expected a string`);
  const text = value.trim();
  if (!text) throw new Error(`Invalid ${field}: cannot be empty`);
  if (text.length > maxLength) throw new Error(`Invalid ${field}: ${text.length} chars exceeds limit of ${maxLength}`);
  return text;
}

function readMeaningfulText(value: unknown, field: string, maxLength: number): string {
  const text = readText(value, field, maxLength);
  if (PLACEHOLDER.test(text)) throw new Error(`${field} contains placeholder text`);
  return text;
}

function readTextList(value: unknown, field: string, maxLength = Infinity, maxItems = Infinity): readonly string[] {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of strings`);
  if (value.length > maxItems) throw new Error(`${field} accepts at most ${maxItems} strings`);
  return value.map(item => readText(item, field, maxLength));
}

function readProofTarget(value: unknown): Partial<ProofTarget> | undefined {
  if (value == null) return;
  // Older v1 responses may include a free-form caption for the retired image reviewer.
  const target = readObject(value, 'proofTarget', ['route', 'role', 'expect', 'expectTexts', 'clicks']);
  const route = target.route == null ? undefined : readText(target.route, 'proofTarget.route');
  if (route && !/^\/(?!\/)[^\s\\]*$/.test(route)) throw new Error('proofTarget.route must be a local path');
  const role = target.role == null ? undefined : readText(target.role, 'proofTarget.role');
  if (role && !/^[a-z0-9_-]+$/i.test(role)) throw new Error('proofTarget.role must be a role identifier');
  return {
    route, role,
    expectTexts: target.expectTexts == null ? [] : readTextList(target.expectTexts, 'proofTarget.expectTexts'),
    clicks: target.clicks == null ? [] : readTextList(target.clicks, 'proofTarget.clicks'),
  };
}

const readQuickReplies = (record: Record<string, unknown>, field: string) =>
  Object.hasOwn(record, 'quickReplies') ? readTextList(record.quickReplies, field, 60, 4) : [];

function readNeedsInfo(value: unknown): WorkerNeedsInfo {
  const info = readObject(value, 'needsInfo', ['audience', 'body', 'quickReplies', 'standard']);
  let audience: 'reporter' | 'owner' | undefined;
  if (info.audience != null) {
    if (info.audience !== 'reporter' && info.audience !== 'owner') {
      throw new Error('Invalid needsInfo.audience');
    }
    audience = info.audience;
  }
  return {
    ...(audience ? { audience } : {}),
    ...(info.standard != null && audience === 'reporter' ? { standard: readMeaningfulText(info.standard, 'needsInfo.standard', 80) } : {}),
    body: readMeaningfulText(info.body, 'needsInfo.body', audience === 'reporter' ? 4000 : 16000),
    quickReplies: readQuickReplies(info, 'needsInfo.quickReplies'),
  };
}

/** JSON.parse validates syntax first. Reject duplicate keys before trusting its last-value result. */
function rejectDuplicateKeys(json: string): void {
  const containers: Array<Set<string> | null> = [];
  let previous = '';
  for (const [token] of json.matchAll(JSON_TOKENS)) {
    if (token === '{') containers.push(new Set());
    if (token === '[') containers.push(null);
    if (token === '}' || token === ']') containers.pop();
    if (token === ':') {
      const keys = containers.at(-1)!;
      const key: string = JSON.parse(previous);
      if (keys.has(key)) throw new Error('Worker result has a duplicate JSON field');
      keys.add(key);
    }
    previous = token;
  }
}

export function readModelJson(text: string): unknown {
  const value = JSON.parse(text);
  rejectDuplicateKeys(text);
  return value;
}

export const REVIEW_PROTOCOL_PROMPT =
  'Reply with one JSON object only: {"verdict":"pass"} (optional "reason") or {"verdict":"block","reason":"<one concise sentence naming the file and defect, in the language of the order title>"}.';

function extractValidReviewDecisions(text: string): Array<{ verdict: 'pass' | 'block'; reason: string }> {
  const decisions: Array<{ verdict: 'pass' | 'block'; reason: string }> = [];
  const starts: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      starts.push(i);
    } else if (ch === '}' && starts.length > 0) {
      const start = starts.pop()!;
      const candidate = text.slice(start, i + 1);
      if (!candidate.includes('"verdict"')) continue;
      try {
        const { verdict, reason } = readObject(readModelJson(candidate), 'Review', ['verdict', 'reason']);
        const normalized = typeof verdict === 'string' ? verdict.trim().toLowerCase() : '';
        if (normalized !== 'pass' && normalized !== 'block') continue;
        const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 400) : '';
        if (normalized === 'block' && (!cleanReason || PLACEHOLDER.test(cleanReason))) continue;
        decisions.push({ verdict: normalized, reason: cleanReason });
      } catch {
        // Ignore non-decision JSON objects and keep scanning.
      }
    }
  }
  return decisions;
}

export function parseReviewDecision(text: string): { verdict: 'pass' | 'block'; reason: string } | null {
  const decisions = extractValidReviewDecisions(text);
  if (decisions.length === 0) return null;
  const hasPass = decisions.some(d => d.verdict === 'pass');
  const hasBlock = decisions.some(d => d.verdict === 'block');
  if (hasPass && hasBlock) return null;
  return decisions.at(-1)!;
}

const NULLABLE_OPTIONAL_FIELDS = new Set(['needsInfo', 'deferReason', 'quickReplies', 'reviewRisk', 'decided', 'topic', 'splitItems', 'proofTarget']);

function readWorkerResult(value: unknown): WorkerProtocolResult {
  const raw = readObject(value, 'Worker result', ['version', 'action', 'userSummary', 'reviewRisk', 'decided', 'proofTarget', 'needsInfo', 'deferReason', 'quickReplies', 'topic', 'splitItems']);
  const record: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (val === null && (NULLABLE_OPTIONAL_FIELDS.has(key) || (key === 'userSummary' && raw.action === 'needs_info'))) continue;
    record[key] = val;
  }
  if (record.version !== 1) throw new Error('Unsupported worker protocol version');
  const { action } = record;
  if (action !== 'deliver' && action !== 'no_code' && action !== 'needs_info' && action !== 'defer' && action !== 'split_proposal') {
    throw new Error('Unknown worker action');
  }
  if (action !== 'needs_info' && Object.hasOwn(record, 'needsInfo')) throw new Error('needsInfo requires the needs_info action');
  if (action !== 'defer' && (Object.hasOwn(record, 'deferReason') || Object.hasOwn(record, 'quickReplies'))) {
    throw new Error('deferReason and a top-level quickReplies require the defer action');
  }
  if (action !== 'split_proposal' && Object.hasOwn(record, 'splitItems')) throw new Error('splitItems requires the split_proposal action');
  const topic = record.topic === undefined ? undefined : readText(record.topic, 'topic', 60);
  // Discard invalid capture hints without relaxing validation of the delivery itself.
  let proofTarget: Partial<ProofTarget> | undefined;
  try { proofTarget = readProofTarget(record.proofTarget); } catch { proofTarget = undefined; }
  const base: WorkerProtocolBase = {
    version: 1,
    ...(topic !== undefined ? { topic } : {}),
    ...(proofTarget !== undefined ? { proofTarget } : {}),
  };
  if (action === 'needs_info') {
    const userSummary = record.userSummary === undefined ? undefined : readMeaningfulText(record.userSummary, 'userSummary', 1000);
    return { ...base, action, needsInfo: readNeedsInfo(record.needsInfo), ...(userSummary !== undefined ? { userSummary } : {}) };
  }
  const userSummary = readMeaningfulText(record.userSummary, 'userSummary', 1000);
  if (action === 'split_proposal') {
    if (!Array.isArray(record.splitItems)) throw new Error('splitItems must be an array');
    const plan = parseSplitProposal({ version: 1, items: record.splitItems });
    return { ...base, action, userSummary, splitItems: plan.items };
  }
  if (action === 'defer') return {
    ...base, action, userSummary, deferReason: readMeaningfulText(record.deferReason, 'deferReason', 16000),
    quickReplies: readQuickReplies(record, 'quickReplies'),
  };
  if (action === 'no_code') return { ...base, action, userSummary };
  const optional = (name: 'reviewRisk' | 'decided') => {
    const line = cleanOneLine(record[name], 400);
    return line && !PLACEHOLDER.test(line) ? { [name]: line } : {};
  };
  return { ...base, action, userSummary, ...optional('reviewRisk'), ...optional('decided') };
}

/** Only the absent case permits the caller to read legacy directives. */
export function parseWorkerProtocol(text: string): WorkerProtocolParseResult {
  const lines = text.split(/\r?\n/);
  // A late note or background task can make the worker answer twice. The last result counts.
  const start = lines.findLastIndex(line => WORKER_FENCE_CANDIDATE.test(line.trim()));
  if (start < 0) return { kind: 'absent' };
  const fence = WORKER_FENCE.exec(lines[start].trim())?.[1];
  if (!fence) return { kind: 'invalid', reason: 'Malformed worker result opening fence' };
  const closeRe = fence[0] === '~' ? /^~{3,}$/ : /^`{3,}$/;
  const end = lines.findIndex((line, index) => index > start && closeRe.test(line.trim()) && line.trim().length >= fence.length);
  if (end < 0) return { kind: 'invalid', reason: 'Unclosed worker result block' };
  if (lines.slice(end + 1).some(line => line.trim())) return { kind: 'invalid', reason: 'Worker result block must end the reply' };
  const json = lines.slice(start + 1, end).join('\n');
  try {
    return { kind: 'valid', result: readWorkerResult(readModelJson(json)) };
  } catch (error) {
    const reason = error instanceof Error && !(error instanceof SyntaxError) ? error.message : 'Worker result is not valid JSON';
    return { kind: 'invalid', reason };
  }
}

/** A question for the reporter goes to the reporter. Every other question stops the order for the owner. */
export function stopsForOwner(text: string): boolean {
  const parsed = parseWorkerProtocol(text);
  if (parsed.kind !== 'valid') return false;
  const { result } = parsed;
  return result.action === 'defer' || (result.action === 'needs_info' && result.needsInfo.audience !== 'reporter');
}
