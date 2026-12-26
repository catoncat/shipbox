import { createSignal, For, Loading, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { isImageUploadFile, MAX_RAW_IMAGE_INPUT_BYTES } from '../../../packages/widget/src/image-compress'
import { ALLOWED_UPLOAD_EXTS, MAX_UPLOAD_BYTES, UPLOAD_ACCEPT_ATTR } from '../../../packages/widget/src/types-local'
import * as api from './api'
import { applyUpdate, update } from './pwa'
import { places, useConsole, type Look } from './state'
import type { Place } from './types'
import { copyText, Icon, Menu, Segments } from './ui'

const shortRemote = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/console\/?$/, '')

export function Settings() {
  const c = useConsole()
  const copyRemote = async (url: string) => {
    const ok = await copyText(url)
    c.say(ok ? { text: '已复制远程链接' } : { text: '复制失败，请重试', fail: true })
  }
  return (
    <Loading>
      <p class="menu-title">Shipbox</p>
      <div class="cell"><span>Shipbox</span><b class={c.offline() ? 'fail' : 'ok'}>{c.offline() ? '未连接' : c.health().draining ? '等待重启' : c.health().version}</b></div>
      <div class="cell"><span>收件箱</span><b class={c.offline() ? '' : c.health().connected ? 'ok' : 'fail'}>{c.offline() ? '—' : c.health().connected ? '已连接' : '未连接'}</b></div>
      <Show when={c.health().remoteUrl}>{(url) => (
        <button type="button" class="item" data-close onClick={() => void copyRemote(url())}>
          <Icon name="copy" size={17} />
          <span>远程链接<small>{shortRemote(url())}</small></span>
        </button>
      )}</Show>
      <div class="cell"><span>外观</span>
        <Segments<Look> label="外观" value={c.look()} options={[['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色']]} onPick={c.setLook} />
      </div>
      <Show when={c.installer()}><button type="button" class="item" data-close onClick={c.install}><Icon name="install" size={17} /><span>安装应用</span></button></Show>
      <button type="button" class="item" data-close disabled={!!c.offline() || c.health().draining} onClick={() => c.attempt(api.restart, { text: '当前任务完成后重启' })}><Icon name="redo" size={17} /><span>重启 Shipbox<small>当前任务完成后执行</small></span></button>
    </Loading>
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

interface Attached { file: File; url?: string }

/** 新建工单或需求。草稿在提交成功前一直保留。 */
export function Create(props: { kind: 'feedback' | 'requirement' }) {
  const c = useConsole()
  const [picked, setPicked] = createSignal<'feedback' | 'requirement'>()
  const [where, setWhere] = createSignal('')
  const [text, setText] = createSignal('')
  const [files, setFiles] = createSignal<Attached[]>([])
  const [refused, setRefused] = createSignal('')
  const [sending, setSending] = createSignal(false)
  let picker!: HTMLInputElement
  const attach = (list: Iterable<File>) => {
    const room = 20 - files().length
    const added: Attached[] = []
    let why = ''
    for (const file of list) {
      const image = isImageUploadFile(file)
      if (!image && !ALLOWED_UPLOAD_EXTS.has(file.name.split('.').at(-1)!.toLowerCase())) why = '不支持此文件类型'
      else if (file.size > (image ? MAX_RAW_IMAGE_INPUT_BYTES : MAX_UPLOAD_BYTES)) why = image ? '图片不能超过 20 MB' : '附件不能超过 5 MB'
      else if (added.length >= room) why = '附件不能超过 20 个'
      else added.push({ file, url: image ? URL.createObjectURL(file) : undefined })
    }
    setRefused(why)
    setFiles((now) => [...now, ...added])
  }
  const detach = (gone: Attached[]) => {
    for (const { url } of gone) if (url) URL.revokeObjectURL(url)
    setFiles((now) => now.filter((f) => !gone.includes(f)))
    setRefused('')
  }
  const kind = () => picked() ?? props.kind
  const app = () => where() || c.app() || (c.apps().length === 1 ? c.apps()[0]! : '')
  const ready = () => !!app() && !!text().trim() && !sending() && !c.offline()
  const submit = async (form: HTMLFormElement) => {
    if (!ready()) return
    const draft = text(), sent = files()
    form.closest<HTMLElement>('[popover]')?.hidePopover()
    setSending(true)
    if (await c.create(app(), kind(), draft.trim(), sent.map((f) => f.file))) { detach(sent); setText((now) => (now === draft ? '' : now)); setPicked(undefined); setWhere('') }
    setSending(false)
  }
  return (
    <Menu label="新建" class="primary create-open" trigger={<><Icon name="plus" size={16} /><span class="wide-only">新建</span></>}>
      <form
        class="create" onSubmit={(e) => { e.preventDefault(); void submit(e.currentTarget) }}
        onDragOver={(e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault() }}
        onDrop={(e) => { if (e.dataTransfer?.files.length) { e.preventDefault(); attach(e.dataTransfer.files) } }}
      >
        <Segments label="类型" value={kind()} options={[['feedback', '工单'], ['requirement', '需求']]} onPick={setPicked} />
        <p>{kind() === 'requirement' ? '进入需求池，确认后开始开发' : 'AI 分诊后按流程设置处理'}</p>
        <label class="pick"><span>项目</span>
          <select aria-label="项目" value={app()} onChange={(e) => setWhere(e.currentTarget.value)}>
            <option value="" disabled>选择项目</option>
            <For each={c.apps()}>{(name) => <option value={name} selected={app() === name}>{name}</option>}</For>
          </select>
          <Icon name="updown" size={13} />
        </label>
        <textarea
          rows={6} maxlength={4000} aria-label="内容" placeholder={kind() === 'requirement' ? '要解决的问题和期望结果' : '哪个页面、什么问题、期望结果'}
          value={text()} onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form!.requestSubmit() } }}
          onPaste={(e) => { const from = e.clipboardData; if (from?.files.length && !from.types.includes('text/plain')) { e.preventDefault(); attach(from.files) } }}
        />
        <Show when={files().length}>
          <ul class="attached" aria-label="附件">
            <For each={files()}>
              {(f) => (
                <li>
                  <Show when={f.url} fallback={<span class="file"><Icon name="file" size={14} /><span>{f.file.name}</span></span>}><img src={f.url} alt={f.file.name} /></Show>
                  <button type="button" aria-label={`移除 ${f.file.name}`} disabled={sending()} onClick={() => detach([f])}><Icon name="x" size={12} /></button>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <input ref={(el) => { picker = el }} type="file" multiple hidden accept={UPLOAD_ACCEPT_ATTR} onChange={(e) => { attach(e.currentTarget.files ?? []); e.currentTarget.value = '' }} />
        <button type="button" class="item" disabled={sending()} onClick={() => picker.click()}><span>上传截图或附件<small>可粘贴或拖入</small></span><Icon name="clip" size={16} /></button>
        <Show when={refused()}><p class="danger" role="alert">{refused()}</p></Show>
        <button type="submit" class="primary" disabled={!ready()}>{sending() ? '提交中' : kind() === 'requirement' ? '新建需求' : '新建工单'}</button>
      </form>
    </Menu>
  )
}

export const Board = (props: { name: string; class?: string; create?: boolean; title: JSX.Element; children: JSX.Element }) => (
  <section class={['board', props.class]} aria-label={props.name}>
    <header>
      <h1><Loading fallback={props.name}>{props.title}</Loading></h1>
      <Loading><AppMenu /><Show when={props.create}><Create kind="feedback" /></Show></Loading>
      <SettingsButton />
    </header>
    <div class="scroll"><Loading fallback={<div class="empty slow">加载中</div>}>{props.children}</Loading></div>
  </section>
)

/** 只有需求池显示数字：那里的问题需要负责人回答。 */
function Badge(props: { place: Place }) {
  const c = useConsole()
  const count = () => (props.place === 'needs' ? c.asking() : 0)
  return <Loading><Show when={count()}><small class="hot">{count()}</small></Show></Loading>
}

export function Sidebar() {
  const c = useConsole()
  /** 第一次还没读到时先画出侧栏，不等数据。 */
  const Link = () => <Loading fallback={<><span class="pulse wait" /><span>连接中</span></>}><span class={['pulse', { off: !!c.offline() || !c.health().connected }]} /><span>{c.offline() ? '未连接' : c.health().connected ? '已连接' : '收件箱未连接'}</span></Loading>
  return (
    <nav class="sidebar" aria-label="主导航">
      <div class="brand"><span class="mark"><Icon name="box" size={17} /></span><b>Shipbox</b></div>
      {places.map((p) => (
        <button type="button" class={['link', { apart: p.id === 'stats' }]} aria-label={p.name} aria-current={c.place() === p.id ? 'page' : undefined} onClick={() => c.visit(p.id)}>
          <Icon name={p.icon} /><span>{p.name}</span><Badge place={p.id} />
        </button>
      ))}
      <span class="grow" />
      <Menu label="连接和外观" class="link" side="up" trigger={<Link />}><Settings /></Menu>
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
        <p><b>{c.offline()}</b><small>{c.loaded() ? '显示的是断开前的内容' : '启动后自动连接'}</small></p>
        <button type="button" class="plain" onClick={() => { void navigator.clipboard?.writeText(command); c.say({ text: '已复制启动命令' }) }}><code>{command}</code></button>
        <button type="button" class="primary" onClick={c.reload}>重新连接</button>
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
        <Icon name="redo" size={15} /><span role="status">有新版本</span><b>{update() === 'busy' ? '更新中' : '更新'}</b>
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
          <Show when={n().follow}>{(id) => <button type="button" onClick={() => { c.visit('orders'); c.open(id()); c.hush() }}>查看</button>}</Show>
        </div>
      )}
    </Show>
  )
}
