// 设计稿用内存里的示例数据，接真实守护进程时只换这一个文件。
// orders → GET /api/inbox + /activity；detail → /api/work-orders/:id；act → 动作自带的 path 和 body；
// rules → /api/policy；stats → inbox.overview。
// 守护进程还没有的三样：按原因归好的故障（faults、retry）、需求的多轮对话（needs、answer、tell）、每一环的统计。
import type { ActionName, Detail, Entry, Fault, Flip, Live, Need, Order, Rules, Stats } from './types'
import * as sample from './sample'

const db = structuredClone({ orders: sample.orders, details: sample.details, faults: sample.faults, needs: sample.needs, rules: sample.rules, stats: sample.stats })
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))
async function read<T>(value: T, ms = 90): Promise<T> {
  await wait(ms)
  return structuredClone(value)
}
const find = (id: string) => db.orders.find((o) => o.id === id)!

let polls = 0
/** 每读几次，正在跑的工单往前走一步，好看出现场是活的。 */
function progress() {
  if (++polls % 6) return
  for (const { live } of db.orders) {
    const at = live?.steps.findIndex((s) => s.state === 'now') ?? -1
    if (!live || at < 0 || at >= live.steps.length - 1) continue
    live.steps[at]!.state = 'done'
    live.steps[at + 1]!.state = 'now'
  }
}
export function orders(): Promise<Order[]> {
  progress()
  return read(db.orders)
}
export const faults = (): Promise<Fault[]> => read(db.faults)
export const needs = (): Promise<Need[]> => read(db.needs)
export const stats = (): Promise<Stats> => read(db.stats)
export const rules = (app: string): Promise<Rules> => read(db.rules[app] ?? db.rules['']!, 60)

export function detail(id: string): Promise<Detail | undefined> {
  const known = db.details.find((d) => d.id === id)
  if (known) return read(known)
  const order = db.orders.find((o) => o.id === id)
  if (!order) return read(undefined)
  const [said, judged, page] = sample.brief[id] ?? ['', order.now, '/']
  const made: Detail = {
    id, triage: order.round ? 0.16 : order.cost, rework: 0, retry: 0, spent: { total: order.state === 'done' ? '18 分' : '等着' }, facts: [['页面', page], ['工单', id, true]],
    story: [
      ...(said ? [{ kind: 'say', from: 'person', name: order.person ?? '提交人', text: said, time: '' } satisfies Entry] : []),
      { kind: 'judge', text: judged, accept: [], model: 'haiku-5.5', sec: 0, cost: 0 },
      ...(order.fault === 'quota' ? [{ kind: 'round', n: 1, trigger: '首次处理', runner: 'codex', model: 'codex', start: '10:50', sec: 96, cost: order.cost, outcome: '额度用完', tone: 'wait', error: 'You have hit your usage limit', deliveries: [] } satisfies Entry] : [])
    ]
  }
  db.details.push(made)
  return read(made)
}

const fresh = (): Live => ({ helpers: [], files: [], steps: [{ title: '接上原来的进度', state: 'now' }, { title: '修改', state: 'todo' }, { title: '跑检查', state: 'todo' }] })
const idle = { live: undefined, fault: undefined }
const begin = (label = '修改中', now = '刚开始'): Partial<Order> => ({ ...idle, stage: 3, state: 'run', label, now, at: Date.now(), live: fresh() })

/** 操作之后工单会变成什么样。界面先按它显示，再用服务端的结果对齐。 */
export function effect(order: Order, name: ActionName): Partial<Order> | undefined {
  const at = Date.now()
  switch (name) {
    case 'run': return { ...begin(order.state === 'done' ? '返工中' : '接着做'), round: order.round + 1 }
    case 'handback': return { ...begin('接着做', '你交还了，先看你改过什么'), round: order.round + 1 }
    case 'note': return ['run', 'hand', 'queue'].includes(order.state) ? undefined : { ...begin('接着做', '按你的话接着做'), round: order.round + 1 }
    case 'takeover': return { ...idle, state: 'hand', label: '你在处理', now: '接手窗口开着', at }
    case 'cancel': return { ...idle, state: 'later', label: '已中止', now: '你中止了', at }
    case 'defer': return { ...idle, state: 'later', label: '已搁置', now: '你先放着', at }
    case 'wake': return { ...idle, state: 'queue', label: '排队', now: '刚放回来', at }
    case 'close': return { ...idle, state: 'done', label: '已解决', now: '你标为已解决', at }
    case 'drop': return { ...idle, state: 'done', label: '不处理', now: '你关掉了', at }
  }
}

