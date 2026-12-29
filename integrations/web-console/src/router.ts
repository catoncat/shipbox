import type { Place } from './types'

export type LiveSheet = '' | 'leads'

export interface Route {
  place: Place
  app: string
  orderView: string
  liveSheet: LiveSheet
  orderId: string
  needId: string
  needOpen: boolean
  node: string
  nodeOpen: boolean
  setupApp: string
}

const VALID_PLACES = new Set<Place>(['live', 'orders', 'needs', 'stats', 'flow', 'setup'])
const VALID_VIEWS = new Set(['all', 'going', 'broken', 'held', 'reply', 'later', 'done'])
const VALID_SHEETS = new Set<LiveSheet>(['leads'])
const VALID_NODES = new Set(['in', 'check', 'judge', 'fix', 'test', 'merge', 'ship', 'need', 'split', 'reply', 'close', 'tell', 'heal'])

const safeDecode = (segment: string): string => {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

export const defaultRoute = (): Route => ({
  place: 'live',
  app: '',
  orderView: 'all',
  liveSheet: '',
  orderId: '',
  needId: '',
  needOpen: false,
  node: 'fix',
  nodeOpen: false,
  setupApp: '',
})

/** 解析 `#/...` 路由哈希。非法或缺失片段回退到安全默认值。 */
export function parseHash(rawHash: string): Route {
  const route = defaultRoute()
  const trimmed = rawHash.replace(/^#/, '')
  const qIndex = trimmed.indexOf('?')
  const rawPath = (qIndex >= 0 ? trimmed.slice(0, qIndex) : trimmed).replace(/^\/+|\/+$/g, '')
  const query = new URLSearchParams(qIndex >= 0 ? trimmed.slice(qIndex + 1) : '')

  const app = query.get('app')?.trim() ?? ''
  const view = query.get('view')?.trim() ?? ''
  if (view && VALID_VIEWS.has(view)) route.orderView = view

  if (!rawPath) {
    route.app = app
    return route
  }

  const parts = rawPath.split('/').map(safeDecode).filter(Boolean)
  const head = parts[0] as Place | undefined
  if (!head || !VALID_PLACES.has(head)) {
    route.app = app
    return route
  }
  route.place = head
  if (head !== 'setup') route.app = app

  if (head === 'live') {
    const second = parts[1]
    if (second === 'order' && parts[2]) {
      route.orderId = parts[2]
    } else if (second === 'shipped') {
      route.place = 'orders'
      route.orderView = 'done'
      if (parts[2] === 'order' && parts[3]) route.orderId = parts[3]
    } else if (second && VALID_SHEETS.has(second as LiveSheet)) {
      route.liveSheet = second as LiveSheet
      if (parts[2] === 'order' && parts[3]) route.orderId = parts[3]
    }
  } else if (head === 'orders') {
    if (parts[1] === 'order' && parts[2]) route.orderId = parts[2]
    else if (parts[1]) route.orderId = parts[1]
  } else if (head === 'needs') {
    if (parts[1] === 'order' && parts[2]) {
      route.orderId = parts[2]
    } else if (parts[1]) {
      route.needId = parts[1]
      route.needOpen = true
      if (parts[2] === 'order' && parts[3]) route.orderId = parts[3]
    }
  } else if (head === 'stats') {
    if (parts[1] === 'order' && parts[2]) route.orderId = parts[2]
    else if (parts[1]) route.orderId = parts[1]
  } else if (head === 'flow') {
    if (parts[1] === 'order' && parts[2]) {
      route.orderId = parts[2]
    } else if (parts[1] && VALID_NODES.has(parts[1])) {
      route.node = parts[1]
      route.nodeOpen = true
      if (parts[2] === 'order' && parts[3]) route.orderId = parts[3]
    }
  } else if (head === 'setup') {
    if (parts[1]) route.setupApp = parts[1]
  }

  return route
}

/** 序列化为规范的 `#/...` 路由哈希。 */
export function formatHash(route: Route): string {
  const segs: string[] = [route.place]
  const params = new URLSearchParams()

  if (route.place === 'live') {
    if (route.liveSheet) segs.push(route.liveSheet)
    if (route.orderId) segs.push('order', encodeURIComponent(route.orderId))
  } else if (route.place === 'orders') {
    if (route.orderId) segs.push(encodeURIComponent(route.orderId))
    if (route.orderView && route.orderView !== 'all' && VALID_VIEWS.has(route.orderView)) {
      params.set('view', route.orderView)
    }
  } else if (route.place === 'needs') {
    if (route.needOpen && route.needId) segs.push(encodeURIComponent(route.needId))
    if (route.orderId) segs.push('order', encodeURIComponent(route.orderId))
  } else if (route.place === 'stats') {
    if (route.orderId) segs.push('order', encodeURIComponent(route.orderId))
  } else if (route.place === 'flow') {
    if (route.nodeOpen && route.node && VALID_NODES.has(route.node)) segs.push(route.node)
    if (route.orderId) segs.push('order', encodeURIComponent(route.orderId))
  } else if (route.place === 'setup') {
    if (route.setupApp) segs.push(encodeURIComponent(route.setupApp))
  }

  if (route.place !== 'setup' && route.app) params.set('app', route.app)
  const qs = params.toString()
  return `#/${segs.join('/')}${qs ? `?${qs}` : ''}`
}

/** 计算当前内页或详情的上一级路由；已在顶层页面时返回 null。 */
export function parentRoute(route: Route): Route | null {
  if (route.orderId) return { ...route, orderId: '' }
  if (route.place === 'live' && route.liveSheet) return { ...route, liveSheet: '' }
  if (route.place === 'needs' && route.needOpen) return { ...route, needOpen: false }
  if (route.place === 'flow' && route.nodeOpen) return { ...route, nodeOpen: false }
  return null
}

export const sameRoute = (a: Route, b: Route): boolean => formatHash(a) === formatHash(b)

interface HistoryState {
  sbNav?: boolean
  idx?: number
}

export interface Router {
  readonly initial: Route
  push(next: Route): void
  replace(next: Route): void
  /** 关闭当前浮层/二级页：若历史栈上一条就是父级则走 history.back()，否则 replace 到父级避免退出 PWA。 */
  backToParent(preferStepBack?: boolean): boolean
  dispose(): void
}

export function createRouter(onChange: (next: Route) => void): Router {
  let current = parseHash(window.location.hash)
  const existing = window.history.state as HistoryState | null
  let currentIdx = existing?.sbNav && typeof existing.idx === 'number' ? existing.idx : 0
  const stack = new Map<number, string>()

  const initialHash = formatHash(current)
  stack.set(currentIdx, initialHash)
  window.history.replaceState({ sbNav: true, idx: currentIdx } satisfies HistoryState, '', initialHash)

  const push = (next: Route) => {
    const hash = formatHash(next)
    if (hash === formatHash(current)) {
      current = next
      onChange(next)
      return
    }
    currentIdx += 1
    // 清理前进分叉后的旧记录
    for (const key of stack.keys()) {
      if (key > currentIdx) stack.delete(key)
    }
    stack.set(currentIdx, hash)
    current = next
    window.history.pushState({ sbNav: true, idx: currentIdx } satisfies HistoryState, '', hash)
    onChange(next)
  }

  const replace = (next: Route) => {
    const hash = formatHash(next)
    stack.set(currentIdx, hash)
    current = next
    window.history.replaceState({ sbNav: true, idx: currentIdx } satisfies HistoryState, '', hash)
    onChange(next)
  }

  const backToParent = (preferStepBack = false): boolean => {
    const parent = parentRoute(current)
    if (!parent) return false
    const parentHash = formatHash(parent)
    const prevHash = currentIdx > 0 ? stack.get(currentIdx - 1) : undefined
    if (prevHash && (prevHash === parentHash || (preferStepBack && current.orderId))) {
      window.history.back()
      return true
    }
    replace(parent)
    return true
  }

  const onPopState = (event: PopStateEvent) => {
    const state = event.state as HistoryState | null
    currentIdx = state?.sbNav && typeof state.idx === 'number' ? state.idx : 0
    const next = parseHash(window.location.hash)
    stack.set(currentIdx, formatHash(next))
    current = next
    onChange(next)
  }

  const onHashChange = () => {
    const next = parseHash(window.location.hash)
    if (formatHash(next) === formatHash(current)) return
    current = next
    stack.set(currentIdx, formatHash(next))
    onChange(next)
  }

  window.addEventListener('popstate', onPopState)
  window.addEventListener('hashchange', onHashChange)

  return {
    initial: current,
    push,
    replace,
    backToParent,
    dispose: () => {
      window.removeEventListener('popstate', onPopState)
      window.removeEventListener('hashchange', onHashChange)
    },
  }
}
