import type { AgentRunnerKind, InboxOverviewStats, ResolutionKind, ResolvedDaemonPolicy, TerminalTakeover, WorkOrderAction } from '@shipbox/daemon/client';

export type Place = 'live' | 'orders' | 'needs' | 'stats' | 'flow' | 'setup';
export type Tone = 'wait' | 'fail' | 'run' | 'done' | 'quiet';
export type Stage = 'done' | 'now' | 'fail' | 'todo' | 'skip';
/**
 * heal：停下了，Shipbox 会自己接着做。stuck：自动恢复也停了。
 * held：没出错，是这一环没打开自动，停在这里。
 */
export type State = 'run' | 'queue' | 'hand' | 'heal' | 'stuck' | 'held' | 'reply' | 'later' | 'done';
/** 四个可以停下来等人的地方。 */
export type Gate = 'owner' | 'judge' | 'check' | 'fix' | 'merge';
export type Source = '反馈' | '报错' | '线索' | '拆分' | '需求';

/** 列表里的一张工单。 */
export interface Order {
  id: string;
  title: string;
  /** 自动收集的报错在列表里用易读摘要展示，这里保留完整原始请求或报错原文，供详情查看。 */
  rawTitle?: string;
  app: string;
  source: Source;
  person?: string;
  /** 停在七个环节里的哪一个，从 0 数起。 */
  stage: number;
  /** 是否已完成过核实。 */
  verified?: boolean;
  state: State;
  label: string;
  resolution?: ResolutionKind | null;
  commit?: string;
  /** 为什么是这个状态，一个短语。没有要说的就空着。 */
  now: string;
  /** AI 或系统留下的原文，只在详情里显示。 */
  note?: string;
  /** 追问附带的快捷回复选项。 */
  quickReplies?: string[];
  /** 最近一次有动静的时刻。在跑的单是这一轮的开始。 */
  at: number;
  /** 最近更新时间。 */
  updatedAt: number;
  /** 首次提交或创建时间。 */
  reportedAt: number;
  /** 累计处理耗时（秒）。 */
  workSec?: number;
  /** 结束工单的总耗时（秒）。 */
  leadSec?: number;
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
  /** 停在哪个没打开自动的环节，对应流程图上的节点。 */
  gate?: Gate;
  /** 停在一个带推荐的问题上，可以直接按推荐处理。 */
  advised: boolean;
  /** 没有接管窗口时，负责人在自己终端里运行的命令。 */
  terminal?: TerminalTakeover;
  /** 接管已结束，等负责人重新接管或交还。 */
  ended?: boolean;
  can: WorkOrderAction[];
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
export type SayFrom = 'reporter' | 'owner' | 'shipbox' | 'ai';
export type SayChannel = 'report' | 'thread' | 'note' | 'discuss' | 'answer' | 'result';
export type Entry = { at: number } & (
  | { kind: 'say'; from: SayFrom; channel: SayChannel; name: string; text: string; files: string[]; /** 补充说明有没有被 AI 读到。 */ seen?: string }
  | { kind: 'discuss'; question: string; files?: string[]; answer: string; model: string; cost?: number; sha?: string }
  | { kind: 'judge'; text: string; accept: string[]; model: string; cost: number }
  | { kind: 'round'; n: number; trigger: string; model: string; sec?: number; cost?: number; billed?: number; unknownCost: boolean; outcome: string; tone: Tone; note?: string; error?: string; deliveries: Delivery[] }
  | { kind: 'start'; n: number }
  | { kind: 'gap'; text: string }
);
export interface Child { id: string; seq: number; title: string; state: Stage; label: string; paths: string[] }
/** 拆分方案里的一项。 */
export interface Part { title: string; kind: string; accept: string; paths: string[]; after: string[] }
export interface Shot { url: string; label: string; note?: string }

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
  /** 需求没说清的地方，AI 最后选了哪种做法。 */
  decided?: string;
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
}

/** 正在执行时才有。 */
export interface Live {
  id: string;
  steps: { title: string; state: Stage }[];
  helpers: { id: string; active: boolean; steps: number; sec: number; last: string }[];
  files: { mark: string; path: string }[];
  said?: string;
}

/** 一条需求。ask：等你回答；ready：整理好了；raw：还没整理。 */
export interface Need {
  id: string;
  title: string;
  app: string;
  state: 'ask' | 'ready' | 'raw';
  from: string;
  at: number;
  /** 按用量估算。没有记录时不填，和 0 不同。 */
  cost?: number;
  goal: string;
  topic?: string;
  urgent: boolean;
  question?: string;
  /** 没有接管窗口时，负责人在自己终端里运行的命令。 */
  terminal?: TerminalTakeover;
  can: WorkOrderAction[];
  stamp: string;
}
export interface NeedDetail {
  id: string;
  /** 你补充过的，开工时一起交给 AI。 */
  notes: { id: number; text: string; at: number; files: string[] }[];
  discussions: { id: number; question: string; files?: string[]; answer: string; model: string; cost?: number; at: number }[];
  pendingDiscussion?: { question: string; files?: string[]; at: number };
  quotes: { name: string; at: number; text: string; files: string[] }[];
  shots: Shot[];
  related: { id: string; title: string }[];
  /** 预研写下的方案。 */
  research?: string;
}

/** 还没有变成工单的线索和报错。 */
export interface Lead { id: string; kind: '线索' | '报错'; title: string; rawTitle?: string; app: string; at: number; count: number }

export interface Health { version: string; connected: boolean; draining: boolean; healing: boolean; remoteUrl?: string; /** 还没有收件箱，只能打开接入页。 */ needsInbox?: boolean }
export interface Snapshot { orders: Order[]; faults: Fault[]; needs: Need[]; apps: string[]; configuredApps: string[]; health: Health }
export type Stats = InboxOverviewStats;

export type Flip = 'append' | 'autoCheck' | 'judge' | 'answer' | 'noise' | 'shots' | 'fixBugs' | 'improve' | 'review' | 'autoShip' | 'recover' | 'heal' | 'repair';
export type Pick = 'triage' | 'language' | 'runner' | 'bug' | 'improve' | 'light' | 'heavy' | 'review';
export type Num = 'workers' | 'timeout' | 'budget' | 'launches';
export type Text = 'extra' | 'setup' | 'generate' | 'verify' | 'ship' | 'live';
/** 流程图里每一环能调的东西。 */
export interface Rules {
  selfRepairable: boolean;
  checking: boolean;
  on: Record<Flip, boolean>;
  pick: Record<Pick, string>;
  num: Record<Num, number>;
  text: Record<Text, string>;
  runner: AgentRunnerKind;
  models: { id: string; name: string }[];
  /** 这个 Agent 现在用的整套模型。旧配置没有单独的一套时，改一项要把整套写下来，否则其余的会丢。 */
  profile: NonNullable<ResolvedDaemonPolicy['dispatch']['runnerProfiles'][AgentRunnerKind]>;
  split: boolean;
  /** 只在这个项目里改过的项。 */
  own: string[];
}
export interface Patch { on?: Partial<Rules['on']>; pick?: Partial<Rules['pick']>; num?: Partial<Rules['num']>; text?: Partial<Rules['text']> }
