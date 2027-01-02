import type { FeedbackKind } from '@shipbox/core';

export const DAEMON_EVENT_TYPES = ['feedback.created', 'feedback.replied', 'feedback.updated', 'feedback.deleted'] as const;
export type DaemonEventType = typeof DAEMON_EVENT_TYPES[number];

export interface DaemonEvent {
  readonly id: number;
  readonly eventType: DaemonEventType;
  readonly appId: string;
  readonly threadId: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export const TRIAGE_ROUTES = [
  'ignore', 'merge', 'append_rex', 'reply_user', 'needs_human', 'auto_acp', 'escalate_rex',
] as const;
export type TriageRoute = typeof TRIAGE_ROUTES[number];

export const WORK_ORDER_STATUSES = [
  'triaging', 'needs_human', 'needs_info', 'collected', 'queued', 'in_progress',
  'coordinating', 'ready_review', 'verifying', 'shipped', 'dropped',
] as const;
export type WorkOrderStatus = typeof WORK_ORDER_STATUSES[number];

export const TERMINAL_WORK_ORDER_STATUSES: ReadonlySet<WorkOrderStatus> = new Set(['shipped', 'dropped']);
export const isTerminalWorkOrderStatus = (status: WorkOrderStatus): boolean =>
  TERMINAL_WORK_ORDER_STATUSES.has(status);

export const SPLIT_ACTIONS = ['spawn_ticket', 'route_to_backlog', 'link_existing', 'drop'] as const;
export type SplitAction = typeof SPLIT_ACTIONS[number];
export type SplitMode = 'sequential' | 'parallel';

export interface SplitProposalItem {
  readonly localKey: string;
  readonly action: SplitAction;
  readonly title: string;
  readonly acceptance?: string;
  readonly acceptanceSource?: string;
  readonly dedupeKey?: string;
  readonly track?: WorkOrderTrack;
  readonly route?: TriageRoute;
  readonly brief?: string;
  readonly scopePaths?: readonly string[];
  readonly dependsOn?: readonly string[];
  readonly targetWorkOrderId?: string;
  readonly mergeRejectionReason?: string;
}

export interface SplitProposal {
  readonly version: 1;
  readonly items: readonly SplitProposalItem[];
  readonly planHash?: string;
  readonly autoDispatch?: boolean;
  readonly appliedKey?: string;
  readonly appliedAt?: string;
  readonly applied?: readonly { readonly localKey: string; readonly workOrderId: string }[];
}

export const WORKER_TIERS = ['economy', 'standard', 'heavy'] as const;
export type WorkerTier = (typeof WORKER_TIERS)[number];
export const WORK_ORDER_TRACKS = ['A', 'B', 'C'] as const;
export type WorkOrderTrack = typeof WORK_ORDER_TRACKS[number];

export type WorkerLivePhase = 'queued' | 'worktree' | 'resolving_account' | 'starting_acp' | 'running' | 'resolving_conflict' | 'shipping';

export type WorkerQueueReason = 'project_limit' | 'global_limit';
export interface WorkerLiveProgress {
  readonly workOrderId: string;
  readonly phase: WorkerLivePhase;
  readonly queueReason?: WorkerQueueReason;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly elapsedSec: number;
  readonly accountSlot: number | null;
  readonly model: string | null;
  readonly lastActivity: string | null;
}

export type CloudOutboxAction = 'update_status' | 'reply';
export type CloudOutboxStatus = 'pending' | 'done' | 'dead' | 'superseded';

export type CloudPayload = import('./inbox-client').InboxStatusUpdateInput & {
  readonly body?: string;
  readonly quickReplies?: readonly string[];
  /** Internal acknowledgement link, never sent to the inbox. */
  readonly intake?: { readonly messageId: string; readonly epoch: number; readonly since: string };
  readonly confirmResolution?: boolean;
  readonly answerRunId?: string | null;
};

export interface CloudOutboxRecord {
  readonly id: number;
  readonly workOrderId: string;
  readonly threadId: string;
  readonly action: CloudOutboxAction;
  readonly payload: CloudPayload;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: string;
  readonly lastError: string | null;
  readonly status: CloudOutboxStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type EnqueueCloudOutboxInput = Pick<CloudOutboxRecord, 'workOrderId' | 'threadId' | 'action' | 'payload'>
  & Partial<Pick<CloudOutboxRecord, 'maxAttempts' | 'nextAttemptAt'>>;

interface WorkOrderCore {
  readonly id: string;
  readonly appId: string;
  readonly title: string;
  readonly status: WorkOrderStatus;
  readonly track: WorkOrderTrack;
}

export interface WorkOrderProofScreenshot {
  readonly label: string;
  readonly file: string;
  readonly viewport: string;
  readonly overflowX: number;
}

export interface WorkOrderProofRecord {
  /** Null for proofs captured before version binding. */
  readonly commitSha: string | null;
  readonly tier: 'L0' | 'L1' | 'L2';
  readonly outcome: 'passed' | 'failed_dom' | 'failed_visual' | 'error_bypassed';
  readonly route: string;
  readonly role: string;
  readonly reason?: string;
  readonly model?: string;
  readonly costCny?: number;
  readonly screenshots: readonly WorkOrderProofScreenshot[];
  readonly verifiedAt: string;
}

/** All but `undone` belong to shipped orders. `undone` belongs to a dropped one: its change was live and is not any more. */
export type ResolutionKind = 'deployed' | 'merged_only' | 'answered_no_code' | 'cloud_resolved' | 'manual_closed' | 'undone';
export type RunOwnerKind = 'acp' | 'sidecar' | 'rex' | 'manual';

export interface WorkOrderRun {
  readonly runId: string;
  readonly workOrderId: string;
  readonly epoch: number;
  readonly ownerKind: RunOwnerKind;
  readonly ownerRef: string | null;
  readonly trigger: WorkOrderRoundTrigger;
  readonly status: WorkOrderRoundOutcome;
  readonly model: string | null;
  readonly accountSlot: number | null;
  readonly acpSessionId: string | null;
  /** Token use at list prices. Null means unknown, which is different from zero. */
  readonly costCny: number | null;
  /** Credits the provider reports as charged. Never add this to the estimate. */
  readonly billedUsd?: number | null;
  readonly error: string | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
}

export type DeliveryCheck = 'verify' | 'release_note' | 'high_risk' | 'proof';
export type DeliveryStatus = 'checking' | 'blocked' | 'merging' | 'deploying' | 'deployment_unknown' | 'succeeded' | 'failed' | 'cancelled';

export interface WorkOrderDelivery {
  readonly deliveryId: string;
  readonly workOrderId: string;
  readonly runId: string;
  readonly candidateSha: string;
  readonly baseRef: string;
  readonly requiredChecks: readonly DeliveryCheck[];
  /** Keep the actual proof SHA even when only release notes changed. */
  readonly proofCommitSha: string | null;
  readonly proofOutcome: WorkOrderProofRecord['outcome'] | null;
  readonly merged: boolean;
  readonly pushed: boolean;
  readonly deployed: boolean;
  readonly deployCommand: string | null;
  readonly receipt: string | null;
  readonly status: DeliveryStatus;
  readonly error: string | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
}

export interface SplitLimitsPatch {
  readonly maxTotalItems?: number;
  readonly maxSpawnTickets?: number;
  readonly maxNewBacklogItems?: number;
  readonly maxScopePathsPerTicket?: number;
  readonly maxSummaryLength?: number;
}

interface WorkOrderOptionalFields {
  readonly resolutionKind: ResolutionKind | null;
  readonly executionEpoch: number;
  readonly activeRunId: string | null;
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
  readonly acceptance?: string | null;
  readonly workerTier?: WorkerTier | null;
  readonly acpSessionId: string | null;
  readonly accountSlot: number | null;
  readonly workerModel: string | null;
  readonly workerRunner?: AgentRunnerKind | null;
  readonly workerCostCny?: number | null;
  readonly workerSummary: string | null;
  readonly summaryCommitSha?: string | null;
  readonly workerError: string | null;
  readonly proof?: WorkOrderProofRecord | null;
  readonly parentId?: string | null;
  readonly childSeq?: number | null;
  readonly splitMode?: SplitMode | null;
  readonly splitPlan?: SplitProposal | null;
  readonly splitDedupeKey?: string | null;
  readonly scopePaths?: readonly string[] | null;
  readonly pendingQuestion?: { readonly body: string; readonly quickReplies: readonly string[] } | null;
  readonly outboundDraft?: string | null;
  readonly coordinationReason?: string | null;
  readonly nextStep?: IntakeStep | null;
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

export interface PendingWorkOrderDiscussion {
  readonly question: string;
  readonly files?: readonly string[];
  readonly startedAt: string;
}

export interface WorkOrderDiscussion {
  readonly id: number;
  readonly workOrderId: string;
  readonly question: string;
  /** Paths on this computer, like the files of a note. */
  readonly files?: readonly string[];
  /** Empty until the AI has answered, and when it could not answer. */
  readonly answer: string;
  readonly model: string | null;
  readonly accountSlot: number | null;
  readonly costCny: number | null;
  readonly headSha: string | null;
  /** When the owner asked. */
  readonly createdAt: string;
}

export type WorkOrderEventKind =
  | 'created'
  | 'triage_completed'
  | 'triage_failed'
  | 'discussion_completed'
  | 'discussion_failed'
  | 'research_completed'
  | 'run_started'
  | 'followup_started'
  | 'reopened'
  | 'needs_info'
  | 'ready_review'
  | 'ship_failed'
  | 'run_failed'
  | 'shipped'
  | 'dropped'
  /** The change of the order is still live. `error` says why. */
  | 'undo_failed'
  | 'rex_attached'
  /** A person asked to resume every order with the same fault. Any later event replaces it. */
  | 'resume_requested'
  | 'owner_asked'
  | 'decided'
  | 'status_changed'
  | 'check_started'
  | 'check_completed'
  | 'check_cancelled'
  | 'check_failed';

export interface WorkOrderEventRecord {
  readonly id: number;
  readonly runId?: string | null;
  readonly resolutionKind?: ResolutionKind | null;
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

export type WorkOrderRoundTrigger = 'initial' | 'rework' | 'followup' | 'retry' | 'rex' | 'manual' | 'research' | 'recover' | 'rebuild' | 'check';
export type WorkOrderRoundOutcome =
  | 'running' | 'queued' | 'shipped' | 'needs_info' | 'ready_review' | 'failed' | 'cancelled' | 'dropped' | 'open' | 'researched';

export type DeliverySnapshot = Pick<WorkOrderDelivery,
  'candidateSha' | 'proofCommitSha' | 'proofOutcome' | 'status' | 'merged' | 'pushed' | 'deployed'> & {
    readonly issueCode?: 'deploy_failed' | 'deploy_busy' | 'deploy_unknown';
  };

export interface WorkOrderRound extends Pick<WorkOrderRun,
  'model' | 'accountSlot' | 'costCny' | 'billedUsd' | 'acpSessionId' | 'error' | 'trigger' | 'startedAt' | 'endedAt'> {
  readonly runId?: string | null;
  readonly ownerKind?: RunOwnerKind | null;
  readonly resolutionKind?: ResolutionKind | null;
  readonly deliveries?: readonly (DeliverySnapshot & { readonly label: string })[];
  readonly round: number;
  readonly triggerLabel: string;
  readonly dispatchedAt: string | null;
  readonly durationSec: number | null;
  readonly triageSec: number | null;
  readonly waitBeforeSec: number | null;
  readonly outcome: WorkOrderRoundOutcome;
  readonly outcomeLabel: string;
  readonly userNote: string | null;
  readonly resultNote: string | null;
  /** What the request left open and what the worker chose. */
  readonly decided?: string | null;
}

export type WorkOrderMetrics = Readonly<ReturnType<typeof import('./work-order-history').buildWorkOrderHistory>['metrics']>;
export type InboxOverviewStats = Readonly<ReturnType<typeof import('./work-order-overview').computeInboxOverviewStats>> & {
  readonly deliveryPeople?: import('@shipbox/core').DeliveryPeople;
  /** The last seven days. */
  readonly week?: { readonly asked: number; readonly accepted: number; readonly decided: number; readonly overturned: number };
};
export type InboxLeadBucket = InboxOverviewStats['leadBuckets'][number];
export type InboxOverviewHighlight = InboxOverviewStats['highlights'][number];

export interface DaemonLogger {
  info(msg: string, meta?: Readonly<Record<string, unknown>>): void;
  warn(msg: string, meta?: Readonly<Record<string, unknown>>): void;
  error(msg: string, meta?: Readonly<Record<string, unknown>>): void;
}

export type DaemonStoreApi = Omit<import('./store').DaemonStore, 'dbPath'>;

export interface DaemonPluginContext {
  readonly feedback?: import('@shipbox/core').FeedbackDetailRecord | null;
  readonly store: DaemonStoreApi;
  readonly logger: DaemonLogger;
  readonly dryRun: boolean;
}

export type IntakeIntent = {
  readonly kind: 'owner' | 'verify';
  readonly issue: string;
  readonly query?: { readonly name: string; readonly args: Record<string, string> };
};

export type IntakeStep = Omit<IntakeIntent, 'kind'> & {
  readonly kind: 'verify' | 'owner' | 'retry' | 'question' | 'review' | 'answer';
  readonly messageId: string;
  readonly since: string;
  readonly engine?: string;
  readonly claimedAt?: string;
  readonly receipt?: string;
  readonly acknowledged?: string;
  readonly retryAfter?: string;
  readonly attempt?: number;
};

export interface AcpTriageVerdict {
  readonly researchQuestion?: string;
  readonly nextStep?: IntakeIntent;
  readonly followUp?: import('@shipbox/core').AppPlan;
  readonly route: TriageRoute;
  readonly track: WorkOrderTrack;
  readonly title: string;
  readonly reason: string;
  readonly acceptance?: string;
  readonly workerTier?: WorkerTier;
  readonly mergeIntoWorkOrderId?: string | null;
  readonly targetRexBlockId?: string | null;
  readonly targetRexSessionId?: string | null;
  readonly replyDraft?: { readonly plan?: import('@shipbox/core').AppPlan; readonly body: string; readonly confirmResolution?: boolean; readonly quickReplies?: readonly string[] } | null;
  readonly recommendedSkills?: readonly string[];
  readonly confidence?: number;
}

export interface TriageDecision {
  readonly trigger?: WorkOrderRoundTrigger;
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
  | 'woke_existing' | 'spawned_new' | 'appended_rex' | 'recorded_only' | 'dry_run'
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
export type AgentRunnerKind = 'claude' | 'codex' | 'agy-acp' | 'command' | 'amp' | 'amp-orb' | 'pi';
export type DispatchTarget = 'acp-worker' | 'rex' | 'manual';

export interface TriagePolicyConfig {
  readonly intakeMode?: 'legacy' | 'shadow' | 'live';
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
  /** Check findings, errors and parked orders against the code without a person. See docs/auto-check.md. */
  readonly autoCheck: boolean;
  readonly promptAppend: string;
  readonly injectSkills: readonly string[];
}

export interface RunnerModelProfile {
  readonly triageModel: string;
  readonly investigateModel?: string;
  readonly economyWorkerModel: string | null;
  readonly heavyWorkerModel: string | null;
  readonly workerModelByTrack: Readonly<Record<WorkOrderTrack, string>>;
  readonly highRiskReviewModel: string;
  readonly selfHealModel: string;
}

export type RunnerModelProfilePatch = Partial<Omit<RunnerModelProfile, 'workerModelByTrack'>> & {
  readonly workerModelByTrack?: Partial<RunnerModelProfile['workerModelByTrack']>;
};

export type ModelTarget = Readonly<{ runner: AgentRunnerKind; model: string }>;
export type ModelRole = 'triage' | 'investigate' | 'bug' | 'improve' | 'light' | 'heavy' | 'review';
export type ModelRoutes = Readonly<Partial<Record<ModelRole, ModelTarget | null>>>;

export interface DispatchPolicyConfig {
  /** A null role clears the local binding. Projects inherit global routes, then use their runner profile. */
  readonly modelRoutes?: ModelRoutes;
  readonly defaultTarget: DispatchTarget;
  readonly runner: AgentRunnerKind;
  readonly runnerCommand: string | null;
  readonly investigateModel?: string;
  readonly economyWorkerModel: string | null;
  readonly heavyWorkerModel: string | null;
  readonly workerModelByTrack: Readonly<Record<WorkOrderTrack, string>>;
  readonly runnerProfiles: Readonly<Partial<Record<AgentRunnerKind, RunnerModelProfile>>>;
  readonly injectSkillsByRoute: Readonly<Record<TriageRoute, readonly string[]>>;
  readonly maxConcurrentWorkers: number;
  readonly workerTimeoutMs: number;
  readonly allowAutoShip: boolean;
  /** Continue, redo or redeliver stopped orders without a person. See docs/auto-recovery.md. */
  readonly autoRecover: boolean;
  /** What automatic runs may cost per order. All orders together stop at five times this in 24 hours. */
  readonly recoverBudgetCny: number;
  readonly shipCommand: string | null;
  readonly deploymentCheckCommand: string | null;
  readonly verifyCommand: string | null;
  readonly bootstrapCommand: string | null;
  /** The language of titles, reasons and questions for the owner. `auto` follows each reporter. */
  readonly language: OwnerLanguage;
  /** Writes the files Git marks `linguist-generated` again after Shipbox merges main into an order branch. */
  readonly generateCommand: string | null;
  /** Runs on main after an order is merged, before it is published. What it changes joins the merge commit. */
  readonly afterMergeCommand: string | null;
  /** Conditional pre-ship semantic review of high-risk diffs (deps / SQL / auth / heavy runtime paths). */
  readonly highRiskReview: boolean;
  readonly highRiskReviewModel: string;
}

export type DispatchPolicyPatch = Partial<Omit<DispatchPolicyConfig, 'workerModelByTrack' | 'injectSkillsByRoute' | 'runnerProfiles'>> & {
  readonly workerModelByTrack?: Partial<DispatchPolicyConfig['workerModelByTrack']>;
  readonly injectSkillsByRoute?: Partial<DispatchPolicyConfig['injectSkillsByRoute']>;
  readonly runnerProfiles?: Partial<Record<AgentRunnerKind, RunnerModelProfilePatch>>;
};

export type ModelPreset = Readonly<{
  runner: AgentRunnerKind;
  runnerProfiles: NonNullable<DispatchPolicyPatch['runnerProfiles']>;
  modelRoutes: ModelRoutes;
}>;

export interface AppPolicyOverride {
  /** Saved choices stay in this scope. Applying one is a separate edit to dispatch. */
  readonly selectedModelPreset?: string;
  readonly modelPresets?: Readonly<Record<string, ModelPreset | null>>;
  readonly mode?: DaemonMode;
  readonly autoWakeRex?: boolean;
  readonly triage?: Partial<TriagePolicyConfig>;
  readonly dispatch?: DispatchPolicyPatch;
  readonly hooksModule?: string;
}

export type SelfHealIncidentKind =
  | 'worker_stalled'
  | 'worker_timeout'
  | 'worker_failed'
  | 'triage_failed'
  | 'auto_ship_failed'
  | 'recovery_exhausted'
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
  /** Set when automatic recovery gave up. Orders with the same fault share one repair. */
  readonly fault?: string;
  readonly detail?: string | null;
}

export type SelfHealIncidentHandler = (incident: SelfHealIncident) => void | Promise<unknown>;

export interface SelfHealPolicyConfig {
  readonly enabled: boolean;
  /** Let self-heal change and restart Shipbox when recovery gave up on an order. */
  readonly autoRepair: boolean;
  readonly model: string;
  readonly shipboxRepoPath: string | null;
  readonly cooldownMs: number;
  readonly reuseWindowMs: number;
  readonly maxLaunchesPerHour: number;
}

export type SelfHealPolicyPatch = Partial<SelfHealPolicyConfig>;

export interface ResolvedDaemonPolicy {
  readonly appId: string | null;
  readonly mode: DaemonMode;
  readonly autoWakeRex: boolean;
  readonly httpPort: number;
  readonly hooksModule: string | null;
  readonly triage: TriagePolicyConfig;
  readonly dispatch: DispatchPolicyConfig;
  readonly selfHeal: SelfHealPolicyConfig;
}

type MaybePromise<T> = T | Promise<T>;
export interface PolicyTriageContext {
  readonly feedback?: import('./triage-prompt').FeedbackDetail | null;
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

export type OwnerLanguage = 'auto' | 'zh' | 'en';

export interface DaemonLocalConfig extends AppPolicyOverride {
  readonly splitLimits?: SplitLimitsPatch;
  readonly httpPort?: number;
  /** Tailscale logins that may use the console from their own devices through `tailscale serve`. */
  readonly remoteUsers?: readonly string[];
  /** Tailscale addresses of the only devices those logins may use. Every device of the login when absent. */
  readonly remoteDevices?: readonly string[];
  /** Opt in to sending console feedback through the configured inbox. */
  readonly consoleFeedback?: boolean;
  readonly repoPaths?: Readonly<Record<string, string>>;
  /** Extra local checkouts for inspecting delivery targets. Never used for work or deployment. */
  readonly sourceArchives?: Readonly<Record<string, readonly string[]>>;
  /** A shared product pins the app, customer and workspace together. */
  readonly agentFind?: Readonly<Record<string, boolean | string | import('./customer-binding').CustomerSetting>>;
  readonly perApp?: Readonly<Record<string, AppPolicyOverride>>;
  readonly selfHeal?: SelfHealPolicyPatch;
}
