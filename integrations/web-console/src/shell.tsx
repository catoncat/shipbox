import { createSignal, For, Loading, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import * as api from './api'
import { AttachButton, AttachedList, createAttachments } from './attach'
import { applyUpdate, update } from './pwa'
import { feedbackAvailable, openFeedback } from './feedback'
import { places, useConsole, type Look } from './state'
import type { Place } from './types'
import { BrandMark, copyText, Icon, Menu, Segments, Switch } from './ui'
import { tr, choose, lang, currency, type Currency, type Lang } from './lang'

const shortRemote = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/console\/?$/, '')

export function Settings() {
  const c = useConsole()
  const copyRemote = async (url: string) => {
    const ok = await copyText(url)
    c.say(ok ? { text: tr`已复制远程链接` } : { text: tr`复制失败，请重试`, fail: true })
  }
  const serviceState = () => (c.offline() ? 'fail' : c.health().draining ? 'wait' : 'ok')
  const inboxState = () => (c.offline() ? '' : c.health().connected ? 'ok' : 'fail')
  return (
    <Loading>
      <div class="settings">
        <p class="set-head phone-only">{tr`设置`}</p>
        <div class="set-card">
          <div class="set-row">
            <span>Shipbox</span>
            <span class={['set-val', serviceState()]}>
              <i class="set-dot" aria-hidden="true" />
              <b>{c.offline() ? tr`未连接` : c.health().draining ? tr`等待重启` : c.health().version}</b>
            </span>
          </div>
          <div class="set-row">
            <span>{tr`收件箱`}</span>
            <span class={['set-val', inboxState()]}>
              <Show when={!c.offline()}><i class="set-dot" aria-hidden="true" /></Show>
              <b>{c.offline() ? '—' : c.health().connected ? tr`已连接` : tr`未连接`}</b>
            </span>
          </div>
          <Show when={c.health().remoteUrl}>{(url) => (
            <button type="button" class="set-row set-btn" data-close onClick={() => void copyRemote(url())}>
              <span>{tr`远程链接`}</span>
              <span class="set-val set-link">
                <small>{shortRemote(url())}</small>
                <Icon name="copy" size={14} />
              </span>
            </button>
          )}</Show>
          <Show when={c.health().telegram}>{(telegram) => (
            <button type="button" class="set-row set-btn" data-close onClick={() => c.inspect('tell')}>
              <span>{tr`通知#设置`}</span>
              <span class={['set-val', { fail: !!telegram().problem }]}>
                <b>{telegram().problem ? tr`发送失败` : telegram().chat ? 'Telegram' : tr`未开启`}</b>
                <Icon name="right" size={14} />
              </span>
            </button>
          )}</Show>
        </div>
        <div class="set-card">
          <div class="set-row">
            <span>{tr`外观`}</span>
            <Segments<Look>
              label={tr`外观`}
              value={c.look()}
              options={[['auto', tr`跟随系统`, 'monitor'], ['light', tr`浅色`, 'sun'], ['dark', tr`深色`, 'moon']]}
              onPick={c.setLook}
            />
          </div>
          <div class="set-row">
            <span>{tr`语言`}</span>
            <Segments<Lang> label={tr`语言`} value={lang} options={[['zh', '中文'], ['en', 'English']]} onPick={(to) => choose('lang', to)} />
          </div>
          <div class="set-row">
            <span>{tr`金额`}</span>
            <Segments<Currency> label={tr`金额`} value={currency} options={[['cny', '¥ CNY'], ['usd', '$ USD']]} onPick={(to) => choose('currency', to)} />
          </div>
          <Show when={c.desktopView() || c.narrow()}>
            <div class="set-row">
              <span>{tr`桌面视图`}</span>
              <Switch label={tr`桌面视图`} on={c.desktopView()} onFlip={c.setDesktopView} />
            </div>
          </Show>
        </div>
        <div class="set-card">
          <Show when={c.installer()}>
            <button type="button" class="set-row set-act" data-close onClick={c.install}>
              <Icon name="install" size={16} />
              <span>{tr`安装应用`}</span>
            </button>
          </Show>
          <button
            type="button"
            class="set-row set-act"
            data-close
            disabled={!!c.offline() || c.health().draining}
            onClick={() => c.attempt(api.restart, { text: tr`当前任务完成后重启` })}
          >
            <Icon name="redo" size={16} />
            <span>{tr`重启 Shipbox`}<small>{tr`当前任务完成后执行`}</small></span>
          </button>
        </div>
      </div>
    </Loading>
  )
}

