import { createSignal, For, Loading, onFlush, Show } from 'solid-js'
import { Gallery } from './shots'
import { clock, menuForNeed, money, since, useConsole, verbs } from './state'
import { AppMenu, SettingsButton } from './shell'
import type { Need, NeedDetail } from './types'
import { Icon, Menu, onSwitch } from './ui'

const groups: { id: Need['state']; name: string }[] = [{ id: 'ask', name: '等你回答' }, { id: 'ready', name: '可以开工' }, { id: 'raw', name: '还没整理' }]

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
                    <For each={c.needs().filter((n) => n.state === g.id).sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.at - a.at)} keyed={(n) => n.id}>
                      {(n) => (
                        <button type="button" class="row" aria-current={c.need()?.id === n().id ? 'true' : undefined} onClick={() => c.open(n().id)}>
                          <strong>{n().title}</strong><time>{since(n().at, c.now())}</time>
                          <small>{n().from}</small><em class={n().urgent ? 'wait' : 'quiet'}>{n().urgent ? '着急' : n().topic ?? n().app}</em>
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

/** 写一句话发出去。没发成就把字还回来。 */
function Say(props: { need: Need; id: string; hint: string; button?: string }) {
  const c = useConsole()
  const [text, setText] = createSignal('')
  onSwitch(() => props.need.id, () => setText(''))
  return (
    <form class="composer" onSubmit={async (e) => {
      e.preventDefault()
      const body = text().trim()
      if (!body) return
      const { id } = props.need
      onFlush(() => setText(''))
      if (!(await c.run(id, 'note', body)) && props.need.id === id) setText(body)
    }}>
      <input id={props.id} autocomplete="off" aria-label={props.hint} placeholder={props.hint} value={text()} onInput={(e) => setText(e.currentTarget.value)} />
      <Show when={props.button} fallback={<button type="submit" class="send" aria-label="发送" disabled={!text().trim()}><Icon name="up" size={17} /></button>}>
        <button type="submit" class="primary" disabled={!text().trim()}>{props.button}</button>
      </Show>
    </form>
  )
}

function Extra(props: { detail: NeedDetail }) {
  const c = useConsole()
  const d = () => props.detail
  return (
    <>
      <Show when={d().research}><section><h2>查到的做法</h2><p class="prose lines">{d().research}</p></section></Show>
      <Show when={d().shots.length}><Gallery shots={d().shots} /></Show>
      <Show when={d().quotes.length}>
        <section><h2>原话</h2><ul class="quotes"><For each={d().quotes} keyed={false}>{(q) => <li><p>{q().text}</p><small>{q().name} · {clock(q().at)}</small></li>}</For></ul></section>
      </Show>
      <Show when={d().related.length}>
        <section><h2>有关的</h2><div class="group"><For each={d().related} keyed={(r) => r.id}>{(r) => <button type="button" class="line-row" onClick={() => c.open(r().id)}><span><strong>{r().title}</strong></span><Icon name="right" size={15} /></button>}</For></div></section>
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
      <Show when={thinking()}>{(name) => <p class="typing"><i class="spin" />{name() === 'digest' ? 'AI 正在整理，要一会儿' : name() === 'research' ? 'AI 正在查怎么做，要一会儿' : 'AI 正在核实，要一会儿'}</p>}</Show>
      <Show when={n().state === 'ask'}>
        <section class="asks"><h2>要你定的</h2>
          <div class="ask"><p class="lines">{n().question}</p><Say need={n()} id="answer" hint="你的决定，写清楚就行" button="回答" /></div>
        </section>
      </Show>
      <Show when={n().goal}><section><h2>要做什么</h2><p class="prose lines">{n().goal}</p></section></Show>
      <Show when={n().state === 'raw' && !thinking()}>
        <section><p class="none flat">还没有整理过，下面是原话。</p>
          <Show when={n().can.includes('digest')}><button type="button" class="plain fit" onClick={() => c.run(n().id, 'digest')}>让 AI 整理</button></Show></section>
      </Show>
      <Loading on={n().id} fallback={<div class="empty slow">正在读取</div>}>
        <Show when={detail()?.notes.length}>
          <section><h2>你补充的<span>开工时一起交给 AI</span></h2><ul class="quotes"><For each={detail()!.notes} keyed={(x) => x.id}>{(x) => <li><p>{x().text}</p><small>{clock(x().at)}</small></li>}</For></ul></section>
        </Show>
        <Show when={detail()} fallback={<Show when={c.needError()}><p class="none flat">没有读到原话：{c.needError()}</p></Show>}>{(d) => <Extra detail={d()} />}</Show>
      </Loading>
      <p class="none flat">{[n().app, n().topic, n().cost ? `整理花了 ${money(n().cost)}` : ''].filter(Boolean).join(' · ')}</p>
    </div>
  )
}

/** 一条需求：要你定什么、要做什么、原话是什么。定了就开工。 */
function Desk(props: { need: Need }) {
  const c = useConsole()
  let scroller: HTMLDivElement | undefined
  onSwitch(() => props.need.id, () => scroller?.scrollTo(0, 0))
  const ready = () => props.need.can.includes('develop') && !c.busy()[props.need.id]
  return (
    <main class="need">
      <header class="bar">
        <button type="button" class="round phone-only" aria-label="返回" onClick={c.close}><Icon name="back" size={22} /></button>
        <h1>{props.need.title}</h1>
        <Menu label="更多操作" class="round" trigger={<Icon name="more" size={20} />}>
          <For each={menuForNeed(props.need)}>
            {(name) => <button type="button" class={['item', { danger: name === 'drop' }]} data-close onClick={() => c.run(props.need.id, name)}><Icon name={verbs[name].icon} size={17} /><span>{name === 'drop' ? '不做了' : verbs[name].name}</span></button>}
          </For>
        </Menu>
        <Show when={props.need.state === 'ask'} fallback={<button type="button" class="primary" disabled={!ready()} onClick={() => c.start(props.need)}>按这个做</button>}>
          <Menu label="按这个做" class="plain" trigger="按这个做">
            <p class="menu-note">上面的问题还没回答。现在开工，AI 会自己拿主意。</p>
            <button type="button" class="primary wide" data-close disabled={!ready()} onClick={() => c.start(props.need)}>不回答，直接开工</button>
          </Menu>
        </Show>
      </header>
      <div class="scroll" ref={(el) => { scroller = el }}><Paper need={props.need} /></div>
      <Show when={props.need.state !== 'ask'}><footer><Say need={props.need} id="tell" hint="还想要什么，或者哪里不对" /></footer></Show>
    </main>
  )
}

export function NeedsPage() {
  const c = useConsole()
  return (
    <div class="needs" data-open={c.needOpen() ? '' : undefined}>
      <List />
      <Loading><Show when={c.need()} fallback={<main class="need"><div class="empty"><Icon name="layers" size={34} /><Show when={c.needs().length}><p>左边选一条</p></Show></div></main>}>{(n) => <Desk need={n()} />}</Show></Loading>
    </div>
  )
}
