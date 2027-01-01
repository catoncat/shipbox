import { createEffect, createMemo, createSignal, For, Loading, onSettled, Show } from 'solid-js'
import { menuOf, nameOf } from './answers'
import { wholeOf } from './adapt'
import { Answers } from './ask'
import { Composer } from './composer'
import { PersonCare } from './data'
import { Facts } from './facts'
import { Markdown } from './markdown'
import { Children, Plan, Running } from './progress'
import { toneOf, useConsole } from './state'
import { Story } from './story'
import { about, span, until } from './time'
import type { Detail, Order } from './types'
import { agentLocator, copyText, Guard, Icon, Menu, onSwitch, Segments, TerminalCommand } from './ui'
import { gates, verbs, type Verb } from './words'
import { tr } from './lang'

/** 现在怎么样，一句话。要回答的问题在对话最下面，这里不重复。 */
function Standing(props: { order: Order; detail?: Detail }) {
  const c = useConsole()
  const o = () => props.order
  const due = () => c.faultOf(o())?.due
  const now = () => (o().gate === 'owner' ? gates.owner : o().state !== 'done' ? o().now : [
    props.detail?.spent.total !== undefined && tr`用时 ${span(props.detail.spent.total)}`, o().cost !== undefined && about(o().cost!), o().round > 1 && tr`${o().round} 轮`,
  ].filter(Boolean).join(' · '))
  return (
    <div class={['standing', toneOf(o())]}>
      <Show when={o().live} fallback={<i class="dot" />}><i class="spin" /></Show>
      <b>{o().label}</b><span>{now()}</span>
      <Show when={o().live || due()}><time>{o().live ? span((c.now() - o().at) / 1000) : tr`${until(due()!, c.now())}重试`}</time></Show>
    </div>
  )
}

/** 想法默认只读讨论。点按钮或在对话里明确要求，才会带着讨论内容开始开发。 */
function Shelf(props: { order: Order; asking: boolean }) {
  const c = useConsole()
  return (
    <div class="standing idea">
      <span>{props.asking ? tr`正在查看代码，不做修改` : tr`仅讨论，不改代码`}</span>
      <button type="button" class="primary" disabled={!props.order.can.includes('develop') || !!c.busy()[props.order.id]} onClick={() => c.run(props.order.id, 'develop')}>{verbs.develop.name}</button>
    </div>
  )
}

/** 停在这里等什么，能直接点什么。 */
function Halt(props: { order: Order; detail: Detail }) {
  const c = useConsole()
  const o = () => props.order
  const fault = () => c.faultOf(o())
  const why = () => fault()?.apart.find((a) => a.id === o().id)?.why
  const others = () => (c.together(o())?.orders.length ?? 1) - 1
  const due = () => fault()?.due
  const text = () => (o().state === 'customer' ? tr`问题已发送给客户，回复后继续处理` : [o().undoFailed && o().label, o().now, due() && tr`${until(due()!, c.now())}自动重试`, why()].filter(Boolean).join(tr`，`))
  return (
    <Show when={!o().idea && !o().live && (o().state === 'you' || o().state === 'customer' || !!fault() || o().resolution === 'merged_only' || !!o().undoFailed)}>
      <article class="halt">
        <Show when={o().state === 'you' && o().question} fallback={<Show when={!o().deliveryAction || why() || due() || o().deliveryAction === 'batch'}><p class="ask-text">{text()}</p></Show>}>{(question) => <div class="ask-text"><Markdown text={wholeOf(question())} /></div>}</Show>
        <Show when={others()}>{(n) => <p class="ask-more">{tr`另有 ${n()} 个工单因相同原因停止`}</p>}</Show>
        <Show when={fault()?.error ?? o().undoFailed?.error}>{(error) => <details class="work"><summary>{tr`报错原文`}<Icon name="down" size={13} /></summary><code class="error">{error()}</code></details>}</Show>
        <Show when={props.detail.plan.length}><Plan parts={props.detail.plan} /></Show>
        <TerminalCommand of={o().hand?.terminal} say={c.say} />
        <Answers order={o()} detail />
      </article>
    </Show>
  )
}

function Body(props: { order: Order; detail?: Detail }) {
  const c = useConsole()
  const o = () => props.order
  const related = () => (props.detail?.related ?? []).map((id) => c.all().find((x) => x.id === id)).filter((x): x is Order => !!x)
  return (
    <Show
      when={props.detail}
      fallback={
        <Show when={c.detailError()} fallback={<div class="empty slow">{tr`加载中`}</div>}>
          <div class="empty"><Icon name="alert" size={30} /><b>{c.detailError()}</b><button type="button" class="plain" onClick={c.reload}>{tr`重试`}</button></div>
        </Show>
      }
    >
      {(d) => (
        <div class="story">
          <Story order={o()} detail={d()} pending={c.askingFor(o().id) ?? d().pendingDiscussion} progress={<Running order={o()} />} />
          <Show when={d().children.length}><Children kids={d().children} parallel={d().parallel} /></Show>
          <Halt order={o()} detail={d()} />
          <Show when={related().length}>
            <section class="family"><h2>{tr`相关工单`}</h2><div class="group"><For each={related()} keyed={(r) => r.id}>{(r) => <button type="button" class="line-row" onClick={() => c.open(r().id)}><span><strong>{r().title}</strong></span><small>{r().label}</small><Icon name="right" size={15} /></button>}</For></div></section>
          </Show>
        </div>
      )}
    </Show>
  )
}

