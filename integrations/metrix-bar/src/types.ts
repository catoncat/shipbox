import type {
  IntakeStep, SelfHealStatusSnapshot, WorkOrderAction, WorkOrderIssue, WorkOrderTakeover,
  ResolutionKind, WorkerLiveProgress, WorkOrderMetrics, WorkOrderRound, InboxOverviewStats,
  WorkOrderProofRecord, WorkOrderStatus, ResolvedDaemonPolicy, DaemonLocalConfig, TriageRoute, WorkOrderActivityTimeline,
} from '@shipbox/daemon/client';
export type {
  WorkerLivePhase, WorkerLiveProgress, WorkOrderMetrics, WorkOrderRound, WorkOrderRoundTrigger, WorkOrderRoundOutcome,
  InboxLeadBucket, InboxOverviewHighlight, InboxOverviewStats, WorkOrderProofScreenshot, WorkOrderProofRecord,
  WorkOrderStatus, DaemonMode, TriageRoute, WorkOrderActivityTimeline, WorkOrderAction, WorkOrderIssue, WorkOrderIssueCode,
} from '@shipbox/daemon/client';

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
export type BucketKey = 'actionable' | 'active' | 'waiting' | 'requirements' | 'deferred' | 'archived' | 'all';
export type WorkOrderKind = 'feedback' | 'requirement';
export type RequirementPriority = 'high' | 'medium' | 'low';
export type ViewKey = 'inbox' | 'observations' | 'errors' | 'overview' | 'policy';
export type WidgetFamily = 'small' | 'medium' | 'large';
export type ReplyStatus = '' | 'needs_info' | 'in_progress' | 'resolved';
export type { SelfHealSessionState } from '@shipbox/daemon/client';
type SelfHealHealthSummary = Pick<SelfHealStatusSnapshot, 'enabled' | 'activeSession' | 'recentIncidentCount'> & Partial<Pick<SelfHealStatusSnapshot, 'lastRepair'>>;
export type SelfHealActiveSession = NonNullable<SelfHealHealthSummary['activeSession']>;

export type ActiveWorkOrderStatus = 'in_progress' | 'verifying' | 'coordinating' | 'triaging' | 'queued';
export type CloudStatus = 'open' | 'needs_info' | 'in_progress' | 'resolved' | 'wontfix';
export interface DaemonCounts {
  triaging: number;
  needsHuman: number;
  decisions?: number;
  checking?: number;
  technical?: number;
  readyReview: number;
  inProgress: number;
  needsInfo: number;
  queued: number;
  collected?: number;
  deferred?: number;
  dropped: number;
  shipped: number;
  totalOpen: number;
}

export interface WorkOrderFields {
  /** Actions the daemon accepts for this order now. */
  readonly availableActions?: readonly WorkOrderAction[];
  readonly issue?: WorkOrderIssue | null;
  readonly takeover?: WorkOrderTakeover | null;
  readonly nextStep?: IntakeStep | null;
  readonly resolutionKind?: ResolutionKind | null;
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
  readonly workerRunner?: string | null;
  readonly workerModel?: string | null;
  readonly workerCostCny?: number | null;
  readonly ownCostCny?: number | null;
  readonly workerSummary?: string | null;
  readonly workerError?: string | null;
  readonly deferReason?: string | null;
  readonly triageRoute?: TriageRoute | string | null;
  readonly triageReason?: string | null;
  readonly triageModel?: string | null;
  readonly triageCostCny?: number | null;
  readonly triageSummary?: string | null;
  readonly injectedSkills?: readonly string[];
  readonly threadIds?: readonly string[];
  readonly parentId?: string | null;
  readonly childSeq?: number | null;
  readonly splitMode?: 'sequential' | 'parallel' | null;
  readonly splitPlan?: { readonly version: 1; readonly items: readonly unknown[]; readonly appliedKey?: string; readonly appliedAt?: string } | null;
  readonly primaryThreadId?: string | null;
  readonly liveProgress?: WorkerLiveProgress | null;
  readonly metrics?: WorkOrderMetrics | null;
  readonly source?: string | null;
  readonly proof?: WorkOrderProofRecord | null;
  readonly proofCount?: number;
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
  readonly kind?: string;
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
  readonly proofScreenshots?: readonly ScreenshotItem[];
  readonly liveProgress?: WorkerLiveProgress | null;
  readonly metrics?: WorkOrderMetrics | null;
  readonly rounds?: readonly WorkOrderRound[];
  readonly notes?: readonly OperatorNote[];
  readonly splitChildren?: readonly WorkOrderFields[];
  readonly parentWorkOrder?: WorkOrderFields | null;
}

/** Instruction the operator gave the AI (not sent to the reporter). */
export interface OperatorNote {
  readonly id: number;
  readonly body: string;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  readonly delivery: 'live' | 'next_round' | null;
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

export interface ModelPriceRuleView {
  readonly _uid?: string;
  readonly match: string;
  readonly label?: string;
  readonly inputUsdPer1m?: number;
  readonly cacheReadUsdPer1m?: number;
  readonly cacheWriteUsdPer1m?: number;
  readonly outputUsdPer1m?: number;
  readonly schedules?: readonly unknown[];
  readonly [key: string]: unknown;
}

export interface PricingConfigView {
  readonly models: readonly ModelPriceRuleView[];
  readonly fallbackModel?: Record<string, unknown>;
  readonly usdToCny?: number;
}

export interface RunnerModelDiscoveryStatus {
  readonly source: 'live' | 'cache' | 'fallback';
  readonly count: number;
  readonly refreshedAt: string | null;
  readonly error: string | null;
}

export interface PolicyResponse {
  readonly ok?: boolean;
  readonly resolved: ResolvedDaemonPolicy;
  readonly availableModels?: readonly string[];
  readonly modelLabels?: Readonly<Record<string, string>>;
  readonly modelsByRunner?: Readonly<Record<string, readonly string[]>>;
  readonly modelDiscovery?: { readonly agy?: RunnerModelDiscoveryStatus };
  readonly availableSkills?: readonly PolicySkill[];
  readonly pricing?: PricingConfigView;
}

export interface PolicyDraft {
  mode?: string;
  triage?: DaemonLocalConfig['triage'];
  dispatch?: DaemonLocalConfig['dispatch'];
  selfHeal?: DaemonLocalConfig['selfHeal'];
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
  readonly researchMarkdown?: string;
  readonly researchPath?: string;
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
