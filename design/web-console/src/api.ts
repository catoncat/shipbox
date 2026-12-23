// 设计稿用内存里的示例数据，接真实守护进程时只换这一个文件。
// inbox → GET /api/inbox + 执行中工单的 /activity；detail → /api/work-orders/:id；act → 动作自带的 path 和 body；
// faults → /api/errors；finds → /api/observations；stats → inbox.overview；rules → /api/policy；health → /api/health。
import type { ActionName, After, Detail, Fault, Find, Health, Live, Order, Rules, Stats, Switch } from './types'
import * as sample from './sample'

const db = structuredClone({ orders: sample.orders, details: sample.details, faults: sample.faults, finds: sample.finds, rules: sample.rules, health: sample.health })
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))
async function read<T>(value: T, ms = 90): Promise<T> {
  await wait(ms)
  return structuredClone(value)
}

let polls = 0
/** 每读三次，正在跑的工单往前走一步，好看出现场是活的。 */
function progress() {
  if (++polls % 3) return
  for (const { live } of db.orders) {
    const at = live?.steps.findIndex((s) => s.state === 'now') ?? -1
    if (!live || at < 0 || at >= live.steps.length - 1) continue
    live.steps[at]!.state = 'done'
    live.steps[at + 1]!.state = 'now'
  }
}
export function inbox(): Promise<Order[]> {
  progress()
  return read(db.orders, 120)
}
export const detail = (id: string): Promise<Detail | undefined> => read(db.details.find((d) => d.id === id))
export const faults = (): Promise<Fault[]> => read(db.faults)
export const finds = (): Promise<Find[]> => read(db.finds)
export const stats = (): Promise<Stats> => read(sample.stats)
export const health = (): Promise<Health> => read(db.health, 60)
export const rules = (app: string): Promise<Rules> => read(db.rules[app] ?? db.rules['']!)

const fresh = (): Live => ({ since: Date.now(), helpers: [], files: [], steps: [{ title: '准备独立工作区', state: 'now' }, { title: '重现问题', state: 'todo' }, { title: '修改并跑检查', state: 'todo' }, { title: '写更新说明', state: 'todo' }] })
const idle = { live: undefined, queue: undefined, hold: undefined, why: undefined }
const start = (): Partial<Order> => ({ ...idle, bucket: 'active', label: '执行中', tone: 'run', live: fresh(), available: ['note', 'cancel', 'reply'] })

/** 操作之后工单会变成什么样。界面先按它显示，再用服务端的结果对齐。 */
export const outcome: Partial<Record<ActionName, () => Partial<Order>>> = {
  run: start,
  develop: start,
  handback: start,
  takeover: () => ({ ...idle, bucket: 'active', label: '你在处理', tone: 'quiet', available: ['handback', 'reply', 'close'] }),
  ship: () => ({ ...idle, bucket: 'archived', label: '已上线', tone: 'done', available: ['run', 'reply'] }),
  split: () => ({ ...idle, bucket: 'active', label: '子单 0/2', tone: 'run', available: ['reply'] }),
  cancel: () => ({ ...idle, bucket: 'actionable', label: '已中止', tone: 'wait', available: ['run', 'reply', 'close', 'defer', 'drop'] }),
  close: () => ({ ...idle, bucket: 'archived', label: '人工结单', tone: 'quiet', available: ['run', 'reply'] }),
  drop: () => ({ ...idle, bucket: 'archived', label: '不处理', tone: 'quiet', available: ['run', 'reply'] }),
  defer: () => ({ ...idle, bucket: 'deferred', label: '已搁置', tone: 'quiet', available: ['wake', 'reply', 'close', 'drop'] }),
  wake: () => ({ ...idle, bucket: 'actionable', label: '待决定', tone: 'wait', hold: 'decide', why: '刚从搁置里放回来', available: ['run', 'reply', 'close', 'defer', 'drop'] }),
  to_feedback: () => ({ ...idle, bucket: 'actionable', label: '待派发', tone: 'wait', hold: 'decide', why: '刚从需求池转来，还没派给 AI', available: ['run', 'reply', 'to_requirement', 'close', 'defer', 'drop'] }),
  to_requirement: () => ({ ...idle, bucket: 'requirements', label: '已收录', tone: 'quiet', topic: '新收录', available: ['develop', 'reply', 'defer', 'drop'] })
}

/** 停着的工单收到你的话就接着做；正在跑的只补充要求；回复按「发送后」改状态。 */
export function effect(order: Order, name: ActionName, after: After = ''): Partial<Order> | undefined {
  if (name === 'note') return order.live ? undefined : start()
  if (name !== 'reply' || !after) return outcome[name]?.()
  return after === 'resolved' ? outcome.close!() : { ...idle, bucket: 'waiting', label: '等提交人补充', tone: 'quiet', available: ['run', 'reply', 'close', 'defer', 'drop'] }
}

export async function act(id: string, name: ActionName, text = '', after: After = ''): Promise<void> {
  await wait(name === 'ship' ? 1400 : 350)
  const order = db.orders.find((o) => o.id === id)!
  const item = db.details.find((d) => d.id === id)
  const next = effect(order, name, after)
  Object.assign(order, next)
  if (!item) return
  if (name === 'reply' || name === 'note') item.story.push({ kind: 'say', from: name === 'note' ? 'ai' : 'us', name: name === 'note' ? '你告诉 AI' : '你', text, time: '刚刚' })
  if (!next) return
  item.now = item.plan = undefined
  if (order.live) {
    order.round += 1
    order.trigger = name === 'note' ? '你补充了要求' : item.story.some((e) => e.kind === 'round') ? '再次派发' : '首次处理'
    item.rail = ['done', 'done', 'now', 'todo', 'todo', 'todo']
    item.story.push({ kind: 'round', n: order.round, trigger: order.trigger, runner: 'claude', model: 'sonnet-5.6', start: '刚刚', outcome: '执行中', tone: 'run', deliveries: [] })
  }
  if (name === 'takeover') item.now = { title: '你在处理这张单', text: 'AI 已经停下。改完后可以交还，它会接着检查和上线。', tone: 'run', lead: 'handback', second: 'close' }
  if (name === 'ship') {
    item.rail = item.rail?.map(() => 'done')
    item.now = { title: '已上线', text: '改动已并入主代码并完成部署，提交人会收到通知。', tone: 'done' }
  }
  item.actions = order.available.filter((n) => n !== 'reply' && n !== 'note').map((n) => ({ name: n }))
}

export async function settle(kind: 'faults' | 'finds', id: string): Promise<void> {
  await wait(300)
  const list: { id: string }[] = db[kind]
  list.splice(list.findIndex((x) => x.id === id), 1)
}

export async function save(app: string, patch: { switches?: Partial<Record<Switch, boolean>>; workers?: number; models?: Record<string, string>; mode?: Rules['mode']; runner?: string }): Promise<void> {
  await wait(260)
  const base = (db.rules[app] ??= structuredClone(db.rules['']!))
  Object.assign(base.switches, patch.switches)
  Object.assign(base.models, patch.models)
  if (patch.mode) base.mode = patch.mode
  if (patch.runner) base.runner = patch.runner
  if (patch.workers) for (const rules of Object.values(db.rules)) rules.workers = patch.workers
  if (app) base.own = [...new Set([...base.own, ...Object.keys(patch.switches ?? {}), ...Object.keys(patch.models ?? {})])]
}
