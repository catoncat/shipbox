import { createEffect, createSignal, Show } from 'solid-js'
import { render } from '@solidjs/web'
import './viewport'
import './style.css'
import { PickBar } from './combine'
import { ContextMenuHost } from './context-menu'
import { DetailPane } from './detail'
import { ModelsPage } from './models'
import { FlowPage } from './flow'
import { IdeasPage } from './ideas'
import { OrdersPage } from './orders'
import { checkUpdate, startPwa, tintBar } from './pwa'
import { Offline, Sidebar, Tabs, Toast, Update } from './shell'
import { ConsoleProvider, useConsole } from './state'
import { SetupPage } from './setup'
import { StatsPage } from './stats'
import type { Place } from './types'
import { Guard, useKey } from './ui'

const root = document.documentElement

function App() {
  const c = useConsole()
  // 访问过的顶层页保留在 DOM 中，切换菜单时仅切换可见性，实现 <50ms 瞬切并保留滚动位置。
  const [visited, setVisited] = createSignal<Partial<Record<Place, true>>>({ [c.place()]: true })
  createEffect(() => c.place(), (p) => {
    if (p !== 'setup' && !visited()[p]) setVisited((prev) => ({ ...prev, [p]: true }))
  })
  createEffect(() => c.look(), (look) => {
    if (look === 'auto') delete root.dataset.look
    else root.dataset.look = look
    tintBar()
  })
  createEffect(() => c.desktopView(), () => { tintBar() })
  // Shipbox 更新时会断开一下，连上就马上看有没有新版本。
  createEffect(() => c.offline(), (reason) => { if (!reason) void checkUpdate() })
  // 装成应用后，图标上显示有几件事等你。
  createEffect(() => c.asks().length, (n) => { void navigator.setAppBadge?.(n).catch(() => {}) })
  useKey((e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element).closest('input, textarea, dialog, [popover]')) return
    if (e.key === 'Escape') return c.close()
    // 详情开着时，上下键按列表的顺序换单。
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
    const rows = [...document.querySelectorAll<HTMLElement>('.tab-pane:not([hidden]) .row')]
    const next = rows[rows.findIndex((r) => r.ariaCurrent === 'true') + step]
    if (!step || !c.currentId() || !next) return
    e.preventDefault()
    next.click()
    next.scrollIntoView({ block: 'nearest' })
  })
  return (
    <div class={['app', { frozen: !!c.offline() }]} data-open={(c.opened() && c.currentId()) || c.nodeOpen() || c.leadsOpen() ? '' : undefined}>
      <div class="titlebar-drag" aria-hidden="true" />
      <Sidebar />
      <Guard>
        <Show when={visited().orders}><div class="tab-pane" hidden={c.place() !== 'orders'}><OrdersPage /></div></Show>
        <Show when={visited().ideas}><div class="tab-pane" hidden={c.place() !== 'ideas'}><IdeasPage /></div></Show>
        <Show when={visited().stats}><div class="tab-pane" hidden={c.place() !== 'stats'}><StatsPage /></div></Show>
        <Show when={visited().flow}><div class="tab-pane" hidden={c.place() !== 'flow'}><FlowPage /></div></Show>
        <Show when={visited().models}><div class="tab-pane" hidden={c.place() !== 'models'}><ModelsPage /></div></Show>
        <Show when={c.place() === 'setup'}><SetupPage /></Show>
      </Guard>
      <PickBar />
      <DetailPane />
      <Tabs />
      <Offline />
      <Update />
      <Toast />
      <ContextMenuHost />
    </div>
  )
}
if (import.meta.env.PROD) startPwa()
render(() => <ConsoleProvider><App /></ConsoleProvider>, document.getElementById('app')!)
