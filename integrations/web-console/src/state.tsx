import { action, createContext, createEffect, createMemo, createOptimisticStore, createSignal, flush, onSettled, refresh, untrack, useContext, type ParentProps } from 'solid-js'
import type { SetupState, WorkOrderAction } from '@shipbox/daemon/client'
import * as api from './api'
import { closeContextMenu } from './context-menu'
import { setAutoReloadGuard } from './pwa'
import { createRouter, type LiveSheet, type Route } from './router'
import { play } from './sound'
import { stages, verbs, views } from './words'
import type { Detail, Fault, Lead, Live, Need, NeedDetail, Order, Patch, Place, Rules, Snapshot, Stage, State, Stats, Tone } from './types'
import { tr, money } from './lang'
import { desktopView, isPhoneLayout, narrow, setDesktopView } from './viewport'

export const places: { id: Place; name: string; icon: string }[] = [
  { id: 'live', name: tr`概览`, icon: 'activity' },
  { id: 'orders', name: tr`工单#页面`, icon: 'inbox' },
  { id: 'needs', name: tr`需求池`, icon: 'layers' },
  { id: 'stats', name: tr`统计`, icon: 'chart' },
  { id: 'flow', name: tr`流程`, icon: 'flow' }
]
export const going = (o: Order) => views.find((v) => v.id === 'going')!.has.includes(o.state)
const tones: Record<State, Tone> = { run: 'run', hand: 'run', queue: 'quiet', heal: 'wait', stuck: 'fail', held: 'wait', reply: 'quiet', later: 'quiet', done: 'quiet' }
export const shipped = (o: Order) => o.label === tr`已上线`
export const toneOf = (o: Order): Tone => (shipped(o) ? 'done' : tones[o.state])

const orderMenu: WorkOrderAction[] = ['split', 'run', 'handback', 'ship', 'triage', 'takeover', 'unsplit', 'to_requirement', 'close', 'cancel', 'drop']
const needMenu: WorkOrderAction[] = ['digest', 'follow_up', 'drop']
/** 能做什么由守护进程说了算，这里只排顺序。说话另有输入框。 */
export const menuFor = (o: Order) => orderMenu.filter((name) => o.can.includes(name) && !idle(o, name))
/** 守护进程允许、但在这一步点了没有意义的操作：有问题待答时不回答就继续，开发过再分诊，还没有改动就上线。 */
const idle = (o: Order, name: WorkOrderAction) => name === 'run' ? o.advised : name === 'triage' ? o.round > 0 : name === 'ship' && o.resolution !== 'merged_only' && o.stage < stages.indexOf(tr`检查`)
export const menuForNeed = (n: Need) => needMenu.filter((name) => n.can.includes(name))
export const needVerbFor = (name: WorkOrderAction) => name === 'drop' ? tr`关闭需求` : verbs[name].name
export const verbFor = (o: Order, name: WorkOrderAction) =>
  name !== 'run' ? verbs[name].name : o.state === 'done' ? tr`返工` : o.fault ? tr`重试此工单` : o.state === 'reply' ? tr`跳过补充，开始处理` : o.round ? verbs.run.name : tr`开始处理`

/** 走到哪一步，由所在环节和状态推出来。没有单独核实过的单，核实那一格空着。 */
export function showRail(o: Order): boolean {
  if (o.state !== 'done') return true
  return o.round > 0 && (o.resolution === 'deployed' || o.resolution === 'merged_only')
}
export function railOf(o: Order): Stage[] {
  const at: Stage = o.state === 'run' || o.state === 'hand' ? 'now' : o.state === 'heal' || o.state === 'stuck' ? 'fail' : 'todo'
  const done = o.state === 'done'
  return stages.map((_, i) => {
    if (i === 1 && o.stage !== 1) return o.verified ? 'done' : 'skip'
    if (done) return shipped(o) || i < o.stage ? 'done' : 'skip'
    return i < o.stage ? 'done' : i === o.stage ? at : 'todo'
  })
}

