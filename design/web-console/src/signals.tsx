import { For, Show } from 'solid-js'
import { useConsole } from './state'
import type { Fault, Find } from './types'
import { Icon } from './ui'

const isFault = (item: Fault | Find): item is Fault => 'stack' in item

export function SignalRow(props: { item: Fault | Find }) {
  const c = useConsole()
  const face = () => {
    const x = props.item
    return isFault(x) ? { title: x.message, time: x.seen, from: `${x.from} · ${x.routes[0]}`, tail: `${x.count} 次` } : { title: x.title, time: x.time, from: `${x.from} · ${x.route}`, tail: x.order ? '已有工单' : '' }
  }
  return (
    <button type="button" class="row" aria-current={c.signal()?.id === props.item.id ? 'true' : undefined} onClick={() => c.pick(props.item.id)}>
      <strong>{face().title}</strong><time>{face().time}</time><small>{face().from}</small><em class={isFault(props.item) ? 'fail' : 'quiet'}>{face().tail}</em>
    </button>
  )
}

function FaultBody(props: { item: Fault }) {
  const c = useConsole()
  const raw = () => `${props.item.message}\n\n${props.item.stack}\n\n版本 ${props.item.release}`
  return (
    <>
      <h1 class="raw">{props.item.message}</h1>
      <dl class="meters">
        <div><dt>出现</dt><dd>{props.item.count} 次</dd><small>最近一次 {props.item.seen}</small></div>
        <div><dt>在哪</dt><dd>{props.item.routes[0]}</dd><small>{props.item.routes.length > 1 ? `还有 ${props.item.routes.slice(1).join('、')}` : props.item.from}</small></div>
        <div><dt>版本</dt><dd>{props.item.release}</dd><small>最近一次出现时</small></div>
      </dl>
      <div class="acts">
        <button type="button" class="primary" onClick={() => c.settle('faults', props.item.id, '已处理，再次出现会重新列出')}>标记已处理</button>
        <button type="button" class="plain" onClick={() => { void navigator.clipboard?.writeText(raw()); c.say({ text: '已复制报错原文' }) }}>复制原文</button>
      </div>
      <section><h2>调用位置</h2><pre class="stack">{props.item.stack}</pre></section>
    </>
  )
}

function FindBody(props: { item: Find }) {
  const c = useConsole()
  return (
    <>
      <h1>{props.item.title}</h1>
      <p class="prose">{props.item.text}</p>
      <div class="acts">
        <button type="button" class="primary" onClick={() => c.settle('finds', props.item.id, '已转入反馈，按项目策略处理')}>核实了，转成反馈</button>
        <button type="button" class="plain" onClick={() => c.settle('finds', props.item.id, '已忽略这条线索')}>忽略</button>
      </div>
      <Show when={props.item.order}>
        {(id) => (
          <section><h2>已经有一张单在处理</h2>
            <div class="group"><button type="button" class="line" onClick={() => c.open({ id: id() })}><span><strong>{c.orders.find((o) => o.id === id())?.title}</strong></span><small>{id()}</small><Icon name="right" size={16} /></button></div>
          </section>
        )}
      </Show>
      <dl class="facts"><For each={[['来源', props.item.from], ['页面', props.item.route], ['发现时间', props.item.time]]}>{([k, v]) => <div><dt>{k}</dt><dd>{v}</dd></div>}</For></dl>
    </>
  )
}

export const SignalBody = (props: { item: Fault | Find }) => (
  <div class="signal">
    <Show when={isFault(props.item) && props.item} keyed fallback={<FindBody item={props.item as Find} />}>{(item) => <FaultBody item={item as Fault} />}</Show>
  </div>
)
