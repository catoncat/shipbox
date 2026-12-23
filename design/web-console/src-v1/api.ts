// 设计稿用内存里的示例数据。接真实守护进程时只换这一个文件：
// inbox → GET /api/inbox，detail → GET /api/work-orders/:id，act → POST 动作自带的 path 和 body。
import type { ActionName, Detail, Order } from './types'
import * as sample from './sample'

const orders = structuredClone(sample.orders)
const details = structuredClone(sample.details)
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))

export async function inbox(): Promise<Order[]> {
  await wait(120)
  return structuredClone(orders)
}

export async function detail(id: string): Promise<Detail> {
  await wait(90)
  return structuredClone(details.find((d) => d.id === id)!)
}

/** 操作之后工单会变成什么样。界面先按它显示，再用服务端的结果对齐。 */
export const outcome: Partial<Record<ActionName, Partial<Order>>> = {
  run: { bucket: 'active', label: '修复中', tone: 'run', activity: '正在准备独立工作区', elapsed: 0, available: ['note', 'cancel', 'reply'] },
  develop: { bucket: 'active', label: '修复中', tone: 'run', activity: '正在准备独立工作区', elapsed: 0, available: ['note', 'cancel', 'reply'] },
  ship: { bucket: 'archived', label: '已上线', tone: 'done', available: ['run', 'reply'] },
  cancel: { bucket: 'actionable', label: '已中止', tone: 'wait', activity: undefined, elapsed: undefined, available: ['run', 'reply', 'close', 'defer', 'drop'] },
  close: { bucket: 'archived', label: '人工已结单', tone: 'quiet', available: ['run', 'reply'] },
  drop: { bucket: 'archived', label: '不处理', tone: 'quiet', available: ['run', 'reply'] },
  defer: { bucket: 'deferred', label: '已搁置', tone: 'quiet', available: ['wake', 'reply', 'close', 'drop'] },
  wake: { bucket: 'actionable', label: '待复核', tone: 'wait', available: ['run', 'reply', 'close', 'defer', 'drop'] },
  to_requirement: { bucket: 'requirements', label: '已收录', tone: 'quiet', available: ['develop', 'reply', 'defer', 'drop'] }
}

export async function act(id: string, name: ActionName, text = ''): Promise<void> {
  await wait(name === 'ship' ? 1400 : 350)
  const order = orders.find((o) => o.id === id)!
  const item = details.find((d) => d.id === id)!
  Object.assign(order, outcome[name])
  if (name === 'reply' || name === 'note') item.messages.push({ from: name === 'note' ? 'ai' : 'us', text, time: '刚刚' })
  if (name === 'run' || name === 'develop') {
    item.rail = ['done', 'done', 'now', 'todo', 'todo', 'todo']
    item.plan = [{ title: '准备独立工作区', state: 'now' }, { title: '重现问题', state: 'todo' }, { title: '修改并跑检查', state: 'todo' }]
    item.issue = item.change = item.proof = undefined
    item.actions = [{ name: 'cancel' }]
  }
  if (name === 'ship') item.rail = item.rail!.map(() => 'done')
  if (name === 'cancel') {
    item.rail = ['done', 'done', 'todo', 'todo', 'todo', 'todo']
    item.plan = undefined
  }
  if (name !== 'run' && name !== 'develop') item.actions = order.available.filter((n) => n !== 'reply' && n !== 'note').map((n) => ({ name: n }))
}
