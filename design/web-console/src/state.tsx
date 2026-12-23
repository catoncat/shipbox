import { action, createContext, createMemo, createOptimisticStore, createSignal, onSettled, refresh, useContext, type ParentProps } from 'solid-js'
import * as api from './api'
import type { ActionName, Detail, Fault, Need, Order, Place, Rules, Stage, State, Tone } from './types'

export const places: { id: Place; name: string; icon: string }[] = [
  { id: 'live', name: '现场', icon: 'activity' },
  { id: 'orders', name: '工单', icon: 'inbox' },
  { id: 'needs', name: '需求池', icon: 'layers' },
  { id: 'stats', name: '交付', icon: 'chart' },
  { id: 'flow', name: '流程', icon: 'flow' }
]
export const stages = ['收到', '核实', '判断', '修改', '检查', '并入', '上线']
export const views: { id: string; name: string; has: State[] }[] = [
  { id: 'going', name: '在途', has: ['run', 'hand', 'queue', 'heal', 'stuck'] },
  { id: 'broken', name: '有故障', has: ['heal', 'stuck'] },
  { id: 'reply', name: '等回复', has: ['reply'] },
  { id: 'later', name: '搁置', has: ['later'] },
  { id: 'done', name: '做完', has: ['done'] },
  { id: 'all', name: '全部', has: ['run', 'hand', 'queue', 'heal', 'stuck', 'reply', 'later', 'done'] }
]
const tones: Record<State, Tone> = { run: 'run', hand: 'run', queue: 'quiet', heal: 'wait', stuck: 'fail', reply: 'quiet', later: 'quiet', done: 'quiet' }
export const toneOf = (o: Order): Tone => (o.label === '已上线' ? 'done' : tones[o.state])

export const verbs: Record<ActionName, { name: string; icon: string; said: string }> = {
  run: { name: '接着做', icon: 'play', said: '已经接着做了' },
  handback: { name: '交还给 AI', icon: 'play', said: '已交还，AI 接着做' },
  note: { name: '告诉 AI 怎么做', icon: 'message', said: '已转告 AI' },
  reply: { name: '回复', icon: 'message', said: '已回复' },
  takeover: { name: '我来接手', icon: 'user', said: '已打开接手窗口' },
  to_requirement: { name: '转进需求池', icon: 'layers', said: '已转进需求池，AI 在整理' },
  wake: { name: '放回来做', icon: 'redo', said: '已放回来' },
  close: { name: '标为已解决', icon: 'check', said: '已标为解决' },
  defer: { name: '先搁置', icon: 'pause', said: '已搁置' },
  cancel: { name: '中止', icon: 'x', said: '已中止' },
  drop: { name: '不处理', icon: 'ban', said: '已关闭' }
}
const can: Record<State, ActionName[]> = {
  run: ['takeover', 'to_requirement', 'cancel'], hand: ['handback', 'close'], queue: ['takeover', 'to_requirement', 'defer', 'cancel'],
  heal: ['run', 'takeover', 'to_requirement', 'defer', 'close', 'drop'], stuck: ['run', 'takeover', 'to_requirement', 'defer', 'close', 'drop'],
  reply: ['run', 'to_requirement', 'defer', 'close', 'drop'], later: ['wake', 'close', 'drop'], done: ['run']
}
export const actionsFor = (o: Order) => (o.split ? (['takeover'] as ActionName[]) : can[o.state])
export const verbFor = (o: Order, name: ActionName) => (name !== 'run' ? verbs[name].name : o.state === 'done' ? '返工' : o.state === 'reply' ? '不等了，直接做' : o.fault ? '只试这一单' : verbs.run.name)

