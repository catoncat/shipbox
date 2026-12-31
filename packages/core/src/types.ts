import type { CorrelatedErrorSummary } from './error-types';

export * from './error-types';

export type FeedbackStatus = 'open' | 'needs_info' | 'in_progress' | 'resolved' | 'wontfix';

export const FEEDBACK_STATUSES: readonly FeedbackStatus[] = [
  'open',
  'needs_info',
  'in_progress',
  'resolved',
  'wontfix',
] as const;

export const ALLOWED_FEEDBACK_TRANSITIONS: Readonly<Record<FeedbackStatus, readonly FeedbackStatus[]>> = {
  open: ['needs_info', 'in_progress', 'resolved', 'wontfix'],
  needs_info: ['open', 'in_progress', 'resolved', 'wontfix'],
  in_progress: ['open', 'needs_info', 'resolved', 'wontfix'],
  resolved: ['open'],
  wontfix: ['open'],
};

export type FeedbackKind = 'feedback' | 'requirement';

export const FEEDBACK_KINDS: readonly FeedbackKind[] = ['feedback', 'requirement'] as const;

export type RequirementPriority = 'high' | 'medium' | 'low';

export const REQUIREMENT_PRIORITIES: readonly RequirementPriority[] = ['high', 'medium', 'low'] as const;

export function isClosedFeedbackStatus(status: unknown): status is 'resolved' | 'wontfix' {
  return status === 'resolved' || status === 'wontfix';
}

export function canTransitionFeedback(from: FeedbackStatus, to: FeedbackStatus): boolean {
  return from === to || ALLOWED_FEEDBACK_TRANSITIONS[from].includes(to);
}

export interface FeedbackViewport {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
}

