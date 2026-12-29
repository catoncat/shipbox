import { createHash } from 'node:crypto';
import {
  canonicalizeErrorTemplate, ERROR_SOURCES,
  type ErrorGroupDetail, type ErrorGroupSummary, type ErrorKind, type ErrorSource,
} from '@shipbox/core';

const PAGE_SIZE = 200;
export const DEFAULT_BOARD_ERROR_WINDOW_DAYS = 3;

export interface ListErrorFamiliesOptions {
  /** Exclude error families with no occurrence within this window. Omit to include every open family. */
  readonly maxAgeMs?: number;
  readonly nowMs?: number;
}

export interface ErrorInbox {
  listErrors(filter: {
    readonly appId: string;
    readonly source: ErrorSource;
    readonly limit: number;
    readonly sinceIso?: string;
  }): Promise<readonly ErrorGroupSummary[]>;
  getError(fingerprint: string): Promise<ErrorGroupDetail | null>;
  /** With a release, the same error in that release stays resolved. Without one, any later occurrence reopens it. */
  resolveError(fingerprint: string, resolvedInRelease?: string): Promise<void>;
}

export interface ErrorFamily {
  /** Stays the same when new fingerprints join. */
  readonly id: string;
  /** Newest member. Its samples are what the board shows when a row is opened. */
  readonly fingerprint: string;
  /** All open member fingerprints in this family, newest first. */
  readonly fingerprints?: readonly string[];
  readonly appId: string;
  readonly source: ErrorSource;
  readonly kind?: ErrorKind;
  readonly errorName?: string;
  readonly topFrame?: string | null;
  readonly title: string;
  readonly routes: readonly string[];
  readonly count: number;
  readonly count15m?: number;
  readonly uniqueSessions15m?: number;
  readonly lastRelease?: string;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
}

function cause(group: ErrorGroupSummary): string {
  return canonicalizeErrorTemplate(group.messageTemplate);
}

// The page a browser error surfaced on is incidental. A server route says which operation failed.
function familyKey(group: ErrorGroupSummary): string {
  return JSON.stringify([group.appId, group.source, group.source === 'frontend' ? '' : group.route, group.errorName, cause(group)]);
}

const familyId = (group: ErrorGroupSummary) => createHash('sha256').update(familyKey(group)).digest('hex').slice(0, 16);

function openErrors(inbox: ErrorInbox, appId: string, source: ErrorSource, sinceIso?: string) {
  return inbox.listErrors({ appId, source, limit: PAGE_SIZE, ...(sinceIso ? { sinceIso } : {}) });
}

function formatFamilyTitle(group: ErrorGroupSummary): string {
  return cause(group)
    .replace('HTTP <num>', () => group.errorName.startsWith('HTTP ') ? group.errorName : 'HTTP …')
    .replace(/<(?:num|id|uuid)>/g, '…');
}

function toFamily(groups: readonly ErrorGroupSummary[]): ErrorFamily {
  const ordered = [...groups].sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
  const newest = ordered[0]!;
  return {
    id: familyId(newest),
    fingerprint: newest.fingerprint,
    fingerprints: ordered.map(g => g.fingerprint),
    appId: newest.appId,
    source: newest.source,
    kind: newest.kind,
    errorName: newest.errorName,
    topFrame: newest.topFrame,
    title: formatFamilyTitle(newest),
    routes: [...new Set(ordered.map(g => g.route))],
    count: ordered.reduce((sum, g) => sum + g.countTotal, 0),
    count15m: ordered.reduce((sum, g) => sum + g.count15m, 0),
    uniqueSessions15m: ordered.reduce((max, g) => Math.max(max, g.uniqueSessions15m), 0),
    lastRelease: newest.lastRelease,
    firstSeenAt: ordered.reduce((min, g) => g.firstSeenAt < min ? g.firstSeenAt : min, newest.firstSeenAt),
    lastSeenAt: newest.lastSeenAt,
  };
}

/** `partial` means an app has more open groups than one page, so older occurrences are missing from the counts. */
export async function listErrorFamilies(
  inbox: ErrorInbox,
  appIds: readonly string[],
  opts: ListErrorFamiliesOptions = {},
): Promise<{ items: ErrorFamily[]; partial: boolean }> {
  const cutoffMs = opts.maxAgeMs && opts.maxAgeMs > 0 ? (opts.nowMs ?? Date.now()) - opts.maxAgeMs : null;
  const sinceIso = cutoffMs !== null ? new Date(cutoffMs).toISOString() : undefined;
  const pages = await Promise.all(appIds.flatMap(appId => ERROR_SOURCES.map(source => openErrors(inbox, appId, source, sinceIso))));
  const families = new Map<string, ErrorGroupSummary[]>();
  for (const group of pages.flat()) {
    if (group.kind === 'slow_interaction') continue;
    const key = familyKey(group);
    families.set(key, [...families.get(key) ?? [], group]);
  }
  const items = [...families.values()].map(toFamily).filter(item => {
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
  return items.find(item => item.id === id) ?? toFamily([target]);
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