/** 说给 AI 还是客户。 */
function Talk(props: { order: Order; asking: boolean; onSend: () => void }) {
  const c = useConsole()
  const o = () => props.order
  const [to, setTo] = createSignal<'ai' | 'customer'>('ai')
  onSwitch(() => o().id, () => setTo('ai'))
  const both = () => !o().idea && !!o().person && o().can.includes('reply')
  const customer = () => both() && to() === 'customer'
  return (
    <Composer
      of={o().id} busy={o().state === 'done' && props.asking}
      hint={o().idea ? tr`补充内容或问 AI` : customer() ? tr`回复客户` : o().state === 'done' ? tr`提问或输入修改要求` : tr`输入补充说明`}
      send={(text, files) => { props.onSend(); return customer() ? c.run(o().id, 'reply', text, files) : c.tell(o(), text, files) }}
      tools={<Show when={both()}><Segments label={tr`发送对象`} value={to()} options={[['ai', tr`发送给 AI`], ['customer', tr`发送给客户`]]} onPick={setTo} /></Show>}
    />
  )
}

function More(props: { order: Order; detail?: Detail }) {
  const c = useConsole()
  const o = () => props.order
  const items = () => menuOf(o())
  const Act = (p: { name: Verb }) => <button type="button" class="item" data-close disabled={!!c.busy()[o().id]} onClick={() => void c.press(o(), p.name)}><span>{nameOf(o(), p.name)}</span></button>
  const copy = async () => {
    const route = props.detail?.facts.find((f) => f.name === tr`页面`)?.value
    c.say(await copyText(agentLocator({ id: o().id, app: o().app, title: o().title, route })) ? { text: tr`已复制，可粘贴给 Agent` } : { text: tr`复制失败，请重试`, fail: true })
  }
  return (
    <Menu label={tr`更多`} class="round" trigger={<Icon name="more" size={20} />}>
      <Show when={o().state === 'done' && !o().idea}><p class="menu-note">{tr`发送消息可继续处理`}</p></Show>
      <For each={items()}>
        {(name) => name === 'end' ? (
          <details class="ending"><summary class="item"><span>{tr`关闭`}<small>{o().person ? tr`将通知客户，之后可发送消息继续处理` : tr`之后可发送消息继续处理`}</small></span><Icon name="down" size={15} /></summary>
            <Show when={o().can.includes('close')}><Act name="close" /></Show><Show when={o().can.includes('drop')}><Act name="drop" /></Show>
          </details>
        ) : <Act name={name} />}
      </For>
      <button type="button" class="item" data-close onClick={() => void copy()}><span>{tr`复制给本地 Agent`}</span></button>
      <Show when={props.detail?.feedback} keyed>{(id) => <PersonCare feedback={id} />}</Show>
      <Show when={props.detail}>{(d) => <details class="ending"><summary class="item"><span>{tr`费用、用时和编号`}</span><Icon name="down" size={15} /></summary><Facts order={o()} detail={d()} /></details>}</Show>
    </Menu>
  )
}

/** 一单从头到尾就是一个对话。从右边滑出来，盖住一部分页面，左边的列表还能点。 */
export function DetailPane() {
  const c = useConsole()
  let scroller: HTMLDivElement | undefined
  /** 停在末尾时跟着新内容走，往回翻看时不动。 */
  let follow = true
  const [away, setAway] = createSignal(false)
  const atEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 60
  const settle = () => { if (!scroller) return; if (follow) scroller.scrollTop = scroller.scrollHeight; setAway(!atEnd(scroller)) }
  const toEnd = () => { follow = true; requestAnimationFrame(settle) }
  let frame = 0
  const sizes = new ResizeObserver(() => {
    if (!frame) frame = requestAnimationFrame(() => { frame = 0; settle() })
  })
  onSettled(() => () => { if (frame) cancelAnimationFrame(frame); sizes.disconnect() })
  createEffect(() => c.currentId(), toEnd)
  const detail = () => { const d = c.detail(); return d?.id === c.currentId() ? d : undefined }
  const parent = createMemo(() => c.all().find((o) => o.id === c.current()?.parent))
  const asking = () => !!(c.askingFor(c.currentId() ?? '') ?? detail()?.pendingDiscussion)
  return (
    <aside class="detail" aria-label={tr`工单详情`} data-open={c.opened() && c.currentId() ? '' : undefined}>
      <Guard back={c.close}><Loading>
        <Show when={c.current()}>
          {(order) => (
            <>
              <header class="bar">
                <button type="button" class="round" aria-label={tr`返回`} onClick={c.close}><span class="phone-only"><Icon name="back" size={22} /></span><span class="wide-only"><Icon name="x" size={17} /></span></button>
                <div class="bar-title"><h1>{order().title}</h1><small>{order().app}</small></div>
                <More order={order()} detail={detail()} />
              </header>
              <Show when={!order().idea} fallback={<Shelf order={order()} asking={asking()} />}><Standing order={order()} detail={detail()} /></Show>
              <div class="scroll" ref={(el) => { sizes.disconnect(); scroller = el; sizes.observe(el) }} onScroll={(e) => { follow = atEnd(e.currentTarget); setAway(!follow) }}
                onClick={(e) => { if ((e.target as Element).closest('summary, .more')) follow = false }}>
                <div ref={(el) => sizes.observe(el)}>
                  <Show when={parent()}>{(p) => <button type="button" class="work origin" onClick={() => c.open(p().id)}><Icon name="split" size={13} />{tr`拆分自「${p().title}」`}</button>}</Show>
                  <Body order={order()} detail={detail()} />
                </div>
              </div>
              <footer><Show when={away()}><button type="button" class="latest" onClick={toEnd}>{tr`回到最新`}</button></Show><Talk order={order()} asking={asking()} onSend={toEnd} /></footer>
            </>
          )}
        </Show>
      </Loading></Guard>
    </aside>
  )
}
