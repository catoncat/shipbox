import { createHash } from 'node:crypto';
import type { FeedbackDetailRecord } from '@shipbox/core';
import { cleanOneLine, collectFeedbackAttachments } from './feedback-media';

function revision(feedback?: FeedbackDetailRecord | null) {
  const last = feedback?.messages?.findLast(m => m.role === 'reporter');
  const assets = collectFeedbackAttachments(feedback).map(a => a.assetId);
  return createHash('sha256').update(JSON.stringify([last?.id, assets])).digest('hex').slice(0,16);
}

function sections(text: string) {
  const headings = text.split(/(?=^##\s)/m);
  const facts = headings.find(h => /现状|已证实|已核实/.test(h.split('\n')[0]!));
  const open = headings.find(h => /待.*确认|仍缺|决策/.test(h.split('\n')[0]!));
  return [cleanOneLine(facts || text, 540), cleanOneLine(open || text.slice(-440), 540)]
    .filter((s,i,a) => !!s && a.indexOf(s) === i).join(' · ');
}

export function researchDigest(text: string, feedback?: FeedbackDetailRecord | null) {
  return '预研摘要 ' + revision(feedback) + ' · ' + sections(text);
}

export function researchContext(text: string, feedback?: FeedbackDetailRecord | null) {
  if (!text.startsWith('[需求预研草稿')) return cleanOneLine(text,400);
  const summary = text.match(/^预研摘要 ([a-f0-9]{16}) · (.+)$/m);
  const note = summary?.[1] === revision(feedback) ? '同轮预研，复用已核实事实，项目版本需核对'
    : '旧版预研，仅供对照。优先核实最新回复、附件与当前项目版本';
  return note + '。' + (summary?.[2] ?? sections(text));
}
