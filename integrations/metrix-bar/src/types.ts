export interface MetrixPanelApi {
  open?(): Promise<void> | void;
  close?(): Promise<void> | void;
}

export interface MetrixOutputs {
  readonly notch?: 'compact' | 'expanded' | 'minimal' | string;
}

export interface MetrixGlobal {
  invalidate(): void;
  outputs?(): MetrixOutputs;
  panel?: MetrixPanelApi;
}

declare global {
  const $metrix: MetrixGlobal;
}

export type VNodeChild = VNode | string | null | undefined | false;
export type VNodeProps = Record<string, unknown>;

export interface VNode {
  readonly type: string;
  readonly key?: string;
  readonly props: VNodeProps;
  readonly children: Array<VNode | string>;
}

export interface MenuItemSpec {
  readonly id?: string;
  readonly label?: string;
  readonly subtitle?: string;
  readonly badge?: string;
  readonly icon?: string;
  readonly onClick?: () => unknown;
  readonly disabled?: boolean;
  readonly separator?: boolean;
  readonly checked?: boolean;
  readonly danger?: boolean;
  readonly tooltip?: string;
}

export type TrayMode = 'count' | 'icon' | 'summary';
export type BucketKey = 'actionable' | 'active' | 'waiting' | 'requirements' | 'archived' | 'all';
export type WorkOrderKind = 'feedback' | 'requirement';
export type RequirementPriority = 'high' | 'medium' | 'low';
export type ViewKey = 'inbox' | 'overview' | 'policy';
export type DetailTabKey = 'overview' | 'rounds' | 'chat' | 'trace';
export type WidgetFamily = 'small' | 'medium' | 'large';
export type DaemonMode = 'acp-triage' | 'notify' | 'direct-rex';
export type ReplyStatus = 'needs_info' | 'in_progress' | 'resolved';
export type SelfHealSessionState = 'running' | 'idle' | 'resolved' | 'closed';

export type WorkOrderStatus =
  | 'triaging'
  | 'needs_human'
  | 'needs_info'
  | 'queued'
  | 'collected'
  | 'in_progress'
  | 'ready_review'
  | 'verifying'
  | 'shipped'
  | 'dropped';

export type ActiveWorkOrderStatus = 'in_progress' | 'verifying' | 'triaging' | 'queued';
export type CloudStatus = 'open' | 'needs_info' | 'in_progress' | 'resolved' | 'wontfix';
export type TriageRoute =
  | 'needs_human'
  | 'auto_acp'
  | 'append_rex'
  | 'escalate_rex'
  | 'reply_user'
  | 'ignore'
  | 'merge';

export type WorkerLivePhase =
  | 'queued'
  | 'worktree'
  | 'resolving_account'
  | 'starting_acp'
  | 'running'
  | 'resolving_conflict'
  | 'shipping';

export interface WorkerLiveProgress {
  readonly workOrderId?: string;
  readonly phase: WorkerLivePhase | string;
  readonly startedAt?: string | null;
  readonly updatedAt?: string | null;
  readonly elapsedSec?: number | null;
  readonly accountSlot?: number | null;
  readonly model?: string | null;
  readonly lastActivity?: string | null;
}

export interface WorkOrderMetrics {
  readonly reportedAt: string;
  readonly firstDispatchedAt?: string | null;
  readonly firstShippedAt?: string | null;
  readonly shippedAt?: string | null;
  readonly closedAt?: string | null;
  readonly totalLeadSec: number | null;
  readonly firstShipSec: number | null;
  readonly activeWorkSec: number | null;
  readonly userWaitSec: number | null;
  readonly roundCount: number;
  readonly reworkCount: number;
  readonly retryCount: number;
  readonly followupCount: number;
}

export type WorkOrderRoundTrigger = 'initial' | 'rework' | 'followup' | 'retry' | 'rex' | 'manual';
export type WorkOrderRoundOutcome =
  | 'running' | 'queued' | 'shipped' | 'needs_info' | 'ready_review' | 'failed' | 'cancelled' | 'dropped' | 'open';

