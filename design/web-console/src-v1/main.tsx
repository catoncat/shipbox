import { createEffect, Errored, For, Loading, Show } from 'solid-js'
import { render } from '@solidjs/web'
import './style.css'
import { buckets, ConsoleProvider, useConsole } from './state'
import type { Bucket, Order } from './types'
import { Icon, Menu, Segments, useKey } from './ui'
import { DetailPane } from './detail'

const root = document.documentElement

function Settings() {
  const c = useConsole()
  return (
    <>
      <p class="menu-title">设置</p>
      <div class="cell"><span>守护进程</span><b class="ok">已连接</b></div>
      <div class="cell"><span>同时执行</span><b>最多 2 个</b></div>
      <div class="cell"><span>外观</span>
        <Segments label="外观" value={c.look()} options={[['auto', '自动'], ['light', '浅色'], ['dark', '深色']]}
          onPick={c.setLook} />
      </div>
      <div class="cell"><span>主按钮</span>
        <Segments label="主按钮颜色" value={c.fill()} options={[['blue', '蓝色'], ['ink', '墨色']]} onPick={c.setFill} />
      </div>
      <p class="menu-note">设计稿，全部是示例数据</p>
    </>
  )
}

function Sidebar() {
  const c = useConsole()
  return (
    <nav class="sidebar" aria-label="工单">
      <div class="brand"><span class="mark"><Icon name="box" size={17} /></span><b>Shipbox</b><small>示例数据</small></div>
      {buckets.map((b) => (
        <button type="button" class="link" aria-label={b.name} aria-current={c.bucket() === b.id && !c.query() ? 'page' : undefined} onClick={() => c.visit(b.id)}>
          <Icon name={b.icon} /><span>{b.name}</span>
          <Loading>
            <Show when={['actionable', 'active', 'waiting'].includes(b.id) && c.count(b.id)}>
              <small class={{ hot: b.id === 'actionable' }}>{c.count(b.id)}</small>
            </Show>
          </Loading>
        </button>
      ))}
      <span class="grow" />
      <Menu label="设置" class="link" side="up" trigger={<><span class="pulse" /><span>已连接</span></>}><Settings /></Menu>
    </nav>
  )
}

function Row(props: { order: Order }) {
  const c = useConsole()
  return (
    <button
      type="button" class={['row', { fresh: c.bucket() === 'actionable' && !c.query() }]}
      aria-current={c.currentId() === props.order.id ? 'true' : undefined} onClick={() => c.open(props.order)}
    >
      <strong>{props.order.title}</strong><time>{props.order.time}</time>
      <small>{props.order.activity ?? `${props.order.person} · ${props.order.app}`}</small>
      <em class={props.order.tone}>{props.order.label}</em>
    </button>
  )
}

function AppMenu() {
  const c = useConsole()
  return (
    <Menu label="选择项目" class="filter" trigger={<>{c.app() || '全部项目'}<Icon name="updown" size={13} /></>}>
      <p class="menu-title">项目</p>
      <For each={['', ...c.apps()]}>
        {(name) => (
          <button type="button" class="item" data-close onClick={() => c.setApp(name)}>
            <span>{name || '全部项目'}</span><Show when={c.app() === name}><Icon name="check" size={16} /></Show>
          </button>
        )}
      </For>
    </Menu>
  )
}

function List() {
  const c = useConsole()
  const here = () => buckets.find((b) => b.id === c.bucket())!
  return (
    <section class="list" aria-label="工单列表">
      <header>
        <h1>{c.query() ? '搜索' : here().name}</h1>
        <Loading><AppMenu /></Loading>
        <span class="phone-only"><Menu label="设置" class="round" trigger={<Icon name="gear" size={20} />}><Settings /></Menu></span>
      </header>
      <label class="search"><Icon name="search" size={16} />
        <input id="search" type="search" placeholder="标题、提交人、编号" aria-label="搜索工单" value={c.query()} onInput={(e) => c.setQuery(e.currentTarget.value)} />
      </label>
      <div class="more-buckets phone-only">
        {buckets.slice(2).map((b) => (
          <button type="button" aria-pressed={c.bucket() === b.id ? 'true' : 'false'} onClick={() => c.visit(b.id)}>{b.name}</button>
        ))}
      </div>
      <div class="scroll">
        <Errored fallback={(_error, reset) => (
          <div class="empty"><Icon name="alert" size={30} /><b>连不上守护进程</b><button type="button" class="plain" onClick={reset}>重试</button></div>
        )}>
          <Loading fallback={<div class="empty slow">正在读取</div>}>
            <For each={c.days()} fallback={<div class="empty"><Icon name={c.query() ? 'search' : 'check'} size={30} /><b>{c.query() ? '没有找到' : here().empty}</b></div>}>
              {(day) => (
                <section><h2>{day}</h2>
                  <div class="rows"><For each={c.shown().filter((o) => o.day === day)}>{(order) => <Row order={order} />}</For></div>
                </section>
              )}
            </For>
          </Loading>
        </Errored>
      </div>
    </section>
  )
}

/** 手机的标签栏：两个最常用的分类，其余收进「全部」。 */
function Tabs() {
  const c = useConsole()
  const tabs: { id: Bucket; name: string; icon: string }[] = [buckets[0]!, buckets[1]!, { id: 'waiting', name: '其他', icon: 'layers' }]
  const at = () => Math.min(buckets.findIndex((b) => b.id === c.bucket()), 2)
  return (
    <nav class="tabs" aria-label="工单" style={{ '--i': at() }}>
      {tabs.map((tab, i) => (
        <button type="button" aria-current={at() === i ? 'page' : undefined} onClick={() => c.visit(tab.id)}>
          <Icon name={tab.icon} size={22} /><span>{tab.name}</span>
          <Loading><Show when={i === 0 && c.count('actionable')}><small>{c.count('actionable')}</small></Show></Loading>
        </button>
      ))}
    </nav>
  )
}

function Toast() {
  const c = useConsole()
  return (
    <Show when={c.notice()}>
      {(n) => (
        <div class={['toast', { fail: n().fail }]} role={n().fail ? 'alert' : 'status'}>
          <Icon name={n().fail ? 'alert' : 'check'} size={16} />{n().text}
          <Show when={n().follow}>{(order) => <button type="button" onClick={() => { c.visit(order().bucket); c.open(order()); c.dismiss() }}>查看</button>}</Show>
        </div>
      )}
    </Show>
  )
}

function App() {
  const c = useConsole()
  createEffect(() => [c.look(), c.fill()] as const, ([look, fill]) => {
    if (look === 'auto') delete root.dataset.look
    else root.dataset.look = look
    root.dataset.fill = fill
  })
  useKey((e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element).closest('input, textarea, [popover]')) return
    if (e.key === 'Escape') return c.close()
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
    const list = c.shown()
    const next = step && list[list.findIndex((o) => o.id === c.currentId()) + step]
    if (!next) return
    e.preventDefault()
    c.open(next)
  })
  return (
    <div class="app" data-open={c.opened() ? '' : undefined}>
      <Sidebar />
      <List />
      <DetailPane />
      <Tabs />
      <Toast />
    </div>
  )
}

render(() => <ConsoleProvider><App /></ConsoleProvider>, document.getElementById('app')!)