export async function act(id: string, name: ActionName, text = ''): Promise<void> {
  await wait(300)
  const order = find(id)
  const item = db.details.find((d) => d.id === id)
  const next = effect(order, name)
  Object.assign(order, next)
  tidy()
  if (name === 'to_requirement') {
    db.orders.splice(db.orders.indexOf(order), 1)
    db.needs.unshift({ id, title: order.title, app: order.app, state: 'work', from: '你从工单转来的', at: Date.now(), cost: order.cost, goal: order.now, done: [], not: [], asks: [], quotes: [], talk: [{ from: 'ai', text: '收到，正在把经过整理成需求。', time: '刚刚' }] })
  }
  if (!item) return
  if (text) item.story.push({ kind: 'say', from: name === 'note' ? 'ai' : 'us', name: name === 'note' ? '你告诉 AI' : '你', text, time: '刚刚' })
  if (next?.live) item.story.push({ kind: 'round', n: order.round, trigger: '你点了接着做', runner: order.runner ?? 'claude', model: order.runner === 'codex' ? 'codex' : 'sonnet-5.6', start: '刚刚', outcome: '修改中', tone: 'run', deliveries: [] })
  if (next) item.rail = undefined
}

/** 没有单再受影响的故障就不用显示了。 */
function tidy() {
  db.faults = db.faults.filter((f) => db.orders.some((o) => o.fault === f.id))
}
/** 先放一单去试，过几秒通了再放其余的。位置不够的排队。 */
export async function retry(id: string): Promise<void> {
  await wait(300)
  const [first, ...rest] = db.orders.filter((o) => o.fault === id)
  const fault = db.faults.find((f) => f.id === id)
  if (!first || !fault) return
  if (id === 'unknown') {
    Object.assign(first, { ...idle, state: 'done', label: '已上线', now: '线上已经是新版', at: Date.now() })
    const item = db.details.find((d) => d.id === first.id)
    if (item) item.rail = undefined
    return tidy()
  }
  Object.assign(first, begin('接着做', '先放它去试'), { round: first.round + 1 })
  Object.assign(fault, { state: 'waiting', due: undefined, text: '正在用 1 单去试，通了就放其余的。' })
  tidy()
  setTimeout(() => {
    for (const o of rest) Object.assign(o, idle, { state: 'queue', label: '排队', now: '故障恢复了，等位置', at: Date.now() })
    tidy()
  }, 6000)
}

const need = (id: string) => db.needs.find((n) => n.id === id)!
export async function answer(id: string, ask: string, choice: string): Promise<void> {
  await wait(700)
  const n = need(id)
  const a = n.asks.find((x) => x.id === ask)!
  const c = a.choices.find((x) => x.name === choice)!
  a.answer = choice
  n[c.not ? 'not' : 'done'].push(c.line)
  n.fresh = c.line
  n.talk.push({ from: 'you', text: choice, time: '刚刚' })
  const left = n.asks.filter((x) => !x.answer).length
  n.talk.push({ from: 'ai', text: left ? `${c.say}还有 ${left} 个问题。` : `${c.say}都清楚了，可以开工。`, time: '刚刚' })
  if (!left) n.state = 'ready'
  n.at = Date.now()
}
export async function tell(id: string, text: string): Promise<void> {
  await wait(900)
  const n = need(id)
  n.talk.push({ from: 'you', text, time: '刚刚' }, { from: 'ai', text: '写进「做成什么样」了。你看这样说对不对，不对就直接告诉我。', time: '刚刚' })
  n.done.push(text)
  n.fresh = text
  n.at = Date.now()
}
export async function start(id: string): Promise<void> {
  await wait(400)
  const n = need(id)
  for (const a of n.asks) if (!a.answer) { const best = a.choices.find((c) => c.best) ?? a.choices[0]!; n.done.push(best.line) }
  db.needs.splice(db.needs.indexOf(n), 1)
  db.orders.unshift({ id, title: n.title, app: n.app, source: '需求', stage: 3, state: 'queue', label: '排队', now: '需求已定，等位置', at: Date.now(), round: 0, cost: n.cost, runner: 'claude' })
  db.details.push({ id, triage: n.cost, rework: 0, retry: 0, spent: { total: '刚开始' }, facts: [['工单', id, true]], story: [{ kind: 'judge', text: n.goal, accept: n.done, model: '你和 AI 一起定的', sec: 0, cost: 0 }] })
}

export interface Patch { on?: Partial<Record<Flip, boolean>>; pick?: Record<string, string>; num?: Record<string, number>; text?: Record<string, string> }
export async function save(app: string, patch: Patch): Promise<void> {
  await wait(200)
  const base = (db.rules[app] ??= structuredClone(db.rules['']!))
  for (const key of ['on', 'pick', 'num', 'text'] as const) {
    Object.assign(base[key], patch[key])
    if (app) base.own = [...new Set([...base.own, ...Object.keys(patch[key] ?? {})])]
  }
  if (patch.text?.live) await retry('unknown')
}
