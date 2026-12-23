export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

export interface RateLimiterOptions {
  readonly maxRequests?: number;
  readonly windowMs?: number;
  readonly maxKeys?: number;
  readonly now?: () => number;
}

const DEFAULT_MAX_REQUESTS = 20;
const DEFAULT_WINDOW_MS = 5 * 60_000;
const DEFAULT_MAX_KEYS = 4096;

export class SlidingWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, number[]>();
  private lastSweepAt: number;

  constructor(options: RateLimiterOptions = {}) {
    this.maxRequests = Math.max(1, Math.trunc(options.maxRequests ?? DEFAULT_MAX_REQUESTS));
    this.windowMs = Math.max(100, Math.trunc(options.windowMs ?? DEFAULT_WINDOW_MS));
    this.maxKeys = Math.max(16, Math.trunc(options.maxKeys ?? DEFAULT_MAX_KEYS));
    this.now = options.now ?? (() => Date.now());
    this.lastSweepAt = this.now();
  }

  consume(key: string, maxOverride?: number): RateLimitDecision {
    const currentMs = this.now();
    const cutoff = currentMs - this.windowMs;
    const limit = maxOverride !== undefined ? Math.max(1, Math.trunc(maxOverride)) : this.maxRequests;

    if (currentMs - this.lastSweepAt >= this.windowMs || this.buckets.size >= this.maxKeys) {
      this.prune(cutoff);
      this.lastSweepAt = currentMs;
    }

    const existing = this.buckets.get(key);
    const recent = existing ? existing.filter((ts) => ts > cutoff) : [];

    if (recent.length >= limit) {
      this.buckets.delete(key);
      this.buckets.set(key, recent);
      const oldest = recent[0]!;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - currentMs) / 1000));
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }

    recent.push(currentMs);
    this.buckets.delete(key);
    this.buckets.set(key, recent);
    return {
      allowed: true,
      remaining: limit - recent.length,
      retryAfterSeconds: 0,
    };
  }

  get size(): number {
    return this.buckets.size;
  }

  private prune(cutoff: number): void {
    for (const [key, timestamps] of this.buckets) {
      const recent = timestamps.filter((ts) => ts > cutoff);
      if (recent.length === 0) {
        this.buckets.delete(key);
      } else if (recent.length !== timestamps.length) {
        this.buckets.set(key, recent);
      }
    }

    while (this.buckets.size >= this.maxKeys) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }
}
