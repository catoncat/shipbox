import type { FeedbackKind } from '@shipbox/core';

export type DaemonEventType = 'feedback.created' | 'feedback.replied' | 'feedback.updated';
export const DAEMON_EVENT_TYPES: readonly DaemonEventType[] = ['feedback.created', 'feedback.replied', 'feedback.updated'] as const;

export interface DaemonEvent {
  readonly id: number;
  readonly eventType: DaemonEventType;
  readonly appId: string;
  readonly threadId: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export type TriageRoute = 'ignore' | 'merge' | 'append_rex' | 'reply_user' | 'needs_human' | 'auto_acp' | 'escalate_rex';
export const TRIAGE_ROUTES: readonly TriageRoute[] = [
  'ignore', 'merge', 'append_rex', 'reply_user', 'needs_human', 'auto_acp', 'escalate_rex',
] as const;

export type WorkOrderStatus =
  | 'triaging' | 'needs_human' | 'needs_info' | 'collected' | 'queued' | 'in_progress'
  | 'ready_review' | 'verifying' | 'shipped' | 'dropped';
export const WORK_ORDER_STATUSES: readonly WorkOrderStatus[] = [
  'triaging', 'needs_human', 'needs_info', 'collected', 'queued', 'in_progress',
  'ready_review', 'verifying', 'shipped', 'dropped',
] as const;

export type WorkOrderTrack = 'A' | 'B' | 'C';
export type WorkerTier = 'economy' | 'standard';
export const WORK_ORDER_TRACKS: readonly WorkOrderTrack[] = ['A', 'B', 'C'] as const;

export type WorkerLivePhase = 'queued' | 'worktree' | 'resolving_account' | 'starting_acp' | 'running' | 'resolving_conflict' | 'shipping';

export interface WorkerLiveProgress {
  readonly workOrderId: string;
  readonly phase: WorkerLivePhase;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly elapsedSec: number;
  readonly accountSlot: number | null;
  readonly model: string | null;
  readonly lastActivity: string | null;
}

export type CloudOutboxAction = 'update_status' | 'reply';
export type CloudOutboxStatus = 'pending' | 'done' | 'dead';

export interface CloudOutboxRecord {
  readonly id: number;
  readonly workOrderId: string;
  readonly threadId: string;
  readonly action: CloudOutboxAction;
  readonly payload: Record<string, unknown>;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: string;
  readonly lastError: string | null;
  readonly status: CloudOutboxStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EnqueueCloudOutboxInput {
  readonly workOrderId: string;
  readonly threadId: string;
  readonly action: CloudOutboxAction;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly maxAttempts?: number;
  readonly nextAttemptAt?: string;
}

interface WorkOrderCore {
  readonly id: string;
  readonly appId: string;
  readonly title: string;
  readonly status: WorkOrderStatus;
  readonly track: WorkOrderTrack;
}

interface WorkOrderOptionalFields {
  readonly kind?: FeedbackKind;
  readonly worktreePath: string | null;
  readonly sessionRef: string | null;
  readonly manualControl?: boolean;
  readonly primaryThreadId: string | null;
  readonly triageRoute: TriageRoute | null;
  readonly triageReason: string | null;
  readonly triageModel: string | null;
  readonly triageCostCny: number | null;
  readonly triageSummary: string | null;
  readonly workerTier?: WorkerTier | null;
  readonly acpSessionId: string | null;
  readonly accountSlot: number | null;
  readonly workerModel: string | null;
  readonly workerCostCny?: number | null;
  readonly workerSummary: string | null;
  readonly workerError: string | null;
}

export interface WorkOrderRecord extends WorkOrderCore, WorkOrderOptionalFields {
  readonly threadIds: string[];
  readonly injectedSkills: string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertWorkOrderInput extends WorkOrderCore, Partial<WorkOrderOptionalFields> {
  /** Private to the worker index, deliberately absent from WorkOrderRecord. */
  readonly deliveryGit?: string | null;
  readonly threadIds?: readonly string[];
  readonly injectedSkills?: readonly string[];
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface OrchestratorRecord {
  readonly appId: string;
  readonly repoRoot: string;
  readonly rexWindowId: string | null;
  readonly rexBlockId: string | null;
  readonly lastDispatchedAt: string | null;
}

export interface ProcessedEventInput {
  readonly eventId: number;
  readonly eventType: DaemonEventType;
  readonly appId: string;
  readonly threadId: string;
  readonly outcome: string;
  readonly processedAt?: string;
}

export interface ProcessedEventRecord extends Omit<ProcessedEventInput, 'processedAt'> {
  readonly processedAt: string;
}

export type WorkOrderEventKind =
  | 'created'
  | 'triage_completed'
  | 'triage_failed'
  | 'run_started'
  | 'followup_started'
  | 'reopened'
  | 'needs_info'
  | 'ready_review'
  | 'ship_failed'
  | 'run_failed'
  | 'shipped'
  | 'dropped'
  | 'rex_attached'
  | 'status_changed';

export interface WorkOrderEventRecord {
  readonly id: number;
  readonly workOrderId: string;
  readonly kind: WorkOrderEventKind;
  readonly fromStatus: string | null;
  readonly toStatus: string | null;
  readonly model: string | null;
  readonly accountSlot: number | null;
  readonly costCny: number | null;
  readonly acpSessionId: string | null;
  readonly summary: string | null;
  readonly error: string | null;
  readonly createdAt: string;
}

export type InsertWorkOrderEventInput = Omit<WorkOrderEventRecord, 'id' | 'createdAt'> & {
  readonly createdAt?: string;
};

export type WorkOrderRoundTrigger = 'initial' | 'rework' | 'followup' | 'retry' | 'rex' | 'manual';
export type WorkOrderRoundOutcome =
  | 'running' | 'queued' | 'shipped' | 'needs_info' | 'ready_review' | 'failed' | 'cancelled' | 'dropped' | 'open';

export interface WorkOrderRound {
  readonly round: number;
  readonly trigger: WorkOrderRoundTrigger;
  readonly triggerLabel: string;
  readonly startedAt: string;
  readonly dispatchedAt: string | null;
  readonly endedAt: string | null;
  readonly durationSec: number | null;
  readonly triageSec: number | null;
  readonly waitBeforeSec: number | null;
  readonly outcome: WorkOrderRoundOutcome;
  readonly outcomeLabel: string;
  readonly userNote: string | null;
  readonly resultNote: string | null;
  readonly model: string | null;
  readonly accountSlot: number | null;
  readonly costCny: number | null;
  readonly acpSessionId: string | null;
  readonly error: string | null;
}

export interface WorkOrderMetrics {
  readonly reportedAt: string;
  readonly firstDispatchedAt: string | null;
  readonly firstShippedAt: string | null;
  readonly shippedAt: string | null;
  readonly closedAt: string | null;
  readonly totalLeadSec: number | null;
  readonly firstShipSec: number | null;
  readonly activeWorkSec: number | null;
  readonly userWaitSec: number | null;
  readonly roundCount: number;
  readonly reworkCount: number;
  readonly retryCount: number;
  readonly followupCount: number;
}

export interface InboxLeadBucket {
  readonly label: string;
  readonly count: number;
}

export interface InboxOverviewHighlight {
  readonly workOrderId: string;
  readonly appId: string;
  readonly title: string;
  readonly status: WorkOrderStatus;
  readonly totalLeadSec: number | null;
  readonly firstShipSec: number | null;
  readonly reportedAt: string;
  readonly roundCount: number;
  readonly reworkCount: number;
  readonly retryCount: number;
  readonly costCny: number;
}

export interface InboxOverviewStats {
  readonly totalCount: number;
  readonly shippedCount: number;
  readonly openCount: number;
  readonly droppedCount: number;
  readonly medianLeadSec: number | null;
  readonly firstShipMedianSec: number | null;
  readonly p90LeadSec: number | null;
  readonly avgLeadSec: number | null;
  readonly oneShotCount: number;
  readonly oneShotRate: number | null;
  readonly reworkOrders: number;
  readonly totalRounds: number;
  readonly totalCostCny: number;
  readonly avgCostCny: number | null;
  readonly leadBuckets: readonly InboxLeadBucket[];
  readonly highlights: readonly InboxOverviewHighlight[];
}

export interface DaemonLogger {
  info(msg: string, meta?: Readonly<Record<string, unknown>>): void;
  warn(msg: string, meta?: Readonly<Record<string, unknown>>): void;
  error(msg: string, meta?: Readonly<Record<string, unknown>>): void;
}

export interface DaemonStoreApi {
  readonly promptLedger?: import('./prompt-cost').PromptLedger;
  getCursor(appId?: string): number;
  setCursor(eventId: number, appId?: string): void;
  hasProcessedEvent(eventId: number): boolean;
  hasProcessedThreadEvent?(eventType: DaemonEventType, appId: string, threadId: string): boolean;
  markEventProcessed(input: ProcessedEventInput): void;
  listProcessedEvents(limit?: number): ProcessedEventRecord[];
  getWorkOrder(id: string): WorkOrderRecord | null;
  upsertWorkOrder(input: UpsertWorkOrderInput): WorkOrderRecord;
  updateWorkOrderCost?(workOrderId: string, workerCostCny: number | null): boolean;
  linkThreadToWorkOrder(workOrderId: string, threadId: string): void;
  tryLinkThreadToWorkOrder?(
    workOrderId: string,
    threadId: string,
    opts?: {
      readonly allowedStatuses?: readonly WorkOrderStatus[];
      readonly queuedPairVersion?: string;
      readonly appendTriageSummary?: string;
      readonly triageCostDeltaCny?: number | null;
    },
  ): WorkOrderRecord | null;
  findOpenWorkOrderForThread(appId: string, threadId: string): WorkOrderRecord | null;
  findWorkOrderForThread?(appId: string, threadId: string): WorkOrderRecord | null;
  listOpenWorkOrders(appId?: string): WorkOrderRecord[];
  listWorkOrders(filter?: { readonly appId?: string; readonly status?: WorkOrderStatus; readonly limit?: number }): WorkOrderRecord[];
  getDeliveryGit?(appId: string, workOrderId: string): string | null;
  getOrchestrator(appId: string): OrchestratorRecord | null;
  upsertOrchestrator(input: OrchestratorRecord): OrchestratorRecord;
  deleteWorkOrder?(workOrderId: string): boolean;
  enqueueOutbox?(input: EnqueueCloudOutboxInput): CloudOutboxRecord;
  listDueOutbox?(nowIso?: string, limit?: number): CloudOutboxRecord[];
  listOutbox?(filter?: { readonly status?: CloudOutboxStatus; readonly workOrderId?: string }): CloudOutboxRecord[];
  markOutboxDone?(id: number): void;
  markOutboxRetry?(id: number, nextAttemptAt: string, lastError: string): CloudOutboxRecord | null;
  recordWorkOrderEvent?(input: InsertWorkOrderEventInput): void;
  listWorkOrderEvents?(workOrderId?: string): WorkOrderEventRecord[];
  listProcessedEventsForThreads?(threadIds?: readonly string[]): ProcessedEventRecord[];
  close(): void;
}

export interface DaemonPluginContext {
  readonly store: DaemonStoreApi;
  readonly logger: DaemonLogger;
  readonly dryRun: boolean;
}

export interface AcpTriageVerdict {
  readonly route: TriageRoute;
  readonly track: WorkOrderTrack;
  readonly title: string;
  readonly reason: string;
  readonly acceptance?: string;
  readonly workerTier?: WorkerTier;
  readonly mergeIntoWorkOrderId?: string | null;
  readonly targetRexBlockId?: string | null;
  readonly targetRexSessionId?: string | null;
  readonly replyDraft?: { readonly body: string; readonly status?: 'needs_info' | 'in_progress' | 'resolved' | 'wontfix'; readonly quickReplies?: readonly string[] } | null;
  readonly recommendedSkills?: readonly string[];
  readonly confidence?: number;
}

export interface TriageDecision {
  readonly action: 'dispatch' | 'link_existing' | 'ignore';
  readonly workOrderId: string;
  readonly title: string;
  readonly track: WorkOrderTrack;
  readonly status: WorkOrderStatus;
  readonly repoRoot: string | null;
  readonly reason?: string;
  readonly route?: TriageRoute;
  readonly targetRexBlockId?: string | null;
  readonly targetRexSessionId?: string | null;
  readonly verdict?: AcpTriageVerdict;
  readonly injectedSkills?: readonly string[];
  readonly workerModel?: string;
  readonly acpSessionId?: string | null;
}

export type DispatchOutcome =
  | 'woke_existing' | 'spawned_new' | 'appended_rex' | 'recorded_only' | 'debounced' | 'dry_run'
  | 'acp_started' | 'acp_completed' | 'replied_user' | 'merged' | 'parked_human' | 'ignored';

export interface DispatchResult {
  readonly outcome: DispatchOutcome;
  readonly workOrderId: string;
  readonly rexWindowId?: string | null;
  readonly rexBlockId?: string | null;
  readonly sessionRef?: string | null;
}

export interface DaemonPlugin {
  readonly name: string;
  onFeedbackReceived?(ev: DaemonEvent, ctx: DaemonPluginContext): Promise<void>;
  triage?(ev: DaemonEvent, ctx: DaemonPluginContext): Promise<TriageDecision | null>;
  dispatch?(decision: TriageDecision, ev: DaemonEvent, ctx: DaemonPluginContext): Promise<DispatchResult | void>;
  onShipped?(wo: WorkOrderRecord, ctx: DaemonPluginContext): Promise<void>;
}

export type DaemonMode = 'acp-triage' | 'notify' | 'direct-rex';
export type TriageEngine = 'runner' | 'agy-acp' | 'heuristic';
export type AgentRunnerKind = 'claude' | 'codex' | 'agy-acp' | 'command' | 'amp-orb';
export type DispatchTarget = 'acp-worker' | 'rex' | 'manual';

export interface TriagePolicyConfig {
  readonly enabled: boolean;
  readonly engine: TriageEngine;
  readonly model: string;
  readonly maxSessionTurns: number;
  readonly maxAttempts: number;
  readonly includeScreenshot: boolean;
  readonly autoCloseNoise: boolean;
  readonly autoReplyNeedsInfo: boolean;
  readonly autoRunBugfix: boolean;
  readonly autoAppendRex: boolean;
  readonly autonomousDefault: boolean;
  readonly promptAppend: string;
  readonly injectSkills: readonly string[];
}

export interface DispatchPolicyConfig {
  readonly defaultTarget: DispatchTarget;
  readonly runner: AgentRunnerKind;
  readonly runnerCommand: string | null;
  readonly economyWorkerModel: string | null;
  readonly workerModelByTrack: Readonly<Record<WorkOrderTrack, string>>;
  readonly injectSkillsByRoute: Readonly<Record<TriageRoute, readonly string[]>>;
  readonly maxConcurrentWorkers: number;
  readonly workerTimeoutMs: number;
  readonly allowAutoShip: boolean;
  readonly shipCommand: string | null;
  readonly verifyCommand: string | null;
  readonly bootstrapCommand: string | null;
  /** Conditional pre-ship semantic review of high-risk diffs (deps / SQL / auth / heavy runtime paths). */
  readonly highRiskReview: boolean;
  readonly highRiskReviewModel: string;
}

export interface DispatchPolicyPatch {
  readonly defaultTarget?: DispatchTarget;
  readonly runner?: AgentRunnerKind;
  readonly runnerCommand?: string | null;
  readonly economyWorkerModel?: string | null;
  readonly workerModelByTrack?: Readonly<Partial<Record<WorkOrderTrack, string>>>;
  readonly injectSkillsByRoute?: Readonly<Partial<Record<TriageRoute, readonly string[]>>>;
  readonly maxConcurrentWorkers?: number;
  readonly workerTimeoutMs?: number;
  readonly allowAutoShip?: boolean;
  readonly shipCommand?: string | null;
  readonly verifyCommand?: string | null;
  readonly bootstrapCommand?: string | null;
  readonly highRiskReview?: boolean;
  readonly highRiskReviewModel?: string;
}

export interface AppPolicyOverride {
  readonly mode?: DaemonMode;
  readonly autoWakeRex?: boolean;
  readonly triage?: Partial<TriagePolicyConfig>;
  readonly dispatch?: DispatchPolicyPatch;
  readonly hooksModule?: string;
  readonly policyModule?: string;
}

export type SelfHealIncidentKind =
  | 'worker_stalled'
  | 'worker_timeout'
  | 'worker_failed'
  | 'triage_failed'
  | 'auto_ship_failed'
  | 'plugin_hook_failed'
  | 'outbox_dead';

export interface SelfHealIncident {
  readonly kind: SelfHealIncidentKind;
  readonly appId: string;
  readonly error: string;
  readonly workOrderId?: string | null;
  readonly threadId?: string | null;
  readonly title?: string | null;
  readonly targetRepoRoot?: string | null;
  readonly worktreePath?: string | null;
  readonly acpSessionId?: string | null;
  readonly accountSlot?: number | null;
  readonly workerModel?: string | null;
  readonly shipCode?: string | null;
  readonly detail?: string | null;
}

export type SelfHealIncidentHandler = (incident: SelfHealIncident) => void | Promise<unknown>;

export interface SelfHealPolicyConfig {
  readonly enabled: boolean;
  readonly model: string;
  readonly shipboxRepoPath: string | null;
  readonly cooldownMs: number;
  readonly reuseWindowMs: number;
  readonly maxLaunchesPerHour: number;
}

export interface SelfHealPolicyPatch {
  readonly enabled?: boolean;
  readonly model?: string;
  readonly shipboxRepoPath?: string | null;
  readonly cooldownMs?: number;
  readonly reuseWindowMs?: number;
  readonly maxLaunchesPerHour?: number;
}

export interface ResolvedDaemonPolicy {
  readonly appId: string | null;
  readonly mode: DaemonMode;
  readonly autoWakeRex: boolean;
  readonly httpPort: number;
  readonly hooksModule: string | null;
  readonly policyModule: string | null;
  readonly triage: TriagePolicyConfig;
  readonly dispatch: DispatchPolicyConfig;
  readonly selfHeal: SelfHealPolicyConfig;
}

type MaybePromise<T> = T | Promise<T>;
export interface PolicyTriageContext {
  readonly event: DaemonEvent;
  readonly policy: ResolvedDaemonPolicy;
  readonly openWorkOrders: readonly WorkOrderRecord[];
  readonly repoRoot: string | null;
}

export interface DaemonPolicyHooks {
  readonly beforeTriage?: (ctx: PolicyTriageContext) => MaybePromise<{ readonly skipTriage?: boolean; readonly verdict?: AcpTriageVerdict; readonly promptAppend?: string; readonly model?: string } | void>;
  readonly afterTriage?: (ctx: PolicyTriageContext & { readonly verdict: AcpTriageVerdict }) => MaybePromise<AcpTriageVerdict | null | void>;
  readonly selectSkills?: (ctx: {
    readonly event: DaemonEvent;
    readonly route: TriageRoute;
    readonly track?: WorkOrderTrack;
    readonly verdict?: AcpTriageVerdict;
    readonly policy: ResolvedDaemonPolicy;
    readonly defaultSkills: readonly string[];
    readonly availableSkillIds: readonly string[];
  }) => MaybePromise<readonly string[] | void>;
}

export interface DaemonLocalConfig extends AppPolicyOverride {
  readonly httpPort?: number;
  readonly repoPaths?: Readonly<Record<string, string>>;
  readonly perApp?: Readonly<Record<string, AppPolicyOverride>>;
  readonly selfHeal?: SelfHealPolicyPatch;
}