export type FeedbackAnnotation =
  | { readonly kind: 'box'; readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  | { readonly kind: 'pin'; readonly x: number; readonly y: number };

export interface ElementAnchor {
  readonly tag: string;
  readonly text: string;
  readonly ariaLabel?: string;
  readonly selector: string;
  readonly heading?: string;
}

export interface FeedbackContext {
  readonly user?: string;
  readonly role?: string;
  readonly group?: string;
  /** @deprecated Use group. */
  readonly shop?: string;
  readonly extra?: Readonly<Record<string, string>>;
}

export interface ConsoleErrorEntry {
  readonly ts: string;
  readonly level: 'error' | 'warn';
  readonly message: string;
}

export interface FailedRequestEntry {
  readonly ts: string;
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly durationMs?: number;
  readonly requestId?: string;
}

export interface FeedbackDiagnostics {
  readonly consoleErrors: readonly ConsoleErrorEntry[];
  readonly failedRequests: readonly FailedRequestEntry[];
  readonly correlatedErrors?: readonly CorrelatedErrorSummary[];
  readonly captureWarning?: string;
}

export type AssetKind = 'screenshot' | 'attachment';

export type AllowedAssetExt =
  | 'webp'
  | 'png'
  | 'jpeg'
  | 'pdf'
  | 'xlsx'
  | 'xls'
  | 'csv'
  | 'txt'
  | 'log'
  | 'md'
  | 'docx'
  | 'pptx';

export type EvidenceKind = 'frame' | 'file' | 'text';
export type MessageRole = 'reporter' | 'agent' | 'system';

export interface AssetSummary {
  readonly id: string;
  readonly kind: AssetKind;
  readonly ext: AllowedAssetExt;
  readonly mime: string;
  readonly originalName: string;
  readonly sizeBytes: number;
  readonly createdAt: string;
}

export interface FeedbackEvidenceInput {
  readonly kind: EvidenceKind;
  readonly route?: string;
  readonly pageTitle?: string;
  readonly anchorLabel?: string;
  readonly note?: string;
  readonly viewport?: FeedbackViewport;
  readonly annotation?: FeedbackAnnotation;
  readonly anchors?: readonly ElementAnchor[];
  readonly diagnostics?: FeedbackDiagnostics;
  readonly assetId?: string;
}

export interface FeedbackEvidenceRecord {
  readonly id: string;
  readonly kind: EvidenceKind;
  readonly route: string;
  readonly pageTitle: string;
  readonly anchorLabel: string;
  readonly note: string;
  readonly viewport: FeedbackViewport | null;
  readonly annotation: FeedbackAnnotation | null;
  readonly anchors: readonly ElementAnchor[];
  readonly diagnostics: FeedbackDiagnostics | null;
  readonly asset: AssetSummary | null;
  readonly createdAt: string;
}

export type ReplyAction = 'confirm_resolution' | 'request_public';

export interface FeedbackMessageRecord {
  readonly replyAction?: ReplyAction;
  readonly id: string;
  readonly role: MessageRole;
  readonly author: string;
  readonly body: string;
  readonly quickReplies: readonly string[];
  readonly evidences: readonly FeedbackEvidenceRecord[];
  readonly createdAt: string;
}

export interface FeedbackSubmissionInput {
  readonly appId: string;
  readonly title?: string;
  readonly message: string;
  readonly route: string;
  readonly pageTitle?: string;
  readonly viewport: FeedbackViewport;
  readonly annotation?: FeedbackAnnotation;
  readonly anchors?: readonly ElementAnchor[];
  readonly context?: FeedbackContext;
  readonly diagnostics?: FeedbackDiagnostics;
  readonly screenshotDataUrl?: string;
  readonly items?: readonly FeedbackEvidenceInput[];
  readonly clientMessageId?: string;
  readonly kind?: FeedbackKind;
  /** Reporter asked that only they and admins see this submission (hides it from group viewers). */
  readonly adminsOnly?: boolean;
}

/** Who besides the reporter can see a submission: their group's viewers, or admins only. */
export type ThreadAudience = 'group' | 'admins';

export interface FeedbackSummaryItem {
  readonly source?: string;
  /** First explicit acceptance of an assistant's observation. */
  readonly confirmedAt?: string;
  readonly delivery?: import('./delivery').AppDelivery;
  readonly id: string;
  readonly appId: string;
  readonly status: FeedbackStatus;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly route: string;
  readonly pageTitle: string;
  readonly messagePreview: string;
  readonly author: string;
  readonly hasScreenshot: boolean;
  readonly annotationKind: 'box' | 'pin' | 'none';
  readonly messageCount?: number;
  readonly evidenceCount?: number;
  readonly unreadByReporter?: boolean;
  readonly progressNote?: string | null;
  readonly primaryAssetId?: string | null;
  readonly kind?: FeedbackKind;
  readonly topic?: string | null;
  readonly priority?: RequirementPriority | null;
  readonly aiSummary?: string | null;
  readonly relatedIds?: readonly string[];
  readonly digestUpdatedAt?: string | null;
  readonly contributors?: readonly string[];
  readonly resolutionNotePreview?: string | null;
  readonly resolvedCommit?: string | null;
}

export interface FeedbackDetailRecord extends FeedbackSummaryItem {
  readonly message: string;
  readonly viewport: FeedbackViewport;
  readonly annotation: FeedbackAnnotation | null;
  readonly anchors: readonly ElementAnchor[];
  readonly context: FeedbackContext | null;
  readonly diagnostics: FeedbackDiagnostics;
  readonly screenshotExt: 'webp' | 'png' | 'jpeg' | null;
  readonly resolutionNote: string | null;
  readonly resolvedCommit: string | null;
  readonly releaseNoteId: string | null;
  readonly messages?: readonly FeedbackMessageRecord[];
}

export interface ReporterThreadSummary {
  /** Set only by the inbox for private inquiries to this reporter. */
  readonly isInquiry?: true;
  readonly source?: string;
  readonly delivery?: import('./delivery').AppDelivery;
  readonly id: string;
  readonly status: FeedbackStatus;
  readonly title: string;
  readonly route: string;
  readonly pageTitle: string;
  readonly excerpt: string;
  readonly progressNote: string | null;
  readonly releaseNoteId?: string | null;
  readonly unread: boolean;
  readonly messageCount: number;
  readonly evidenceCount: number;
  readonly thumbAssetId: string | null;
  readonly thumbAnnotation: FeedbackAnnotation | null;
  readonly author?: string;
  readonly group?: string;
  /** @deprecated Use group. */
  readonly shop?: string;
  readonly isMine?: boolean;
  readonly audience?: ThreadAudience;
  readonly kind?: FeedbackKind;
  readonly contributors?: readonly string[];
  readonly updatedAt: string;
  readonly createdAt: string;
}

export interface ReporterMessageView {
  readonly replyAction?: ReplyAction;
  readonly id: string;
  readonly role: MessageRole;
  readonly author: string;
  readonly body: string;
  readonly quickReplies: readonly string[];
  readonly evidences: readonly {
    readonly id: string;
    readonly kind: EvidenceKind;
    readonly route: string;
    readonly pageTitle: string;
    readonly anchorLabel: string;
    readonly note: string;
    readonly annotation: FeedbackAnnotation | null;
    readonly asset: AssetSummary | null;
  }[];
  readonly createdAt: string;
}

export interface ReporterThreadDetail {
  readonly source?: string;
  readonly delivery?: import('./delivery').AppDelivery;
  readonly id: string;
  readonly status: FeedbackStatus;
  readonly title: string;
  readonly route: string;
  readonly pageTitle: string;
  readonly progressNote: string | null;
  readonly resolutionNote?: string | null;
  readonly releaseNoteId: string | null;
  readonly author?: string;
  readonly group?: string;
  /** @deprecated Use group. */
  readonly shop?: string;
  readonly isMine?: boolean;
  readonly audience?: ThreadAudience;
  readonly kind?: FeedbackKind;
  readonly updatedAt: string;
  readonly createdAt: string;
  readonly messages: readonly ReporterMessageView[];
}

export interface DemandTopic {
  appId: string; topic: string; stage: 'watch' | 'candidate';
  people: number; shops: number; roles: number; threads: number; created: number; examples: string[];
}

export interface RequirementsDigestResponse {
  readonly demandTopics?: readonly DemandTopic[];
  readonly appTopics?: readonly { appId: string; topic: string; people: number; shops: number;
    offered: number; running: number; created: number; failed: number }[];
  readonly appId: string | null;
  readonly generatedAt: string;
  readonly requirements: readonly FeedbackSummaryItem[];
  readonly inFlight: readonly FeedbackSummaryItem[];
  readonly recentHistory: readonly FeedbackSummaryItem[];
}

export type AgentSource = 'agy' | 'claude' | 'codex' | 'amp' | 'pi';

export interface UsageTurn {
  readonly agent: AgentSource;
  readonly sessionId: string;
  readonly parentSessionId?: string;
  readonly workspacePaths: readonly string[];
  readonly title: string;
  readonly timestampIso: string;
  readonly localDay: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
}

export interface ModelPriceSchedule {
  readonly effectiveFrom: string;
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

export interface ModelPriceRule {
  readonly match: string;
  readonly label: string;
  readonly inputUsdPer1m?: number;
  readonly cacheReadUsdPer1m?: number;
  readonly cacheWriteUsdPer1m?: number;
  readonly outputUsdPer1m?: number;
  readonly longContextThreshold?: number;
  readonly longContextInputUsdPer1m?: number;
  readonly longContextCacheReadUsdPer1m?: number;
  readonly longContextCacheWriteUsdPer1m?: number;
  readonly longContextOutputUsdPer1m?: number;
  readonly schedules?: readonly ModelPriceSchedule[];
}

export interface ReleaseNoteModelCost {
  readonly name: string;
  readonly cny: number;
}

export interface CostOwner {
  readonly kind: 'automatic' | 'takeover' | 'independent' | 'unassigned';
  readonly workOrderId?: string;
}

export interface ClaimedSessionInterval {
  readonly sessionId: string;
  readonly sinceIso: string;
  readonly untilIso: string;
  readonly attribution?: CostOwner & { readonly cny: number; readonly turns: number };
}

export interface ReleaseNoteCostDetail {
  readonly usd?: number;
  readonly rate?: number;
  readonly turns?: number;
  readonly inputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly outputTokens?: number;
  readonly models?: readonly ReleaseNoteModelCost[];
  readonly agents?: readonly AgentSource[];
  readonly sinceIso?: string;
  readonly untilIso?: string;
  readonly claimedSessions?: readonly ClaimedSessionInterval[];
  readonly note?: string;
}

export type ReleaseNoteTier = 'L0' | 'L1' | 'L2';

export interface ReleaseNoteEntry {
  readonly id: string;
  readonly date: string;
  readonly time?: string;
  readonly title: string;
  readonly items: readonly string[];
  readonly tier?: ReleaseNoteTier;
  readonly why?: string;
  readonly usage?: readonly string[];
  readonly unchanged?: string;
  readonly screenshot?: string;
  readonly screenshotOmittedReason?: string;
  readonly nav?: string;
  readonly costCny?: number;
  readonly costEstimated?: boolean;
  readonly costDetail?: ReleaseNoteCostDetail;
  readonly commit?: string;
  readonly workOrderId?: string;
  readonly watermarkIso?: string;
}

export interface RepoProofConfig {
  readonly command?: string;
  readonly uiPaths?: readonly string[];
  readonly l2Paths?: readonly string[];
  readonly defaultRole?: string;
  readonly defaultRoute?: string;
  readonly l1Viewports?: readonly string[];
  readonly l2Viewports?: readonly string[];
}

export interface RepoShipboxConfig {
  readonly appId: string;
  readonly inboxUrl?: string;
  readonly cost?: {
    readonly matchWorkspaces?: readonly string[];
    readonly matchTitles?: readonly string[];
    readonly excludeWorkspaces?: readonly string[];
    readonly includeSessions?: readonly string[];
    readonly historicalBaselineCny?: number;
    readonly historicalBaselineNote?: string;
  };
  readonly releaseNotes?: {
    readonly dir?: string;
    readonly watchPaths?: readonly string[];
    readonly detailPaths?: readonly string[];
    readonly l2Paths?: readonly string[];
    /** Paths requiring a public image. An explicit [] limits release write to text. */
    readonly screenshotPaths?: readonly string[];
    readonly exports?: {
      readonly public?: string;
      readonly costs?: string;
    };
  };
  readonly proof?: RepoProofConfig;
  readonly worktree?: {
    readonly linkIgnoredPaths?: readonly string[];
  };
}
