import {
  action, createContext, createMemo, createOptimisticStore, createSignal, onSettled, refresh, useContext, type ParentProps
} from 'solid-js'
import * as api from './api'
import type { ActionName, After, Bucket, Detail, Fault, Find, Health, Hold, Order, Place, Rules, Switch, Tone } from './types'

export const places: { id: Place; name: string; icon: string }[] = [
  { id: 'live', name: '现场', icon: 'activity' },
  { id: 'orders', name: '工单', icon: 'inbox' },
  { id: 'needs', name: '需求池', icon: 'layers' },
  { id: 'errors', name: '报错', icon: 'bug' },
  { id: 'finds', name: '线索', icon: 'bulb' },
  { id: 'stats', name: '交付', icon: 'chart' },
  { id: 'rules', name: '自动化', icon: 'gear' }
]
export const buckets: { id: Bucket; name: string; empty: string }[] = [
  { id: 'actionable', name: '待办', empty: '没有停着的工单' },
  { id: 'active', name: '进行中', empty: '没有在跑的工单' },
  { id: 'waiting', name: '等补充', empty: '没有在等回复的' },
  { id: 'deferred', name: '搁置', empty: '没有搁置的' },
  { id: 'archived', name: '归档', empty: '还没有归档' }
]
export const holds: { id: Hold; name: string; icon: string; tone: Tone }[] = [
  { id: 'ship', name: '没能自动上线', icon: 'up', tone: 'wait' },
  { id: 'decide', name: '要你决定', icon: 'help', tone: 'wait' },
  { id: 'split', name: '拆分方案待确认', icon: 'split', tone: 'wait' },
  { id: 'fail', name: '执行出错', icon: 'alert', tone: 'fail' }
]

/** 菜单也按这个顺序排，推进的在前，放弃的在最后。 */
export const verbs: Record<ActionName, { name: string; icon: string; said: string }> = {
  ship: { name: '让它上线', icon: 'up', said: '已上线' },
  split: { name: '按这个方案拆', icon: 'split', said: '已拆成子单' },
  run: { name: '开始处理', icon: 'play', said: '已派给 AI' },
  develop: { name: '转为开发', icon: 'play', said: '已转为开发' },
  wake: { name: '放回待办', icon: 'redo', said: '已放回待办' },
  research: { name: '先做预研', icon: 'search', said: '预研已开始' },
  digest: { name: '重新整理', icon: 'redo', said: '正在重新整理' },
  reply: { name: '回复', icon: 'message', said: '已回复' },
  note: { name: '告诉 AI 怎么做', icon: 'message', said: '已转告 AI' },
  check: { name: '核查后答复', icon: 'search', said: '正在核查' },
  to_feedback: { name: '转成工单，先不派', icon: 'inbox', said: '已转成工单' },
  heal: { name: '让 AI 查环境问题', icon: 'wrench', said: '已开始排障' },
  takeover: { name: '我来接手', icon: 'user', said: '已打开接手窗口' },
  follow_up: { name: '另开窗口跟进', icon: 'user', said: '已打开跟进窗口' },
  handback: { name: '交还给 AI', icon: 'play', said: '已交还，AI 接着处理' },
  triage: { name: '重新判断', icon: 'redo', said: '正在重新判断' },
  to_requirement: { name: '转入需求池', icon: 'layers', said: '已转入需求池' },
  close: { name: '标记已解决', icon: 'check', said: '已结单' },
  defer: { name: '先搁置', icon: 'pause', said: '已搁置' },
  cancel: { name: '中止运行', icon: 'x', said: '已中止' },
  drop: { name: '不处理', icon: 'ban', said: '已归档' }
}
const rank = Object.keys(verbs)
export const byRank = (a: { name: ActionName }, b: { name: ActionName }) => rank.indexOf(a.name) - rank.indexOf(b.name)
/** 同一个「执行」，要看工单停在哪里换说法。 */
export const verbFor = (o: Order, name: ActionName) =>
  name !== 'run' ? verbs[name].name
    : o.bucket === 'archived' ? '发起返工'
      : o.hold === 'split' ? '不拆，直接做'
        : o.available.includes('ship') ? '退回重改'
          : o.tone === 'fail' ? '再试一次' : verbs.run.name

