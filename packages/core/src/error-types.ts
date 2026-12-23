export type ErrorSource = 'frontend' | 'backend' | 'gateway' | 'worker';

export const ERROR_SOURCES: readonly ErrorSource[] = [
  'frontend',
  'backend',
  'gateway',
  'worker',
] as const;

export type ErrorKind =
  | 'unhandled_error'
  | 'unhandled_rejection'
  | 'http_5xx'
  | 'network_fail'
  | 'render_crash'
  | 'slow_interaction';

export const ERROR_KINDS: readonly ErrorKind[] = [
  'unhandled_error',
  'unhandled_rejection',
  'http_5xx',
  'network_fail',
  'render_crash',
  'slow_interaction',
] as const;

export type ErrorGroupStatus = 'open' | 'ignored' | 'linked' | 'resolved';

export const ERROR_GROUP_STATUSES: readonly ErrorGroupStatus[] = [
  'open',
  'ignored',
  'linked',
  'resolved',
] as const;

export const ALLOWED_ERROR_GROUP_TRANSITIONS: Readonly<
  Record<ErrorGroupStatus, readonly ErrorGroupStatus[]>
> = {
  open: ['ignored', 'linked', 'resolved'],
  linked: ['open', 'ignored', 'resolved'],
  ignored: ['open'],
  resolved: ['open'],
};

export function canTransitionErrorGroup(from: ErrorGroupStatus, to: ErrorGroupStatus): boolean {
  return from === to || ALLOWED_ERROR_GROUP_TRANSITIONS[from].includes(to);
}

export interface ErrorEventIngest {
  readonly appId: string;
  readonly source: ErrorSource;
  readonly kind: ErrorKind;
  readonly release?: string;
  readonly requestId?: string;
  readonly route: string;
  readonly method?: string;
  readonly status?: number;
  readonly errorName: string;
  readonly message: string;
  readonly topFrame?: string;
  readonly stack?: string;
  readonly sessionHash?: string;
  readonly actorRole?: string;
  readonly ts?: string;
}

export interface ParsedErrorEvent {
  readonly appId: string;
  readonly source: ErrorSource;
  readonly kind: ErrorKind;
  readonly release: string;
  readonly requestId: string | null;
  readonly route: string;
  readonly method: string | null;
  readonly status: number | null;
  readonly errorName: string;
  readonly message: string;
  readonly messageTemplate: string;
  readonly topFrame: string | null;
  readonly stack: string | null;
  readonly sessionHash: string | null;
  readonly actorRole: string | null;
  readonly ts: string;
  readonly fingerprint: string;
}

export interface ErrorSampleRecord {
  readonly ts: string;
  readonly release: string;
  readonly requestId: string | null;
  readonly route: string;
  readonly method: string | null;
  readonly status: number | null;
  readonly message: string;
  readonly topFrame: string | null;
  readonly stack: string | null;
  readonly sessionHash: string | null;
  readonly actorRole: string | null;
}

export interface ErrorGroupSummary {
  readonly fingerprint: string;
  readonly appId: string;
  readonly source: ErrorSource;
  readonly kind: ErrorKind;
  readonly status: ErrorGroupStatus;
  readonly route: string;
  readonly errorName: string;
  readonly messageTemplate: string;
  readonly topFrame: string | null;
  readonly firstRelease: string;
  readonly lastRelease: string;
  readonly resolvedInRelease: string | null;
  readonly countTotal: number;
  readonly count15m: number;
  readonly uniqueSessions15m: number;
  readonly workOrderId: string | null;
  readonly linkedThreadIds: readonly string[];
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
}

export interface ErrorGroupDetail extends ErrorGroupSummary {
  readonly samples: readonly ErrorSampleRecord[];
}

export interface CorrelatedErrorSummary {
  readonly fingerprint: string;
  readonly source: ErrorSource;
  readonly kind: ErrorKind;
  readonly route: string;
  readonly errorName: string;
  readonly messageTemplate: string;
  readonly topFrame: string | null;
  readonly stack: string | null;
  readonly release: string;
  readonly requestId: string | null;
  readonly countTotal: number;
  readonly lastSeenAt: string;
}
