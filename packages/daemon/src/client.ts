// Public contract for local consoles. Import it from '@shipbox/daemon/client'.
// Keep this module and its imports free of Node APIs so a browser bundle can use it.
export { isAgentRunnerKind, isModelCompatibleWithRunner, isPiModel } from './runner-models';
export { resolutionLabel } from './resolution';
export type { CloudFeedbackSummaryLite } from './http-api';
export type { SelfHealSessionState, SelfHealStatusSnapshot } from './self-heal-status';
export type { WorkOrderActivityTimeline } from './worker-timeline';
export type {
  AgentRunnerKind, DaemonLocalConfig, DaemonMode, InboxLeadBucket, InboxOverviewHighlight, InboxOverviewStats, IntakeStep,
  ResolutionKind, ResolvedDaemonPolicy, TriageRoute, WorkerLivePhase, WorkerLiveProgress, WorkOrderMetrics, WorkOrderProofRecord,
  WorkOrderProofScreenshot, WorkOrderRound, WorkOrderRoundOutcome, WorkOrderRoundTrigger, WorkOrderStatus,
} from './types';

export type WorkOrderAction =
  | 'triage' | 'check' | 'run' | 'handback' | 'cancel' | 'takeover' | 'follow_up' | 'ship' | 'reply' | 'note' | 'close' | 'drop'
  | 'defer' | 'wake' | 'to_requirement' | 'to_feedback' | 'develop' | 'digest' | 'research';

/** POST `body` plus the `input` fields as JSON to `path` when `blocked` is null. */
export interface WorkOrderActionInfo {
  readonly action: WorkOrderAction;
  readonly path: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly input?: readonly string[];
  readonly blocked: { readonly code: string; readonly message: string } | null;
}

export type WorkOrderIssueCode =
  | 'interrupted' | 'quota' | 'provider' | 'takeover_closed' | 'merge_conflict' | 'timeout' | 'deploy_failed'
  | 'daemon_restarted' | 'review_blocked' | 'failed';

export interface WorkOrderIssue {
  readonly code: WorkOrderIssueCode;
  readonly message: string;
  readonly providerStatus?: number;
}

/** Whether the interactive session that took over this order is still attached. */
export type WorkOrderTakeover = 'open' | 'closed';
