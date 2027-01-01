import { action, createContext, createEffect, createMemo, createOptimisticStore, createSignal, flush, onSettled, refresh, untrack, useContext, type ParentProps } from 'solid-js'
import type { ErrorMuteMode, SetupState } from '@shipbox/daemon/client'
import { isActionableLead } from './adapt'
import * as api from './api'
import { closeContextMenu } from './context-menu'
import { setAutoReloadGuard } from './pwa'
import { groupFor, type Answer } from './answers'
import type { MergePlan } from './merge-logic'
import { createSelection } from './selection'
import { createRouter, type Route } from './router'
import { play } from './sound'
import { shippingText, states, verbs, type Verb } from './words'
import type { Detail, Fault, Lead, LeadsState, Live, ModelChoice, Order, Patch, Place, Rules, Snapshot, State, Stats, Tone } from './types'
import { tr } from './lang'
import { desktopView, isPhoneLayout, narrow, setDesktopView } from './viewport'

export const places: { id: Place; name: string; icon: string }[] = [
  { id: 'orders', name: tr`工单#页面`, icon: 'inbox' },
  { id: 'ideas', name: tr`想法#页面`, icon: 'spark' },
  { id: 'stats', name: tr`统计`, icon: 'chart' },
  { id: 'flow', name: tr`流程`, icon: 'flow' },
  { id: 'models', name: tr`工具与模型`, icon: 'wrench' }
]
const usesRules = (place: Place) => place === 'flow' || place === 'models'
export const toneOf = (o: Order): Tone => o.trouble ? 'fail' : o.resolution === 'deployed' && o.state === 'done' ? 'done' : states[o.state].tone

interface Notice { text: string; fail?: boolean; follow?: string; busy?: boolean }
interface Read<T> { item?: T; error?: string }
const urgency: State[] = ['you', 'ai', 'customer', 'done']
const messageOf = (error: unknown) => (error instanceof Error ? error.message : tr`操作失败，请重试`)
const read = async <T,>(work: Promise<T>): Promise<Read<T>> => { try { return { item: await work } } catch (error) { return { error: messageOf(error) } } }
const nothing: Snapshot = { orders: [], faults: [], apps: [], configuredApps: [], batchApps: [], health: { version: '', connected: false, draining: false, healing: false } }
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 浏览器说可以装的时候给的。Safari 没有，用它自己的「添加到程序坞」。 */
interface InstallPrompt extends Event { prompt(): Promise<unknown> }

export type Look = 'auto' | 'light' | 'dark'
const looked = (): Look => { const look = localStorage.getItem('look'); return look === 'light' || look === 'dark' ? look : 'auto' }

