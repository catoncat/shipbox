import { createEffect, createMemo, Errored, For, Loading, Match, Show, Switch } from 'solid-js'
import { render } from '@solidjs/web'
import './style.css'
import { DetailPane } from './detail'
import { LivePage } from './live'
import { RulesPage } from './rules'
import { AppMenu, BucketBar, Offline, Sidebar, Tabs, Toast } from './shell'
import { SignalRow } from './signals'
import { buckets, ConsoleProvider, places, useConsole } from './state'
import { StatsPage } from './stats'
import type { Order } from './types'
import { Icon, Menu, useKey } from './ui'

const root = document.documentElement

function Row(props: { order: Order }) {
  const c = useConsole()
  const line = () => {
    const o = props.order
    const live = o.live?.steps.find((s) => s.state === 'now')?.title
    return [o.round > 1 && `第 ${o.round} 轮`, live ?? o.queue ?? o.why ?? `${o.person} · ${o.app}`].filter(Boolean).join(' · ')
  }
  const nested = () => !!props.order.parent && c.shown().some((o) => o.id === props.order.parent)
  return (
    <button type="button" class={['row', { fresh: !!props.order.hold, child: nested() }]} aria-current={c.currentId() === props.order.id ? 'true' : undefined} onClick={() => c.pick(props.order.id)}>
      <strong>{props.order.title}</strong><time>{nested() ? `第 ${props.order.seq} 单` : props.order.time}</time>
      <small>{line()}</small><em class={props.order.tone}>{props.order.label}</em>
    </button>
  )
}

function Orders() {
  const c = useConsole()
  const key = (o: Order) => (c.place() === 'needs' ? o.topic ?? '其他' : o.parent ? c.shown().find((p) => p.id === o.parent)?.day ?? o.day : o.day)
  const groups = createMemo(() => [...new Set(c.shown().map(key))])
  const empty = () => (c.query() ? '没有找到' : c.place() === 'needs' ? '还没有需求' : buckets.find((b) => b.id === c.bucket())!.empty)
  return (
    <For each={groups()} fallback={<div class="empty"><Icon name={c.query() ? 'search' : 'check'} size={30} /><b>{empty()}</b></div>}>
      {(name) => (
        <section><h2>{name}</h2>
          <div class="rows"><For each={c.shown().filter((o) => key(o) === name)} keyed={(o) => o.id}>{(o) => <Row order={o()} />}</For></div>
        </section>
      )}
    </For>
  )
}

const Signals = () => {
  const c = useConsole()
  return (
    <Show when={c.signals().length} fallback={<div class="empty"><Icon name="check" size={30} /><b>{c.query() ? '没有找到' : c.place() === 'errors' ? '没有未处理的报错' : '没有待核实的线索'}</b></div>}>
      <div class="rows"><For each={c.signals()} keyed={(x) => x.id}>{(x) => <SignalRow item={x()} />}</For></div>
    </Show>
  )
}

const hints = { orders: '标题、提交人、编号', needs: '标题、提出人、主题', errors: '报错内容', finds: '线索标题' }
function List() {
  const c = useConsole()
  const kind = () => c.place() as keyof typeof hints
  return (
    <section class="list" aria-label="列表">
      <header>
        <h1>{c.query() ? '搜索' : places.find((p) => p.id === c.place())!.name}</h1>
        <Loading><AppMenu /></Loading>
        <Show when={!c.isSignal()}>
          <Menu label="列表操作" class="round slim" trigger={<Icon name="more" size={18} />}>
            <button type="button" class="item" data-close onClick={() => c.say({ text: '已同步，没有新反馈' })}><Icon name="redo" size={17} /><span>同步反馈</span></button>
            <button type="button" class="item" data-close onClick={() => c.say({ text: '已打开梳理窗口' })}><Icon name="search" size={17} />
              <span>{c.place() === 'needs' ? '让 AI 梳理需求池' : '让 AI 分析堆积'}<small>{c.place() === 'needs' ? '推荐下一个该做的主题' : '找出共同原因和先后顺序'}</small></span></button>
          </Menu>
        </Show>
      </header>
      <label class="search"><Icon name="search" size={16} />
        <input id="search" type="search" placeholder={hints[kind()]} aria-label="搜索" value={c.query()} onInput={(e) => c.setQuery(e.currentTarget.value)} />
      </label>
      <Show when={c.place() === 'orders'}><BucketBar /></Show>
      <div class="scroll">
        <Errored fallback={(_error, reset) => <div class="empty"><Icon name="alert" size={30} /><b>没有读到数据</b><button type="button" class="plain" onClick={reset}>重试</button></div>}>
          <Loading fallback={<div class="empty slow">正在读取</div>}><Show when={c.isSignal()} fallback={<Orders />}><Signals /></Show></Loading>
        </Errored>
      </div>
    </section>
  )
}

function App() {
  const c = useConsole()
  const split = () => ['orders', 'needs', 'errors', 'finds'].includes(c.place())
  createEffect(() => c.look(), (look) => {
    if (look === 'auto') delete root.dataset.look
    else root.dataset.look = look
  })
  // 装成应用后，程序坞图标上显示停着等人的单数，代替菜单栏上的数字。
  createEffect(() => c.orders.filter((o) => o.hold).length, (n) => { void navigator.setAppBadge?.(n).catch(() => {}) })
  useKey((e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element).closest('input, textarea, dialog, [popover]')) return
    if (e.key === 'Escape') return c.close()
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
    if (!step || !split()) return
    const list: { id: string }[] = c.isSignal() ? c.signals() : c.shown()
    const next = list[list.findIndex((o) => o.id === (c.isSignal() ? c.signal()?.id : c.currentId())) + step]
    if (!next) return
    e.preventDefault()
    c.pick(next.id)
  })
  return (
    <div class={['app', { split: split(), frozen: c.offline() }]} data-open={c.opened() ? '' : undefined}>
      <Sidebar />
      <Show when={!split()}>
        <Switch>
          <Match when={c.place() === 'live'}><LivePage /></Match>
          <Match when={c.place() === 'stats'}><StatsPage /></Match>
          <Match when={c.place() === 'rules'}><RulesPage /></Match>
        </Switch>
      </Show>
      <Show when={split()}><List /></Show>
      <DetailPane />
      <Tabs />
      <Offline />
      <Toast />
    </div>
  )
}

render(() => <ConsoleProvider><App /></ConsoleProvider>, document.getElementById('app')!)