export function AppMenu(props: { pill?: boolean }) {
  const c = useConsole()
  return (
    <Menu label={tr`选择项目`} class={['filter', { 'app-pill': props.pill }]} trigger={<><Show when={props.pill}><i class={['app-pill-dot', { all: !c.app() }]} aria-hidden="true" /></Show><span class="app-pill-name">{c.app() || tr`全部项目`}</span><Icon name="updown" size={13} /></>}>
      <p class="menu-title">{tr`项目`}</p>
      <For each={['', ...c.apps()]}>
        {(name) => (
          <button type="button" class="item" data-close onClick={() => c.setApp(name)}>
            <span>{name || tr`全部项目`}</span><Show when={c.app() === name}><Icon name="check" size={16} /></Show>
          </button>
        )}
      </For>
      <button type="button" class="item apart" data-close onClick={c.prepare}><Icon name="plus" size={16} /><span>{tr`接入项目`}</span></button>
    </Menu>
  )
}

/** 手机上没有侧栏，连接和外观放在每页右上角。 */
export const SettingsButton = () => <span class="phone-only"><Menu label={tr`设置`} class="round" trigger={<Icon name="gear" size={20} />}><Settings /></Menu></span>

/** 标注当前页和查看反馈记录；收件箱未接入时不显示。 */
function FeedbackMenu(props: { round?: boolean }) {
  return (
    <Show when={feedbackAvailable()}>
      <Menu
        label={tr`反馈`} class={props.round ? 'round' : 'link'} side={props.round ? undefined : 'up'}
        trigger={props.round ? <Icon name="message" size={20} /> : <><Icon name="message" size={18} /><span>{tr`反馈`}</span></>}
      >
        <p class="menu-title">{tr`反馈`}</p>
        <button type="button" class="item" data-close onClick={() => openFeedback('mark')}><Icon name="plus" size={17} /><span>{tr`标注当前页`}</span></button>
        <button type="button" class="item" data-close onClick={() => openFeedback('history')}><Icon name="message" size={17} /><span>{tr`反馈记录`}</span></button>
      </Menu>
    </Show>
  )
}

/** 新建工单或想法。草稿在提交成功前一直保留。 */
function Create() {
  const c = useConsole()
  const [kind, setKind] = createSignal<'order' | 'idea'>('order')
  const [where, setWhere] = createSignal('')
  const [text, setText] = createSignal('')
  const files = createAttachments()
  const [sending, setSending] = createSignal(false)
  const creatableApps = () => c.configuredApps()
  const app = () => where() || (creatableApps().includes(c.app()) ? c.app() : '') || (creatableApps().length === 1 ? creatableApps()[0]! : '')
  const ready = () => !!app() && !!text().trim() && !sending() && !c.offline()
  const submit = async (form: HTMLFormElement) => {
    if (!ready()) return
    const draft = text(), sent = files.list()
    form.closest<HTMLElement>('[popover]')?.hidePopover()
    setSending(true)
    if (await c.create(app(), kind() === 'idea', draft.trim(), sent.map((f) => f.file))) { files.remove(sent); setText((now) => (now === draft ? '' : now)); setKind('order'); setWhere('') }
    setSending(false)
  }
  return (
    <Menu label={tr`新建`} class="primary create-open" trigger={<><Icon name="plus" size={16} /><span class="wide-only">{tr`新建`}</span></>}>
      <form
        class="create" onSubmit={(e) => { e.preventDefault(); void submit(e.currentTarget) }}
        onDragOver={files.over} onDrop={files.drop} onPaste={files.paste}
      >
        <Segments label={tr`类型`} value={kind()} options={[['order', tr`立即处理`], ['idea', tr`保存为想法`]]} onPick={setKind} />
        <p>{kind() === 'idea' ? tr`仅保存，手动开始后才会处理` : tr`AI 分诊后按流程设置处理`}</p>
        <label class="pick"><span>{tr`项目`}</span>
          <select aria-label={tr`项目`} value={app()} onChange={(e) => setWhere(e.currentTarget.value)}>
            <option value="" disabled>{tr`选择项目`}</option>
            <For each={creatableApps()}>{(name) => <option value={name} selected={app() === name}>{name}</option>}</For>
          </select>
          <Icon name="updown" size={13} />
        </label>
        <textarea
          rows={6} maxlength={4000} aria-label={tr`内容`} placeholder={kind() === 'idea' ? tr`要解决的问题和期望结果` : tr`所在页面、问题描述和期望结果`}
          value={text()} onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form!.requestSubmit() } }}
        />
        <AttachedList of={files} disabled={sending()} />
        <AttachButton of={files} wide disabled={sending()} />
        <Show when={files.refused()}><p class="danger" role="alert">{files.refused()}</p></Show>
        <button type="submit" class="primary" disabled={!ready()}>{sending() ? tr`提交中` : kind() === 'idea' ? tr`保存` : tr`提交`}</button>
      </form>
    </Menu>
  )
}

