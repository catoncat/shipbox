import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { orderContextMenu } from './context-actions'
import { bindContextMenu, onRowKeyDown, shouldIgnoreRowClick } from './context-menu'
import { toneOf, useConsole } from './state'
import { since, span, until } from './time'
import type { Order } from './types'
import { Icon } from './ui'
import { tr } from './lang'

const PAGE = 40

/** 一个点是一个工单。只排一行，放不下的不画，总数看旁边的数字。 */
export const Beads = (props: { orders: Order[] }) => (
  <i class="beads" aria-hidden="true"><For each={props.orders} keyed={(o) => o.id}>{(o) => <i class={[toneOf(o()), { busy: !!o().live }]} />}</For></i>
)

/** 在做的写做了多久，会自己重试的写什么时候，其余写多久以前。 */
function When(props: { order: Order }) {
  const c = useConsole()
  const o = () => props.order
  const due = () => (o().state === 'ai' && !o().live ? c.faultOf(o())?.due : undefined)
  return <time>{o().live ? span((c.now() - o().at) / 1000) : due() ? tr`${until(due()!, c.now())}重试` : since(o().updatedAt, c.minute())}</time>
}

/** 工单和想法的列表，两行一条：叫什么，现在怎么样。`named` 时写出状态，混在一起的列表才需要。 */
export function Rows(props: { orders: Order[]; named?: boolean }) {
  const c = useConsole()
  const [limit, setLimit] = createSignal(PAGE)
  const listKey = createMemo(() => `${props.orders.length}:${props.orders[0]?.id ?? ''}`)
  createEffect(listKey, () => { setLimit(PAGE) })
  const visible = createMemo(() => props.orders.slice(0, limit()))
  let sentinel: HTMLDivElement | undefined
  onSettled(() => {
    if (!sentinel) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setLimit((n) => (props.orders.length > n ? n + PAGE : n))
    }, { rootMargin: '420px 0px' })
    observer.observe(sentinel)
    return () => observer.disconnect()
  })
  const ids = createMemo(() => new Set(props.orders.map((o) => o.id)))
  const picked = (id: string) => !!c.picks()?.includes(id)
  const press = (o: Order) => (c.picks() ? c.flip(o.id) : c.open(o.id))
  return (
    <>
      <div class="rows">
        <For each={visible()} keyed={(o) => o.id}>
          {(o) => (
            <div
              role="button" tabindex={0}
              class={['row', { child: !!o().parent && ids().has(o().parent!), picking: !!c.picks() }]}
              aria-current={c.currentId() === o().id ? 'true' : undefined}
              aria-pressed={c.picks() ? (picked(o().id) ? 'true' : 'false') : undefined}
              ref={(el) => bindContextMenu(el, () => orderContextMenu(c, o()))}
              onClick={() => { if (!shouldIgnoreRowClick()) press(o()) }}
              onKeyDown={(e) => onRowKeyDown(e, () => press(o()))}
            >
              <Show when={c.picks()}><i class="pick-mark"><Show when={picked(o().id)}><Icon name="check" size={13} /></Show></i></Show>
              <strong>{o().title}</strong>
              <When order={o()} />
              <span class="row-now">
                <Show when={o().live}><i class="spin" /></Show>
                <Show when={props.named || (o().state === 'done' && !o().idea)}><em class={toneOf(o())}>{o().label}</em></Show>
                <span>{o().now}</span>
              </span>
              <Show when={!c.app()}><small>{o().app}</small></Show>
            </div>
          )}
        </For>
      </div>
      <div class="sentinel" ref={(el) => { sentinel = el }} hidden={props.orders.length <= limit()} aria-hidden="true" />
    </>
  )
}
