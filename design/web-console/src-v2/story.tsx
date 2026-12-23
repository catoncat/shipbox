import { For, Show } from 'solid-js'
import { money, span } from './state'
import type { Delivery, Entry, Order } from './types'
import { Icon } from './ui'

type Of<K extends Entry['kind']> = Extract<Entry, { kind: K }>

const Try = (props: { d: Delivery }) => (
  <li>
    <span class="trail"><For each={props.d.stages} keyed={false}>{(s) => <i class={s()[1]}>{s()[0]}</i>}</For></span>
    <em class={props.d.tone}>{props.d.label}</em><code>{props.d.sha}</code>
  </li>
)

/** 一轮处理。最后一轮展开，前面的收起来，只留结果、耗时和花费。 */
function Round(props: { entry: Of<'round'>; open: boolean }) {
  const e = () => props.entry
  return (
    <details class="round-card" open={props.open}>
      <summary>
        <i class={['dot', e().tone]} />
        <strong>第 {e().n} 轮<span>{e().trigger}</span></strong>
        <em class={e().tone}>{e().outcome}</em>
        <small>{[e().sec && span(e().sec!), e().cost !== undefined && money(e().cost!)].filter(Boolean).join(' · ')}</small>
        <Icon name="down" size={15} />
      </summary>
      <div>
        <Show when={e().note}><p>{e().note}</p></Show>
        <Show when={e().error}><code class="error">{e().error}</code></Show>
        <Show when={e().deliveries.length}><ul class="tries"><For each={e().deliveries} keyed={(d) => d.sha}>{(d) => <Try d={d()} />}</For></ul></Show>
        <Show when={e().notes}>
          {(notes) => <For each={notes()} keyed={false}>{(n) => (
            <details class="log"><summary><Icon name="right" size={13} />{n()[0]}</summary><ul><For each={n()[1]} keyed={false}>{(line) => <li>{line()}</li>}</For></ul></details>
          )}</For>}
        </Show>
        <small>{e().start} 开始 · {e().runner} · {e().model}</small>
      </div>
    </details>
  )
}

const Judge = (props: { entry: Of<'judge'> }) => (
  <section class="judge">
    <p>{props.entry.text}</p>
    <Show when={props.entry.accept.length}><ul><For each={props.entry.accept}>{(line) => <li><Icon name="check" size={13} />{line}</li>}</For></ul></Show>
    <small>判断 · {props.entry.model}<Show when={props.entry.cost}> · {props.entry.sec} 秒 · {money(props.entry.cost)}</Show></small>
  </section>
)

/** 对话、判断和每一轮处理按时间排在一起，看得出为什么又做了一轮。 */
export function Story(props: { order: Order; entries: Entry[] }) {
  const last = () => props.entries.findLastIndex((e) => e.kind === 'round')
  return (
    <section class="talk">
      <h2>经过</h2>
      <For each={props.entries} keyed={false}>
        {(e, i) => (
          <>
            <Show when={e().kind === 'say' && (e() as Of<'say'>)}>
              {(m) => <div class={['say', m().from]}><small>{m().name} · {m().time}</small><p>{m().text}</p><Show when={m().files}>{(files) => <For each={files()} keyed={false}>{(f) => <span class="file"><Icon name="file" size={14} />{f()}</span>}</For>}</Show></div>}
            </Show>
            <Show when={e().kind === 'judge' && (e() as Of<'judge'>)}>{(m) => <Judge entry={m()} />}</Show>
            <Show when={e().kind === 'round' && (e() as Of<'round'>)}>{(m) => <Round entry={m()} open={i === last()} />}</Show>
            <Show when={e().kind === 'gap' && (e() as Of<'gap'>)}>{(m) => <p class="gap">{m().text}</p>}</Show>
          </>
        )}
      </For>
    </section>
  )
}
