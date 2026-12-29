import { createEffect, Match, Switch } from 'solid-js'
import { render } from '@solidjs/web'
import './viewport'
import './style.css'
import { ContextMenuHost } from './context-menu'
import { DetailPane } from './detail'
import { FlowPage } from './flow'
import { LivePage } from './live'
import { NeedsPage } from './needs'
import { OrdersPage } from './orders'
import { checkUpdate, startPwa, tintBar } from './pwa'
import { Offline, Sidebar, Tabs, Toast, Update } from './shell'
import { ConsoleProvider, useConsole } from './state'
import { SetupPage } from './setup'
import { StatsPage } from './stats'
import { Guard, useKey } from './ui'

const root = document.documentElement

function App() {
  const c = useConsole()
  createEffect(() => c.look(), (look) => {
    if (look === 'auto') delete root.dataset.look
    else root.dataset.look = look
    tintBar()
  })
  createEffect(() => c.desktopView(), () => { tintBar() })
  // Shipbox 更新时会断开一下，连上就马上看有没有新版本。
  createEffect(() => c.offline(), (reason) => { if (!reason) void checkUpdate() })
  // 装成应用后，图标上显示等你回答的需求数。
  createEffect(() => c.asking(), (n) => { void navigator.setAppBadge?.(n).catch(() => {}) })
  useKey((e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element).closest('input, textarea, dialog, [popover]')) return
    if (e.key === 'Escape') return c.close()
    // 详情开着时，上下键按表里的顺序换单。
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
    const rows = [...document.querySelectorAll<HTMLElement>('.board .orders tbody tr')]
    const next = rows[rows.findIndex((r) => r.ariaSelected === 'true') + step]
    if (!step || !c.currentId() || !next) return
    e.preventDefault()
    next.click()
    next.scrollIntoView({ block: 'nearest' })
  })
  return (
    <div class={['app', { frozen: !!c.offline() }]} data-open={(c.opened() && c.currentId()) || c.nodeOpen() || c.needOpen() || c.liveSheet() ? '' : undefined}>
      <Sidebar />
      <Guard><Switch>
        <Match when={c.place() === 'live'}><LivePage /></Match>
        <Match when={c.place() === 'orders'}><OrdersPage /></Match>
        <Match when={c.place() === 'needs'}><NeedsPage /></Match>
        <Match when={c.place() === 'stats'}><StatsPage /></Match>
        <Match when={c.place() === 'flow'}><FlowPage /></Match>
        <Match when={c.place() === 'setup'}><SetupPage /></Match>
      </Switch></Guard>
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
