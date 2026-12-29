import { PLACEHOLDER, parseWorkerProtocol, type WorkerProtocolParseResult } from './worker-protocol';

export function readWorkerDirectives(modelText: string) {
  const protocol = parseWorkerProtocol(modelText);
  if (protocol.kind === 'absent') {
    return { protocol, ...legacyWorkerResult(modelText) };
  }
  const result = protocol.kind === 'valid' ? protocol.result : null;
  return {
    protocol,
    question: result?.action === 'needs_info' ? result.needsInfo : null,
    noCode: result?.action === 'no_code' ? result.userSummary : null,
    defer: result?.action === 'defer'
      ? { brief: result.deferReason, userSummary: result.userSummary, quickReplies: result.quickReplies, ...(result.topic ? { topic: result.topic } : {}) }
      : null,
  };
}

function extractFinalSummarySnippet(raw: string, maxChars = 1200): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const tail = trimmed.slice(-maxChars);
  const paraBreak = tail.indexOf('\n\n');
  if (paraBreak > 0 && paraBreak < Math.floor(maxChars * 0.45)) {
    return tail.slice(paraBreak + 2).trim();
  }
  const lineBreak = tail.indexOf('\n');
  if (lineBreak > 0 && lineBreak < Math.floor(maxChars * 0.35)) {
    return tail.slice(lineBreak + 1).trim();
  }
  return `…${tail.trim()}`;
}

export function formatWorkerSummary(modelText: string, protocol: WorkerProtocolParseResult): string {
  if (protocol.kind !== 'valid') return extractFinalSummarySnippet(modelText);
  const { userSummary } = protocol.result;
  const notes = modelText.split(/^\s*\x60{3,}[ \t]*shipbox-worker/m, 1)[0]
    .replace(/^[ \t]*(?:[-*]\s*)?(?:USER_SUMMARY|QUESTION|QUICK_REPLIES|NO_CODE_CHANGE|DEFER_TO_REQUIREMENT|REQUIREMENT_BRIEF|TOPIC|RESOLUTION|PROOF_\w+)[:：].*$/gim, '')
    .trim();
  const summary = userSummary ? 'USER_SUMMARY: ' + userSummary.replace(/\s+/g, ' ') : '';
  return [extractFinalSummarySnippet(notes, 1200 - summary.length), summary].filter(Boolean).join('\n\n');
}

// Old sessions used KEY: value lines. Code examples never count as directives.
export function legacyFields(text: string): Map<string, string[]> {
  const fields = new Map<string, string[]>();
  let fenced = false;
  let brief: string[] | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(\x60{3}|~~~)/.test(line)) { fenced = !fenced; brief = undefined; continue; }
    if (fenced) continue;
    if (!line || line.startsWith('#')) { brief = undefined; continue; }
    const match = /^(?:[-*]\s+)?(?:\*\*|\x60)?([A-Z_]+)(?:\*\*)?\s*[:：]\s*(.*)$/i.exec(line);
    if (!match) {
      if (brief) brief[brief.length - 1] += '\n' + line;
      continue;
    }
    const key = match[1].toUpperCase();
    const value = match[2].replace(/^(?:\*\*|\x60)|(?:\*\*|\x60)$/g, '').trim();
    const list = fields.get(key) ?? [];
    list.push(value);
    fields.set(key, list);
    brief = key === 'REQUIREMENT_BRIEF' ? list : undefined;
  }
  return fields;
}

export function legacyWorkerResult(text: string) {
  const fields = legacyFields(text);
  const get = (name: string) => {
    const value = fields.get(name)?.at(-1)?.trim() ?? '';
    return PLACEHOLDER.test(value) ? '' : value;
  };
  const yes = (name: string) => /^(true|yes|1)$/i.test(get(name));
  const body = get('QUESTION').slice(0, 1000);
  const answers = get('QUICK_REPLIES').split(/[|｜]/).map(v => v.trim().replace(/\s+/g, ' ').slice(0, 60)).filter(Boolean);
  const question = body ? { body, quickReplies: [...new Set(answers)].slice(0, 4) } : null;
  const summary = get('USER_SUMMARY').replace(/\x60/g, '').slice(0, 1000);
  const noCode = (yes('NO_CODE_CHANGE') || /^no_code_change$/i.test(get('RESOLUTION'))) && summary.length >= 6 ? summary : null;
  const brief = get('REQUIREMENT_BRIEF').slice(0, 1600);
  const topic = get('TOPIC').slice(0, 60);
  const defer = yes('DEFER_TO_REQUIREMENT') && brief.length >= 6 && summary.length >= 6
    ? { brief, userSummary: summary.slice(0, 800), ...(topic ? { topic } : {}) } : null;
  return { question, noCode, defer, summary };
}