export { money }
/** 有证据的零是准确的，其余是估算。 */
export const about = (n: number) => n ? tr`约 ${money(n)}` : money(0)
export function span(sec: number) {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return tr`${s} 秒`
  if (s < 3600) return tr`${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`
  if (s < 172_800) return tr`${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`
  return tr`${Math.floor(s / 86_400)} 天 ${Math.floor((s % 86_400) / 3600)} 小时`
}
/** 列表用的简短时长，分钟以上不带秒，减少跳动。 */
export function briefSpan(sec: number) {
  const s = Math.max(0, Math.round(sec))
  if (s < 60) return tr`${s} 秒`
  if (s < 3600) return tr`${Math.floor(s / 60)} 分钟`
  if (s < 172_800) {
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    return h < 12 && m > 0 ? tr`${h} 小时 ${m} 分` : tr`${h} 小时`
  }
  return tr`${Math.floor(s / 86_400)} 天`
}
export function since(at: number, now: number) {
  const min = Math.floor(Math.max(0, now - at) / 60_000)
  return min < 1 ? tr`刚刚` : min < 60 ? tr`${min} 分钟前` : min < 1440 ? tr`${Math.floor(min / 60)} 小时前` : tr`${Math.floor(min / 1440)} 天前`
}
export function updatedSince(at: number, now: number) {
  const min = Math.floor(Math.max(0, now - at) / 60_000)
  return min < 1 ? tr`刚刚更新` : tr`更新 ${since(at, now)}`
}
export const until = (at: number, now: number) => (at <= now ? tr`即将` : at - now < 60_000 ? tr`${Math.ceil((at - now) / 1000)} 秒后` : at - now < 7_200_000 ? tr`${Math.ceil((at - now) / 60_000)} 分钟后` : tr`${Math.round((at - now) / 3_600_000)} 小时后`)
/** 今天只写钟点，再早就带上日期。 */
export function clock(at: number) {
  const d = new Date(at)
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  return d.toDateString() === new Date().toDateString() ? time : tr`${d.getMonth() + 1} 月 ${d.getDate()} 日 ${time}`
}

interface Notice { text: string; fail?: boolean; follow?: string; busy?: boolean }
interface Read<T> { item?: T; error?: string }
const urgency: State[] = ['run', 'hand', 'queue', 'stuck', 'heal', 'held', 'reply', 'later', 'done']
const slow = new Set<WorkOrderAction>(['digest', 'triage', 'ship'])
const messageOf = (error: unknown) => (error instanceof Error ? error.message : tr`操作失败，请重试`)
const read = async <T,>(work: Promise<T>): Promise<Read<T>> => { try { return { item: await work } } catch (error) { return { error: messageOf(error) } } }
const nothing: Snapshot = { orders: [], faults: [], needs: [], apps: [], configuredApps: [], health: { version: '', connected: false, draining: false, healing: false } }
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 浏览器说可以装的时候给的。Safari 没有，用它自己的「添加到程序坞」。 */
interface InstallPrompt extends Event { prompt(): Promise<unknown> }

export type Look = 'auto' | 'light' | 'dark'
const looked = (): Look => { const look = localStorage.getItem('look'); return look === 'light' || look === 'dark' ? look : 'auto' }

const detailCache = new Map<string, Detail>()
const needCache = new Map<string, NeedDetail>()
function putCache<T>(map: Map<string, T>, key: string, value: T, max = 30) {
  map.delete(key)
  map.set(key, value)
  if (map.size > max) map.delete(map.keys().next().value!)
}

