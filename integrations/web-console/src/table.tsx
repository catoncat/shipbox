import { For, Show } from 'solid-js'
import { money, since, span, toneOf, until, useConsole } from './state'
import { sourceIcon } from './words'
import type { Order } from './types'
import { Icon } from './ui'
import { tr } from './lang'

/** 处理中的显示用时，待重试的显示倒计时，其余显示更新时间。 */
function When(props: { order: Order }) {
  const c = useConsole()
  const due = () => (props.order.state === 'heal' ? c.faults().find((f) => f.id === props.order.fault)?.due : undefined)
  return <>{props.order.live ? span((c.now() - props.order.at) / 1000) : due() ? until(due()!, c.now()) : since(props.order.at, c.now())}</>
}

/** 一个点是一个工单。只排一行，放不下的不画，总数看旁边的数字。 */
export const Beads = (props: { orders: Order[] }) => (
  <i class="beads" aria-hidden="true"><For each={props.orders} keyed={(o) => o.id}>{(o) => <i class={[toneOf(o()), { busy: !!o().live }]} />}</For></i>
)

/** 工单表。现场和工单页共用，行高固定，一屏能看二十多单。 */
export function Table(props: { orders: Order[]; picks?: string[]; onPick?: (id: string) => void }) {
  const c = useConsole()
  const nested = (o: Order) => !!o.parent && props.orders.some((p) => p.id === o.parent)
  return (
    <table class={['orders', { picking: !!props.picks?.length }]}>
      <thead><tr><Show when={props.onPick}><th class="tick"><span class="hide">{tr`选择`}</span></th></Show><th>{tr`工单`}</th><th>{tr`状态`}</th><th class="say-now">{tr`说明`}</th><th class="num">{tr`时间`}</th><th class="num">{tr`轮次`}</th><th class="num">{tr`费用`}</th></tr></thead>
      <tbody>
        <For each={props.orders} keyed={(o) => o.id}>
          {(o) => (
            <tr class={{ child: nested(o()) }} aria-selected={c.currentId() === o().id ? 'true' : undefined} onClick={() => c.open(o().id)}>
              <Show when={props.onPick}>
                <td class="tick" onClick={(e) => e.stopPropagation()}><label><input type="checkbox" aria-label={tr`选中 ${o().title}`} checked={props.picks!.includes(o().id)} onChange={() => props.onPick!(o().id)} /></label></td>
              </Show>
              <td class="what">
                <span class="what-line">
                  <span class="src" title={tr(o().source)} aria-label={tr(o().source)}><Icon name={sourceIcon[o().source]} size={15} /></span>
                  <button type="button">{o().title}</button>
                  <small>{o().app}</small>
                </span>
              </td>
              <td class="state"><em class={toneOf(o())}><i class={o().live ? 'spin' : 'dot'} />{o().label}</em></td>
              <td class="say-now" title={o().now}>{o().now}</td>
              <td class="num"><When order={o()} /></td>
              <td class="num">{o().round || '—'}</td>
              <td class="num">{o().cost === undefined ? '—' : money(o().cost!)}</td>
            </tr>
          )}
        </For>
      </tbody>
    </table>
  )
}
