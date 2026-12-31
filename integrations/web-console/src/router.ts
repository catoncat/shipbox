import type { Place } from './types'

export interface Route {
  place: Place
  app: string
  /** 还没开单的线索和报错，盖在工单页上。 */
  leads: boolean
  /** 打开的工单或想法。 */
  orderId: string
  node: string
  nodeOpen: boolean
  setupApp: string
}

const PLACES = new Set<string>(['orders', 'ideas', 'stats', 'flow', 'models', 'setup'] satisfies Place[])
/** 以前的页面，收藏和通知里的链接还会用到。 */
const MOVED: Readonly<Record<string, Place>> = { live: 'orders', needs: 'ideas' }
const NODES = new Set(['in', 'check', 'judge', 'fix', 'test', 'merge', 'ship', 'need', 'split', 'reply', 'close', 'tell', 'heal'])

const safeDecode = (segment: string): string => {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

export const defaultRoute = (): Route => ({ place: 'orders', app: '', leads: false, orderId: '', node: 'fix', nodeOpen: false, setupApp: '' })

/** 解析 `#/...` 路由哈希。非法或缺失片段回退到安全默认值。 */
export function parseHash(rawHash: string): Route {
  const route = defaultRoute()
  const [rawPath = '', query = ''] = rawHash.replace(/^#/, '').split('?')
  const [head = '', ...rest] = rawPath.split('/').map(safeDecode).filter(Boolean)
  const place = MOVED[head] ?? (PLACES.has(head) ? head as Place : undefined)
  if (place) route.place = place
  if (route.place !== 'setup') route.app = new URLSearchParams(query).get('app')?.trim() ?? ''
  if (!place) return route

  if (place === 'setup') {
    route.setupApp = rest[0] ?? ''
    return route
  }
  if (place === 'orders' && rest[0] === 'leads') {
    route.leads = true
    rest.shift()
  } else if (place === 'orders' && rest[0] === 'shipped') rest.shift()
  else if (place === 'flow' && rest[0] && NODES.has(rest[0])) {
    route.node = rest.shift()!
    route.nodeOpen = true
  }
  const at = rest.indexOf('order')
  if (at >= 0) route.orderId = rest[at + 1] ?? ''
  else if (place === 'orders' || place === 'ideas') route.orderId = rest[0] ?? ''
  return route
}

/** 序列化为规范的 `#/...` 路由哈希。 */
export function formatHash(route: Route): string {
  const segs: string[] = [route.place]
  const id = route.orderId && encodeURIComponent(route.orderId)
  if (route.place === 'orders' && route.leads) segs.push('leads')
  if (route.place === 'flow' && route.nodeOpen && NODES.has(route.node)) segs.push(route.node)
  if (route.place === 'setup') { if (route.setupApp) segs.push(encodeURIComponent(route.setupApp)) }
  else if (id) segs.push(...(route.place === 'orders' || route.place === 'ideas' ? [id] : ['order', id]))
  const qs = route.place !== 'setup' && route.app ? `?${new URLSearchParams({ app: route.app })}` : ''
  return `#/${segs.join('/')}${qs}`
}

/** 计算当前内页或详情的上一级路由；已在顶层页面时返回 null。 */
export function parentRoute(route: Route): Route | null {
  if (route.orderId) return { ...route, orderId: '' }
  if (route.place === 'orders' && route.leads) return { ...route, leads: false }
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
