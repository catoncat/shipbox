import { createHash } from 'node:crypto';
import { ERROR_SOURCES, type ErrorGroupDetail, type ErrorGroupSummary, type ErrorSource } from '@shipbox/core';

const PAGE_SIZE = 200;
export const DEFAULT_BOARD_ERROR_WINDOW_DAYS = 7;

export interface ListErrorFamiliesOptions {
  /** Exclude error families with no occurrence within this window. Omit to include every open family. */
  readonly maxAgeMs?: number;
  readonly nowMs?: number;
}

export interface ErrorInbox {
  listErrors(filter: { readonly appId: string; readonly source: ErrorSource; readonly limit: number }): Promise<readonly ErrorGroupSummary[]>;
  getError(fingerprint: string): Promise<ErrorGroupDetail | null>;
  /** With a release, the same error in that release stays resolved. Without one, any later occurrence reopens it. */
  resolveError(fingerprint: string, resolvedInRelease?: string): Promise<void>;
}

export interface ErrorFamily {
  /** Stays the same when new fingerprints join. */
  readonly id: string;
  /** Newest member. Its samples are what the board shows when a row is opened. */
  readonly fingerprint: string;
  readonly appId: string;
  readonly source: ErrorSource;
  readonly title: string;
  readonly routes: readonly string[];
  readonly count: number;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
}

// Stored templates still hold request ids ("req_f7<num>cd<num>") and build hashes, so one cause arrives as many groups.
const PREFIXED_ID_RE = /(?<![A-Za-z0-9])[a-z]{2,8}_(?=[a-z]*(?:\d|<num>))(?:[0-9a-z]|<num>){4,}/g;
const ASSET_HASH_RE = /-(?:[\w-]|<num>){6,}(?=\.(?:m?js|css)\b)/g;
// "<job id> #3 my photo (1): upstream timeout" names the user's job. Only the reason after it identifies the error.
const JOB_NAME_RE = /<id> #<num> [^:]*: /g;
// Upstream APIs often append "(request id: 20261222...d9d6qxXFl7nj)" to the same error.
const REQUEST_ID_RE = /(\brequest[\s_-]?id\s*[:=]\s*)(?:[A-Za-z0-9_-]|<num>){6,}/gi;

function cause(group: ErrorGroupSummary): string {
  return group.messageTemplate
    .replace(PREFIXED_ID_RE, '<id>')
    .replace(ASSET_HASH_RE, '-<id>')
    .replace(JOB_NAME_RE, '<id>: ')
    .replace(REQUEST_ID_RE, '$1<id>');
}

// The page a browser error surfaced on is incidental. A server route says which operation failed.
function familyKey(group: ErrorGroupSummary): string {
  return JSON.stringify([group.appId, group.source, group.source === 'frontend' ? '' : group.route, group.errorName, cause(group)]);
}

const familyId = (group: ErrorGroupSummary) => createHash('sha256').update(familyKey(group)).digest('hex').slice(0, 16);

function openErrors(inbox: ErrorInbox, appId: string, source: ErrorSource) {
  return inbox.listErrors({ appId, source, limit: PAGE_SIZE });
}

/** `partial` means an app has more open groups than one page, so older occurrences are missing from the counts. */
export async function listErrorFamilies(
  inbox: ErrorInbox,
  appIds: readonly string[],
  opts: ListErrorFamiliesOptions = {},
): Promise<{ items: ErrorFamily[]; partial: boolean }> {
  const pages = await Promise.all(appIds.flatMap(appId => ERROR_SOURCES.map(source => openErrors(inbox, appId, source))));
  const families = new Map<string, ErrorGroupSummary[]>();
  for (const group of pages.flat()) {
    if (group.kind === 'slow_interaction') continue;
    const key = familyKey(group);
    families.set(key, [...families.get(key) ?? [], group]);
  }
  const cutoffMs = opts.maxAgeMs && opts.maxAgeMs > 0 ? (opts.nowMs ?? Date.now()) - opts.maxAgeMs : null;
  const items = [...families.values()].map((groups): ErrorFamily => {
    const newest = groups.reduce((a, b) => b.lastSeenAt > a.lastSeenAt ? b : a);
    return {
      id: familyId(newest), fingerprint: newest.fingerprint, appId: newest.appId, source: newest.source,
      title: cause(newest).replace('HTTP <num>', () => newest.errorName.startsWith('HTTP ') ? newest.errorName : 'HTTP …').replace(/<(?:num|id|uuid)>/g, '…'),
      routes: [...new Set(groups.map(g => g.route))],
      count: groups.reduce((sum, g) => sum + g.countTotal, 0),
      firstSeenAt: groups.reduce((min, g) => g.firstSeenAt < min ? g.firstSeenAt : min, newest.firstSeenAt),
      lastSeenAt: newest.lastSeenAt,
    };
  }).filter(item => {
    if (cutoffMs === null) return true;
    const seen = Date.parse(item.lastSeenAt);
    return !Number.isFinite(seen) || seen >= cutoffMs;
  });
  return {
    items: items.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt)),
    partial: pages.some(page => page.length >= PAGE_SIZE),
  };
}

/** Looks up the aggregated error family for a single fingerprint. */
export async function findErrorFamily(inbox: ErrorInbox, fingerprint: string): Promise<ErrorFamily | null> {
  const target = await inbox.getError(fingerprint);
  if (!target) return null;
  const id = familyId(target);
  const { items } = await listErrorFamilies(inbox, [target.appId]);
  const found = items.find(item => item.id === id);
  if (found) return found;
  return {
    id, fingerprint: target.fingerprint, appId: target.appId, source: target.source,
    title: cause(target).replace('HTTP <num>', () => target.errorName.startsWith('HTTP ') ? target.errorName : 'HTTP …').replace(/<(?:num|id|uuid)>/g, '…'),
    routes: [target.route], count: target.countTotal, firstSeenAt: target.firstSeenAt, lastSeenAt: target.lastSeenAt,
  };
}

/** Closes every open group with the same cause. The inbox reopens one when it happens again. */
export async function resolveErrorFamily(
  inbox: ErrorInbox, fingerprint: string, { keepForRelease = false }: { readonly keepForRelease?: boolean } = {},
): Promise<number | null> {
  const target = await inbox.getError(fingerprint);
  if (!target) return null;
  const key = familyKey(target);
  let resolved = 0;
  for (;;) {
    const page = await openErrors(inbox, target.appId, target.source);
    const members = page.filter(group => familyKey(group) === key);
    for (let i = 0; i < members.length; i += 20) {
      await Promise.all(members.slice(i, i + 20).map(group =>
        inbox.resolveError(group.fingerprint, keepForRelease ? group.lastRelease : undefined)));
    }
    resolved += members.length;
    // Closing a full page brings older groups into view.
    if (!members.length || page.length < PAGE_SIZE) return resolved;
  }
}
