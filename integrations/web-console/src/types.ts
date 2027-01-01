import type { ModelPreset, AgentRunnerKind, AvailableModelsSnapshot, ErrorDeskStatus, ErrorIncidentLane, InboxItem, InboxOverviewStats, MutedErrorItem, ResolutionKind, ResolvedDaemonPolicy, TerminalTakeover, WorkOrderAction, WorkOrderIssue, WorkOrderRecoveryStop } from '@shipbox/daemon/client';

export type Place = 'orders' | 'ideas' | 'stats' | 'flow' | 'models' | 'setup';
export type Tone = 'wait' | 'fail' | 'run' | 'done' | 'quiet';
export type Stage = 'done' | 'now' | 'fail' | 'todo' | 'skip';
/** 只分四种：待处理、AI 处理中（包括会自动继续的）、待客户回复、已完成。具体情况写在 `now`。 */
export type State = 'you' | 'ai' | 'customer' | 'done';
/** 待处理的原因。 */
export type Gate = 'owner' | 'judge' | 'check' | 'fix' | 'merge';
export type Source = '反馈' | '报错' | '线索' | '拆分' | '想法';

/** 一个工单，或者一条想法。 */
export interface Order {
  id: string;
  title: string;
  /** 自动收集的报错在列表里用易读摘要展示，这里保留完整原始请求或报错原文，供详情查看。 */
  rawTitle?: string;
  app: string;
  source: Source;
  /** 提这件事的客户。你自己提的不填。 */
  person?: string;
  /** 先记着，不开工。 */
  idea: boolean;
  state: State;
  /** 状态名。做完的写结果。 */
  label: string;
  /** 现在怎么样，一句话。 */
  now: string;
  /** 要你回答，或者等客户回答的问题，原文。 */
  question?: string;
  /** 可以直接点的答案，推荐的在最前。 */
  quickReplies?: string[];
  /** AI 自己试过，没解决。 */
  trouble: boolean;
  deliveryAction?: WorkOrderIssue['deliveryAction'];
  review?: InboxItem['review'];
  gate?: Gate;
  /** 自动处理本来开着，因为这个原因没有往下做。 */
  stop?: WorkOrderRecoveryStop;
  /** 停在一个带推荐的问题上，可以直接按推荐处理。 */
  advised: boolean;
  /** 你自己接手了。ended：窗口已经关了，还没交还。 */
  hand?: { terminal?: TerminalTakeover; ended: boolean };
  /** 停在七个环节里的哪一个，从 0 数起。只有流程图用。 */
  stage: number;
  resolution?: ResolutionKind | null;
  /** 撤回没有完成，改动仍在线上。conflict：和之后的改动冲突，再试也一样。 */
  undoFailed?: { error: string; conflict: boolean };
  /** 最近一次有动静的时刻。在跑的单是这一轮的开始。 */
  at: number;
  /** 最近更新时间。 */
  updatedAt: number;
  round: number;
  /** 按用量估算。没有记录时不填，和 0 不同。 */
  cost?: number;
  /** 有 Agent 正在干活。 */
  live: boolean;
  /** 停下的原因，多张单可以共用一个。 */
  fault?: string;
  parent?: string;
  seq: number;
  /** 拆成了子单，自己不占位置。 */
  split: boolean;
  can: WorkOrderAction[];
  readyToShip?: boolean;
  lastRunner?: AgentRunnerKind;
  /** 内容变了才重新读详情。 */
  stamp: string;
}

/** 同一个原因停下的单归成一处。 */
export interface Fault {
  id: string;
  app: string;
  apps: string[];
  stage: number;
  state: 'trying' | 'resuming' | 'waiting' | 'stopped';
  title: string;
  /** Shipbox 正在怎么处理，或者为什么停。 */
  text: string;
  error: string;
  /** 下一次自动去试的时刻。 */
  due?: number;
  orders: string[];
  /** 不能一起恢复的单和原因。 */
  apart: { id: string; why: string }[];
  /** 改这一环的设置就能恢复。 */
  fix?: { node: string; name: string };
}

export type Points = [name: string, state: Stage][];
export interface Delivery { sha: string; label: string; tone: Tone; stages: Points }
export type SayFrom = 'reporter' | 'owner' | 'ai';
/** thread 是和客户的对话，其余只有你看得到。 */
export type SayChannel = 'thread' | 'private';
export type Entry = { at: number } & (
  | { kind: 'say'; from: SayFrom; channel: SayChannel; name: string; text: string; files: string[]; /** 补充说明有没有被 AI 读到。 */ seen?: string }
  | { kind: 'discuss'; question: string; files?: string[]; /** AI 没答上来时是空的。 */ answer: string; model: string; cost?: number; sha?: string }
  | { kind: 'judge'; text: string; accept: string[]; model: string; cost: number }
  | { kind: 'round'; n: number; trigger: string; model: string; sec?: number; cost?: number; billed?: number; unknownCost: boolean; outcome: string; tone: Tone; note?: string; /** 没说清的地方，AI 在这一轮选了哪种做法。 */ decided?: string; error?: string; deliveries: Delivery[] }
  | { kind: 'start'; n: number }
  | { kind: 'gap'; text: string }
  /** 从别的工单和想法合过来的内容。 */
  | { kind: 'merged'; text: string; count: number }
);
export interface Child { id: string; seq: number; title: string; state: Stage; label: string; paths: string[] }
/** 拆分方案里的一项。 */
export interface Part { title: string; kind: string; accept: string; paths: string[]; after: string[] }
/** proof 是 AI 改完以后截的。 */
export interface Shot { url: string; label: string; note?: string; proof: boolean }

