import type { ModelPriceRule, ModelPriceSchedule } from '../types';

export interface FallbackModelPrice {
  readonly label: string;
  readonly inputUsdPer1m: number;
  readonly cacheReadUsdPer1m: number;
  readonly cacheWriteUsdPer1m?: number;
  readonly outputUsdPer1m: number;
  readonly longContextThreshold?: number;
  readonly longContextInputUsdPer1m?: number;
  readonly longContextCacheReadUsdPer1m?: number;
  readonly longContextCacheWriteUsdPer1m?: number;
  readonly longContextOutputUsdPer1m?: number;
}

export interface PricingContext {
  readonly models: readonly ModelPriceRule[];
  readonly fallbackModel: FallbackModelPrice;
}

export interface ResolvedTokenPrice {
  readonly label: string;
  readonly inputUsdPer1m: number;
  readonly cacheReadUsdPer1m: number;
  readonly cacheWriteUsdPer1m: number;
  readonly outputUsdPer1m: number;
  readonly longContextThreshold?: number;
  readonly longContextInputUsdPer1m?: number;
  readonly longContextCacheReadUsdPer1m?: number;
  readonly longContextCacheWriteUsdPer1m?: number;
  readonly longContextOutputUsdPer1m?: number;
  readonly matched: boolean;
}

export interface TokenCounts {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens?: number;
  readonly outputTokens: number;
}

export const DEFAULT_USD_TO_CNY = 7.1;
export const DEFAULT_PRICING_UPDATED_AT = '2026-12-10';
export const DEFAULT_RATE_SOURCE = 'Official public API list pricing (override custom models & exchange rate in ~/.config/shipbox/config.json)';
export const DEFAULT_LONG_CONTEXT_THRESHOLD = 200_000;

export const DEFAULT_MODEL_RULES: readonly ModelPriceRule[] = [
  {
    match: 'gemini-3.1-pro',
    label: 'Gemini 3.1 Pro',
    inputUsdPer1m: 2.0,
    cacheReadUsdPer1m: 0.2,
    outputUsdPer1m: 12.0,
    longContextThreshold: DEFAULT_LONG_CONTEXT_THRESHOLD,
    longContextInputUsdPer1m: 4.0,
    longContextCacheReadUsdPer1m: 0.4,
    longContextOutputUsdPer1m: 18.0,
  },
  {
    match: 'gemini-3-pro',
    label: 'Gemini 3 Pro',
    inputUsdPer1m: 2.0,
    cacheReadUsdPer1m: 0.2,
    outputUsdPer1m: 12.0,
    longContextThreshold: DEFAULT_LONG_CONTEXT_THRESHOLD,
    longContextInputUsdPer1m: 4.0,
    longContextCacheReadUsdPer1m: 0.4,
    longContextOutputUsdPer1m: 18.0,
  },
  {
    match: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash-Lite',
    inputUsdPer1m: 0.25,
    cacheReadUsdPer1m: 0.03,
    outputUsdPer1m: 1.5,
  },
  {
    match: 'gemini-2.5-pro',
    label: 'Gemini 2.5 Pro',
    inputUsdPer1m: 1.25,
    cacheReadUsdPer1m: 0.125,
    outputUsdPer1m: 10.0,
    longContextThreshold: DEFAULT_LONG_CONTEXT_THRESHOLD,
    longContextInputUsdPer1m: 2.5,
    longContextCacheReadUsdPer1m: 0.25,
    longContextOutputUsdPer1m: 15.0,
  },
  {
    match: 'gemini-2.5-flash',
    label: 'Gemini 2.5 Flash',
    inputUsdPer1m: 0.3,
    cacheReadUsdPer1m: 0.03,
    outputUsdPer1m: 2.5,
  },
  {
    match: 'claude-opus-5-6',
    label: 'Claude Opus 5.6',
    inputUsdPer1m: 4.0,
    cacheReadUsdPer1m: 0.2,
    cacheWriteUsdPer1m: 5.0,
    outputUsdPer1m: 20.0,
  },
  {
    match: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    inputUsdPer1m: 4.0,
    cacheReadUsdPer1m: 0.2,
    cacheWriteUsdPer1m: 5.0,
    outputUsdPer1m: 20.0,
  },
  {
    match: 'claude-opus-4-6',
    label: 'Claude Opus 4.6',
    inputUsdPer1m: 5.0,
    cacheReadUsdPer1m: 0.5,
    cacheWriteUsdPer1m: 6.25,
    outputUsdPer1m: 25.0,
    longContextThreshold: DEFAULT_LONG_CONTEXT_THRESHOLD,
    longContextInputUsdPer1m: 10.0,
    longContextCacheReadUsdPer1m: 1.0,
    longContextCacheWriteUsdPer1m: 12.5,
    longContextOutputUsdPer1m: 37.5,
  },
  {
    match: 'claude-sonnet-4-6',
    label: 'Claude Sonnet 4.6',
    inputUsdPer1m: 3.0,
    cacheReadUsdPer1m: 0.3,
    cacheWriteUsdPer1m: 3.75,
    outputUsdPer1m: 15.0,
    longContextThreshold: DEFAULT_LONG_CONTEXT_THRESHOLD,
    longContextInputUsdPer1m: 6.0,
    longContextCacheReadUsdPer1m: 0.6,
    longContextCacheWriteUsdPer1m: 7.5,
    longContextOutputUsdPer1m: 22.5,
  },
  {
    match: 'claude-haiku-4-5',
    label: 'Claude Haiku 4.5',
    inputUsdPer1m: 1.0,
    cacheReadUsdPer1m: 0.1,
    cacheWriteUsdPer1m: 1.25,
    outputUsdPer1m: 5.0,
  },
  {
    match: 'gpt-5',
    label: 'GPT-5',
    inputUsdPer1m: 2.5,
    cacheReadUsdPer1m: 0.25,
    outputUsdPer1m: 10.0,
  },
];

