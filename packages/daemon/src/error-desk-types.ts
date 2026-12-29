import type { ErrorSource } from '@shipbox/core';

export const ERROR_INCIDENT_LANES = ['fix', 'upstream', 'noise', 'linked'] as const;
export type ErrorIncidentLane = (typeof ERROR_INCIDENT_LANES)[number];

export const ERROR_MUTE_MODES = ['7d', 'release', 'forever'] as const;
export type ErrorMuteMode = (typeof ERROR_MUTE_MODES)[number];

export interface StoredDeskIncident {
  readonly id: string;
  readonly lane: ErrorIncidentLane;
  readonly title: string;
  readonly cause: string;
  readonly recommendation: string;
  readonly priority: number;
  readonly familyIds: readonly string[];
  readonly linkedWorkOrderId: string | null;
  readonly priorWorkOrderId?: string | null;
}

export interface ErrorIncidentMember {
  readonly id: string;
  readonly fingerprint: string;
  readonly source: ErrorSource;
  readonly title: string;
  readonly routes: readonly string[];
  readonly count: number;
  readonly count15m: number;
  readonly uniqueSessions15m: number;
  readonly lastRelease: string;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
}

export interface ErrorIncident {
  readonly id: string;
  readonly appId: string;
  readonly lane: ErrorIncidentLane;
  readonly title: string;
  readonly cause: string;
  readonly recommendation: string;
  readonly priority: number;
  readonly ongoing: boolean;
  readonly aiOrganized: boolean;
  readonly count: number;
  readonly count15m: number;
  readonly uniqueSessions15m: number;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly lastRelease: string;
  readonly routes: readonly string[];
  readonly primaryFingerprint: string;
  readonly familyIds: readonly string[];
  readonly linkedWorkOrderId: string | null;
  readonly linkedWorkOrderTitle: string | null;
  readonly priorWorkOrderId?: string | null;
  readonly priorWorkOrderTitle?: string | null;
  readonly members: readonly ErrorIncidentMember[];
}

export interface MutedErrorItem {
  readonly familyId: string;
  readonly appId: string;
  readonly fingerprint: string;
  readonly title: string;
  readonly mode: ErrorMuteMode;
  readonly mutedRelease: string | null;
  readonly expiresAt: string | null;
  readonly mutedAt: string;
}

export interface ErrorDeskStatus {
  readonly enabled: boolean;
  readonly organizing: boolean;
  readonly lastOrganizedAt: string | null;
  readonly model: string | null;
}
