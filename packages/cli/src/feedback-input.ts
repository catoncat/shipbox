import { parseFeedbackStatus } from '@shipbox/core';
import type { AdminReplyInput } from './inbox-client';

export const MAX_QUICK_REPLIES = 4;

export function readOptionalString(v: unknown, field: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new Error(`${field} must be a string`);
  const trimmed = v.trim();
  return trimmed || undefined;
}

export function readOptionalNullableString(v: unknown, field: string, maxLen: number): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'string') throw new Error(`${field} must be a string or null`);
  return v.trim().slice(0, maxLen);
}

function readOptionalQuickReplies(v: unknown): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some(item => typeof item !== 'string')) throw new Error('quickReplies must be an array of strings');
  const cleaned = v.map(item => item.trim().slice(0, 120)).filter(Boolean);
  if (cleaned.length > MAX_QUICK_REPLIES) {
    throw new Error(`quickReplies supports at most ${MAX_QUICK_REPLIES} items`);
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

export function readReply(args: Record<string, unknown>): AdminReplyInput {
  const body = readOptionalString(args.body, 'body');
  if (!body) throw new Error('body is required');
  const role = args.role === undefined ? 'agent' : args.role;
  if (role !== 'agent' && role !== 'system') throw new Error("role must be 'agent' or 'system'");
  const status = args.status !== undefined ? parseFeedbackStatus(args.status) : undefined;
  return {
    body: body.slice(0, 4000), role,
    idempotencyKey: readOptionalString(args.idempotencyKey, 'idempotencyKey'),
    expectedMessageId: readOptionalString(args.expectedMessageId, 'expectedMessageId'),
    author: readOptionalString(args.author, 'author')?.slice(0, 80),
    status,
    // A question that comes up after closing opens the report again.
    ...(status === 'needs_info' ? { reopen: true } : {}),
    progressNote: readOptionalNullableString(args.progressNote, 'progressNote', 300),
    quickReplies: readOptionalQuickReplies(args.quickReplies),
    resolvedCommit: readOptionalNullableString(args.resolvedCommit, 'resolvedCommit', 80),
    releaseNoteId: readOptionalNullableString(args.releaseNoteId, 'releaseNoteId', 120),
  };
}
