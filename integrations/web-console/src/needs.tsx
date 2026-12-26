import { createSignal, For, Loading, onFlush, Show } from 'solid-js'
import { Gallery } from './shots'
import { Discuss, Files, Message, PendingDiscuss } from './story'
import { AttachButton, AttachedList, createAttachments } from './attach'
import { clock, menuForNeed, money, since, useConsole } from './state'
import { verbs } from './words'
import { AppMenu, Create, SettingsButton } from './shell'
import type { Need, NeedDetail } from './types'
import { agentLocator, copyText, Icon, Long, Menu, onSwitch } from './ui'

const groups: { id: Need['state']; name: string }[] = [{ id: 'ask', name: '待确认' }, { id: 'ready', name: '待开发' }, { id: 'raw', name: '待整理' }]

function List() {
  const c = useConsole()
  return (
    <section class="list" aria-label="需求">
      <header><h1>需求池</h1><Loading><AppMenu /><Create kind="requirement" /></Loading><SettingsButton /></header>
      <div class="scroll">
        <Loading fallback={<div class="empty slow">加载中</div>}>
          <Show when={c.needs().length} fallback={<div class="empty"><Icon name="check" size={30} /><b>暂无需求</b></div>}>
            <For each={groups}>
              {(g) => (
                <Show when={c.needs().some((n) => n.state === g.id)}>
                  <h2>{g.name}</h2>
                  <div class="rows">
                    <For each={c.needs().filter((n) => n.state === g.id).sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.at - a.at)} keyed={(n) => n.id}>
                      {(n) => (
                        <button type="button" class="row" aria-current={c.need()?.id === n().id ? 'true' : undefined} onClick={() => c.open(n().id)}>
                          <strong>{n().title}</strong><time>{since(n().at, c.now())}</time>
                          <small>{n().from}</small><em class={n().urgent ? 'wait' : 'quiet'}>{n().urgent ? '紧急' : n().topic ?? n().app}</em>
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
              )}
            </For>
          </Show>
        </Loading>
      </div>
    </section>
  )
}

/** 写一句话发出去。需求支持问 AI 时默认只读查代码。 */
function Say(props: { need: Need; id: string; hint: string; button?: string; allowDiscuss?: boolean; onAsk?: () => void }) {
  const c = useConsole()
  const [text, setText] = createSignal('')
  const isAsking = () => Boolean(c.askingFor(props.need.id) || (c.needDetail()?.id === props.need.id && c.needDetail()?.pendingDiscussion))
  const canDiscuss = () => Boolean(props.allowDiscuss && (props.need.can.includes('discuss') || isAsking()))
  const [to, setTo] = createSignal<'discuss' | 'note'>(canDiscuss() ? 'discuss' : 'note')
  onSwitch(() => props.need.id, () => { setText(''); files.clear(); setTo(canDiscuss() ? 'discuss' : 'note') })
  const activeTo = () => (canDiscuss() ? to() : 'note')
  const waitingAsk = () => activeTo() === 'discuss' && isAsking()
  const files = createAttachments()
  /** 问 AI 只读代码，看不到附件。 */
  const unsendable = () => activeTo() === 'discuss' && files.list().length > 0
  const why = () => files.refused() || (unsendable() ? '问 AI 不支持附件' : '')
  const hint = () => (waitingAsk() ? 'AI 正在查看代码' : activeTo() === 'discuss' ? '问 AI 代码现状' : props.hint)
  return (
    <form class="composer" onDragOver={files.over} onDrop={files.drop} onPaste={files.paste} onSubmit={async (e) => {
      e.preventDefault()
      const body = text().trim()
      if (!body || waitingAsk() || unsendable()) return
      const { id } = props.need
      const action = activeTo()
      onFlush(() => setText(''))
      if (action === 'discuss') {
        props.onAsk?.()
        if (!(await c.ask(id, body)) && props.need.id === id) setText(body)
        return
      }
      const sent = files.take()
      if (await c.run(id, action, body, sent.map((f) => f.file))) return files.free(sent)
      if (props.need.id !== id) return files.free(sent)
      setText(body)
      files.restore(sent)
    }}>
      <AttachedList of={files} />
      <Show when={why()}><p class="danger" role="alert">{why()}</p></Show>
      <Show when={canDiscuss()}>
        <Menu label="发送对象" class="target" side="up" trigger={<>{activeTo() === 'discuss' ? '问 AI' : '补充说明'}<Icon name="updown" size={12} /></>}>
          <button type="button" class="item" data-close onClick={() => setTo('discuss')}><span>问 AI<small>只读代码，仅负责人可见</small></span><Show when={activeTo() === 'discuss'}><Icon name="check" size={16} /></Show></button>
          <button type="button" class="item" data-close onClick={() => setTo('note')}><span>补充说明<small>开工时一并交给 AI</small></span><Show when={activeTo() === 'note'}><Icon name="check" size={16} /></Show></button>
        </Menu>
      </Show>
      <input id={props.id} autocomplete="off" aria-label={hint()} placeholder={hint()} value={text()} onInput={(e) => setText(e.currentTarget.value)} />
      <Show when={activeTo() !== 'discuss'}><AttachButton of={files} /></Show>
      <Show when={props.button} fallback={<button type="submit" class="send" aria-label="发送" disabled={!text().trim() || waitingAsk() || unsendable()}><Icon name="up" size={17} /></button>}>
        <button type="submit" class="primary" disabled={!text().trim() || waitingAsk() || unsendable()}>{props.button}</button>
      </Show>
    </form>
  )
}

function Extra(props: { detail: NeedDetail }) {
  const c = useConsole()
  const d = () => props.detail
  return (
    <>
      <Show when={d().research}><section><h2>方案调研</h2><Long text={d().research!} /></section></Show>
      <Show when={d().shots.length}><Gallery shots={d().shots} /></Show>
      <Show when={d().quotes.length}>
        <section><h2>原始反馈</h2><ul class="quotes"><For each={d().quotes} keyed={false}>{(q) => <li><p>{q().text}</p><Files names={q().files} /><small>{q().name} · {clock(q().at)}</small></li>}</For></ul></section>
      </Show>
      <Show when={d().related.length}>
        <section><h2>相关需求</h2><div class="group"><For each={d().related} keyed={(r) => r.id}>{(r) => <button type="button" class="line-row" onClick={() => c.open(r().id)}><span><strong>{r().title}</strong></span><Icon name="right" size={15} /></button>}</For></div></section>
      </Show>
    </>
  )
}

function Paper(props: { need: Need }) {
  const c = useConsole()
  const n = () => props.need
  const detail = () => { const d = c.needDetail(); return d?.id === n().id ? d : undefined }
  const thinking = () => { const name = c.busy()[n().id]; return name === 'digest' || name === 'research' || name === 'check' ? name : undefined }
  return (
    <div class="paper">
      <Show when={thinking()}>{(name) => <p class="typing"><i class="spin" />{name() === 'digest' ? 'AI 整理中' : name() === 'research' ? 'AI 调研中' : 'AI 核实中'}</p>}</Show>
      <Show when={n().state === 'ask'}>
        <section class="asks"><h2>待确认问题</h2>
          <div class="ask"><p class="lines">{n().question}</p><Say need={n()} id="answer" hint="输入决定" button="提交" /></div>
        </section>
      </Show>
      <Show when={n().goal}><section><h2>需求说明</h2><Long text={n().goal} /></section></Show>
      <Show when={n().state === 'raw' && !thinking()}>
        <Show when={n().can.includes('digest')}><section><button type="button" class="plain fit" onClick={() => c.run(n().id, 'digest')}>AI 整理</button></section></Show>
      </Show>
      <Loading on={n().id} fallback={<div class="empty slow">加载中</div>}>
        <Show when={detail()?.notes.length}>
          <section><h2>补充说明</h2><div class="talk">
            <For each={detail()!.notes} keyed={(x) => x.id}>{(x) => <Message from="owner" channel="note" name="负责人" at={x().at} files={x().files}><p>{x().text}</p></Message>}</For>
          </div></section>
        </Show>
        <Show when={detail()?.discussions.length || c.askingFor(n().id) || detail()?.pendingDiscussion}>
          <section><h2>问 AI 记录</h2><div class="talk">
            <For each={detail()?.discussions ?? []} keyed={(x) => x.id}>{(d) => <Discuss entry={d()} />}</For>
            <Show when={c.askingFor(n().id) ?? detail()?.pendingDiscussion}>{(p) => <PendingDiscuss question={p().question} at={p().at} />}</Show>
          </div></section>
        </Show>
        <Show when={detail()} fallback={<Show when={c.needError()}><p class="none">原始反馈加载失败：{c.needError()}</p></Show>}>{(d) => <Extra detail={d()} />}</Show>
      </Loading>
      <p class="none">{[n().app, n().topic, n().cost ? `费用 ${money(n().cost!)}` : ''].filter(Boolean).join(' · ')}</p>
    </div>
  )
}

/** 一条需求：待确认的问题、需求说明和原始反馈。 */
function Desk(props: { need: Need }) {
  const c = useConsole()
  let scroller: HTMLDivElement | undefined
  const scrollBottom = () => requestAnimationFrame(() => scroller?.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }))
  onSwitch(() => props.need.id, () => scroller?.scrollTo(0, 0))
  const ready = () => props.need.can.includes('develop') && !c.busy()[props.need.id]
  const copyLocator = async (need: Need) => {
    const ok = await copyText(agentLocator({ id: need.id, app: need.app, title: need.title }))
    c.say(ok ? { text: '已复制，可粘贴给 Agent' } : { text: '复制失败，请重试', fail: true })
  }
  return (
    <main class="need">
      <header class="bar">
        <button type="button" class="round phone-only" aria-label="返回" onClick={c.close}><Icon name="back" size={22} /></button>
        <h1>{props.need.title}</h1>
        <Menu label="更多操作" class="round" trigger={<Icon name="more" size={20} />}>
          <button type="button" class="item" data-close onClick={() => void copyLocator(props.need)}><Icon name="copy" size={17} /><span>复制给本地 Agent</span></button>
          <For each={menuForNeed(props.need)}>
            {(name) => <button type="button" class={['item', { danger: name === 'drop' }]} data-close onClick={() => c.run(props.need.id, name)}><Icon name={verbs[name].icon} size={17} /><span>{verbs[name].name}</span></button>}
          </For>
        </Menu>
        <Show when={props.need.state === 'ask'} fallback={<button type="button" class="primary" disabled={!ready()} onClick={() => c.start(props.need)}>{verbs.develop.name}</button>}>
          <Menu label={verbs.develop.name} class="plain" trigger={verbs.develop.name}>
            <p class="menu-note">问题尚未回答，将由 AI 决定</p>
            <button type="button" class="primary wide" data-close disabled={!ready()} onClick={() => c.start(props.need)}>仍然开始</button>
          </Menu>
        </Show>
      </header>
      <div class="scroll" ref={(el) => { scroller = el }}><Paper need={props.need} /></div>
      <Show when={props.need.state !== 'ask'}><footer><Say need={props.need} id="tell" hint="补充说明" allowDiscuss onAsk={scrollBottom} /></footer></Show>
    </main>
  )
}

export function NeedsPage() {
  const c = useConsole()
  return (
    <div class="needs" data-open={c.needOpen() ? '' : undefined}>
      <List />
      <Loading><Show when={c.need()} fallback={<main class="need"><div class="empty"><Icon name="layers" size={34} /><Show when={c.needs().length}><p>未选择需求</p></Show></div></main>}>{(n) => <Desk need={n()} />}</Show></Loading>
    </div>
  )
}
