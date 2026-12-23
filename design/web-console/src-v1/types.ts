export type Bucket = 'actionable' | 'active' | 'waiting' | 'requirements' | 'deferred' | 'archived'
export type Tone = 'wait' | 'fail' | 'run' | 'done' | 'quiet'
export type ActionName = 'run' | 'ship' | 'cancel' | 'reply' | 'note' | 'close' | 'drop' | 'defer' | 'wake' | 'to_requirement' | 'develop' | 'triage'

/** 列表里的一张工单，对应 GET /api/inbox 的一项。 */
export interface Order {
  id: string
  title: string
  bucket: Bucket
  /** 当前状态，两到六个字。 */
  label: string
  tone: Tone
  app: string
  person: string
  day: string
  time: string
  /** 执行中的最近一步。 */
  activity?: string
  /** 执行开始到现在的秒数。 */
  elapsed?: number
  available: ActionName[]
}

export type Stage = 'done' | 'now' | 'fail' | 'todo' | 'skip'
export interface Message { from: 'person' | 'us' | 'ai'; text: string; time: string }
export interface Action { name: ActionName; blocked?: string }

/** 打开后才取的内容，对应 GET /api/work-orders/:id。 */
export interface Detail {
  id: string
  /** 收到、判断、修改、检查、合入、上线。需求没有这一条。 */
  rail?: Stage[]
  messages: Message[]
  shot?: string
  proof?: string
  issue?: string
  verdict?: string
  plan?: { title: string; state: Stage }[]
  change?: { text: string; files: [path: string, add: number, del: number][]; checks: string }
  facts: [string, string][]
  actions: Action[]
}
