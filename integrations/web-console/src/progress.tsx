import { For, Show } from 'solid-js'
import { orderContextMenu } from './context-actions'
import { bindContextMenu, onRowKeyDown, shouldIgnoreRowClick } from './context-menu'
import { useConsole } from './state'
import { span } from './time'
import type { Child, Live, Order, Part } from './types'
import { Icon, Long } from './ui'
import { tr } from './lang'

const added = (mark: string) => mark === 'A' || mark === '??'

/** AI 正在做的这一轮：做到哪一步，最近说了什么。改了哪些文件收起来。 */
export function Running(props: { order: Order }) {
  const c = useConsole()
  const live = (): Live => { const l = c.live(); return l?.id === props.order.id ? l : { id: '', steps: [], helpers: [], files: [] } }
  const active = () => live().helpers.filter((h) => h.active)
  return (
    <section class="running">
      <p class="running-now" role="status"><i class="spin" /><strong>{props.order.now}</strong><time>{span((c.now() - props.order.at) / 1000)}</time></p>
      <Show when={live().steps.length}><ul class="plan"><For each={live().steps} keyed={false}>{(step) => <li class={step().state}><i><Show when={step().state === 'done'}><Icon name="check" size={14} /></Show></i>{step().title}</li>}</For></ul></Show>
      <Show when={live().said ?? props.order.doing}>{(said) => <Long text={said()} />}</Show>
      <Show when={active().length}><ul class="helpers"><For each={active()} keyed={(h) => h.id}>{(h) => <li><i class="spin" /><span>{h().last}</span><small>{span(h().sec)}</small></li>}</For></ul></Show>
      <Show when={live().files.length}>
        <details class="work"><summary>{tr`已改 ${live().files.length} 个文件`}<Icon name="down" size={13} /></summary>
          <ul class="files"><For each={live().files} keyed={false}>{(f) => <li><b class={added(f().mark) ? 'add' : ''}>{added(f().mark) ? tr`新增` : f().mark === 'D' ? tr`删除` : tr`修改`}</b><code>{f().path}</code></li>}</For></ul>
        </details>
      </Show>
    </section>
  )
}

/** 拆分后有哪些子工单，确认前先看这里。 */
export const Plan = (props: { parts: Part[] }) => (
  <ol class="group kids">
    <For each={props.parts} keyed={false}>
      {(part, i) => (
        <li>
          <i class="no">{i + 1}</i>
          <span>
            <strong>{part().title}</strong><Show when={part().accept}><small>{part().accept}</small></Show>
            <Show when={part().after.length}><small>{tr`「${part().after.join(tr`」「`)}」完成后开始`}</small></Show>
          </span>
          <em>{part().kind}</em>
        </li>
      )}
    </For>
  </ol>
)

/** 拆出来的子工单，各自做到哪了。 */
export function Children(props: { kids: Child[]; parallel: boolean }) {
  const c = useConsole()
  const order = (id: string) => c.all().find((o) => o.id === id)
  return (
    <section class="family">
      <h2>{tr`已拆分为 ${props.kids.length} 个子工单`}<span>{props.parallel ? tr`同时处理` : tr`依次处理`}</span></h2>
      <ol class={['group kids chain', { apart: props.parallel }]}>
        <For each={props.kids} keyed={(k) => k.id}>
          {(kid) => (
            <li class={kid().state} ref={(el) => bindContextMenu(el, () => { const found = order(kid().id); return found && orderContextMenu(c, found) })}>
              <div
                role="button" tabindex={0} class="kid-row"
                onClick={() => { if (!shouldIgnoreRowClick()) c.open(kid().id) }}
                onKeyDown={(e) => onRowKeyDown(e, () => c.open(kid().id))}
              >
                <i class="no"><Show when={kid().state === 'done'} fallback={kid().seq}><Icon name="check" size={12} /></Show></i>
                <span><strong>{kid().title}</strong><small>{order(kid().id)?.now}</small></span>
                <em>{order(kid().id)?.label ?? kid().label}</em>
              </div>
            </li>
          )}
        </For>
      </ol>
    </section>
  )
}