export interface WorkOrderRound {
  readonly round: number;
  readonly trigger: WorkOrderRoundTrigger | string;
  readonly triggerLabel: string;
  readonly startedAt: string;
  readonly dispatchedAt?: string | null;
  readonly endedAt?: string | null;
  readonly durationSec: number | null;
  readonly triageSec?: number | null;
  readonly waitBeforeSec?: number | null;
  readonly outcome: WorkOrderRoundOutcome | string;
  readonly outcomeLabel: string;
  readonly userNote?: string | null;
  readonly resultNote?: string | null;
  readonly model?: string | null;
  readonly accountSlot?: number | null;
  readonly costCny?: number | null;
  readonly acpSessionId?: string | null;
  readonly error?: string | null;
}

export interface InboxLeadBucket {
  readonly label: string;
  readonly count: number;
}

export interface InboxOverviewHighlight {
  readonly workOrderId: string;
  readonly appId: string;
  readonly title: string;
  readonly status: WorkOrderStatus | string;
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

export interface DaemonCounts {
  triaging: number;
  needsHuman: number;
  readyReview: number;
  inProgress: number;
  needsInfo: number;
  queued: number;
  collected?: number;
  dropped: number;
  shipped: number;
  totalOpen: number;
}

export interface WorkOrderFields {
  readonly id?: string;
  readonly workOrderId?: string;
  readonly appId?: string;
  readonly title?: string;
  readonly status?: WorkOrderStatus | string;
  readonly kind?: WorkOrderKind;
  readonly topic?: string | null;
  readonly priority?: RequirementPriority | null;
  readonly aiSummary?: string | null;
  readonly relatedIds?: readonly string[];
  readonly digestUpdatedAt?: string | null;
  readonly contributors?: readonly string[];
  readonly messageCount?: number;
  readonly evidenceCount?: number;
  readonly needsDigest?: boolean;
  readonly track?: string;
  readonly route?: string | null;
  readonly author?: string | null;
  readonly hasScreenshot?: boolean;
  readonly screenshotUrl?: string | null;
  readonly cloudStatus?: CloudStatus | string | null;
  readonly cloudProgressNote?: string | null;
  readonly manualControl?: boolean;
  readonly sessionRef?: string | null;
  readonly acpSessionId?: string | null;
  readonly worktreePath?: string | null;
  readonly accountSlot?: number | null;
  readonly workerModel?: string | null;
  readonly workerCostCny?: number | null;
  readonly workerSummary?: string | null;
  readonly workerError?: string | null;
  readonly triageRoute?: TriageRoute | string | null;
  readonly triageReason?: string | null;
  readonly triageModel?: string | null;
  readonly triageCostCny?: number | null;
  readonly triageSummary?: string | null;
  readonly injectedSkills?: readonly string[];
  readonly threadIds?: readonly string[];
  readonly primaryThreadId?: string | null;
  readonly liveProgress?: WorkerLiveProgress | null;
  readonly metrics?: WorkOrderMetrics | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface WorkOrderSummary extends WorkOrderFields {
  readonly workOrderId: string;
}

export interface ScreenshotItem {
  readonly label?: string;
  readonly url: string;
  readonly note?: string;
  readonly route?: string;
}

export interface DiagnosticRecord {
  readonly path?: string;
  readonly url?: string;
  readonly method?: string;
  readonly status?: number | string;
  readonly level?: string;
  readonly type?: string;
  readonly message?: string;
  readonly text?: string;
}

export type DiagnosticEntry = string | DiagnosticRecord;

export interface ThreadMessageEvidence {
  readonly id?: string;
  readonly kind?: string;
  readonly assetId?: string | null;
  readonly ext?: string | null;
  readonly originalName?: string | null;
  readonly sizeBytes?: number | null;
  readonly route?: string | null;
  readonly note?: string | null;
}

export interface ThreadMessage {
  readonly id?: string;
  readonly role?: string;
  readonly author?: string | null;
  readonly body?: string;
  readonly quickReplies?: readonly string[];
  readonly evidences?: readonly ThreadMessageEvidence[];
  readonly createdAt?: string;
}

export interface CloudThread {
  readonly id?: string;
  readonly kind?: WorkOrderKind;
  readonly status?: string | null;
  readonly title?: string | null;
  readonly messagePreview?: string | null;
  readonly progressNote?: string | null;
  readonly resolutionNote?: string | null;
  readonly route?: string | null;
  readonly author?: string | null;
  readonly contributors?: readonly string[];
  readonly message?: string | null;
  readonly createdAt?: string | null;
  readonly diagnostics?: {
    readonly consoleErrors?: readonly DiagnosticEntry[];
    readonly failedRequests?: readonly DiagnosticEntry[];
  } | null;
  readonly messages?: readonly ThreadMessage[];
}

export interface WorkOrderDetailResponse {
  readonly ok?: boolean;
  readonly workOrder?: WorkOrderFields | null;
  readonly primaryThread?: CloudThread | null;
  readonly linkedThreads?: readonly CloudThread[];
  readonly screenshotUrls?: readonly ScreenshotItem[];
  readonly liveProgress?: WorkerLiveProgress | null;
  readonly metrics?: WorkOrderMetrics | null;
  readonly rounds?: readonly WorkOrderRound[];
}

export interface SelfHealActiveSession {
  readonly sessionId?: string | null;
  readonly windowId?: string | null;
  readonly blockId: string;
  readonly openedAt?: string;
  readonly lastAppendedAt?: string;
  readonly workOrderIds?: readonly string[];
  readonly unresolvedWorkOrderIds?: readonly string[];
  readonly alive: boolean;
  readonly running?: boolean;
  readonly state?: SelfHealSessionState;
}

export interface SelfHealHealthSummary {
  readonly enabled?: boolean;
  readonly activeSession?: SelfHealActiveSession | null;
  readonly recentIncidentCount?: number;
}

export interface HealthResponse {
  readonly ok?: boolean;
  readonly version?: string;
  readonly sseConnected?: boolean;
  readonly cursor?: number;
  readonly uptimeSec?: number;
  readonly lastEventAt?: string | null;
  readonly draining?: boolean;
  readonly activeWorkers?: readonly string[];
  readonly selfHeal?: SelfHealHealthSummary | null;
  readonly apps?: readonly string[];
  readonly counts?: Partial<Record<keyof DaemonCounts, unknown>> | null;
  readonly countsByApp?: Readonly<Record<string, Partial<Record<keyof DaemonCounts, unknown>>>> | null;
}

export interface InboxResponse {
  readonly ok?: boolean;
  readonly items?: readonly WorkOrderSummary[];
  readonly counts?: Partial<Record<keyof DaemonCounts, unknown>> | null;
  readonly countsByApp?: Readonly<Record<string, Partial<Record<keyof DaemonCounts, unknown>>>> | null;
  readonly apps?: readonly string[];
  readonly overview?: InboxOverviewStats | null;
}

export interface PolicySkill {
  readonly id: string;
  readonly name?: string;
}

export interface PolicyResolved {
  readonly mode?: DaemonMode;
  readonly triage?: {
    readonly model?: string;
    readonly autonomousDefault?: boolean;
    readonly autoAppendRex?: boolean;
    readonly autoCloseNoise?: boolean;
    readonly autoReplyNeedsInfo?: boolean;
    readonly autoRunBugfix?: boolean;
    readonly includeScreenshot?: boolean;
  };
  readonly dispatch?: {
    readonly workerModelByTrack?: Readonly<Record<string, string | undefined>>;
    readonly maxConcurrentWorkers?: number;
    readonly allowAutoShip?: boolean;
    readonly injectSkillsByRoute?: Readonly<Record<string, readonly string[] | undefined>>;
  };
  readonly selfHeal?: {
    readonly enabled?: boolean;
    readonly model?: string;
  };
}

export interface PolicyResponse {
  readonly ok?: boolean;
  readonly resolved?: PolicyResolved;
  readonly availableModels?: readonly string[];
  readonly availableSkills?: readonly PolicySkill[];
}

export interface PolicyDraft {
  mode: string;
  triageModel: string;
  workerModelA: string;
  workerModelB: string;
  maxConcurrentWorkers: string;
  autonomousDefault: boolean;
  autoAppendRex: boolean;
  allowAutoShip: boolean;
  autoCloseNoise: boolean;
  autoReplyNeedsInfo: boolean;
  autoRunBugfix: boolean;
  includeScreenshot: boolean;
  selfHealEnabled: boolean;
}

export interface ActivityBanner {
  readonly id: string;
  readonly expiresAt: number;
}

export interface ToastState {
  readonly seq: number;
  readonly title: string;
  readonly type: string;
}

export interface TimelineStepItem {
  readonly title: string;
  readonly status: 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';
}

export interface TimelineMilestone {
  readonly step: number;
  readonly at: string | null;
  readonly summary: string;
  readonly tools?: readonly string[];
}

export interface TimelineSubagent {
  readonly sessionId: string;
  readonly shortId: string;
  readonly steps: number;
  readonly turns: number;
  readonly active: boolean;
  readonly durationSec: number | null;
  readonly updatedAt: string | null;
  readonly lastAction: string;
}

export interface WorkOrderActivityTimeline {
  readonly ok?: boolean;
  readonly workOrderId?: string;
  readonly acpSessionId?: string | null;
  readonly found?: boolean;
  readonly steps?: readonly TimelineStepItem[];
  readonly milestones?: readonly TimelineMilestone[];
  readonly subagents?: readonly TimelineSubagent[];
  readonly changedFiles?: readonly string[];
  readonly stats?: {
    readonly turns?: number;
    readonly totalSteps?: number;
    readonly subagentCount?: number;
    readonly activeSubagentCount?: number;
    readonly lastTranscriptAt?: string | null;
  };
}

export interface DetailCacheEntry {
  readonly loading: boolean;
  readonly error: string;
  readonly data: WorkOrderDetailResponse | null;
  readonly activity?: WorkOrderActivityTimeline | null;
  readonly fetchedAt: number;
}

export interface WorkerErrorInfo {
  readonly short: string;
  readonly tone: 'danger' | 'warning';
  readonly message: string;
  readonly detail: string;
}

export interface StateDescriptor {
  readonly label: string;
  readonly short: string;
  readonly dot: string;
}

export interface FormattedLiveProgress {
  readonly phase: string;
  readonly phaseLabel: string;
  readonly elapsed: string;
  readonly slot: string;
  readonly model: string;
  readonly activity: string;
  readonly isSpinning: boolean;
}

export interface ParsedWorkerSummary {
  readonly userSummary: string;
  readonly changesMarkdown: string;
  readonly verificationMarkdown: string;
  readonly shipBadge: string;
}

export interface ParsedTriageSections {
  readonly reason: string;
  readonly acceptanceItems: readonly string[];
  readonly extraNotes: string;
}

export interface BarInputs {
  readonly daemonUrl?: unknown;
  readonly notify?: unknown;
  readonly trayMode?: unknown;
}

export interface BarEnv {
  readonly reason?: string;
  readonly openMode?: string;
  readonly viewport?: { readonly width?: number; readonly height?: number };
  readonly inputs?: BarInputs;
}

export interface BarEventPayload {
  readonly open?: boolean;
  readonly type?: string;
  readonly tag?: unknown;
}

export type TrayMenuItem =
  | { readonly separator: true }
  | { readonly label: string; readonly onClick: () => unknown };

export interface TrayViewModel {
  readonly icon: string;
  readonly iconTemplate: boolean;
  readonly title: string;
  readonly tooltip: string;
  readonly error?: string;
  readonly hideDefaultRefresh: boolean;
  readonly menu: readonly TrayMenuItem[];
}

export interface NotchViewModel {
  readonly compact: { readonly leading: VNode; readonly trailing: VNode | null };
  readonly minimal: VNode;
  readonly expanded?: VNode;
  readonly activity?: ActivityBanner;
}

export interface BarRenderResult {
  readonly tray: TrayViewModel;
  readonly panel: VNode;
  readonly widget: { readonly small: VNode; readonly medium: VNode; readonly large: VNode };
  readonly notch: NotchViewModel;
}

export interface BarDashboardExport {
  scheduled(env: BarEnv): Promise<void>;
  event(name: string, payload: BarEventPayload | null | undefined, env: BarEnv): Promise<void>;
  render(env: BarEnv): BarRenderResult;
}
