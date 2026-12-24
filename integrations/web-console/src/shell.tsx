import { For, Loading, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import * as api from './api'
import { places, useConsole, type Look } from './state'
import type { Place } from './types'
import { Icon, Menu, Segments } from './ui'

export function Settings() {
  const c = useConsole()
  return (
    <>
      <p class="menu-title">Shipbox</p>
      <div class="cell"><span>Shipbox</span><b class={c.offline() ? 'fail' : 'ok'}>{c.offline() ? '没有连上' : c.health().draining ? '等在跑的单做完' : c.health().version}</b></div>
      <div class="cell"><span>收件箱</span><b class={c.offline() ? '' : c.health().connected ? 'ok' : 'fail'}>{c.offline() ? '—' : c.health().connected ? '实时连接' : '没有连上'}</b></div>
      <div class="cell"><span>外观</span>
        <Segments<Look> label="外观" value={c.look()} options={[['auto', '自动'], ['light', '浅色'], ['dark', '深色']]} onPick={c.setLook} />
      </div>
      <Show when={c.installer()}><button type="button" class="item" data-close onClick={c.install}><Icon name="install" size={17} /><span>装成应用<small>单独一个窗口，图标上有数字</small></span></button></Show>
      <button type="button" class="item" data-close disabled={!!c.offline() || c.health().draining} onClick={() => c.attempt(api.restart, { text: '会等在跑的单做完再重启' })}><Icon name="redo" size={17} /><span>重启<small>等在跑的单做完</small></span></button>
    </>
  )
}

export function AppMenu() {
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

/** 手机上没有侧栏，连接和外观放在每页右上角。 */
export const SettingsButton = () => <span class="phone-only"><Menu label="设置" class="round" trigger={<Icon name="gear" size={20} />}><Settings /></Menu></span>

export const Board = (props: { name: string; class?: string; title: JSX.Element; children: JSX.Element }) => (
  <section class={['board', props.class]} aria-label={props.name}>
    <header>
      <h1><Loading fallback={props.name}>{props.title}</Loading></h1>
      <Loading><AppMenu /></Loading>
      <SettingsButton />
    </header>
    <div class="scroll"><Loading fallback={<div class="empty slow">正在读取</div>}>{props.children}</Loading></div>
  </section>
)

/** 只有需求池会显示数字：那里是唯一等你的地方。 */
function Badge(props: { place: Place }) {
  const c = useConsole()
  const count = () => (props.place === 'needs' ? c.asking() : 0)
  return <Loading><Show when={count()}><small class="hot">{count()}</small></Show></Loading>
}

export function Sidebar() {
  const c = useConsole()
  const lost = () => !!c.offline() || !c.health().connected
  return (
    <nav class="sidebar" aria-label="主导航">
      <div class="brand"><span class="mark"><Icon name="box" size={17} /></span><b>Shipbox</b></div>
      {places.map((p) => (
        <button type="button" class={['link', { apart: p.id === 'stats' }]} aria-label={p.name} aria-current={c.place() === p.id ? 'page' : undefined} onClick={() => c.visit(p.id)}>
          <Icon name={p.icon} /><span>{p.name}</span><Badge place={p.id} />
        </button>
      ))}
      <span class="grow" />
      <Menu label="连接和外观" class="link" side="up" trigger={<><span class={['pulse', { off: lost() }]} /><span>{c.offline() ? '没有连上' : c.health().connected ? '已连接' : '收件箱断了'}</span></>}><Settings /></Menu>
    </nav>
  )
}

export function Tabs() {
  const c = useConsole()
  return (
    <nav class="tabs" aria-label="主导航" style={{ '--i': places.findIndex((p) => p.id === c.place()) }}>
      {places.map((p) => (
        <button type="button" aria-current={c.place() === p.id ? 'page' : undefined} onClick={() => c.visit(p.id)}>
          <Icon name={p.icon} size={22} /><span>{p.name}</span><Badge place={p.id} />
        </button>
      ))}
    </nav>
  )
}

/** Shipbox 停了：内容还能看，告诉人怎么启动。 */
export function Offline() {
  const c = useConsole()
  const command = 'shipbox daemon start'
  return (
    <Show when={c.offline()}>
      <div class="offline" role="alert">
        <Icon name="alert" size={18} />
        <p><b>{c.offline()}</b><small>{c.loaded() ? '现在看到的是断开前的内容，连上会自己更新' : '启动以后会自己连上'}</small></p>
        <button type="button" class="plain" onClick={() => { void navigator.clipboard?.writeText(command); c.say({ text: '已复制启动命令' }) }}><code>{command}</code></button>
        <button type="button" class="primary" onClick={c.reload}>重新连接</button>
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
          <Show when={n().busy} fallback={<Icon name={n().fail ? 'alert' : 'check'} size={16} />}><i class="spin" /></Show>{n().text}
          <Show when={n().follow}>{(id) => <button type="button" onClick={() => { c.visit('orders'); c.open(id()); c.hush() }}>查看</button>}</Show>
        </div>
      )}
    </Show>
  )
}
