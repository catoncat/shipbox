import { action, createContext, createEffect, createMemo, createOptimisticStore, createSignal, flush, onSettled, refresh, untrack, useContext, type ParentProps } from 'solid-js'
import type { WorkOrderAction } from '@shipbox/daemon/client'
import * as api from './api'
import { play } from './sound'
import type { Detail, Fault, Lead, Live, Need, NeedDetail, Order, Patch, Place, Rules, Snapshot, Stage, State, Tone } from './types'

export const places: { id: Place; name: string; icon: string }[] = [
  { id: 'live', name: '现场', icon: 'activity' },
  { id: 'orders', name: '工单', icon: 'inbox' },
  { id: 'needs', name: '需求池', icon: 'layers' },
  { id: 'stats', name: '交付', icon: 'chart' },
  { id: 'flow', name: '流程', icon: 'flow' }
]
export const stages = ['收到', '核实', '判断', '修改', '检查', '并入', '上线']
export const views: { id: string; name: string; has: State[] }[] = [
  { id: 'going', name: '在途', has: ['run', 'hand', 'queue', 'heal', 'stuck', 'held'] },
  { id: 'broken', name: '有故障', has: ['heal', 'stuck'] },
  { id: 'held', name: '停着', has: ['held'] },
  { id: 'reply', name: '等回复', has: ['reply'] },
  { id: 'later', name: '搁置', has: ['later'] },
  { id: 'done', name: '做完', has: ['done'] },
  { id: 'all', name: '全部', has: ['run', 'hand', 'queue', 'heal', 'stuck', 'held', 'reply', 'later', 'done'] }
]
export const going = (o: Order) => views[0]!.has.includes(o.state)
const tones: Record<State, Tone> = { run: 'run', hand: 'run', queue: 'quiet', heal: 'wait', stuck: 'fail', held: 'wait', reply: 'quiet', later: 'quiet', done: 'quiet' }
export const shipped = (o: Order) => o.label === '已上线'
export const toneOf = (o: Order): Tone => (shipped(o) ? 'done' : tones[o.state])

export const verbs: Record<WorkOrderAction, { name: string; icon: string; said: string }> = {
  run: { name: '接着做', icon: 'play', said: '已经接着做了' },
  handback: { name: '交还给 AI', icon: 'play', said: '已交还，AI 接着做' },
  ship: { name: '上线', icon: 'up', said: '已经上线' },
  develop: { name: '按这个做', icon: 'play', said: '已交给流水线' },
  triage: { name: '重新判断', icon: 'bulb', said: '重新判断过了' },
  check: { name: '先核实', icon: 'search', said: '核实过了' },
  digest: { name: '重新整理', icon: 'redo', said: '整理好了' },
  research: { name: '先查清楚怎么做', icon: 'search', said: '查清楚了' },
  note: { name: '告诉 AI 怎么做', icon: 'message', said: '已转告 AI' },
  reply: { name: '回复', icon: 'message', said: '已回复' },
  takeover: { name: '我来接手', icon: 'user', said: '已打开接手窗口' },
  follow_up: { name: '到窗口里聊', icon: 'user', said: '已打开窗口' },
  to_requirement: { name: '转进需求池', icon: 'layers', said: '已转进需求池' },
  to_feedback: { name: '转回工单', icon: 'inbox', said: '已转回工单' },
  wake: { name: '放回来做', icon: 'redo', said: '已放回来' },
  close: { name: '标为已解决', icon: 'check', said: '已标为解决' },
  defer: { name: '先搁置', icon: 'pause', said: '已搁置' },
  cancel: { name: '中止', icon: 'x', said: '已中止' },
  drop: { name: '不处理', icon: 'ban', said: '已关闭' }
}
const orderMenu: WorkOrderAction[] = ['run', 'handback', 'ship', 'triage', 'takeover', 'to_requirement', 'wake', 'defer', 'close', 'cancel', 'drop']
const needMenu: WorkOrderAction[] = ['digest', 'research', 'check', 'follow_up', 'to_feedback', 'wake', 'defer', 'drop']
/** 能做什么由守护进程说了算，这里只排顺序。说话另有输入框。 */
export const menuFor = (o: Order) => orderMenu.filter((name) => o.can.includes(name))
export const menuForNeed = (n: Need) => needMenu.filter((name) => n.can.includes(name))
export const verbFor = (o: Order, name: WorkOrderAction) =>
  name !== 'run' ? verbs[name].name : o.state === 'done' ? '返工' : o.state === 'reply' ? '不等了，直接做' : o.state === 'held' ? '开始做' : o.fault ? '只试这一单' : verbs.run.name

