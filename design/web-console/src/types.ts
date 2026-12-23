export type Place = 'live' | 'orders' | 'needs' | 'stats' | 'flow'
export type Tone = 'wait' | 'fail' | 'run' | 'done' | 'quiet'
export type Stage = 'done' | 'now' | 'fail' | 'todo' | 'skip'
/** heal：停下了，Shipbox 会自己接着做。stuck：自动恢复也停了。 */
export type State = 'run' | 'queue' | 'hand' | 'heal' | 'stuck' | 'reply' | 'later' | 'done'
export type Source = '反馈' | '报错' | '线索' | '拆分' | '需求'
export type ActionName = 'run' | 'note' | 'reply' | 'takeover' | 'handback' | 'cancel' | 'to_requirement' | 'defer' | 'wake' | 'close' | 'drop'

export interface Step { title: string; state: Stage }
export interface Helper { id: string; active: boolean; steps: number; sec: number; last: string }
/** 正在执行时才有，对应 liveProgress 和 /activity。 */
export interface Live { steps: Step[]; helpers: Helper[]; files: string[]; said?: string }

/** 列表里的一张工单，对应 GET /api/inbox 的一项。 */
export interface Order {
  id: string
  title: string
  app: string
  source: Source
  person?: string
  /** 停在七个环节里的哪一个，从 0 数起。 */
  stage: number
  state: State
  label: string
  /** 正在做什么、为什么停、接下来会怎样，一句话。 */
  now: string
  /** 最近一次有动静的时刻；在跑的单是这一轮的开始。 */
  at: number
  round: number
  cost: number
  runner?: string
  live?: Live
  /** 停下的原因，多张单可以共用一个。 */
  fault?: string
  parent?: string
  seq?: number
  /** 拆成了子单，自己不占位置。 */
  split?: boolean
}

/** 同一个原因停下的单归成一处，对应 recovery 里的 cause 和 faultKey。 */
export interface Fault {
  id: string
  app: string
  stage: number
  state: 'waiting' | 'repairing' | 'stopped'
  title: string
  /** Shipbox 正在怎么处理，或者为什么停。 */
  text: string
  error?: string
  at: number
  /** 下一次自动去试的时刻。 */
  due?: number
  /** 缺了哪个环节的设置，补上就能恢复。 */
  fix?: { node: string; name: string }
}

export interface Delivery { sha: string; label: string; tone: Tone; stages: [string, Stage][] }
export type Entry =
  | { kind: 'say'; from: 'person' | 'us' | 'ai'; name: string; text: string; time: string; files?: string[] }
  | { kind: 'judge'; text: string; accept: string[]; model: string; sec: number; cost: number }
  | { kind: 'round'; n: number; trigger: string; runner: string; model: string; start: string; sec?: number; cost?: number; outcome: string; tone: Tone; note?: string; error?: string; deliveries: Delivery[]; notes?: [title: string, lines: string[]][] }
  | { kind: 'gap'; text: string }

export interface Child { id: string; seq: number; title: string; state: Stage; label: string; paths: string[]; after?: number }

/** 打开后才取的内容，对应 GET /api/work-orders/:id。 */
export interface Detail {
  id: string
  rail?: Stage[]
  shot?: string
  proof?: string
  proofNote?: string
  /** 报错的原文，来自 /api/errors/:fingerprint。 */
  raw?: { message: string; stack: string; count: number; routes: string[] }
  spent: { total: string; work?: string; wait?: string }
  triage: number
  rework: number
  retry: number
  story: Entry[]
  children?: Child[]
  facts: [name: string, value: string, copy?: boolean][]
  logs?: string[]
  linked?: { name: string; time: string; text: string }[]
}

export interface Choice { name: string; note?: string; best?: boolean; line: string; not?: boolean; say: string }
export interface Ask { id: string; q: string; why: string; choices: Choice[]; answer?: string }
/** 一条需求。ask：等你回答；ready：想清楚了；work：AI 在整理。 */
export interface Need {
  id: string
  title: string
  app: string
  state: 'ask' | 'ready' | 'work'
  from: string
  at: number
  cost: number
  goal: string
  done: string[]
  not: string[]
  /** 刚写进去的那一条，高亮一下。 */
  fresh?: string
  asks: Ask[]
  talk: { from: 'you' | 'ai'; text: string; time: string }[]
  quotes: { name: string; time: string; text: string }[]
}

export interface Stats {
  total: number
  alone: number
  hands: { id: string; title: string; app: string; did: string; why: string }[]
  tiles: { name: string; value: string; note: string }[]
  spans: { name: string; count: number }[]
  people: [string, number][]
  redo: { id: string; title: string; app: string; rounds: number; rework: number; retry: number; cost: number; lead: string }[]
  shipped: { id: string; title: string; app: string; time: string; cost: number }[]
}

export type Flip = 'check' | 'append' | 'answer' | 'noise' | 'shots' | 'fixBugs' | 'improve' | 'review' | 'autoShip' | 'recover' | 'heal' | 'repair'
/** 流程图里每一环能调的东西，对应 /api/policy。 */
export interface Rules {
  on: Record<Flip, boolean>
  pick: Record<string, string>
  num: Record<string, number>
  text: Record<string, string>
  /** 只在这个项目里改过的项。 */
  own: string[]
}
