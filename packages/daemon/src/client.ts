// Public contract for local consoles. Import it from '@shipbox/daemon/client'.
// Keep this module and its imports free of Node APIs so a browser bundle can use it.
export { isAgentRunnerKind, isModelCompatibleWithRunner, isPiModel } from './runner-models';
export { readRequirementBrief } from './requirement-brief';
export { CONSOLE_APP_ID, OWNER_REPLY_AUTHOR } from './inbox-client';
export { CANCELLED_ERROR_TEXT, resolutionLabel } from './resolution';
export { cleanAgentText, isIdea, isOwnOrder, isStoppedByOwner, isUnjudged, openSplitPlan, orderStanding, stripMarkdown, type OrderStanding } from './order-standing';
export { extractConciseResolution } from './work-order-overview';
export { issueLabels } from './issue-labels';
export { ERASED_TITLE } from './store-erase';
export type { TelegramStatus } from './telegram';
export type { DataStatus, PersonData } from './http-data';
export type { OrderUndo } from './undo';
export type { ErrorFamily } from './error-families';
export type {
  ErrorDeskStatus, ErrorIncident, ErrorIncidentLane, ErrorIncidentMember, ErrorMuteMode, MutedErrorItem,
} from './error-desk-types';
export type { AvailableModelsSnapshot } from './model-discovery';
export type { CloudFeedbackDetailLite, CloudFeedbackSummaryLite } from './http-api';
export type { InboxItem } from './http-helpers';
export type { SetupAgent, SetupInbox, SetupProject, SetupState } from './setup';
export type { OperatorNote } from './operator-notes';
export type { SelfHealSessionState, SelfHealStatusSnapshot } from './self-heal-status';
export type { WorkOrderActivityTimeline } from './worker-timeline';
export type {
  AgentRunnerKind, AppPolicyOverride, DaemonLocalConfig, DaemonMode, InboxLeadBucket, InboxOverviewHighlight, InboxOverviewStats, IntakeStep,
  ModelPreset, ModelRole, RunnerModelProfilePatch,
  ResolutionKind, ResolvedDaemonPolicy, SplitProposal, SplitProposalItem, TriageRoute, WorkerLivePhase, WorkerLiveProgress, PendingWorkOrderDiscussion, WorkOrderDiscussion, WorkOrderMetrics, WorkOrderProofRecord,
  WorkOrderProofScreenshot, WorkOrderRound, WorkOrderRoundOutcome, WorkOrderRoundTrigger, WorkOrderStatus,
} from './types';

export type WorkOrderAction =
  | 'triage' | 'check' | 'run' | 'handback' | 'cancel' | 'takeover' | 'follow_up' | 'ship' | 'reply' | 'note' | 'discuss' | 'close' | 'drop'
  | 'to_requirement' | 'to_feedback' | 'develop' | 'digest' | 'research'
  /** Take a deployed change off the live site. The answer comes at once, the result shows in `undo` of the order. */
  | 'undo'
  /** Create the orders of the plan in `splitPlan`, or remove them again while none has started. */
  | 'split' | 'unsplit';

/** POST `body` plus the `input` fields as JSON to `path` when `blocked` is null. */
export interface WorkOrderActionInfo {
  readonly action: WorkOrderAction;
  readonly path: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly input?: readonly string[];
  readonly blocked: { readonly code: string; readonly message: string } | null;
}

export type WorkOrderIssueCode =
  | 'interrupted' | 'quota' | 'provider' | 'takeover_closed' | 'merge_conflict' | 'timeout' | 'deploy_failed' | 'deploy_busy'
  | 'daemon_restarted' | 'review_blocked' | 'review_incomplete' | 'network' | 'main_broken' | 'install_failed' | 'deploy_unknown' | 'reverted' | 'failed';

export interface WorkOrderIssue {
  readonly code: WorkOrderIssueCode;
  readonly message: string;
  readonly providerStatus?: number;
  readonly deliveryAction?: 'verify' | 'retry' | 'batch';
}

/** The steps of the pipeline in order. */
export type WorkOrderStage = 'intake' | 'verify' | 'triage' | 'work' | 'check' | 'merge' | 'deploy';

/** Why nothing automatic happens. `daily` ends by itself: it is the limit for all automatic work in 24 hours. */
export type WorkOrderRecoveryStop = 'attempts' | 'budget' | 'daily' | 'stale' | 'environment' | 'unverifiable' | 'edited' | 'reverted';

/** What the daemon will do next with a stopped order. Null when nothing automatic applies. */
export interface WorkOrderRecovery {
  readonly state: 'scheduled' | 'waiting_main' | 'checking' | 'stopped';
  /** `unchecked` and `confirmed` belong to orders that no worker has touched yet. */
  readonly cause: WorkOrderIssueCode | 'new_note' | 'split_plan' | 'unchecked' | 'confirmed';
  /** Null once recovery has stopped. */
  readonly action: 'resume' | 'rebuild' | 'ship' | 'split' | 'check' | 'start' | null;
  /** Automatic runs since a person last acted. */
  readonly attempt: number;
  /** The earliest time of the next step. A shared outage or a busy queue can delay it. */
  readonly nextAt: string | null;
  readonly reason?: WorkOrderRecoveryStop;
}

/** Stopped orders with the same cause. One request resumes all of them. */
export interface PipelineFault {
  /** Stays the same while orders with this cause are stopped. */
  readonly id: string;
  readonly cause: WorkOrderIssueCode;
  /** The latest error with this cause, unchanged. */
  readonly message: string;
  /** Null when the cause is not tied to one app, for example an empty quota. */
  readonly appId: string | null;
  /**
   * `trying`: one order runs to see whether the cause is gone. `resuming`: a person asked, and an order starts when a worker is free.
   * `waiting`: recovery continues by itself. `stopped`: nothing happens until a person acts.
   */
  readonly state: 'trying' | 'resuming' | 'waiting' | 'stopped';
  readonly nextAt: string | null;
  /** When the first of these orders stopped. */
  readonly since: string;
  readonly orders: readonly {
    readonly id: string; readonly appId: string; readonly title: string;
    /** Why a joint request leaves this order out. Null when it takes part. */
    readonly blocked: { readonly code: string; readonly message: string } | null;
  }[];
}

export interface PipelineFaultResumed {
  readonly resumed: readonly string[];
  readonly blocked: readonly { readonly id: string; readonly code: string; readonly message: string }[];
}

/** Whether the interactive session that took over this order is still attached. */
export type WorkOrderTakeover = 'open' | 'closed';

/** A takeover that a person runs in their own terminal. Show `command` until `started`. */
export interface TerminalTakeover {
  readonly command: string;
  readonly started: boolean;
}
