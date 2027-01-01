import { For, Show } from 'solid-js'
import { focusOf } from './adapt'
import { answersOf } from './answers'
import { orderContextMenu } from './context-actions'
import { bindContextMenu } from './context-menu'
import { Markdown } from './markdown'
import { RunWith } from './run-with'
import { toneOf, useConsole } from './state'
import type { Order } from './types'
import { Icon, TerminalCommand } from './ui'
import { accept, shippingText } from './words'
import { tr } from './lang'

/** 可以直接点的答案。AI 给的答案可能很长，一行一个，别的按钮排在一行里。 */
export function Answers(props: { order: Order; detail?: boolean }) {
  const c = useConsole()
  const o = () => props.order
  const list = () => answersOf(o(), c.faultOf(o()))
  const shipping = () => c.busy()[o().id] === 'ship'
  const single = () => {
    if (!props.detail) return
    for (const a of list()) if ('act' in a && (a.act === 'run' || a.act === 'handback')) return { act: a.act, name: a.name }
    // A group retry would resume every order. A model change applies to this order alone.
    if (list().some((a) => 'resume' in a) && o().state === 'you' && o().trouble && o().can.includes('run')) return { act: 'run' as const, name: tr`仅重试此工单` }
  }
  const long = () => list().some((a) => 'text' in a && a.text === a.name && a.text !== accept)
  return (
    <Show when={list().length || single()}>
      <Show when={(props.detail || c.currentId() !== o().id) && c.shipErrors()[o().id]}>{(message) => <p class="error">{message()}</p>}</Show>
      <div class={long() ? 'choices' : 'acts'}>
        <For each={list()} keyed={(a) => a.name}>
          {(a) => {
            const href = () => { const answer = a(); return 'href' in answer ? answer.href : undefined }
            return (
              <Show when={href()} fallback={
                <button type="button" class={a().main ? 'primary' : 'plain'} disabled={!!c.busy()[o().id]} onClick={() => c.answer(o(), a())}>
                  <span>{shipping() && a().main ? shippingText(o().deliveryAction) : a().name}</span><Show when={long() && a().main}><small>{tr`推荐`}</small></Show>
                </button>
              }>
                {(url) => <a class="primary" href={url()} target="_blank" rel="noreferrer">{a().name}</a>}
              </Show>
            )
          }}
        </For>
        <Show when={single()}>
          {(action) => <RunWith order={o()} action={action()} />}
        </Show>
      </div>
    </Show>
  )
}

const LONG = 420

/** 首页上等你的一件事：是什么、要你定什么，在这里就能回答。 */
export function AskCard(props: { order: Order }) {
  const c = useConsole()
  const o = () => props.order
  const more = () => (c.together(o())?.orders.length ?? 1) - 1
  const question = () => focusOf(o().question ?? '')
  return (
    <article class={['ask', toneOf(o())]} ref={(el) => bindContextMenu(el, () => orderContextMenu(c, o()))}>
      <button type="button" class="ask-from" onClick={() => c.open(o().id)}>
        <span>{o().title}</span><Show when={!c.app()}><small>{o().app}</small></Show><Icon name="right" size={14} />
      </button>
      <Show when={question()} fallback={<p class="ask-text">{o().now}</p>}>
        {(text) => (
          <>
            <div class={['ask-text', { cut: text().length > LONG }]}><Markdown text={text()} /></div>
            <Show when={text().length > LONG}><button type="button" class="more" onClick={() => c.open(o().id)}>{tr`查看全文`}</button></Show>
          </>
        )}
      </Show>
      <Show when={more()}>{(n) => <p class="ask-more">{tr`另有 ${n()} 个工单因相同原因停止`}</p>}</Show>
      <TerminalCommand of={o().hand?.terminal} say={c.say} />
      <Answers order={o()} />
    </article>
  )
}
