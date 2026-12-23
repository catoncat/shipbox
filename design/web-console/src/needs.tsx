import { createEffect, createSignal, For, Loading, onFlush, Show } from 'solid-js'
import { money, since, useConsole } from './state'
import { AppMenu, SettingsButton } from './shell'
import type { Ask, Need } from './types'
import { Icon, Menu } from './ui'

const groups: { id: Need['state']; name: string }[] = [{ id: 'ask', name: '等你回答' }, { id: 'ready', name: '可以开工' }, { id: 'work', name: 'AI 在整理' }]
const left = (n: Need) => n.asks.filter((a) => !a.answer).length

function List() {
  const c = useConsole()
  return (
    <section class="list" aria-label="需求">
      <header><h1>需求池</h1><Loading><AppMenu /></Loading><SettingsButton /></header>
      <div class="scroll">
        <Loading fallback={<div class="empty slow">正在读取</div>}>
          <Show when={c.needs().length} fallback={<div class="empty"><Icon name="check" size={30} /><b>没有要你定的事</b></div>}>
            <For each={groups}>
              {(g) => (
                <Show when={c.needs().some((n) => n.state === g.id)}>
                  <h2>{g.name}</h2>
                  <div class="rows">
                    <For each={c.needs().filter((n) => n.state === g.id)} keyed={(n) => n.id}>
                      {(n) => (
                        <button type="button" class="row" aria-current={c.need()?.id === n().id ? 'true' : undefined} onClick={() => c.open(n().id)}>
                          <strong>{n().title}</strong><time>{since(n().at, c.now())}</time>
                          <small>{n().from}</small><em class={g.id === 'ask' ? 'wait' : 'quiet'}>{g.id === 'ask' ? `${left(n())} 个问题` : n().app}</em>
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

/** 要你定的一件事：说清楚差别，给出建议，点一下就定。 */
function Question(props: { need: Need; ask: Ask }) {
  const c = useConsole()
  const busy = () => c.thinking() === props.need.id
  return (
    <li class="ask">
      <strong>{props.ask.q}</strong><p>{props.ask.why}</p>
      <div>
        <For each={props.ask.choices} keyed={(x) => x.name}>
          {(x) => <button type="button" disabled={busy()} onClick={() => c.answer(props.need, props.ask.id, x().name)}><span>{x().name}<Show when={x().note}><small>{x().note}</small></Show></span><Show when={x().best}><em>建议</em></Show></button>}
        </For>
      </div>
    </li>
  )
}

function Paper(props: { need: Need }) {
  const c = useConsole()
  const n = () => props.need
  return (
    <div class="paper">
      <p class="prose">{n().goal}</p>
      <Show when={left(n())}>
        <section class="asks"><h2>要你定的</h2><ol><For each={n().asks.filter((a) => !a.answer)} keyed={(a) => a.id}>{(a) => <Question need={n()} ask={a()} />}</For></ol></section>
      </Show>
      <section><h2>做成什么样</h2>
        <Show when={n().done.length} fallback={<p class="none flat">AI 正在整理</p>}>
          <ul class="points"><For each={n().done}>{(line) => <li class={{ fresh: line === n().fresh }}><Icon name="check" size={15} />{line}</li>}</For></ul>
        </Show>
      </section>
      <Show when={n().not.length}><section><h2>这次不做</h2><ul class="points no-go"><For each={n().not}>{(line) => <li><Icon name="x" size={15} />{line}</li>}</For></ul></section></Show>
      <Show when={n().quotes.length}>
        <section><h2>原话</h2><ul class="quotes"><For each={n().quotes}>{(q) => <li><p>{q.text}</p><small>{q.name} · {q.time}</small></li>}</For></ul></section>
      </Show>
      <p class="none flat">{n().app} · 整理花了 {money(n().cost)}</p>
    </div>
  )
}

function Talk(props: { need: Need }) {
  const c = useConsole()
  const [text, setText] = createSignal('')
  let end: HTMLDivElement | undefined
  createEffect(() => [props.need.id, props.need.talk.length, c.thinking()] as const, () => { end?.scrollTo({ top: end.scrollHeight }) })
  createEffect(() => props.need.id, () => { setText('') }, { defer: true })
  return (
    <section class="chat" aria-label="和 AI 商量">
      <div class="scroll" ref={(el) => { end = el }}>
        <For each={props.need.talk} keyed={false}>{(m) => <div class={['say', m().from === 'ai' ? 'person' : 'us']}><p>{m().text}</p><small>{m().from === 'ai' ? 'AI · ' : ''}{m().time}</small></div>}</For>
        <Show when={c.thinking() === props.need.id}><p class="typing"><i class="spin" />正在改需求</p></Show>
      </div>
      <form class="composer" onSubmit={async (e) => {
        e.preventDefault()
        const body = text().trim()
        if (!body) return
        onFlush(() => setText(''))
        if (!(await c.tell(props.need, body))) setText(body)
      }}>
        <input id="tell" autocomplete="off" aria-label="跟 AI 说" placeholder="哪里不对，或者还想要什么" value={text()} onInput={(e) => setText(e.currentTarget.value)} />
        <button type="submit" class="send" aria-label="发送" disabled={!text().trim() || c.thinking() === props.need.id}><Icon name="up" size={17} /></button>
      </form>
    </section>
  )
}

/** 左边是一直在更新的需求，右边是和 AI 的多轮对话。都定了就开工。 */
function Desk(props: { need: Need }) {
  const c = useConsole()
  const [side, setSide] = createSignal<'paper' | 'chat'>('paper')
  const open = () => left(props.need)
  return (
    <main class="need" data-side={side()}>
      <header class="bar">
        <button type="button" class="round phone-only" aria-label="返回" onClick={c.close}><Icon name="back" size={22} /></button>
        <h1>{props.need.title}</h1>
        <Menu label="更多操作" class="round" trigger={<Icon name="more" size={20} />}>
          <button type="button" class="item" data-close onClick={() => c.say({ text: '已在窗口里打开这条需求' })}><Icon name="user" size={17} /><span>到窗口里聊<small>要看代码、画草图时用</small></span></button>
          <button type="button" class="item" data-close onClick={() => c.say({ text: '已搁置' })}><Icon name="pause" size={17} /><span>先搁置</span></button>
          <button type="button" class="item danger" data-close onClick={() => c.say({ text: '已关闭' })}><Icon name="ban" size={17} /><span>不做了</span></button>
        </Menu>
        <Show when={open()} fallback={<button type="button" class="primary" disabled={props.need.state === 'work'} onClick={() => c.start(props.need)}>按这个做</button>}>
          <Menu label="按这个做" class="primary" trigger="按这个做">
            <p class="menu-note">还有 {open()} 个问题没定。现在开工，就都按 AI 的建议来。</p>
            <button type="button" class="primary wide" data-close onClick={() => c.start(props.need)}>按建议开工</button>
          </Menu>
        </Show>
      </header>
      <div class="phone-only"><div class="sides" role="group" aria-label="切换">
        <button type="button" aria-pressed={side() === 'paper' ? 'true' : 'false'} onClick={() => setSide('paper')}>需求</button>
        <button type="button" aria-pressed={side() === 'chat' ? 'true' : 'false'} onClick={() => setSide('chat')}>对话<small>{props.need.talk.length}</small></button>
      </div></div>
      <div class="together"><div class="scroll"><Paper need={props.need} /></div><Talk need={props.need} /></div>
    </main>
  )
}

export function NeedsPage() {
  const c = useConsole()
  return (
    <div class="needs" data-open={c.needOpen() ? '' : undefined}>
      <List />
      <Loading><Show when={c.need()} fallback={<main class="need"><div class="empty"><Icon name="layers" size={34} /></div></main>}>{(n) => <Desk need={n()} />}</Show></Loading>
    </div>
  )
}