export const BoardHeader = (props: { name: string; create?: boolean; title: JSX.Element; meta?: JSX.Element }) => (
  <header class="board-head">
    <div class="head-top">
      <h1><Loading fallback={props.name}>{props.title}</Loading></h1>
      <Show when={props.meta}><div class="head-meta-wide wide-only"><Loading>{props.meta}</Loading></div></Show>
      <div class="head-acts">
        <Loading>
          <span class="wide-only"><AppMenu /></span>
          <Show when={props.create}><Create /></Show>
        </Loading>
        <span class="phone-only"><FeedbackMenu round /></span>
        <SettingsButton />
      </div>
    </div>
    <div class="head-sub phone-only">
      <Loading><AppMenu pill /></Loading>
      <Show when={props.meta}><Loading>{props.meta}</Loading></Show>
    </div>
  </header>
)

export const Board = (props: { name: string; class?: string; create?: boolean; title: JSX.Element; meta?: JSX.Element; children: JSX.Element }) => (
  <section class={['board', props.class]} aria-label={props.name}>
    <BoardHeader name={props.name} create={props.create} title={props.title} meta={props.meta} />
    <div class="scroll"><Loading fallback={<div class="empty slow">{tr`加载中`}</div>}>{props.children}</Loading></div>
  </section>
)

/** 只有工单显示数字：有几件事等你。 */
function Badge(props: { place: Place }) {
  const c = useConsole()
  const count = () => (props.place === 'orders' ? c.asks().length : 0)
  return <Loading><Show when={count()}><small class="hot">{count()}</small></Show></Loading>
}

export function Sidebar() {
  const c = useConsole()
  /** 第一次还没读到时先画出侧栏，不等数据。 */
  const Link = () => <Loading fallback={<><span class="pulse wait" /><span>{tr`连接中`}</span></>}><span class={['pulse', { off: !!c.offline() || !c.health().connected }]} /><span>{c.offline() ? tr`未连接` : c.health().connected ? tr`已连接` : tr`收件箱未连接`}</span></Loading>
  return (
    <nav class="sidebar" aria-label={tr`主导航`}>
      <div class="brand"><BrandMark /><b>Shipbox</b></div>
      {places.map((p) => (
        <button type="button" class={['link', { apart: p.id === 'stats' }]} aria-label={p.name} aria-current={c.place() === p.id ? 'page' : undefined} onClick={() => c.visit(p.id)}>
          <Icon name={p.icon} /><span>{p.name}</span><Badge place={p.id} />
        </button>
      ))}
      <span class="grow" />
      <FeedbackMenu />
      <Menu label={tr`连接和外观`} class="link" side="up" trigger={<Link />}><Settings /></Menu>
    </nav>
  )
}

export function Tabs() {
  const c = useConsole()
  return (
    <nav class="tabs" aria-label={tr`主导航`} style={{ '--n': places.length, '--i': places.findIndex((p) => p.id === c.place()) }}>
      {places.map((p) => (
        <button type="button" aria-current={c.place() === p.id ? 'page' : undefined} onClick={() => c.visit(p.id)}>
          <Icon name={p.icon} size={22} /><span>{p.id === 'models' ? tr`模型` : p.name}</span><Badge place={p.id} />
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
        <p><b>{c.offline()}</b><small>{c.loaded() ? tr`当前显示断开前的内容` : tr`启动后自动连接`}</small></p>
        <button type="button" class="plain" onClick={() => { void navigator.clipboard?.writeText(command); c.say({ text: tr`已复制启动命令` }) }}><code>{command}</code></button>
        <button type="button" class="primary" onClick={c.reload}>{tr`重新连接`}</button>
      </div>
    </Show>
  )
}

/** 有新版本时浮在右下角。断开时不显示，那时刷新拿到的还是旧的。 */
export function Update() {
  const c = useConsole()
  return (
    <Show when={update() && !c.offline()}>
      <button type="button" class="update" disabled={update() === 'busy'} onClick={applyUpdate}>
        <Icon name="redo" size={15} /><span role="status">{tr`有新版本`}</span><b>{update() === 'busy' ? tr`更新中` : tr`更新`}</b>
      </button>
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
          <Show when={n().follow}>{(id) => <button type="button" onClick={() => { c.open(id()); c.hush() }}>{tr`查看`}</button>}</Show>
        </div>
      )}
    </Show>
  )
}