/** 走到哪一步。没有单独记录时，由所在环节和状态推出来。 */
export function railOf(o: Order, d?: Detail): Stage[] {
  if (d?.rail) return d.rail
  const at: Stage = o.state === 'run' || o.state === 'hand' ? 'now' : o.state === 'heal' || o.state === 'stuck' ? 'fail' : 'todo'
  return stages.map((_, i) => (o.state === 'done' ? (i <= o.stage || o.label === '已上线' ? 'done' : 'skip') : i < o.stage ? 'done' : i === o.stage ? at : 'todo'))
}

export const money = (n: number) => `¥${n.toFixed(2)}`
export function span(sec: number) {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return `${s} 秒`
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`
}
export function since(at: number, now: number) {
  const min = Math.floor(Math.max(0, now - at) / 60_000)
  return min < 1 ? '刚刚' : min < 60 ? `${min} 分前` : min < 1440 ? `${Math.floor(min / 60)} 小时前` : `${Math.floor(min / 1440)} 天前`
}
export const until = (at: number, now: number) => (at <= now ? '马上' : at - now < 60_000 ? `${Math.ceil((at - now) / 1000)} 秒后` : `${Math.ceil((at - now) / 60_000)} 分后`)

interface Notice { text: string; fail?: boolean; follow?: string }
const phone = matchMedia('(width < 44rem)')
const urgency: State[] = ['run', 'hand', 'queue', 'stuck', 'heal', 'reply', 'later', 'done']

function createConsole() {
  const [orders, setOrders] = createOptimisticStore<Order[]>(() => api.orders(), [], { key: 'id' })
  const [faults] = createOptimisticStore<Fault[]>(() => api.faults(), [], { key: 'id' })
  const [needs] = createOptimisticStore<Need[]>(() => api.needs(), [], { key: 'id' })
  const [place, setPlace] = createSignal<Place>('live')
  const [app, setApp] = createSignal('')
  const [picked, setPicked] = createSignal('')
  const [notice, setNotice] = createSignal<Notice>()
  const [look, setLook] = createSignal<'auto' | 'light' | 'dark'>('auto')
  const [offline, setOffline] = createSignal(false)
  /** 全页共用一个秒表，每一行不各开一个。 */
  const [now, setNow] = createSignal(Date.now())
  const [node, setNode] = createSignal('fix')
  /** 手机上环节设置盖在流程图上面。 */
  const [nodeOpen, setNodeOpen] = createSignal(false)
  const [needId, setNeedId] = createSignal('')
  const [needOpen, setNeedOpen] = createSignal(false)
  const [thinking, setThinking] = createSignal('')

  const mine = <T extends { app: string }>(list: readonly T[]) => list.filter((x) => !app() || x.app === app())
  const inApp = createMemo(() => mine(orders))
  const myFaults = createMemo(() => mine(faults))
  const myNeeds = createMemo(() => mine(needs))
  const apps = createMemo(() => [...new Set([...orders, ...needs].map((o) => o.app))].sort())
  const current = createMemo(() => orders.find((o) => o.id === picked()))
  const currentId = createMemo(() => current()?.id)
  const need = createMemo(() => myNeeds().find((n) => n.id === needId()) ?? myNeeds().find((n) => n.state !== 'work') ?? myNeeds()[0])
  const [opening] = createOptimisticStore<{ item?: Detail }>(async () => {
    const id = currentId()
    return { item: id ? await api.detail(id) : undefined }
  }, {})
  const [ruling, setRuling] = createOptimisticStore<{ item?: Rules }>(async () => ({ item: await api.rules(app()) }), {})

  /** 子单紧跟在母单后面，其余按「在动的在前，做完的在后」。 */
  const sorted = (list: Order[]) => {
    const all = [...list].sort((a, b) => urgency.indexOf(a.state) - urgency.indexOf(b.state) || b.stage - a.stage || b.at - a.at)
    return all.filter((o) => !o.parent || !all.some((p) => p.id === o.parent)).flatMap((o) => [o, ...all.filter((x) => x.parent === o.id).sort((a, b) => a.seq! - b.seq!)])
  }

  let timer = 0
  function say(next: Notice) {
    clearTimeout(timer)
    setNotice(next)
    timer = window.setTimeout(() => setNotice(undefined), 4200)
  }
  const reload = () => { refresh(orders); refresh(faults); refresh(needs); refresh(opening) }
  /** 执行一次写操作，失败时说清原因。 */
  async function attempt(work: () => Promise<unknown>, done?: Notice) {
    try {
      await work()
      if (done) say(done)
      return true
    } catch (error) {
      say({ text: error instanceof Error ? error.message : '没有完成，请重试', fail: true })
      return false
    } finally {
      reload()
    }
  }
  const send = action(function* (id: string, name: ActionName, text?: string) {
    setOrders((list) => {
      const order = list.find((o) => o.id === id)
      if (order) Object.assign(order, api.effect({ ...order }, name))
    })
    yield api.act(id, name, text)
    refresh(orders)
  })
  const run = (id: string, name: ActionName, text?: string) => attempt(() => send(id, name, text), { text: verbs[name].said })
  const runAll = (ids: string[], name: ActionName) => attempt(async () => { for (const id of ids) await send(id, name) }, { text: `${ids.length} 单${verbs[name].said}` })
  const recover = (f: Fault) => attempt(() => api.retry(f.id), { text: f.state === 'stopped' ? '已重新发布，线上是新版' : '先放 1 单去试，通了就放其余的' })

  const answer = async (n: Need, ask: string, choice: string) => { setThinking(n.id); await attempt(() => api.answer(n.id, ask, choice)); setThinking('') }
  const tell = async (n: Need, text: string) => { setThinking(n.id); const ok = await attempt(() => api.tell(n.id, text)); setThinking(''); return ok }
  const start = (n: Need) => { const { id } = n; setNeedOpen(false); return attempt(() => api.start(id), { text: '已交给流水线', follow: id }) }

  const save = action(function* (patch: api.Patch) {
    const where = app()
    setRuling((r) => { if (r.item) for (const key of ['on', 'pick', 'num', 'text'] as const) Object.assign(r.item[key], patch[key]) })
    yield api.save(where, patch)
    refresh(ruling)
  })
  const change = (patch: api.Patch, said = '已保存，下一单生效') => attempt(() => save(patch), { text: said })

  function visit(to: Place) {
    setPlace(to)
    setPicked('')
    setNodeOpen(false)
    setNeedOpen(false)
  }
  /** 需求和工单共用编号，谁那里有就去谁那里。 */
  function open(id: string) {
    if (orders.some((o) => o.id === id)) return void setPicked(id)
    if (needs.some((n) => n.id === id)) { visit('needs'); setNeedId(id); setNeedOpen(true) }
  }
  function inspect(id: string) {
    if (place() !== 'flow') visit('flow')
    setNode(id)
    if (phone.matches) setNodeOpen(true)
  }

  onSettled(() => {
    const poll = setInterval(() => document.hidden || offline() || (refresh(orders), refresh(faults)), 3000)
    const tick = setInterval(() => document.hidden || offline() || setNow(Date.now()), 1000)
    return () => { clearInterval(poll); clearInterval(tick) }
  })

  return {
    place, visit, app, setApp, apps, orders, inApp, sorted, faults: myFaults, needs: myNeeds, need, needOpen, thinking, answer, tell, start,
    current, currentId, detail: () => opening.item, open, close: () => { setPicked(''); setNodeOpen(false); setNeedOpen(false) },
    node, inspect, nodeOpen, rules: () => ruling.item, change, run, runAll, recover, notice, hush: () => setNotice(undefined), say, look, setLook, offline, setOffline, now
  }
}

const Console = createContext<ReturnType<typeof createConsole>>()
export const useConsole = () => useContext(Console)
export const ConsoleProvider = (props: ParentProps) => <Console value={createConsole()}>{props.children}</Console>
