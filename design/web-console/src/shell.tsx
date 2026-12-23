import { For, Loading, Show } from 'solid-js'
import { buckets, places, useConsole } from './state'
import type { Place } from './types'
import { Icon, Menu, Segments } from './ui'

export function Settings() {
  const c = useConsole()
  return (
    <>
      <p class="menu-title">守护进程</p>
      <div class="cell"><span>收件箱</span><b class={c.offline() ? 'fail' : 'ok'}>{c.offline() ? '没有连上' : '实时连接'}</b></div>
      <div class="cell"><span>自动排障</span><b><Loading>{c.health()?.heal ? '正在查 1 个问题' : '空闲'}</Loading></b></div>
      <div class="cell"><span>外观</span>
        <Segments label="外观" value={c.look()} options={[['auto', '自动'], ['light', '浅色'], ['dark', '深色']]} onPick={c.setLook} />
      </div>
      <button type="button" class="item" data-close onClick={() => c.say({ text: '已同步，没有新反馈' })}><Icon name="redo" size={17} /><span>同步反馈</span></button>
      <button type="button" class="item" data-close onClick={() => c.say({ text: '会等在跑的 3 单做完再重启' })}><Icon name="pause" size={17} /><span>重启<small>等在跑的工单做完</small></span></button>
      <button type="button" class="item" data-close onClick={() => c.say({ text: '正式版会在这里弹出安装' })}><Icon name="box" size={17} /><span>装成应用<small>独立窗口，图标上显示待办数</small></span></button>
      <button type="button" class="item" data-close onClick={() => c.setOffline(!c.offline())}><Icon name="alert" size={17} /><span>{c.offline() ? '恢复连接' : '看看断开时的样子'}<small>只在设计稿里有</small></span></button>
    </>
  )
}

export function AppMenu() {
  const c = useConsole()
  const counts = (name: string) => {
    const mine = c.orders.filter((o) => !name || o.app === name)
    return [`待办 ${mine.filter((o) => o.bucket === 'actionable').length}`, `进行中 ${mine.filter((o) => o.bucket === 'active').length}`].join(' · ')
  }
  return (
    <Menu label="选择项目" class="filter" trigger={<>{c.app() || '全部项目'}<Icon name="updown" size={13} /></>}>
      <p class="menu-title">项目</p>
      <For each={['', ...c.apps()]}>
        {(name) => (
          <button type="button" class="item" data-close onClick={() => c.setApp(name)}>
            <span>{name || '全部项目'}<small>{counts(name)}</small></span><Show when={c.app() === name}><Icon name="check" size={16} /></Show>
          </button>
        )}
      </For>
    </Menu>
  )
}

/** 侧栏数字只留给需要人看的地方。 */
function Badge(props: { place: Place }) {
  const c = useConsole()
  const count = () => (props.place === 'orders' ? c.count('actionable') : props.place === 'errors' ? c.faults().length : props.place === 'finds' ? c.finds().length : 0)
  return <Loading><Show when={count()}><small class={{ hot: props.place === 'orders' }}>{count()}</small></Show></Loading>
}

export function Sidebar() {
  const c = useConsole()
  return (
    <nav class="sidebar" aria-label="主导航">
      <div class="brand"><span class="mark"><Icon name="box" size={17} /></span><b>Shipbox</b><small>示例数据</small></div>
      {places.map((p) => (
        <button type="button" class={['link', { apart: p.id === 'errors' || p.id === 'stats' }]} aria-label={p.name} aria-current={c.place() === p.id ? 'page' : undefined} onClick={() => c.visit(p.id)}>
          <Icon name={p.icon} /><span>{p.name}</span><Badge place={p.id} />
        </button>
      ))}
      <span class="grow" />
      <Menu label="守护进程和外观" class="link" side="up" trigger={<><span class={['pulse', { off: c.offline() }]} /><span>{c.offline() ? '没有连上' : '已连接'}</span></>}><Settings /></Menu>
    </nav>
  )
}

/** 手机的标签栏：三个最常看的页面，其余收进「更多」。 */
export function Tabs() {
  const c = useConsole()
  const tabs = places.slice(0, 3)
  const at = () => { const i = tabs.findIndex((t) => t.id === c.place()); return i < 0 ? 3 : i }
  return (
    <nav class="tabs" aria-label="主导航" style={{ '--i': at() }}>
      {tabs.map((tab) => (
        <button type="button" aria-current={c.place() === tab.id ? 'page' : undefined} onClick={() => c.visit(tab.id)}>
          <Icon name={tab.icon} size={22} /><span>{tab.name}</span><Badge place={tab.id} />
        </button>
      ))}
      <Menu label="更多" class={['tab-more', { on: at() === 3 }]} side="up" trigger={<><Icon name="more" size={22} /><span>更多</span></>}>
        {places.slice(3).map((p) => (
          <button type="button" class="item" data-close onClick={() => c.visit(p.id)}><Icon name={p.icon} size={20} /><span>{p.name}</span><Badge place={p.id} /></button>
        ))}
      </Menu>
    </nav>
  )
}

export function BucketBar() {
  const c = useConsole()
  return (
    <div class="buckets" role="group" aria-label="工单状态">
      {buckets.map((b) => (
        <button type="button" aria-pressed={c.bucket() === b.id ? 'true' : 'false'} onClick={() => c.visit('orders', b.id)}>
          {b.name}<Loading><Show when={(b.id === 'actionable' || b.id === 'active') && c.count(b.id)}><small>{c.count(b.id)}</small></Show></Loading>
        </button>
      ))}
    </div>
  )
}

/** 守护进程停了：内容还能看，操作先停下，告诉人怎么启动。 */
export function Offline() {
  const c = useConsole()
  const command = 'shipbox daemon start'
  return (
    <Show when={c.offline()}>
      <div class="offline" role="alert">
        <Icon name="alert" size={18} />
        <p><b>守护进程没在运行</b><small>现在看到的是断开前的内容</small></p>
        <button type="button" class="plain" onClick={() => { void navigator.clipboard?.writeText(command); c.say({ text: '已复制启动命令' }) }}><code>{command}</code></button>
        <button type="button" class="primary" onClick={() => c.setOffline(false)}>重新连接</button>
      </div>
    </Show>
  )
}

export function Toast() {
  const c = useConsole()
  return (
    <Show when={c.notice()}>
      {(n) => (
        <div class={['toast', { fail: n().fail }]} role={n().fail ? 'alert' : 'status'}>
          <Icon name={n().fail ? 'alert' : 'check'} size={16} />{n().text}
          <Show when={n().follow}>{(order) => <button type="button" onClick={() => { c.open(order()); c.hush() }}>查看</button>}</Show>
        </div>
      )}
    </Show>
  )
}