export const money = (n: number) => `¥${n.toFixed(2)}`
export function span(sec: number) {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return `${s} 秒`
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`
}

interface Notice { text: string; fail?: boolean; follow?: Order }
const phone = matchMedia('(width < 44rem)')
const listed: Place[] = ['orders', 'needs', 'errors', 'finds']

function createConsole() {
  const [orders, setOrders] = createOptimisticStore<Order[]>(() => api.inbox(), [], { key: 'id' })
  const [faults, setFaults] = createOptimisticStore<Fault[]>(() => api.faults(), [], { key: 'id' })
  const [finds, setFinds] = createOptimisticStore<Find[]>(() => api.finds(), [], { key: 'id' })
  const [health] = createOptimisticStore<{ now?: Health }>(async () => ({ now: await api.health() }), {})
  const [place, setPlace] = createSignal<Place>('live')
  const [bucket, setBucket] = createSignal<Bucket>('actionable')
  const [app, setApp] = createSignal('')
  const [query, setQuery] = createSignal('')
  const [picked, setPicked] = createSignal('')
  /** 手机上详情盖在页面上面。 */
  const [opened, setOpened] = createSignal(false)
  const [notice, setNotice] = createSignal<Notice>()
  const [look, setLook] = createSignal<'auto' | 'light' | 'dark'>('auto')
  /** 守护进程没在运行：保留最后一次读到的内容。 */
  const [offline, setOffline] = createSignal(false)
  /** 全页共用一个秒表，每张卡片不各开一个。 */
  const [now, setNow] = createSignal(Date.now())

  const mine = <T extends { app: string }>(list: readonly T[]) => list.filter((x) => !app() || x.app === app())
  const inApp = createMemo(() => mine(orders))
  const hits = (text: string) => text.toLowerCase().includes(query().trim().toLowerCase())
  /** 子单紧跟在母单后面。 */
  const family = (list: Order[]) => list.filter((o) => !o.parent || !list.some((p) => p.id === o.parent)).flatMap((o) => [o, ...list.filter((x) => x.parent === o.id)])
  const later = (day: string) => (day === '今天' ? '3' : day === '昨天' ? '2' : `1${day}`)
  const shown = createMemo(() => family(inApp().filter((o) => {
    if (query().trim()) return hits([o.title, o.person, o.id, o.label].join(' ')) && (o.bucket === 'requirements') === (place() === 'needs')
    return o.bucket === (place() === 'needs' ? 'requirements' : bucket())
  }).sort((a, b) => (place() === 'needs' ? 0 : later(b.day).localeCompare(later(a.day))))))
  const signals = createMemo<(Fault | Find)[]>(() => (place() === 'errors' ? mine(faults).filter((x) => hits(x.message)) : mine(finds).filter((x) => hits(x.title))))
  const isSignal = () => place() === 'errors' || place() === 'finds'
  const current = createMemo(() => (isSignal() ? undefined : listed.includes(place()) ? shown().find((o) => o.id === picked()) ?? shown()[0] : orders.find((o) => o.id === picked())))
  const currentId = createMemo(() => current()?.id)
  const signal = createMemo(() => (isSignal() ? signals().find((x) => x.id === picked()) ?? signals()[0] : undefined))
  const [opening, setOpening] = createOptimisticStore<{ item?: Detail }>(async () => {
    const id = currentId()
    return { item: id ? await api.detail(id) : undefined }
  }, {})
  const [ruling, setRuling] = createOptimisticStore<{ item?: Rules }>(async () => ({ item: await api.rules(app()) }), {})
  const count = (id: Bucket) => inApp().filter((o) => o.bucket === id).length
  const apps = createMemo(() => [...new Set(orders.map((o) => o.app))].sort())

  let timer = 0
  function say(next: Notice) {
    clearTimeout(timer)
    setNotice(next)
    timer = window.setTimeout(() => setNotice(undefined), 4200)
  }
  /** 执行一次写操作，成功返回 true，失败时说清原因。 */
  async function attempt(work: () => Promise<unknown>, done: Notice) {
    try {
      await work()
      say(done)
      return true
    } catch (error) {
      say({ text: error instanceof Error ? error.message : '没有完成，请重试', fail: true })
      return false
    }
  }

  const send = action(function* (from: Order, name: ActionName, text?: string, after?: After) {
    const { id } = from
    const next = name === 'ship' ? { label: '正在上线', tone: 'run' as const } : api.effect(from, name, after)
    if (next)
      setOrders((list) => {
        const order = list.find((o) => o.id === id)
        if (order) Object.assign(order, next)
      })
    if (text) setOpening((o) => { o.item?.story.push({ kind: 'say', from: name === 'note' ? 'ai' : 'us', name: name === 'note' ? '你告诉 AI' : '你', text, time: '刚刚' }) })
    yield api.act(id, name, text, after)
    refresh(orders)
    refresh(opening)
  })
  function run(order: Order, name: ActionName, text?: string, after?: After) {
    const to = api.effect(order, name, after)?.bucket
    const follow = to && to !== order.bucket ? { ...order, bucket: to } : undefined
    return attempt(() => send({ ...order }, name, text, after), { text: name === 'note' && !order.live ? '收到，AI 接着做' : verbs[name].said, follow })
  }

  const dismiss = action(function* (kind: 'faults' | 'finds', id: string) {
    const drop = (list: { id: string }[]) => { list.splice(list.findIndex((x) => x.id === id), 1) }
    if (kind === 'faults') setFaults(drop)
    else setFinds(drop)
    yield api.settle(kind, id)
    if (kind === 'faults') refresh(faults)
    else refresh(finds)
  })
  const settle = (kind: 'faults' | 'finds', id: string, said: string) => attempt(() => dismiss(kind, id), { text: said })

  const save = action(function* (patch: Parameters<typeof api.save>[1]) {
    const where = app()
    setRuling((r) => {
      if (!r.item) return
      if (patch.mode) r.item.mode = patch.mode
      if (patch.runner) r.item.runner = patch.runner
      Object.assign(r.item.switches, patch.switches)
      Object.assign(r.item.models, patch.models)
      if (patch.workers) r.item.workers = patch.workers
    })
    yield api.save(where, patch)
    refresh(ruling)
  })
  const flip = (name: Switch, on: boolean) => attempt(() => save({ switches: { [name]: on } }), { text: '已保存' })
  const assign = (role: string, model: string) => attempt(() => save({ models: { [role]: model } }), { text: '已保存，下一单生效' })
  const choose = (patch: { mode?: Rules['mode']; runner?: string }) => attempt(() => save(patch), { text: '已保存，下一单生效' })
  const resize = (workers: number) => attempt(() => save({ workers }), { text: `最多同时跑 ${workers} 个` })

  function visit(to: Place, within?: Bucket) {
    setQuery('')
    setPicked('')
    setOpened(false)
    setPlace(to)
    if (within) setBucket(within)
  }
  function open(order: { id: string; bucket?: Bucket }) {
    const at = order.bucket ?? orders.find((o) => o.id === order.id)?.bucket
    if (!at) return
    // 手机上详情直接盖住当前页，返回时还在原来的位置。
    if (!phone.matches || listed.includes(place())) {
      setPlace(at === 'requirements' ? 'needs' : 'orders')
      if (at !== 'requirements') setBucket(at)
      setQuery('')
    }
    setPicked(order.id)
    setOpened(true)
  }
  function pick(id: string) {
    setPicked(id)
    setOpened(true)
  }

  // 守护进程没有事件流，隔几秒安静地重读一次；同一张工单按 id 对齐，不重建整行。
  onSettled(() => {
    const poll = setInterval(() => document.hidden || offline() || refresh(orders), 8000)
    const tick = setInterval(() => document.hidden || offline() || setNow(Date.now()), 1000)
    return () => { clearInterval(poll); clearInterval(tick) }
  })

  return {
    place, visit, bucket, app, setApp, apps, query, setQuery, orders, inApp, shown, count, faults: createMemo(() => mine(faults)), finds: createMemo(() => mine(finds)),
    signals, isSignal, signal, current, currentId, detail: () => opening.item, rules: () => ruling.item, health: () => health.now,
    open, pick, opened, close: () => setOpened(false), notice, hush: () => setNotice(undefined), say, run, settle, flip, assign, choose, resize, look, setLook, offline, setOffline, now
  }
}

const Console = createContext<ReturnType<typeof createConsole>>()
export const useConsole = () => useContext(Console)
export const ConsoleProvider = (props: ParentProps) => <Console value={createConsole()}>{props.children}</Console>