function createConsole() {
  /** 连不上的原因。连不上时留着上一次的内容，继续试，连上就自己恢复。 */
  const [offline, setOffline] = createSignal('')
  const [loaded, setLoaded] = createSignal(false)
  let last = nothing
  let arrived = false
  let prefetched = false

  /** 路由作为导航与内页状态的单一事实来源，驱动浏览器历史栈与安卓返回手势。 */
  const router = createRouter((next) => {
    closeContextMenu()
    if (last.health.needsInbox && next.place !== 'setup') {
      router.replace({ ...next, place: 'setup', app: '', orderId: '', liveSheet: '', needOpen: false, nodeOpen: false })
      return
    }
    setRoute(next)
  })
  const [route, setRoute] = createSignal<Route>(router.initial)

  const place = createMemo(() => route().place)
  const orderView = createMemo(() => route().orderView)
  const liveSheet = createMemo(() => route().liveSheet)
  const app = createMemo(() => route().app)
  const picked = createMemo(() => route().orderId)
  const opened = createMemo(() => !!route().orderId)
  const node = createMemo(() => route().node)
  const nodeOpen = createMemo(() => route().nodeOpen)
  const needOpen = createMemo(() => route().needOpen)
  const routeNeedId = createMemo(() => route().needId)
  const routeSetupApp = createMemo(() => route().setupApp)
  /** 正在接入的项目，刷新页面后接着做。 */
  const [setupAppSignal, setSetupAppSignal] = createSignal(router.initial.setupApp || localStorage.getItem('setup') || '')
  const setupApp = createMemo(() => (place() === 'setup' && routeSetupApp()) || setupAppSignal())

  /** 桌面端需求池默认选中项（不写入历史栈，避免返回手势被默认选中吞掉）。 */
  const [fallbackNeedId, setFallbackNeedId] = createSignal('')
  const needId = createMemo(() => routeNeedId() || fallbackNeedId())

  /** 替你切到某个项目之前选的是什么。离开流程页就还原，不然别处会少看到东西。 */
  let chosen: string | undefined

  /** 统计与流程设置采用缓存优先 + 后台刷新，保证切换菜单 <50ms 且不阻塞渲染。 */
  const [statsState, setStatsState] = createSignal<Read<Stats>>({})
  let statsSeq = 0
  const loadStats = (where: string) => {
    const cached = api.cachedStats(where)
    if (cached) setStatsState({ item: cached })
    const seq = ++statsSeq
    void read(api.stats(where)).then((res) => {
      if (seq !== statsSeq) return
      if (res.item || !cached) setStatsState(res)
    })
  }

  const [rulesState, setRulesState] = createSignal<Read<Rules>>({})
  let rulesSeq = 0
  const loadRules = (where: string, silent = false) => {
    const cached = api.cachedRules(where)
    if (cached) setRulesState({ item: cached })
    else if (!silent) setRulesState({})
    const seq = ++rulesSeq
    void read(api.rules(where)).then((res) => {
      if (seq !== rulesSeq) return
      if (res.item || !cached) setRulesState(res)
    })
  }

  const [board, setBoard] = createOptimisticStore<Snapshot>(async () => {
    try {
      last = await api.snapshot()
      setLoaded(true)
      setOffline('')
      // snapshot 已携带全部项目的统计总览，顺手灌入统计状态，首次点统计 0ms 呈现。
      const curApp = untrack(app)
      if (!curApp) {
        const overview = api.cachedStats('')
        if (overview) setStatsState({ item: overview })
      }
      const { orders, needs, configuredApps, health } = last
      const unfinished = localStorage.getItem('setup') !== null || !(orders.length || needs.length || configuredApps.length)
      if (health.needsInbox || (!arrived && unfinished)) {
        router.replace({ ...untrack(route), place: 'setup', app: '', orderId: '', liveSheet: '', needOpen: false, nodeOpen: false, setupApp: untrack(setupAppSignal) })
      } else if (!prefetched) {
        prefetched = true
        // 首次快照完成后后台预热流程配置，确保首次点击「流程」也无需等待网络。
        window.setTimeout(() => void loadRules(untrack(app), true), 120)
      }
      arrived = true
    } catch (error) {
      setOffline(messageOf(error))
    }
    return last
  }, nothing, { key: 'id' })

  const [notice, setNotice] = createSignal<Notice>()
  const [look, setLook] = createSignal<Look>(looked())
  /** 秒表仅给实时运行计时和秒级倒计时；静态相对时间用 15 秒节拍，避免每秒全表重算。 */
  const [now, setNow] = createSignal(Date.now())
  const [minute, setMinute] = createSignal(Date.now())
  const [installer, setInstaller] = createSignal<InstallPrompt>()
  /** 每一单正在做的操作，做完才有结果。 */
  const [busy, setBusy] = createSignal<Readonly<Record<string, WorkOrderAction | undefined>>>({})
  /** 每一单正在问 AI 的局部状态，不弹全站胶囊。 */
  const [askingMap, setAskingMap] = createSignal<Readonly<Record<string, { question: string; files?: string[]; at: number } | undefined>>>({})
  setAutoReloadGuard(() => !Object.values(busy()).some(Boolean) && !Object.values(askingMap()).some(Boolean))

  const mine = <T extends { app: string }>(list: readonly T[]) => list.filter((x) => !app() || x.app === app())
  const inApp = createMemo(() => mine(board.orders))
  const faults = createMemo(() => board.faults.filter((f) => !app() || f.apps.includes(app())))
  const needs = createMemo(() => mine(board.needs))
  const current = createMemo(() => board.orders.find((o) => o.id === picked()))
  const currentId = createMemo(() => current()?.id)
  const need = createMemo(() => needId() ? needs().find((n) => n.id === needId()) : needs().find((n) => n.state === 'ask') ?? needs()[0])
  createEffect(() => (place() === 'needs' ? need()?.id : undefined), (id) => { if (id && !route().needId) setFallbackNeedId(id) })
  const nameOf = (id: string) => (last.orders.find((o) => o.id === id) ?? last.needs.find((n) => n.id === id))?.title
  // 详情要问远端收件箱，所以只在单子变了的时候重新读，并按 stamp 缓存，重开同一单零等待。
  // 用普通信号而非挂起式异步 store，确保抽屉滑出和返回手势永远 0ms 响应，不被接口耗时阻塞。
  const version = createMemo(() => current()?.stamp)
  const [detailState, setDetailState] = createSignal<Read<Detail>>({})
  let detailSeq = 0
  const loadDetail = (id: string | undefined, stamp: string | undefined, force = false) => {
    if (!id) { detailSeq += 1; setDetailState({}); return }
    const key = `${id}:${stamp ?? ''}`
    const cached = force ? undefined : detailCache.get(key)
    if (cached) { detailSeq += 1; setDetailState({ item: cached }); return }
    if (!force && untrack(detailState).item?.id !== id) setDetailState({})
    const seq = ++detailSeq
    void read(api.detail(id)).then((res) => {
      if (seq !== detailSeq) return
      if (res.item) putCache(detailCache, key, res.item)
      setDetailState(res)
    })
  }
  createEffect(() => [currentId(), version()] as const, ([id, stamp]) => { loadDetail(id, stamp) })

  const needKey = createMemo(() => { const n = need(); return place() === 'needs' && n ? `${n.id}\n${n.stamp}` : '' })
  const [needState, setNeedState] = createSignal<Read<NeedDetail>>({})
  let needSeq = 0
  const loadNeed = (key: string, force = false) => {
    if (!key) { needSeq += 1; setNeedState({}); return }
    const cached = force ? undefined : needCache.get(key)
    if (cached) { needSeq += 1; setNeedState({ item: cached }); return }
    const id = key.split('\n')[0]!
    if (!force && untrack(needState).item?.id !== id) setNeedState({})
    const seq = ++needSeq
    void read(api.need(id, nameOf)).then((res) => {
      if (seq !== needSeq) return
      if (res.item) putCache(needCache, key, res.item)
      setNeedState(res)
    })
  }
  createEffect(needKey, (key) => { loadNeed(key) })

  const working = createMemo(() => (current()?.live ? currentId() : undefined))
  const [liveState, setLiveState] = createSignal<Read<Live>>({})
  let liveSeq = 0
  const loadLive = (id: string | undefined) => {
    if (!id) { liveSeq += 1; setLiveState({}); return }
    const seq = ++liveSeq
    void read(api.live(id)).then((res) => {
      if (seq !== liveSeq) return
      setLiveState(res)
    })
  }
  createEffect(working, (id) => { loadLive(id) })
  const [waiting] = createOptimisticStore<{ list: Lead[] }>(async () => ({ list: await api.leads() }), { list: [] })
  const leads = createMemo(() => mine(waiting.list))

  createEffect(() => [place(), app()] as const, ([p, where]) => {
    if (p === 'stats') loadStats(where)
    else if (p === 'flow') loadRules(where)
  })

  const followSetup = (id: string) => {
    localStorage.setItem('setup', id)
    setSetupAppSignal(id)
    if (untrack(place) === 'setup') router.replace({ ...untrack(route), setupApp: id })
  }
  let fresh = false
  /** 打开页面时已有的项目。之后多出来的，是 Agent 或命令刚接入的，接着显示它的进度。 */
  let known: Set<string> | undefined
  const preparing = createMemo(async (): Promise<Read<SetupState>> => {
    const id = setupApp(), again = fresh
    fresh = false
    if (place() !== 'setup') return {}
    const answer = await read(api.setup(id, again))
    if (id || !answer.item) return answer
    const added = known && answer.item.projects.find((p) => !known!.has(p.appId))
    known ??= new Set(answer.item.projects.map((p) => p.appId))
    if (added) queueMicrotask(() => followSetup(added.appId))
    return answer
  })

  /** 子单紧跟在母单后面，其余按「在动的在前，做完的在后」。 */
  const sorted = (list: Order[]) => {
    const all = [...list].sort((a, b) => urgency.indexOf(a.state) - urgency.indexOf(b.state) || (a.state === 'done' ? 0 : b.stage - a.stage) || b.at - a.at)
    const ids = new Set(all.map((o) => o.id))
    const byParent = new Map<string, Order[]>()
    for (const o of all) {
      if (o.parent && ids.has(o.parent)) {
        let kids = byParent.get(o.parent)
        if (!kids) { kids = []; byParent.set(o.parent, kids) }
        kids.push(o)
      }
    }
    const out: Order[] = []
    for (const o of all) {
      if (o.parent && ids.has(o.parent)) continue
      out.push(o)
      const kids = byParent.get(o.id)
      if (kids) {
        if (kids.length > 1) kids.sort((a, b) => a.seq - b.seq)
        out.push(...kids)
      }
    }
    return out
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
  const reload = () => {
    detailCache.clear()
    needCache.clear()
    void refresh(board)
    loadDetail(untrack(currentId), untrack(version), true)
    loadNeed(untrack(needKey), true)
    if (untrack(place) === 'stats') loadStats(untrack(app))
    if (untrack(place) === 'flow') loadRules(untrack(app), true)
  }
  /** 执行一次写操作，点下去就说正在做，失败时说清原因。守护进程有话要说，就用它的话。 */
  async function attempt(work: () => Promise<unknown>, done?: Notice, doing = tr`处理中`) {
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
  const send = action(function* (id: string, name: WorkOrderAction, text?: string, files?: File[]): Generator<Promise<string | undefined>, string | undefined, string | undefined> {
    setBoard((b) => {
      const order = b.orders.find((o) => o.id === id)
      // 写给停着的工单的话会让它开始。
      if (order) Object.assign(order, api.effect(name === 'note' && ['held', 'reply', 'later', 'done'].includes(order.state) ? 'run' : name))
    })
    const told = yield api.act(id, name, text, files)
    void refresh(board)
    return told
  })
  async function run(id: string, name: WorkOrderAction, text?: string, files?: File[]) {
    // 需求开始开发后会离开需求池，提示里给出去处。
    const follow = name === 'note' && untrack(place) === 'needs' ? id : undefined
    setBusy((b) => ({ ...b, [id]: name }))
    const ok = await attempt(() => send(id, name, text, files), { text: verbs[name].said, follow }, name === 'ship' ? tr`上线中` : slow.has(name) ? tr`AI 处理中` : undefined)
    setBusy((b) => ({ ...b, [id]: undefined }))
    return ok
  }
  async function ask(id: string, body: string, files: File[] = []) {
    setAskingMap((m) => ({ ...m, [id]: { question: body, files: files.map((f) => f.name), at: Date.now() } }))
    try {
      await api.act(id, 'discuss', body, files)
      const viewing = untrack(currentId) === id || (untrack(place) === 'needs' && untrack(needId) === id)
      if (!viewing) say({ text: verbs.discuss.said, follow: id })
      return true
    } catch (error) {
      say({ text: messageOf(error), fail: true })
      return false
    } finally {
      setAskingMap((m) => ({ ...m, [id]: undefined }))
      reload()
    }
  }
  /** 一单一单来。有一单不行，其余的照做，最后说清几单没成。 */
  const runAll = (ids: string[], name: WorkOrderAction) => attempt(async () => {
    const failed: string[] = []
    for (const id of ids) await send(id, name).catch((error: unknown) => { failed.push(messageOf(error)) })
    if (failed.length) throw new Error(tr`${failed.length} 个工单操作失败：${failed[0]}`)
  }, { text: tr`${ids.length} 个工单${verbs[name].said}` })
  const mergeOrders = (primaryId: string, sourceIds: string[], dispatch = false) => attempt(
    async () => {
      const res = await api.mergeOrders(primaryId, sourceIds, dispatch)
      return res.dispatched
        ? tr`已合并 ${res.mergedIds.length + 1} 个工单并加入队列`
        : tr`已合并 ${res.mergedIds.length + 1} 个工单`
    },
    { text: tr`已合并工单`, follow: primaryId },
  )
  const recover = (f: Fault) => attempt(() => api.resume(f.id), { text: tr`已开始恢复` })
  const start = (n: Need) => {
    const { id } = n
    if (untrack(needOpen)) router.backToParent(true)
    return attempt(() => api.act(id, 'develop'), { text: verbs.develop.said, follow: id })
  }
  const create = async (where: string, kind: 'feedback' | 'requirement', text: string, files: File[]) => {
    say({ text: tr`提交中`, busy: true })
    try {
      const id = await api.create(where, kind, text, files)
      await refresh(board)
      say({ text: kind === 'requirement' ? tr`需求已创建` : tr`工单已创建`, follow: id })
      return true
    } catch (error) {
      say({ text: messageOf(error), fail: true })
      return false
    }
  }
  const review = async (lead: Lead, decision: 'confirm' | 'dismiss') => {
    say({ text: tr`处理中`, busy: true })
    try {
      const res = await api.review(lead, decision)
      await refresh(board)
      void refresh(waiting)
      say({ text: decision === 'confirm' ? tr`已创建工单` : tr`已关闭`, follow: decision === 'confirm' ? res?.workOrderId : undefined })
      return true
    } catch (error) {
      say({ text: messageOf(error), fail: true })
      return false
    }
  }

  const change = (patch: Patch, said = tr`已保存`) => {
    const was = untrack(() => rulesState().item)
    if (!was) return Promise.resolve(false)
    const where = untrack(app)
    const optimistic: Rules = {
      ...was,
      on: { ...was.on, ...patch.on },
      pick: { ...was.pick, ...patch.pick },
      num: { ...was.num, ...patch.num },
      text: { ...was.text, ...patch.text },
    }
    setRulesState({ item: optimistic })
    return attempt(async () => {
      try {
        await api.save(where, patch, was)
        loadRules(where, true)
      } catch (error) {
        setRulesState({ item: was })
        throw error
      }
    }, { text: said })
  }

  const pickApp = (name: string) => {
    chosen = undefined
    setFallbackNeedId('')
    const cur = untrack(route)
    router.replace({ ...cur, app: name, needId: '', needOpen: false })
  }
  function visit(to: Place) {
    if (last.health.needsInbox) to = 'setup'
    if (to !== 'setup') localStorage.removeItem('setup')
    const cur = untrack(route)
    const nextApp = to !== 'flow' && chosen !== undefined ? chosen : cur.app
    if (to !== 'flow' && chosen !== undefined) chosen = undefined
    setFallbackNeedId('')
    router.push({
      ...cur,
      place: to,
      app: to === 'setup' ? '' : nextApp,
      orderId: '',
      liveSheet: '',
      needId: '',
      needOpen: false,
      nodeOpen: false,
      setupApp: to === 'setup' ? untrack(setupAppSignal) : '',
    })
  }
  function setOrderView(next: string) {
    const cur = untrack(route)
    router.replace({ ...cur, orderView: next })
  }
  function openOrders(next = 'all') {
    const cur = untrack(route)
    const nextApp = chosen !== undefined ? chosen : cur.app
    chosen = undefined
    router.push({
      ...cur,
      place: 'orders',
      app: nextApp,
      orderView: next,
      orderId: '',
      liveSheet: '',
      needId: '',
      needOpen: false,
      nodeOpen: false,
    })
  }
  function setLiveSheet(next: LiveSheet) {
    if (!next) { close(); return }
    const cur = untrack(route)
    router.push({ ...cur, place: 'live', liveSheet: next, orderId: '' })
  }
  /** 需求和工单共用编号，谁那里有就去谁那里。 */
  function open(id: string) {
    const cur = untrack(route)
    if (last.needs.some((n) => n.id === id)) {
      router.push({ ...cur, place: 'needs', needId: id, needOpen: true, orderId: '', liveSheet: '', nodeOpen: false })
    } else {
      router.push({ ...cur, orderId: id })
    }
  }
  /** Toast「查看」直达目标工单或需求，只压入一次历史记录。 */
  function follow(id: string) {
    const cur = untrack(route)
    if (last.needs.some((n) => n.id === id)) {
      router.push({ ...cur, place: 'needs', needId: id, needOpen: true, orderId: '', liveSheet: '', nodeOpen: false })
    } else {
      router.push({ ...cur, place: 'orders', orderId: id, liveSheet: '', needOpen: false, nodeOpen: false })
    }
  }
  /** 说得出是哪个项目，就打开那个项目的设置：它可能单独改过。 */
  function inspect(id: string, of: readonly string[] = []) {
    const cur = untrack(route)
    let nextApp = cur.app
    if (new Set(of).size === 1 && of[0] !== cur.app) {
      chosen ??= cur.app
      nextApp = of[0]!
    }
    router.push({
      ...cur,
      place: 'flow',
      app: nextApp,
      node: id,
      nodeOpen: true,
      orderId: '',
      liveSheet: '',
      needOpen: false,
    })
  }
  function close() {
    router.backToParent(isPhoneLayout())
  }

  onSettled(() => {
    let alive = true
    // 上一次读完再等 3 秒，慢的时候不会越堆越多。
    const poll = async () => {
      for (let turn = 1; alive; turn++) {
        await wait(3000)
        if (document.hidden || !alive) continue
        await refresh(board).catch(() => {})
        if (untrack(place) === 'setup' && !document.hidden) await refresh(preparing).catch(() => {})
        if (untrack(working)) loadLive(untrack(working))
        if (untrack(() => detailState().item?.pendingDiscussion)) loadDetail(untrack(currentId), untrack(version), true)
        if (untrack(() => needState().item?.pendingDiscussion)) loadNeed(untrack(needKey), true)
        if (turn % 20 === 0) void refresh(waiting)
      }
    }
    void poll()
    const back = () => { if (!document.hidden) { const t = Date.now(); setNow(t); setMinute(t); void refresh(board) } }
    document.addEventListener('visibilitychange', back)
    const offer = (event: Event) => { event.preventDefault(); setInstaller(() => event as InstallPrompt) }
    const installed = () => setInstaller(undefined)
    window.addEventListener('beforeinstallprompt', offer)
    window.addEventListener('appinstalled', installed)
    const tick = setInterval(() => {
      if (document.hidden) return
      const t = Date.now()
      setNow(t)
      if (t - untrack(minute) >= 15_000) setMinute(t)
    }, 1000)
    return () => {
      alive = false
      router.dispose()
      clearInterval(tick)
      document.removeEventListener('visibilitychange', back)
      window.removeEventListener('beforeinstallprompt', offer)
      window.removeEventListener('appinstalled', installed)
    }
  })

  return {
    place, visit, app, setApp: pickApp, apps: () => board.apps, configuredApps: () => board.configuredApps, health: () => board.health, loaded, orders: () => board.orders, inApp, sorted, faults, needs, asking: () => board.orders.filter((o) => o.gate === 'owner').length, need, needOpen, start, create, leads, review,
    needDetail: () => needState().item, needError: () => needState().error, current, currentId, opened, detail: () => detailState().item, detailError: () => detailState().error, live: () => liveState().item,
    stats: () => statsState().item, statsError: () => statsState().error,
    setup: () => preparing().item, setupError: () => preparing().error, setupApp, setSetupApp: followSetup,
    recheck: (again = false) => { fresh = again; void refresh(preparing) }, prepare: () => { known = undefined; setSetupAppSignal(''); localStorage.removeItem('setup'); visit('setup') },
    open, follow, close, orderView, setOrderView, openOrders, liveSheet, setLiveSheet, node, inspect, nodeOpen, rules: () => rulesState().item, rulesError: () => rulesState().error, change, run, ask, askingFor: (id: string) => askingMap()[id], runAll, mergeOrders, recover,
    busy, notice, hush: () => setNotice(undefined), say, attempt, look, setLook: (to: Look) => { localStorage.setItem('look', to); setLook(to) }, desktopView, setDesktopView, narrow, offline, reload, now, minute, installer,
    install: () => { void installer()?.prompt(); setInstaller(undefined) }
  }
}

export type ConsoleStore = ReturnType<typeof createConsole>
const Console = createContext<ConsoleStore>()
export const useConsole = () => useContext(Console)
export const ConsoleProvider = (props: ParentProps) => <Console value={createConsole()}>{props.children}</Console>