export const DEFAULT_FALLBACK_MODEL: FallbackModelPrice = {
  label: 'Unknown Model (Fallback)',
  inputUsdPer1m: 3.0,
  cacheReadUsdPer1m: 0.3,
  outputUsdPer1m: 15.0,
  longContextThreshold: DEFAULT_LONG_CONTEXT_THRESHOLD,
  longContextInputUsdPer1m: 6.0,
  longContextCacheReadUsdPer1m: 0.6,
  longContextOutputUsdPer1m: 22.5,
};

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}/;

export function isoToLocalDay(iso: string): string {
  const trimmed = iso.trim();
  if (!trimmed) return '';
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    return DATE_PREFIX_RE.test(trimmed) ? trimmed.slice(0, 10) : '';
  }
  return new Date(ms + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function normalizeModelName(raw: string): string {
  let name = raw.trim().toLowerCase();
  if (!name) return '';
  const slashIdx = name.lastIndexOf('/');
  if (slashIdx >= 0) {
    name = name.slice(slashIdx + 1);
  }
  while (name.startsWith('auto-') || name.startsWith('auto_')) {
    name = name.slice(5);
  }
  return name.trim();
}

interface PickedPriceBand {
  readonly inputUsdPer1m: number;
  readonly cacheReadUsdPer1m: number;
  readonly cacheWriteUsdPer1m?: number;
  readonly outputUsdPer1m: number;
  readonly longContextThreshold?: number;
  readonly longContextInputUsdPer1m?: number;
  readonly longContextCacheReadUsdPer1m?: number;
  readonly longContextCacheWriteUsdPer1m?: number;
  readonly longContextOutputUsdPer1m?: number;
}

function pickSchedule(rule: ModelPriceRule, dayIso: string): PickedPriceBand {
  const schedules = rule.schedules;
  if (schedules && schedules.length > 0) {
    const ordered = [...schedules].sort((a: ModelPriceSchedule, b: ModelPriceSchedule) =>
      b.effectiveFrom.localeCompare(a.effectiveFrom),
    );
    for (const sched of ordered) {
      if (!dayIso || dayIso >= sched.effectiveFrom) {
        return sched;
      }
    }
    return ordered[ordered.length - 1]!;
  }
  return {
    inputUsdPer1m: rule.inputUsdPer1m ?? DEFAULT_FALLBACK_MODEL.inputUsdPer1m,
    cacheReadUsdPer1m: rule.cacheReadUsdPer1m ?? DEFAULT_FALLBACK_MODEL.cacheReadUsdPer1m,
    cacheWriteUsdPer1m: rule.cacheWriteUsdPer1m,
    outputUsdPer1m: rule.outputUsdPer1m ?? DEFAULT_FALLBACK_MODEL.outputUsdPer1m,
    longContextThreshold: rule.longContextThreshold,
    longContextInputUsdPer1m: rule.longContextInputUsdPer1m,
    longContextCacheReadUsdPer1m: rule.longContextCacheReadUsdPer1m,
    longContextCacheWriteUsdPer1m: rule.longContextCacheWriteUsdPer1m,
    longContextOutputUsdPer1m: rule.longContextOutputUsdPer1m,
  };
}

function toResolvedPrice(rule: ModelPriceRule, dayIso: string): ResolvedTokenPrice {
  const picked = pickSchedule(rule, dayIso);
  return {
    label: rule.label || rule.match,
    inputUsdPer1m: picked.inputUsdPer1m,
    cacheReadUsdPer1m: picked.cacheReadUsdPer1m,
    cacheWriteUsdPer1m: picked.cacheWriteUsdPer1m ?? picked.inputUsdPer1m,
    outputUsdPer1m: picked.outputUsdPer1m,
    ...(picked.longContextThreshold ? { longContextThreshold: picked.longContextThreshold } : {}),
    ...(picked.longContextInputUsdPer1m !== undefined ? { longContextInputUsdPer1m: picked.longContextInputUsdPer1m } : {}),
    ...(picked.longContextCacheReadUsdPer1m !== undefined
      ? { longContextCacheReadUsdPer1m: picked.longContextCacheReadUsdPer1m }
      : {}),
    ...(picked.longContextCacheWriteUsdPer1m !== undefined
      ? { longContextCacheWriteUsdPer1m: picked.longContextCacheWriteUsdPer1m }
      : {}),
    ...(picked.longContextOutputUsdPer1m !== undefined ? { longContextOutputUsdPer1m: picked.longContextOutputUsdPer1m } : {}),
    matched: true,
  };
}

export function resolvePrice(
  model: string,
  createdAtOrDay: string,
  pricing: PricingContext,
): ResolvedTokenPrice {
  const norm = normalizeModelName(model);
  const dayIso = DATE_PREFIX_RE.test(createdAtOrDay) ? createdAtOrDay.slice(0, 10) : '';
  const ordered = [...pricing.models].sort((a, b) => b.match.length - a.match.length);

  if (norm) {
    for (const rule of ordered) {
      const prefix = rule.match.trim().toLowerCase();
      if (prefix && (norm === prefix || norm.startsWith(prefix))) {
        return toResolvedPrice(rule, dayIso);
      }
    }
    for (const rule of ordered) {
      const token = rule.match.trim().toLowerCase();
      if (token && norm.includes(token)) {
        return toResolvedPrice(rule, dayIso);
      }
    }
  }

  const fb = pricing.fallbackModel ?? DEFAULT_FALLBACK_MODEL;
  return {
    label: fb.label || model || 'Unknown Model (Fallback)',
    inputUsdPer1m: fb.inputUsdPer1m,
    cacheReadUsdPer1m: fb.cacheReadUsdPer1m,
    cacheWriteUsdPer1m: fb.cacheWriteUsdPer1m ?? fb.inputUsdPer1m,
    outputUsdPer1m: fb.outputUsdPer1m,
    ...(fb.longContextThreshold ? { longContextThreshold: fb.longContextThreshold } : {}),
    ...(fb.longContextInputUsdPer1m !== undefined ? { longContextInputUsdPer1m: fb.longContextInputUsdPer1m } : {}),
    ...(fb.longContextCacheReadUsdPer1m !== undefined
      ? { longContextCacheReadUsdPer1m: fb.longContextCacheReadUsdPer1m }
      : {}),
    ...(fb.longContextCacheWriteUsdPer1m !== undefined
      ? { longContextCacheWriteUsdPer1m: fb.longContextCacheWriteUsdPer1m }
      : {}),
    ...(fb.longContextOutputUsdPer1m !== undefined ? { longContextOutputUsdPer1m: fb.longContextOutputUsdPer1m } : {}),
    matched: false,
  };
}

export function computeTurnUsd(turn: TokenCounts, price: ResolvedTokenPrice): number {
  const input = Math.max(0, turn.inputTokens);
  const cacheRead = Math.max(0, turn.cacheReadTokens);
  const cacheWrite = Math.max(0, turn.cacheWriteTokens ?? 0);
  const output = Math.max(0, turn.outputTokens);
  const promptTokens = input + cacheRead + cacheWrite;
  const isLong = Boolean(price.longContextThreshold && promptTokens > price.longContextThreshold);
  const inRate = isLong ? (price.longContextInputUsdPer1m ?? price.inputUsdPer1m) : price.inputUsdPer1m;
  const crRate = isLong ? (price.longContextCacheReadUsdPer1m ?? price.cacheReadUsdPer1m) : price.cacheReadUsdPer1m;
  const cwRate = isLong
    ? (price.longContextCacheWriteUsdPer1m ?? price.longContextInputUsdPer1m ?? price.cacheWriteUsdPer1m)
    : price.cacheWriteUsdPer1m;
  const outRate = isLong ? (price.longContextOutputUsdPer1m ?? price.outputUsdPer1m) : price.outputUsdPer1m;
  return (
    input * inRate
    + cacheRead * crRate
    + cacheWrite * cwRate
    + output * outRate
  ) / 1_000_000;
}