const detailCache = new Map<string, Detail>()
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
      router.replace({ ...next, place: 'setup', app: '', orderId: '', leads: false, nodeOpen: false })
      return
    }
    setRoute(next)
  })
  const [route, setRoute] = createSignal<Route>(router.initial)

  const place = createMemo(() => route().place)
  const leadsOpen = createMemo(() => route().leads)
  const app = createMemo(() => route().app)
  const picked = createMemo(() => route().orderId)
  const opened = createMemo(() => !!route().orderId)
  const node = createMemo(() => route().node)
  const nodeOpen = createMemo(() => route().nodeOpen)
  const routeSetupApp = createMemo(() => route().setupApp)
  /** 正在接入的项目，刷新页面后接着做。 */
  const [setupAppSignal, setSetupAppSignal] = createSignal(router.initial.setupApp || localStorage.getItem('setup') || '')
  const setupApp = createMemo(() => (place() === 'setup' && routeSetupApp()) || setupAppSignal())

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

  const [rulesState, setRulesState] = createSignal<Read<Rules> & { app?: string }>({})
  const [savingRules, setSavingRules] = createSignal(false)
  const changes: { where: string; patch: Patch }[] = []
  let rulesSeq = 0
  // 工具、模型和阶段覆盖一起采用后台解析结果。开关、数值和文本先显示尚未保存的改动。
  const showRules = (where: string) => {
    const source = api.cachedRules(where)
    const item = source && { ...source, on: { ...source.on }, num: { ...source.num }, text: { ...source.text } }
    if (item) for (const change of changes) {
      if (change.where !== where) continue
      const { on, num, text } = change.patch
      Object.assign(item.on, on)
      Object.assign(item.num, num)
      Object.assign(item.text, text)
    }
    setRulesState({ app: where, item })
  }
  const loadRules = (where: string, silent = false) => {
    const seq = ++rulesSeq
    if (where && changes.some(change => !change.where)) {
      setRulesState({ app: where })
      return
    }
    if (!silent) showRules(where)
    if (changes.some(change => change.where === where)) return
    void read(api.rules(where)).then((res) => {
      if (seq !== rulesSeq || untrack(app) !== where) return
      if (res.item || !api.cachedRules(where)) setRulesState({ app: where, ...res })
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
      const { orders, configuredApps, health } = last
      const unfinished = localStorage.getItem('setup') !== null || !(orders.length || configuredApps.length)
      if (health.needsInbox || (!arrived && unfinished)) {
        router.replace({ ...untrack(route), place: 'setup', app: '', orderId: '', leads: false, nodeOpen: false, setupApp: untrack(setupAppSignal) })
      } else if (!prefetched) {
        prefetched = true
        // 首次快照完成后后台预热流程配置，确保首次点击「流程」也无需等待网络。
        window.setTimeout(() => {
          const where = untrack(app)
          if (!usesRules(untrack(place)) && !api.cachedRules(where)) void read(api.rules(where))
        }, 120)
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
  const [shipErrors, setShipErrors] = createSignal<Readonly<Record<string, string | undefined>>>({})
  /** 每一单正在做的操作，做完才有结果。 */
  const [singleBusy, setBusy] = createSignal<Readonly<Record<string, Verb | undefined>>>({})
  /** 每条想法里正在等 AI 回答的那句话。 */
  const [askingMap, setAskingMap] = createSignal<Readonly<Record<string, { question: string; files?: string[]; at: number } | undefined>>>({})
  const multi = createSelection(board, app, singleBusy)
  const { busy, picks, setPicks } = multi.controls
  setAutoReloadGuard(() => !savingRules() && !picks()?.length && !Object.values(busy()).some(Boolean) && !Object.values(askingMap()).some(Boolean))

  const mine = <T extends { app: string }>(list: readonly T[]) => list.filter((x) => !app() || x.app === app())
  const orders = createMemo(() => mine(board.orders).filter((o) => !o.idea))
  const ideas = createMemo(() => mine(board.orders).filter((o) => o.idea).sort((a, b) => b.updatedAt - a.updatedAt))
  const faults = createMemo(() => board.faults.filter((f) => !app() || f.apps.includes(app())))
  const faultOf = (o: Order) => board.faults.find((f) => f.id === o.fault)
  /** 同一个原因停下的，一起处理一次就够。 */
  const together = (o: Order) => groupFor(o, faultOf(o))
  /** 等你的事。同一个原因停下的几单只算一件。 */
  const asks = createMemo(() => {
    const seen = new Set<string>()
    return orders().filter((o) => o.state === 'you').sort((a, b) => a.updatedAt - b.updatedAt).filter((o) => {
      const f = together(o)
      if (f && seen.has(f.id)) return false
      if (f) seen.add(f.id)
      return true
    })
  })
  const current = createMemo(() => board.orders.find((o) => o.id === picked()))
  const currentId = createMemo(() => current()?.id)
  // 详情要问远端收件箱，所以只在单子变了的时候重新读，并按 stamp 缓存，重开同一单零等待。
  // 用普通信号而非挂起式异步 store，确保抽屉滑出和返回手势永远 0ms 响应，不被接口耗时阻塞。
  const version = createMemo(() => current()?.stamp)
  const [detailState, setDetailState] = createSignal<Read<Detail>>({})
  let detailSeq = 0
  let newest: Promise<void> | undefined
  /** 读完才算完。中途又读了一次，就等到新的那次读完。 */
  const loadDetail = (id: string | undefined, stamp: string | undefined, force = false) => (newest = readDetail(id, stamp, force))
  const readDetail = async (id: string | undefined, stamp: string | undefined, force: boolean): Promise<void> => {
    if (!id) { detailSeq += 1; setDetailState({}); return }
    const key = `${id}:${stamp ?? ''}`
    const cached = force ? undefined : detailCache.get(key)
    if (cached) { detailSeq += 1; setDetailState({ item: cached }); return }
    if (!force && untrack(detailState).item?.id !== id) setDetailState({})
    const seq = ++detailSeq
    const res = await read(api.detail(id))
    if (seq !== detailSeq) return newest
    if (res.item) putCache(detailCache, key, res.item)
    setDetailState(res)
  }
  createEffect(() => [currentId(), version()] as const, ([id, stamp]) => { void loadDetail(id, stamp) })
  // 想法开始做就到了工单页，改成想法就回到想法页，旧链接也一样。
  createEffect(() => { const o = current(), at = place(); return o && (at === 'orders' || at === 'ideas') && (o.idea ? 'ideas' : 'orders') }, (to) => {
    if (to && to !== untrack(place)) router.replace({ ...untrack(route), place: to, leads: false })
  })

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
  const emptyLeads: LeadsState = { list: [], muted: [], desk: { enabled: false, organizing: false, lastOrganizedAt: null, model: null } }
  const [waiting] = createOptimisticStore<LeadsState>(() => api.leads(), emptyLeads)
  const leads = createMemo(() => mine(waiting.list))
  const actionableLeads = createMemo(() => leads().filter(isActionableLead))
  const mutedErrors = createMemo(() => waiting.muted.filter((m) => !app() || m.appId === app()))
  const [organizingErrors, setOrganizingErrors] = createSignal(false)

  createEffect(() => [place(), app()] as const, ([p, where]) => {
    if (p === 'stats') loadStats(where)
    else if (usesRules(p)) loadRules(where)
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
    const all = [...list].sort((a, b) => urgency.indexOf(a.state) - urgency.indexOf(b.state) || Number(b.live) - Number(a.live) || b.at - a.at)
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
    void refresh(board)
    const detail = loadDetail(untrack(currentId), untrack(version), true)
    if (untrack(place) === 'stats') loadStats(untrack(app))
    if (usesRules(untrack(place))) loadRules(untrack(app), true)
    return detail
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
  const send = action(function* (id: string, name: Verb, text?: string, files?: File[]): Generator<Promise<string | undefined>, string | undefined, string | undefined> {
    setBoard((b) => {
      const order = b.orders.find((o) => o.id === id)
      // 写给停着的工单的话会让它开始。
      if (order) Object.assign(order, api.effect(name === 'note' && order.state !== 'ai' && !order.hand ? 'run' : name))
    })
    const told = yield api.act(id, name, text, files)
    void refresh(board)
    return told
  })
  async function run(id: string, name: Verb, text?: string, files?: File[], once?: ModelChoice) {
    if (name === 'ship' && untrack(busy)[id]) return false
    setBusy((b) => ({ ...b, [id]: name }))
    if (untrack(shipErrors)[id]) setShipErrors((b) => ({ ...b, [id]: undefined }))
    // Keep the one-run selection mounted until the daemon accepts it.
    const perform = once && (name === 'run' || name === 'handback')
      ? () => api.act(id, name, text, files, once)
      : () => send(id, name, text, files)
    // Keep the order where it was clicked until the server confirms a result.
    const delivery = name === 'ship' ? untrack(() => board.orders.find((o) => o.id === id)?.deliveryAction) : undefined
    const ship = () => api.act(id, name, '', [], { verifyOnly: delivery === 'verify' }).catch((error) => {
      setShipErrors((b) => ({ ...b, [id]: messageOf(error) }))
      throw error
    })
    try {
      const doing = name === 'ship' ? shippingText(delivery) : undefined
      return await attempt(name === 'ship' ? ship : perform, { text: verbs[name].said }, doing)
    } finally {
      setBusy((b) => ({ ...b, [id]: undefined }))
    }
  }
  /** 想法和已完成的工单里，AI 先看这句话是提问还是要求；想法只在明确要求开工时才开始开发。 */
  async function ask(id: string, body: string, files: File[] = []) {
    const order = untrack(() => board.orders.find((o) => o.id === id))
    setAskingMap((m) => ({ ...m, [id]: { question: body, files: files.map((f) => f.name), at: Date.now() } }))
    try {
      const started = await api.act(id, 'discuss', body, files, { mayStart: order?.idea || order?.state === 'done' })
      if (started) say({ text: started })
      else if (untrack(currentId) !== id) say({ text: tr`AI 已回复`, follow: id })
      return true
    } catch (error) {
      say({ text: messageOf(error), fail: true })
      return false
    } finally {
      // 先读到回答再收起等待中的那句话，对话才不会先变短再变长。
      await reload()
      setAskingMap((m) => ({ ...m, [id]: undefined }))
    }
  }
  /** 点菜单里的一项。正在处理的要先停下，才能改成想法。 */
  const press = async (o: Order, name: Verb) => (name !== 'to_requirement' || o.can.includes(name) || await run(o.id, 'cancel')) && run(o.id, name)
  /** 没在处理的先问 AI。你接手以后窗口已经关了，再说话就是交还给 AI。 */
  const tell = async (o: Order, body: string, files: File[]) => o.idea || o.state === 'done' ? ask(o.id, body, files) : await run(o.id, 'note', body, files) && (!o.hand?.ended || !o.can.includes('handback') || run(o.id, 'handback'))
  const answer = (o: Order, to: Answer) => {
    if ('href' in to) {
      window.open(to.href, '_blank', 'noopener,noreferrer')
      return
    }
    return 'resume' in to ? recover(to.resume) : 'node' in to ? Promise.resolve(inspect(to.node, to.apps)) : run(o.id, to.act, to.text)
  }
  const recover = (f: Fault) => attempt(() => api.resume(f.id), { text: tr`已开始恢复` })
  const shipBatch = () => multi.submit('ship', async (ids) => {
    try {
      const done = await api.shipBatch(ids)
      say({ text: done.deployed ? tr`${done.ids.length} 个工单已上线` : tr`已核实，无需重新部署` })
      return true
    } catch (error) {
      multi.setBatchError(messageOf(error))
      return false
    } finally {
      reload()
    }
  })
  /** 合起来以后直接打开那一单。 */
  const combine = (plan: MergePlan, text: string, later: boolean) => multi.submit('combine', () => attempt(async () => {
    const id = await api.combine(plan, text, later)
    await refresh(board)
    open(id)
  }, { text: later ? tr`已合并为一条想法` : tr`已合并为一个工单，开始处理` }))
  const create = async (where: string, idea: boolean, text: string, files: File[]) => {
    say({ text: tr`提交中`, busy: true })
    try {
      const id = await api.create(where, idea ? 'requirement' : 'feedback', text, files)
      await refresh(board)
      say({ text: idea ? tr`想法已保存` : tr`工单已创建`, follow: id })
      return true
    } catch (error) {
      say({ text: messageOf(error), fail: true })
      return false
    }
  }
  const review = async (lead: Lead, decision: 'confirm' | 'dismiss', mode?: ErrorMuteMode | 'once') => {
    say({ text: tr`处理中`, busy: true })
    try {
      const res = await api.review(lead, decision, mode)
      await refresh(board)
      void refresh(waiting)
      const label = decision === 'confirm' ? tr`已创建工单` : mode && mode !== 'once' ? tr`已静音` : tr`已关闭`
      say({ text: label, follow: decision === 'confirm' ? res?.workOrderId : undefined })
      return true
    } catch (error) {
      say({ text: messageOf(error), fail: true })
      return false
    }
  }
  const muteBatch = async (items: readonly Lead[], mode: ErrorMuteMode = '7d') => {
    if (!items.length) return false
    say({ text: tr`处理中`, busy: true })
    try {
      for (const item of items) await api.review(item, 'dismiss', mode)
      void refresh(waiting)
      say({ text: tr`已静音` })
      return true
    } catch (error) {
      say({ text: messageOf(error), fail: true })
      return false
    }
  }
  const unmuteError = async (familyId: string) => {
    say({ text: tr`处理中`, busy: true })
    try {
      await api.unmuteError(familyId)
      void refresh(waiting)
      say({ text: tr`已恢复显示` })
      return true
    } catch (error) {
      say({ text: messageOf(error), fail: true })
      return false
    }
  }
  const organizeErrors = async () => {
    if (organizingErrors()) return false
    setOrganizingErrors(true)
    say({ text: tr`整理中`, busy: true })
    try {
      await api.organizeErrors(untrack(app) || undefined)
      await refresh(waiting)
      say({ text: tr`已整理` })
      return true
    } catch (error) {
      say({ text: messageOf(error), fail: true })
      return false
    } finally {
      setOrganizingErrors(false)
    }
  }

  // 按点击顺序保存，只让当前项目更新画面。失败时从最后一次保存结果重放后续改动。
  let saving: Promise<boolean> = Promise.resolve(true)
  const change = (patch: Patch, said = tr`已保存`) => {
    const where = untrack(app)
    if (!api.cachedRules(where) || untrack(rulesState).app !== where) return Promise.resolve(false)
    rulesSeq++
    changes.push({ where, patch })
    setSavingRules(true)
    showRules(where)
    saving = saving.then(async () => {
      const { item: shared, error } = await read(api.save(where, patch))
      changes.shift()
      setSavingRules(changes.length > 0)
      const current = untrack(app)
      if (current === where) showRules(where)
      else if ((!where || shared) && usesRules(untrack(place))) loadRules(current)
      if (error !== undefined) say({ text: error, fail: true })
      else if (!changes.length) say({ text: said })
      return error === undefined
    })
    say({ text: tr`处理中`, busy: true })
    return saving
  }

  const pickApp = (name: string) => {
    chosen = undefined
    router.replace({ ...untrack(route), app: name })
  }
  function visit(to: Place) {
    if (last.health.needsInbox) to = 'setup'
    if (to !== 'setup') localStorage.removeItem('setup')
    const cur = untrack(route)
    const nextApp = !usesRules(to) && chosen !== undefined ? chosen : cur.app
    if (!usesRules(to) && chosen !== undefined) chosen = undefined
    if (to !== 'orders' && to !== 'ideas') setPicks(undefined)
    router.push({
      ...cur,
      place: to,
      app: to === 'setup' ? '' : nextApp,
      orderId: '',
      leads: false,
      nodeOpen: false,
      setupApp: to === 'setup' ? untrack(setupAppSignal) : '',
    })
  }
  const openLeads = () => router.push({ ...untrack(route), place: 'orders', leads: true, orderId: '' })
  /** 想法和工单共用编号，在各自的页面里打开。统计和流程页上直接盖一层。 */
  function open(id: string) {
    const cur = untrack(route)
    const idea = last.orders.find((o) => o.id === id)?.idea
    const place = idea ? 'ideas' : cur.place === 'ideas' || cur.place === 'setup' ? 'orders' : cur.place
    router.push({ ...cur, place, orderId: id })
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
      leads: false,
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
        if (untrack(() => detailState().item?.pendingDiscussion)) void loadDetail(untrack(currentId), untrack(version), true)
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
    place, visit, app, setApp: pickApp, apps: () => board.apps, configuredApps: () => board.configuredApps, health: () => board.health, loaded,
    all: () => board.orders, orders, ideas, sorted, faults, faultOf, together, asks,
    leads, actionableLeads, mutedErrors, errorDesk: () => waiting.desk, organizingErrors, leadsOpen, openLeads, review, muteBatch, unmuteError, organizeErrors, create,
    ...multi.controls, combine, shipBatch,
    current, currentId, opened, detail: () => detailState().item, detailError: () => detailState().error, live: () => liveState().item,
    stats: () => statsState().item, statsError: () => statsState().error,
    setup: () => preparing().item, setupError: () => preparing().error, setupApp, setSetupApp: followSetup,
    recheck: (again = false) => { fresh = again; void refresh(preparing) }, prepare: () => { known = undefined; setSetupAppSignal(''); localStorage.removeItem('setup'); visit('setup') },
    open, close, node, inspect, nodeOpen, change, savingRules, rules: () => rulesState().app === app() ? rulesState().item : undefined,
    rulesError: () => rulesState().app === app() ? rulesState().error : undefined, run, tell, ask, answer, press, askingFor: (id: string) => askingMap()[id],
    shipErrors, notice, hush: () => setNotice(undefined), say, attempt, look, setLook: (to: Look) => { localStorage.setItem('look', to); setLook(to) }, desktopView, setDesktopView, narrow, offline, reload, now, minute, installer,
    install: () => { void installer()?.prompt(); setInstaller(undefined) }
  }
}

export type ConsoleStore = ReturnType<typeof createConsole>
const Console = createContext<ConsoleStore>()
export const useConsole = () => useContext(Console)
export const ConsoleProvider = (props: ParentProps) => <Console value={createConsole()}>{props.children}</Console>