/** 打开后才取的内容。 */
export interface Detail {
  id: string;
  shots: Shot[];
  triage: number;
  /** AI 处理过但没有费用记录的轮数。 */
  unknownCosts: number;
  /** 服务商实际扣的额度，美元，不和估算相加。 */
  billed?: number;
  rework: number;
  retry: number;
  spent: { total?: number; work?: number; wait?: number };
  story: Entry[];
  pendingDiscussion?: { question: string; files?: string[]; at: number };
  children: Child[];
  /** 子工单同时处理，不依次处理。 */
  parallel: boolean;
  /** 还没有执行的拆分方案，执行后为空。 */
  plan: Part[];
  /** 哪些操作现在不能做，以及为什么。 */
  blocked: { name: WorkOrderAction; why: string; busy: boolean }[];
  facts: { name: string; value: string; short?: string; copy?: boolean }[];
  logs: string[];
  linked: { name: string; at: number; text: string }[];
  /** 客户提交的那条反馈在收件箱里的编号。 */
  feedback?: string;
  /** 相关的工单和想法。 */
  related: string[];
}

/** 正在执行时才有。 */
export interface Live {
  id: string;
  steps: { title: string; state: Stage }[];
  files: { mark: string; path: string }[];
  /** AI 自己写的最近一句进展。 */
  said?: string;
}

export interface LeadMember {
  id: string;
  fingerprint: string;
  title: string;
  rawTitle?: string;
  count: number;
  count15m: number;
  routes: string[];
}

/** 还没有变成工单的线索和报错事件。 */
export interface Lead {
  id: string;
  kind: '线索' | '报错';
  title: string;
  rawTitle?: string;
  app: string;
  at: number;
  count: number;
  lane?: ErrorIncidentLane;
  cause?: string;
  recommendation?: string;
  ongoing?: boolean;
  aiOrganized?: boolean;
  count15m?: number;
  sessions15m?: number;
  release?: string;
  routes?: string[];
  familyIds?: string[];
  linkedWorkOrderId?: string;
  linkedWorkOrderTitle?: string;
  priorWorkOrderId?: string;
  priorWorkOrderTitle?: string;
  members?: LeadMember[];
}

export interface LeadsState {
  list: Lead[];
  muted: MutedErrorItem[];
  desk: ErrorDeskStatus;
}

export interface Health { version: string; connected: boolean; draining: boolean; healing: boolean; remoteUrl?: string; telegram?: { chat: string | null; problem?: string }; /** 还没有收件箱，只能打开接入页。 */ needsInbox?: boolean }
export interface Snapshot { orders: Order[]; faults: Fault[]; apps: string[]; configuredApps: string[]; batchApps: string[]; health: Health }
export type Stats = InboxOverviewStats;

export type Flip = 'append' | 'autoCheck' | 'judge' | 'answer' | 'noise' | 'shots' | 'fixBugs' | 'improve' | 'review' | 'autoShip' | 'recover' | 'heal' | 'repair';
export type Pick = 'triage' | 'investigate' | 'language' | 'runner' | 'bug' | 'improve' | 'light' | 'heavy' | 'review';
export type Num = 'workers' | 'timeout' | 'budget' | 'launches';
export type Text = 'extra' | 'setup' | 'generate' | 'verify' | 'merged' | 'ship' | 'live';
/** 流程图里每一环能调的东西。 */
export interface Rules {
  selfRepairable: boolean;
  checking: boolean;
  on: Record<Flip, boolean>;
  pick: Record<Pick, string>;
  num: Record<Num, number>;
  text: Record<Text, string>;
  runner: AgentRunnerKind;
  customCommand: boolean;
  discovery?: AvailableModelsSnapshot['modelDiscovery'];
  selectedPreset: string;
  presets: NonNullable<import('@shipbox/daemon/client').AppPolicyOverride['modelPresets']>;
  profiles: ResolvedDaemonPolicy['dispatch']['runnerProfiles'];
  parentRoutes: Rules['routes'];
  localRoutes: Rules['routes'];
  routes: NonNullable<ResolvedDaemonPolicy['dispatch']['modelRoutes']>;
  choices: Partial<Record<AgentRunnerKind, readonly string[]>>;
  labels: Readonly<Record<string, string>>;
  /** 这个 Agent 现在用的整套模型。旧配置没有单独的一套时，改一项要把整套写下来，否则其余的会丢。 */
  profile: NonNullable<ResolvedDaemonPolicy['dispatch']['runnerProfiles'][AgentRunnerKind]>;
  split: boolean;
  /** 只在这个项目里改过的项。 */
  own: string[];
}
export type ModelChoice = NonNullable<Rules['routes']['bug']>;
export interface Patch { selectedPreset?: string; models?: ModelPreset; presets?: Rules['presets']; on?: Partial<Rules['on']>; pick?: { language?: string }; num?: Partial<Rules['num']>; text?: Partial<Rules['text']> }
