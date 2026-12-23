import type { ErrorBeacon, SlowMetric } from './error-beacon.ts';

export const LONGTASK_MIN_MS = 400;
export const SLOW_CAPTURE_MIN_MS = 1000;
/** Hard per-page-load cap so a janky host cannot flood /v1/errors (beacon also throttles per bucket). */
const MAX_REPORTS_PER_PAGE = 6;

export interface PerfObserverHandle {
  reportSlowCapture(durationMs: number, timedOut: boolean): boolean;
  /** Suspends host `longtask` reporting around widget-owned heavy work (screenshot capture, image compression). */
  runMuted<T>(fn: () => Promise<T>): Promise<T>;
  disconnect(): void;
}

interface ObserverLike {
  observe(init: { type: string; buffered?: boolean }): void;
  disconnect(): void;
}

type ObserverCtor = new (cb: (list: { getEntries(): readonly { readonly duration: number }[] }) => void) => ObserverLike;

export interface PerfObserverOptions {
  readonly beacon: Pick<ErrorBeacon, 'reportSlowInteraction'>;
  readonly enabled?: boolean;
  /** Test seam; defaults to the global PerformanceObserver when it supports `longtask`. */
  readonly observerCtor?: ObserverCtor;
}

export function bucketDuration(ms: number): string {
  if (ms < 800) return '400-800ms';
  if (ms < 1500) return '800-1500ms';
  return '>1500ms';
}

function countDom(): { nodes: number; closedPopovers: number } {
  try {
    const q = (sel: string): number => document.querySelectorAll(sel).length;
    let closedPopovers = 0;
    try { closedPopovers = q('[popover]:not(:popover-open)'); } catch { closedPopovers = q('[popover]'); }
    return { nodes: document.getElementsByTagName('*').length, closedPopovers };
  } catch {
    return { nodes: 0, closedPopovers: 0 };
  }
}

export function createPerfObserver(opts: PerfObserverOptions): PerfObserverHandle {
  let reports = 0;
  let observer: ObserverLike | null = null;
  let destroyed = false;
  let muteDepth = 0;
  let unmuteTimer: ReturnType<typeof setTimeout> | null = null;

  const emit = (metric: SlowMetric, label: string, ms: number, bucket: string, extra = ''): boolean => {
    if (opts.enabled === false || destroyed || reports >= MAX_REPORTS_PER_PAGE) return false;
    if (metric === 'longtask' && (muteDepth > 0 || unmuteTimer !== null)) return false;
    const { nodes, closedPopovers } = countDom();
    const message = `${label} ${bucket}${extra}: ${Math.round(ms)}ms, nodes=${nodes}, closedPopovers=${closedPopovers}`;
    const sent = opts.beacon.reportSlowInteraction(metric, message, `${bucket}${extra}`);
    reports += sent ? 1 : 0;
    return sent;
  };

  const native = typeof PerformanceObserver === 'function'
    && ((PerformanceObserver as unknown as { supportedEntryTypes?: readonly string[] }).supportedEntryTypes ?? [])
      .includes('longtask') ? (PerformanceObserver as unknown as ObserverCtor) : undefined;
  const Ctor = opts.observerCtor ?? native;

  const startObserving = (): void => {
    if (opts.enabled === false || destroyed || !Ctor || observer) return;
    try {
      observer = new Ctor((list) => {
        if (muteDepth > 0 || unmuteTimer !== null || destroyed) return;
        for (const entry of list.getEntries()) {
          if (entry.duration >= LONGTASK_MIN_MS) {
            emit('longtask', 'longtask', entry.duration, bucketDuration(entry.duration));
          }
        }
      });
      observer.observe({ type: 'longtask', buffered: false });
    } catch { observer = null; }
  };

  startObserving();

  return {
    reportSlowCapture(durationMs, timedOut): boolean {
      if (!timedOut && durationMs < SLOW_CAPTURE_MIN_MS) return false;
      const bucket = bucketDuration(durationMs);
      return emit('slow_capture', 'slow capture', durationMs, bucket, timedOut ? ' timeout' : '');
    },
    async runMuted<T>(fn: () => Promise<T>): Promise<T> {
      if (destroyed || opts.enabled === false) return await fn();
      if (unmuteTimer !== null) {
        clearTimeout(unmuteTimer);
        unmuteTimer = null;
      }
      muteDepth += 1;
      try { observer?.disconnect(); } catch { /* ignore */ }
      observer = null;
      try {
        return await fn();
      } finally {
        muteDepth = Math.max(0, muteDepth - 1);
        if (muteDepth === 0 && !destroyed) {
          // PerformanceObserver delivers queued `longtask` entries asynchronously after the
          // synchronous work finishes; wait one macrotask tick before re-subscribing so
          // widget-owned capture/compression tasks never misattribute to the host route.
          unmuteTimer = setTimeout(() => {
            unmuteTimer = null;
            startObserving();
          }, 0);
        }
      }
    },
    disconnect(): void {
      destroyed = true;
      if (unmuteTimer !== null) {
        clearTimeout(unmuteTimer);
        unmuteTimer = null;
      }
      try { observer?.disconnect(); } catch { /* observer already gone */ }
      observer = null;
      reports = MAX_REPORTS_PER_PAGE;
    },
  };
}