/** 走到哪一步，由所在环节和状态推出来。没有单独核实过的单，核实那一格空着。 */
export function railOf(o: Order): Stage[] {
  const at: Stage = o.state === 'run' || o.state === 'hand' ? 'now' : o.state === 'heal' || o.state === 'stuck' ? 'fail' : 'todo'
  const done = o.state === 'done'
  return stages.map((_, i) => {
    if (i === 1 && o.stage !== 1) return 'skip'
    if (done) return shipped(o) || i < o.stage ? 'done' : 'skip'
    return i < o.stage ? 'done' : i === o.stage ? at : 'todo'
  })
}

export const money = (n: number) => `¥${n.toFixed(2)}`
export function span(sec: number) {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return `${s} 秒`
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`
  if (s < 172_800) return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`
  return `${Math.floor(s / 86_400)} 天 ${Math.floor((s % 86_400) / 3600)} 小时`
}
export function since(at: number, now: number) {
  const min = Math.floor(Math.max(0, now - at) / 60_000)
  return min < 1 ? '刚刚' : min < 60 ? `${min} 分前` : min < 1440 ? `${Math.floor(min / 60)} 小时前` : `${Math.floor(min / 1440)} 天前`
}
export const until = (at: number, now: number) => (at <= now ? '马上' : at - now < 60_000 ? `${Math.ceil((at - now) / 1000)} 秒后` : at - now < 7_200_000 ? `${Math.ceil((at - now) / 60_000)} 分后` : `${Math.round((at - now) / 3_600_000)} 小时后`)
/** 今天只写钟点，再早就带上日期。 */
export function clock(at: number) {
  const d = new Date(at)
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return d.toDateString() === new Date().toDateString() ? time : `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${time}`
}

interface Notice { text: string; fail?: boolean; follow?: string; busy?: boolean }
interface Read<T> { item?: T; error?: string }
const phone = matchMedia('(width < 44rem)')
const urgency: State[] = ['run', 'hand', 'queue', 'stuck', 'heal', 'held', 'reply', 'later', 'done']
const slow = new Set<WorkOrderAction>(['digest', 'research', 'check', 'triage', 'ship'])
const messageOf = (error: unknown) => (error instanceof Error ? error.message : '没有完成，请重试')
const read = async <T,>(work: Promise<T>): Promise<Read<T>> => { try { return { item: await work } } catch (error) { return { error: messageOf(error) } } }
const nothing: Snapshot = { orders: [], faults: [], needs: [], apps: [], health: { version: '', connected: false, draining: false, healing: false } }
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 浏览器说可以装的时候给的。Safari 没有，用它自己的「添加到程序坞」。 */
interface InstallPrompt extends Event { prompt(): Promise<unknown> }

export type Look = 'auto' | 'light' | 'dark'
const looked = (): Look => { const look = localStorage.getItem('look'); return look === 'light' || look === 'dark' ? look : 'auto' }

