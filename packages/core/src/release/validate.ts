import type {
  AgentSource,
  ClaimedSessionInterval,
  ReleaseNoteCostDetail,
  ReleaseNoteEntry,
  ReleaseNoteModelCost,
} from '../types';

export const RELEASE_NOTE_FILE_RE = /^(\d{4}-\d{2}-\d{2})-[a-z0-9]+(?:-[a-z0-9]+)*\.json$/;
export const RELEASE_NOTE_DATE_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
export const RELEASE_NOTE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const RELEASE_NOTE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const RELEASE_NOTE_COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const STRICT_DATE_CAPTURE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$/i;

const ALLOWED_KEYS = new Set([
  'date',
  'time',
  'title',
  'items',
  'tier',
  'nav',
  'why',
  'usage',
  'unchanged',
  'screenshot',
  'screenshotOmittedReason',
  'costCny',
  'costEstimated',
  'costDetail',
  'commit',
  'workOrderId',
  'watermarkIso',
]);

const VALID_TIERS = new Set<string>(['L0', 'L1', 'L2']);

const ALLOWED_COST_DETAIL_KEYS = new Set([
  'usd',
  'rate',
  'turns',
  'inputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'outputTokens',
  'models',
  'agents',
  'sinceIso',
  'untilIso',
  'claimedSessions',
  'note',
]);

