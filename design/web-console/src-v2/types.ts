export type Place = 'live' | 'orders' | 'needs' | 'errors' | 'finds' | 'stats' | 'rules'
export type Bucket = 'actionable' | 'active' | 'waiting' | 'deferred' | 'archived' | 'requirements'
export type Tone = 'wait' | 'fail' | 'run' | 'done' | 'quiet'
export type Stage = 'done' | 'now' | 'fail' | 'todo' | 'skip'
export type ActionName =
  | 'ship' | 'run' | 'develop' | 'wake' | 'reply' | 'note' | 'triage' | 'research' | 'digest'
  | 'takeover' | 'handback' | 'to_requirement' | 'close' | 'defer' | 'cancel' | 'drop' | 'split' | 'heal' | 'check' | 'to_feedback' | 'follow_up'

export interface Step { title: string; state: Stage }
export interface Helper { id: string; active: boolean; steps: number; sec: number; last: string }
/** 正在执行时才有，对应 liveProgress 和 /activity。 */
export interface Live { since: number; steps: Step[]; helpers: Helper[]; files: string[]; said?: string }

/** 停下来的原因，现场页按它分组。 */
export type Hold = 'ship' | 'decide' | 'split' | 'fail'

/** 列表里的一张工单，对应 GET /api/inbox 的一项。 */
export interface Order {
  id: string
  title: string
  bucket: Bucket
  label: string
  tone: Tone
  app: string
  person: string
  day: string
  time: string
  /** 停在哪、为什么，一句话。 */
  why?: string
  hold?: Hold
  round: number
  trigger?: string
  model?: string
  cost: number
  live?: Live
  /** 排队的原因。 */
  queue?: string
  parent?: string
  seq?: number
  topic?: string
  available: ActionName[]
}

/** 一次交付尝试。并入、推送、上线是三件事，分开记。 */
export interface Delivery { sha: string; label: string; tone: Tone; stages: [string, Stage][] }

export type Entry =
  | { kind: 'say'; from: 'person' | 'us' | 'ai'; name: string; text: string; time: string; files?: string[] }
  | { kind: 'judge'; text: string; accept: string[]; model: string; sec: number; cost: number }
  | { kind: 'round'; n: number; trigger: string; runner: string; model: string; start: string; sec?: number; cost?: number; outcome: string; tone: Tone; note?: string; error?: string; deliveries: Delivery[]; notes?: [title: string, lines: string[]][] }
  | { kind: 'gap'; text: string }

export interface Child { id: string; seq: number; title: string; state: Stage; label: string; paths: string[]; after?: number }
export interface PlanItem { key: string; to: 'spawn' | 'backlog' | 'link'; title: string; accept?: string; paths?: string[]; after?: string; reason?: string }
export interface Action { name: ActionName; blocked?: string }

/** 打开后才取的内容，对应 GET /api/work-orders/:id。 */
/** 回复发出后工单改成什么状态，空着就不改。 */
export type After = '' | 'needs_info' | 'resolved'

export interface Detail {
  id: string
  rail?: Stage[]
  now?: { title: string; text: string; tone: Tone; lead?: ActionName; second?: ActionName }
  shot?: string
  proof?: string
  proofNote?: string
  spend: { triage: number; work: number; own: number }
  spent: { total: string; work?: string; wait?: string }
  rework: number
  retry: number
  story: Entry[]
  children?: { mode: string; items: Child[] }
  plan?: { why: string; items: PlanItem[] }
  need?: { brief: string; people: string[]; related: [id: string, title: string][]; draft?: string; digest: string }
  facts: [name: string, value: string, copy?: boolean][]
  logs?: string[]
  linked?: { name: string; time: string; text: string }[]
  actions: Action[]
}

export interface Fault { id: string; app: string; from: '页面' | '服务端'; message: string; stack: string; routes: string[]; count: number; seen: string; release: string }
export interface Find { id: string; app: string; from: string; title: string; text: string; route: string; time: string; order?: string }

export interface Stats {
  /** 收到、点开、建成、想公用的人数。 */
  people: [string, number][]
  tiles: { name: string; value: string; note: string }[]
  spans: { name: string; count: number }[]
  redo: { id: string; title: string; app: string; rounds: number; rework: number; retry: number; cost: number; lead: string }[]
  shipped: { id: string; title: string; app: string; time: string; cost: number; own: number; shots: number }[]
}

export type Switch = 'autoShip' | 'review' | 'fixBugs' | 'improve' | 'answer' | 'noise' | 'shots' | 'heal' | 'append'
export interface Rules {
  mode: 'notify' | 'triage' | 'direct'
  runner: string
  switches: Record<Switch, boolean>
  workers: number
  models: Record<string, string>
  /** 没有单价的模型按兜底价估算。 */
  prices: { match: string; set?: string[] }[]
  skills: [route: string, names: string][]
  /** 只在这个项目里改过的项。 */
  own: string[]
}
export interface Health { connected: boolean; heal?: { app: string; error: string; orders: string[]; since: string } }
