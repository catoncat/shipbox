import {
  action, createContext, createMemo, createOptimisticStore, createSignal, onSettled, refresh, useContext, type ParentProps
} from 'solid-js'
import * as api from './api'
import type { ActionName, Bucket, Detail, Order } from './types'

export const buckets: { id: Bucket; name: string; icon: string; empty: string }[] = [
  { id: 'actionable', name: '待办', icon: 'inbox', empty: '都处理完了' },
  { id: 'active', name: '进行中', icon: 'activity', empty: '没有在跑的任务' },
  { id: 'waiting', name: '等补充', icon: 'message', empty: '没有在等回复的' },
  { id: 'requirements', name: '需求池', icon: 'layers', empty: '还没有需求' },
  { id: 'deferred', name: '已搁置', icon: 'pause', empty: '没有搁置的' },
  { id: 'archived', name: '已归档', icon: 'archive', empty: '还没有归档' }
]

/** 菜单也按这个顺序排，推进的在前，放弃的在最后。 */
export const verbs: Record<ActionName, { name: string; icon: string; said: string }> = {
  ship: { name: '合入并上线', icon: 'up', said: '已上线' },
  run: { name: '开始修复', icon: 'play', said: '已开始修复' },
  develop: { name: '转为开发', icon: 'play', said: '已转为开发' },
  wake: { name: '重新处理', icon: 'redo', said: '已放回待办' },
  reply: { name: '回复', icon: 'message', said: '已回复' },
  note: { name: '补充要求', icon: 'message', said: '已转告 AI' },
  triage: { name: '重新判断', icon: 'redo', said: '正在重新判断' },
  to_requirement: { name: '转入需求池', icon: 'layers', said: '已转入需求池' },
  close: { name: '标记已解决', icon: 'check', said: '已结单' },
  defer: { name: '先搁置', icon: 'pause', said: '已搁置' },
  cancel: { name: '中止运行', icon: 'x', said: '已中止' },
  drop: { name: '不处理', icon: 'ban', said: '已归档' }
}
const rank = Object.keys(verbs)
export const byRank = (a: { name: ActionName }, b: { name: ActionName }) => rank.indexOf(a.name) - rank.indexOf(b.name)
/** 同一个「执行」，做过一遍之后要换个说法。 */
export const verbFor = (o: Order, name: ActionName) =>
  name !== 'run' ? verbs[name].name : o.bucket === 'archived' ? '发起返工' : o.tone === 'fail' ? '重新处理' : o.available.includes('ship') ? '重新修改' : verbs.run.name
/** 每张工单只突出一个下一步，按这个顺序取第一个能做的。 */
const lead: ActionName[] = ['ship', 'develop', 'run', 'wake']
export const primary = (o: Order) => (o.bucket === 'archived' || o.bucket === 'waiting' ? undefined : lead.find((n) => o.available.includes(n)))

interface Notice { text: string; fail?: boolean; follow?: Order }

function createConsole() {
  const [orders, setOrders] = createOptimisticStore<Order[]>(() => api.inbox(), [], { key: 'id' })
  const [bucket, setBucket] = createSignal<Bucket>('actionable')
  const [app, setApp] = createSignal('')
  const [query, setQuery] = createSignal('')
  const [picked, setPicked] = createSignal('')
  /** 手机上详情盖在列表上面。 */
  const [opened, setOpened] = createSignal(false)
  const [notice, setNotice] = createSignal<Notice>()
  const [look, setLook] = createSignal<'auto' | 'light' | 'dark'>('auto')
  const [fill, setFill] = createSignal<'blue' | 'ink'>('blue')

  const inApp = createMemo(() => orders.filter((o) => !app() || o.app === app()))
  const shown = createMemo(() => {
    const words = query().trim().toLowerCase()
    return inApp().filter((o) => (words ? [o.title, o.person, o.id, o.label].join(' ').toLowerCase().includes(words) : o.bucket === bucket()))
  })
  const days = createMemo(() => [...new Set(shown().map((o) => o.day))])
  const current = createMemo(() => shown().find((o) => o.id === picked()) ?? shown()[0])
  const currentId = createMemo(() => current()?.id)
  const [opening, setOpening] = createOptimisticStore<{ item?: Detail }>(async () => {
    const id = currentId()
    return { item: id ? await api.detail(id) : undefined }
  }, {})
  const detail = () => opening.item
  const count = (id: Bucket) => inApp().filter((o) => o.bucket === id).length
  const apps = createMemo(() => [...new Set(orders.map((o) => o.app))].sort())

  let timer = 0
  function say(next: Notice) {
    clearTimeout(timer)
    setNotice(next)
    timer = window.setTimeout(() => setNotice(undefined), 4200)
  }

  const send = action(function* (id: string, name: ActionName, text?: string) {
    const next = name === 'ship' ? { label: '正在上线', tone: 'run' as const } : api.outcome[name]
    if (next)
      setOrders((list) => {
        const order = list.find((o) => o.id === id)
        if (order) Object.assign(order, next)
      })
    if (text) setOpening((o) => { o.item?.messages.push({ from: name === 'note' ? 'ai' : 'us', text, time: '刚刚' }) })
    yield api.act(id, name, text)
    refresh(orders)
    refresh(opening)
  })
  async function run(order: Order, name: ActionName, text?: string) {
    const { id, title, bucket: from } = order
    try {
      await send(id, name, text)
      const to = api.outcome[name]?.bucket
      say({ text: verbs[name].said, follow: to && to !== from ? { ...order, id, title, bucket: to } : undefined })
      return true
    } catch (error) {
      say({ text: error instanceof Error ? error.message : '没有完成，请重试', fail: true })
      return false
    }
  }

  function visit(id: Bucket) {
    setQuery('')
    setPicked('')
    setOpened(false)
    setBucket(id)
  }
  function open(order: Order) {
    if (order.bucket !== bucket() && !query()) setBucket(order.bucket)
    setPicked(order.id)
    setOpened(true)
  }

  // 守护进程没有事件流，隔几秒安静地重读一次；同一张工单按 id 对齐，不重建整行。
  onSettled(() => {
    const poll = setInterval(() => document.hidden || refresh(orders), 8000)
    return () => clearInterval(poll)
  })

  return {
    orders, shown, days, count, apps, current, currentId, detail, bucket, visit, app, setApp, query, setQuery,
    open, opened, close: () => setOpened(false), notice, dismiss: () => setNotice(undefined), run, look, setLook, fill, setFill
  }
}

const Console = createContext<ReturnType<typeof createConsole>>()
export const useConsole = () => useContext(Console)
export const ConsoleProvider = (props: ParentProps) => <Console value={createConsole()}>{props.children}</Console>