function createConsole() {
  /** 连不上的原因。连不上时留着上一次的内容，继续试，连上就自己恢复。 */
  const [offline, setOffline] = createSignal('')
  const [loaded, setLoaded] = createSignal(false)
  let last = nothing
  const [board, setBoard] = createOptimisticStore<Snapshot>(async () => {
    try {
      last = await api.snapshot()
      setLoaded(true)
      setOffline('')
    } catch (error) {
      setOffline(messageOf(error))
    }
    return last
  }, nothing, { key: 'id' })
  const [place, setPlace] = createSignal<Place>('live')
  /** 该读哪一页的数据。和 place 分开，换页才不用等正在读的数据。 */
  const [reading, setReading] = createSignal<Place>('live')
  const [app, setApp] = createSignal('')
  /** 替你切到某个项目之前选的是什么。离开流程页就还原，不然别处会少看到东西。 */
  let chosen: string | undefined
  const [picked, setPicked] = createSignal('')
  /** 详情开没开单独记。返回只看它，不等正在读的数据。 */
  const [opened, setOpened] = createSignal(false)
  function choose(id: string) { setOpened(!!id); flush(); setPicked(id) }
  const [notice, setNotice] = createSignal<Notice>()
  const [look, setLook] = createSignal<Look>(looked())
  /** 全页共用一个秒表，每一行不各开一个。 */
  const [now, setNow] = createSignal(Date.now())
  const [node, setNode] = createSignal('fix')
  /** 手机上环节设置盖在流程图上面。 */
  const [nodeOpen, setNodeOpen] = createSignal(false)
  /** 右边摊开的那一条，空着就先摊开等你回答的。它走了也不换成别的，免得接着点到另一条。 */
  const [needId, setNeedId] = createSignal('')
  const [needOpen, setNeedOpen] = createSignal(false)
  const [installer, setInstaller] = createSignal<InstallPrompt>()
  /** 每一单正在做的操作，做完才有结果。 */
  const [busy, setBusy] = createSignal<Readonly<Record<string, WorkOrderAction | undefined>>>({})

  const mine = <T extends { app: string }>(list: readonly T[]) => list.filter((x) => !app() || x.app === app())
  const inApp = createMemo(() => mine(board.orders))
  const faults = createMemo(() => board.faults.filter((f) => !app() || f.apps.includes(app())))
  const needs = createMemo(() => mine(board.needs))
  const current = createMemo(() => board.orders.find((o) => o.id === picked()))
  const currentId = createMemo(() => current()?.id)
  const need = createMemo(() => needId() ? needs().find((n) => n.id === needId()) : needs().find((n) => n.state === 'ask') ?? needs()[0])
  createEffect(() => (place() === 'needs' ? need()?.id : undefined), (id) => { if (id) setNeedId(id) })
  const nameOf = (id: string) => (last.orders.find((o) => o.id === id) ?? last.needs.find((n) => n.id === id))?.title
  // 详情要问远端收件箱，所以只在单子变了的时候重新读。
  const version = createMemo(() => current()?.stamp)
  const [opening] = createOptimisticStore<Read<Detail>>(async () => { const id = currentId(); version(); return id ? read(api.detail(id)) : {} }, {})
  const needKey = createMemo(() => { const n = need(); return reading() === 'needs' && n ? [n.id, n.stamp].join('\n') : '' })
  const [needing] = createOptimisticStore<Read<NeedDetail>>(async () => { const id = needKey().split('\n')[0]; return id ? read(api.need(id, nameOf)) : {} }, {})
  const working = createMemo(() => (current()?.live ? currentId() : undefined))
  const [watching] = createOptimisticStore<Read<Live>>(async () => { const id = working(); return id ? read(api.live(id)) : {} }, {})
  const [ruling, setRuling] = createOptimisticStore<Read<Rules>>(async () => { const where = app(); return reading() === 'flow' ? read(api.rules(where)) : {} }, {})
  const [waiting] = createOptimisticStore<{ list: Lead[] }>(async () => ({ list: await api.leads() }), { list: [] })
  const leads = createMemo(() => mine(waiting.list))

  /** 子单紧跟在母单后面，其余按「在动的在前，做完的在后」。 */
  const sorted = (list: Order[]) => {
    const all = [...list].sort((a, b) => urgency.indexOf(a.state) - urgency.indexOf(b.state) || (a.state === 'done' ? 0 : b.stage - a.stage) || b.at - a.at)
    const ids = new Set(all.map((o) => o.id))
    return all.filter((o) => !o.parent || !ids.has(o.parent)).flatMap((o) => [o, ...all.filter((x) => x.parent === o.id).sort((a, b) => a.seq - b.seq)])
  }

  let timer = 0
  function say(next: Notice) {
    clearTimeout(timer)
    if (!next.busy) play(next.fail ? 'fail' : 'done')
    setNotice(next)
    // 先画出来，再读写别的。不然这句话要等数据回来才一起出现。
    flush()
    if (!next.busy) timer = window.setTimeout(() => setNotice(undefined), next.fail ? 7000 : 4200)
  }
  const reload = () => { void refresh(board); void refresh(opening); void refresh(needing) }
  /** 执行一次写操作，点下去就说正在做，失败时说清原因。守护进程有话要说，就用它的话。 */
  async function attempt(work: () => Promise<unknown>, done?: Notice, doing = '正在处理') {
    if (done) say({ text: doing, busy: true })
    try {
      const told = await work()
      if (done) say(typeof told === 'string' && told ? { ...done, text: told } : done)
      return true
    } catch (error) {
      say({ text: messageOf(error), fail: true })
      return false
    } finally {
      reload()
    }
  }
  const send = action(function* (id: string, name: WorkOrderAction, text?: string): Generator<Promise<string | undefined>, string | undefined, string | undefined> {
    setBoard((b) => {
      const order = b.orders.find((o) => o.id === id)
      if (order) Object.assign(order, api.effect(name))
    })
    const told = yield api.act(id, name, text)
    void refresh(board)
    return told
  })
  async function run(id: string, name: WorkOrderAction, text?: string) {
    setBusy((b) => ({ ...b, [id]: name }))
    const ok = await attempt(() => send(id, name, text), { text: verbs[name].said }, name === 'ship' ? '正在上线，要一会儿' : slow.has(name) ? '交给 AI 了，要一会儿' : undefined)
    setBusy((b) => ({ ...b, [id]: undefined }))
    return ok
  }
  /** 一单一单来。有一单不行，其余的照做，最后说清几单没成。 */
  const runAll = (ids: string[], name: WorkOrderAction) => attempt(async () => {
    const failed: string[] = []
    for (const id of ids) await send(id, name).catch((error: unknown) => { failed.push(messageOf(error)) })
    if (failed.length) throw new Error(`${failed.length} 单没有完成：${failed[0]}`)
  }, { text: `${ids.length} 单${verbs[name].said}` })
  const recover = (f: Fault) => attempt(() => api.resume(f.id), { text: '已经接着做了' })
  const start = (n: Need) => { const { id } = n; setNeedOpen(false); return attempt(() => api.act(id, 'develop'), { text: verbs.develop.said, follow: id }) }
  const review = async (lead: Lead, decision: 'confirm' | 'dismiss') => {
    const ok = await attempt(() => api.review(lead, decision).then(() => undefined), { text: decision === 'confirm' ? '已开单' : '已关掉' })
    void refresh(waiting)
    return ok
  }

  const save = action(function* (patch: Patch, where: string, was: Rules) {
    setRuling((r) => { if (r.item) for (const key of ['on', 'pick', 'num', 'text'] as const) Object.assign(r.item[key], patch[key]) })
    yield api.save(where, patch, was)
    void refresh(ruling)
  })
  const change = (patch: Patch, said = '已保存，下一单生效') => {
    const was = untrack(() => ruling.item)
    return was ? attempt(() => save(patch, untrack(app), was).then(() => undefined), { text: said }) : Promise.resolve(false)
  }

  const pickApp = (name: string) => { chosen = undefined; setApp(name); setNeedId('') }
  function visit(to: Place) {
    if (to !== 'flow' && chosen !== undefined) pickApp(chosen)
    setPlace(to)
    flush()
    setReading(to)
    choose('')
    setNodeOpen(false)
    setNeedOpen(false)
    setNeedId('')
  }
  /** 需求和工单共用编号，谁那里有就去谁那里。 */
  function open(id: string) {
    if (last.needs.some((n) => n.id === id)) { visit('needs'); setNeedId(id); setNeedOpen(true) } else choose(id)
  }
  /** 说得出是哪个项目，就打开那个项目的设置：它可能单独改过。 */
  function inspect(id: string, of: readonly string[] = []) {
    if (untrack(place) !== 'flow') visit('flow')
    if (new Set(of).size === 1 && of[0] !== untrack(app)) { chosen ??= untrack(app); setApp(of[0]!) }
    setNode(id)
    if (phone.matches) setNodeOpen(true)
  }

  onSettled(() => {
    let alive = true
    // 上一次读完再等 3 秒，慢的时候不会越堆越多。
    const poll = async () => {
      for (let turn = 1; alive; turn++) {
        await wait(3000)
        if (document.hidden || !alive) continue
        await refresh(board).catch(() => {})
        if (untrack(working)) await refresh(watching).catch(() => {})
        if (turn % 20 === 0) void refresh(waiting)
      }
    }
    void poll()
    const back = () => { if (!document.hidden) { setNow(Date.now()); void refresh(board) } }
    document.addEventListener('visibilitychange', back)
    const offer = (event: Event) => { event.preventDefault(); setInstaller(() => event as InstallPrompt) }
    const installed = () => setInstaller(undefined)
    window.addEventListener('beforeinstallprompt', offer)
    window.addEventListener('appinstalled', installed)
    const tick = setInterval(() => document.hidden || setNow(Date.now()), 1000)
    return () => { alive = false; clearInterval(tick); document.removeEventListener('visibilitychange', back); window.removeEventListener('beforeinstallprompt', offer); window.removeEventListener('appinstalled', installed) }
  })

  return {
    place, visit, app, setApp: pickApp, apps: () => board.apps, health: () => board.health, loaded, orders: () => board.orders, inApp, sorted, faults, needs, asking: () => board.needs.filter((n) => n.state === 'ask').length, need, needOpen, start, leads, review,
    needDetail: () => needing.item, needError: () => needing.error, current, currentId, opened, detail: () => opening.item, detailError: () => opening.error, live: () => watching.item,
    open, close: () => { choose(''); setNodeOpen(false); setNeedOpen(false) }, node, inspect, nodeOpen, rules: () => ruling.item, rulesError: () => ruling.error, change, run, runAll, recover,
    busy, notice, hush: () => setNotice(undefined), say, attempt, look, setLook: (to: Look) => { localStorage.setItem('look', to); setLook(to) }, offline, reload, now, installer,
    install: () => { void installer()?.prompt(); setInstaller(undefined) }
  }
}

const Console = createContext<ReturnType<typeof createConsole>>()
export const useConsole = () => useContext(Console)
export const ConsoleProvider = (props: ParentProps) => <Console value={createConsole()}>{props.children}</Console>