const VALID_AGENTS = new Set<string>(['agy', 'claude', 'codex', 'amp', 'pi']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isNonEmptyText(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

export function isNonNegativeNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

export function isValidCalendarDate(dateStr: string): boolean {
  const match = STRICT_DATE_CAPTURE_RE.exec(dateStr);
  if (!match) return false;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (y < 1 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(0);
  dt.setUTCFullYear(y, m - 1, d);
  return (
    !Number.isNaN(dt.getTime())
    && dt.getUTCFullYear() === y
    && dt.getUTCMonth() === m - 1
    && dt.getUTCDate() === d
  );
}

export function isValidIsoTimestamp(v: unknown): v is string {
  if (!isNonEmptyText(v)) return false;
  const trimmed = v.trim();
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match?.[1] || !isValidCalendarDate(match[1])) return false;
  return !Number.isNaN(Date.parse(trimmed));
}

export function normalizeIsoUtc(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? trimmed : new Date(ms).toISOString();
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export function validateCostDetail(raw: unknown): string | null {
  if (!isRecord(raw)) return 'costDetail must be a JSON object';
  const unknown = Object.keys(raw).filter(k => !ALLOWED_COST_DETAIL_KEYS.has(k));
  if (unknown.length > 0) return `costDetail unknown field(s): ${unknown.join(', ')}`;

  const numKeys = ['usd', 'rate', 'turns', 'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'] as const;
  for (const key of numKeys) {
    if (raw[key] !== undefined && !isNonNegativeNumber(raw[key])) {
      return `costDetail.${key} must be a non-negative finite number`;
    }
  }
  if (raw.note !== undefined && !isNonEmptyText(raw.note)) {
    return 'costDetail.note must be non-empty text';
  }
  if (raw.sinceIso !== undefined && !isValidIsoTimestamp(raw.sinceIso)) {
    return 'costDetail.sinceIso must be a valid ISO timestamp';
  }
  if (raw.untilIso !== undefined && !isValidIsoTimestamp(raw.untilIso)) {
    return 'costDetail.untilIso must be a valid ISO timestamp';
  }
  if (
    isValidIsoTimestamp(raw.sinceIso)
    && isValidIsoTimestamp(raw.untilIso)
    && Date.parse(raw.sinceIso.trim()) > Date.parse(raw.untilIso.trim())
  ) {
    return 'costDetail.sinceIso must be <= untilIso';
  }
  if (raw.models !== undefined) {
    if (!Array.isArray(raw.models)) return 'costDetail.models must be an array';
    for (const m of raw.models) {
      if (!isRecord(m) || !isNonEmptyText(m.name) || !isNonNegativeNumber(m.cny)) {
        return 'costDetail.models item must have non-empty name and non-negative cny';
      }
    }
  }
  if (raw.agents !== undefined) {
    if (!Array.isArray(raw.agents) || !raw.agents.every(a => typeof a === 'string' && VALID_AGENTS.has(a))) {
      return 'costDetail.agents must be an array of agy, claude, codex, amp, or pi';
    }
  }
  if (raw.claimedSessions !== undefined) {
    if (!Array.isArray(raw.claimedSessions)) return 'costDetail.claimedSessions must be an array';
    for (const item of raw.claimedSessions) {
      if (
        !isRecord(item)
        || !isNonEmptyText(item.sessionId)
        || !isValidIsoTimestamp(item.sinceIso)
        || !isValidIsoTimestamp(item.untilIso)
      ) {
        return 'costDetail.claimedSessions item must have non-empty sessionId and valid sinceIso/untilIso';
      }
      if (Date.parse(item.sinceIso.trim()) > Date.parse(item.untilIso.trim())) {
        return 'costDetail.claimedSessions item sinceIso must be <= untilIso';
      }
      const owner = item.attribution;
      if (owner !== undefined) {
        if (!isRecord(owner) || typeof owner.kind !== 'string' || !['automatic', 'takeover', 'independent', 'unassigned'].includes(owner.kind)
          || !isNonNegativeNumber(owner.cny) || round2(owner.cny) !== owner.cny
          || !isNonNegativeNumber(owner.turns) || !Number.isInteger(owner.turns) || !owner.turns
          || (owner.workOrderId !== undefined && (!isNonEmptyText(owner.workOrderId) || owner.workOrderId.length > 120))
          || ((owner.kind === 'automatic' || owner.kind === 'takeover') !== (owner.workOrderId !== undefined))) {
          return 'costDetail.claimedSessions item has invalid attribution';
        }
      }
    }
  }
  return null;
}

export function normalizeCostDetail(raw: Record<string, unknown>): ReleaseNoteCostDetail {
  const models: ReleaseNoteModelCost[] | undefined = Array.isArray(raw.models) && raw.models.length > 0
    ? raw.models.map(item => {
        const m = item as { name: string; cny: number };
        return { name: m.name.trim(), cny: round2(m.cny) };
      })
    : undefined;
  const agents: AgentSource[] | undefined = Array.isArray(raw.agents) && raw.agents.length > 0
    ? ([...new Set(raw.agents as AgentSource[])].sort() as AgentSource[])
    : undefined;
  const claimedSessions: ClaimedSessionInterval[] | undefined =
    Array.isArray(raw.claimedSessions)
      ? raw.claimedSessions
          .map(item => {
            const iv = item as ClaimedSessionInterval;
            const owner = iv.attribution;
            return {
              sessionId: iv.sessionId.trim(),
              sinceIso: normalizeIsoUtc(iv.sinceIso),
              untilIso: normalizeIsoUtc(iv.untilIso),
              ...(owner ? { attribution: {
                kind: owner.kind, cny: round2(owner.cny), turns: owner.turns,
                ...(owner.workOrderId ? { workOrderId: owner.workOrderId.trim() } : {}),
              } } : {}),
            };
          })
          .sort(
            (a, b) =>
              a.sessionId.localeCompare(b.sessionId)
              || Date.parse(a.sinceIso) - Date.parse(b.sinceIso)
              || Date.parse(a.untilIso) - Date.parse(b.untilIso),
          )
      : undefined;
  return {
    ...(isNonNegativeNumber(raw.usd) ? { usd: round2(raw.usd) } : {}),
    ...(isNonNegativeNumber(raw.rate) ? { rate: round4(raw.rate) } : {}),
    ...(isNonNegativeNumber(raw.turns) ? { turns: Math.round(raw.turns) } : {}),
    ...(isNonNegativeNumber(raw.inputTokens) ? { inputTokens: Math.round(raw.inputTokens) } : {}),
    ...(isNonNegativeNumber(raw.cacheReadTokens) ? { cacheReadTokens: Math.round(raw.cacheReadTokens) } : {}),
    ...(isNonNegativeNumber(raw.cacheWriteTokens) ? { cacheWriteTokens: Math.round(raw.cacheWriteTokens) } : {}),
    ...(isNonNegativeNumber(raw.outputTokens) ? { outputTokens: Math.round(raw.outputTokens) } : {}),
    ...(models ? { models } : {}),
    ...(agents ? { agents } : {}),
    ...(isValidIsoTimestamp(raw.sinceIso) ? { sinceIso: normalizeIsoUtc(raw.sinceIso) } : {}),
    ...(isValidIsoTimestamp(raw.untilIso) ? { untilIso: normalizeIsoUtc(raw.untilIso) } : {}),
    ...(claimedSessions !== undefined ? { claimedSessions } : {}),
    ...(isNonEmptyText(raw.note) ? { note: raw.note.trim() } : {}),
  };
}

export function validateReleaseNoteObject(
  raw: unknown,
  expectedDate: string,
  allowedNavKeys?: ReadonlySet<string>,
): string | null {
  if (!isRecord(raw)) return 'must be a JSON object';
  const unknown = Object.keys(raw).filter(k => !ALLOWED_KEYS.has(k));
  if (unknown.length > 0) return `unknown field(s): ${unknown.join(', ')}`;
  if (raw.date !== expectedDate || !isValidCalendarDate(expectedDate)) {
    return `date must be a valid calendar date matching ${expectedDate}`;
  }
  if (raw.time !== undefined && !(typeof raw.time === 'string' && RELEASE_NOTE_TIME_RE.test(raw.time))) {
    return 'time must be HH:MM';
  }
  if (!isNonEmptyText(raw.title)) return 'title must be non-empty text';
  if (!Array.isArray(raw.items) || raw.items.length === 0 || !raw.items.every(isNonEmptyText)) {
    return 'items must be a non-empty string array';
  }
  if (raw.tier !== undefined && !(typeof raw.tier === 'string' && VALID_TIERS.has(raw.tier))) {
    return 'tier must be L0, L1, or L2';
  }
  if (raw.why !== undefined && (!isNonEmptyText(raw.why) || raw.why.trim().length > 320)) {
    return 'why must be 1–320 characters';
  }
  if (raw.usage !== undefined) {
    if (!Array.isArray(raw.usage) || raw.usage.length === 0 || raw.usage.length > 8 || !raw.usage.every(u => isNonEmptyText(u) && u.trim().length <= 240)) {
      return 'usage must be 1–8 non-empty strings (<=240 chars each)';
    }
  }
  if (raw.unchanged !== undefined && (!isNonEmptyText(raw.unchanged) || raw.unchanged.trim().length > 240)) {
    return 'unchanged must be 1–240 characters';
  }
  if (raw.screenshot !== undefined && (typeof raw.screenshot !== 'string' || !/^\/updates\/[a-f0-9]{24}\.png$/.test(raw.screenshot))) return 'invalid release screenshot path';
  if (raw.screenshotOmittedReason !== undefined && (!isNonEmptyText(raw.screenshotOmittedReason) || raw.screenshotOmittedReason.trim().length > 200)) {
    return 'screenshotOmittedReason must be 1–200 characters';
  }
  if (raw.nav !== undefined) {
    if (!isNonEmptyText(raw.nav)) return 'nav must be non-empty text';
    if (allowedNavKeys && !allowedNavKeys.has(raw.nav.trim())) {
      return `nav must be one of ${[...allowedNavKeys].join(', ')}`;
    }
  }
  if (raw.costCny !== undefined && !isNonNegativeNumber(raw.costCny)) {
    return 'costCny must be a non-negative finite number';
  }
  if (raw.costEstimated !== undefined && typeof raw.costEstimated !== 'boolean') {
    return 'costEstimated must be a boolean';
  }
  if (raw.costDetail !== undefined) {
    const err = validateCostDetail(raw.costDetail);
    if (err) return err;
    const detail = raw.costDetail as ReleaseNoteCostDetail;
    const claims = detail.claimedSessions ?? [];
    if (claims.some(c => c.attribution)) {
      if (claims.some(c => !c.attribution || (raw.workOrderId && c.attribution.workOrderId !== raw.workOrderId))
        || round2(claims.reduce((sum, c) => sum + c.attribution!.cny, 0)) !== raw.costCny
        || claims.reduce((sum, c) => sum + c.attribution!.turns, 0) !== detail.turns) {
        return 'Claim attribution must match the release work order, cost and turns';
      }
    }
  }
  if (raw.commit !== undefined && !(typeof raw.commit === 'string' && RELEASE_NOTE_COMMIT_RE.test(raw.commit.trim()))) {
    return 'commit must be a 7-40 char hex git SHA';
  }
  if (raw.workOrderId !== undefined && (!isNonEmptyText(raw.workOrderId) || raw.workOrderId.trim().length > 120)) {
    return 'workOrderId must be 1-120 characters';
  }
  if (raw.watermarkIso !== undefined && !isValidIsoTimestamp(raw.watermarkIso)) {
    return 'watermarkIso must be a valid ISO timestamp';
  }
  return null;
}

export function normalizeReleaseNoteEntry(id: string, fields: Record<string, unknown>): ReleaseNoteEntry {
  const costVal = isNonNegativeNumber(fields.costCny) ? round2(fields.costCny) : undefined;
  return {
    id,
    date: fields.date as string,
    ...(typeof fields.time === 'string' ? { time: fields.time } : {}),
    title: (fields.title as string).trim(),
    items: (fields.items as string[]).map(item => item.trim()),
    ...(typeof fields.tier === 'string' && VALID_TIERS.has(fields.tier) ? { tier: fields.tier as 'L0' | 'L1' | 'L2' } : {}),
    ...(isNonEmptyText(fields.why) ? { why: fields.why.trim() } : {}),
    ...(Array.isArray(fields.usage) && fields.usage.length > 0 ? { usage: (fields.usage as string[]).map(u => u.trim()).filter(Boolean) } : {}),
    ...(isNonEmptyText(fields.unchanged) ? { unchanged: fields.unchanged.trim() } : {}),
    ...(isNonEmptyText(fields.screenshot) ? { screenshot: fields.screenshot } : {}),
    ...(isNonEmptyText(fields.screenshotOmittedReason) ? { screenshotOmittedReason: fields.screenshotOmittedReason.trim() } : {}),
    ...(isNonEmptyText(fields.nav) ? { nav: fields.nav.trim() } : {}),
    ...(costVal !== undefined ? { costCny: costVal } : {}),
    ...(fields.costEstimated === true ? { costEstimated: true } : {}),
    ...(isRecord(fields.costDetail) ? { costDetail: normalizeCostDetail(fields.costDetail) } : {}),
    ...(typeof fields.commit === 'string' ? { commit: fields.commit.trim() } : {}),
    ...(isNonEmptyText(fields.workOrderId) ? { workOrderId: fields.workOrderId.trim() } : {}),
    ...(isValidIsoTimestamp(fields.watermarkIso) ? { watermarkIso: normalizeIsoUtc(fields.watermarkIso) } : {}),
  };
}
