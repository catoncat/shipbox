import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { orderContextMenu } from './context-actions'
import { bindContextMenu, onRowKeyDown, shouldIgnoreRowClick } from './context-menu'
import { briefSpan, money, span, toneOf, until, updatedSince, useConsole } from './state'
import { sourceIcon } from './words'
import type { Order } from './types'
import { Icon } from './ui'
import { tr } from './lang'

const INITIAL_ROWS = 24
const PAGE_SIZE = 50

/** 明确区分已处理/已等待时长与最近更新时间，不让用户猜测单一时间含义。 */
function When(props: { order: Order }) {
  const c = useConsole()
  const due = () => (props.order.state === 'heal' ? c.faults().find((f) => f.id === props.order.fault)?.due : undefined)
  const parts = (): [string, string?] => {
    const o = props.order
    if (o.live) {
      const now = c.now()
      return [tr`已处理 ${span((now - o.at) / 1000)}`, updatedSince(o.updatedAt, now)]
    }
    const retryAt = due()
    if (retryAt) {
      const now = c.now()
      const retry = tr`${until(retryAt, now)}重试`
      return o.workSec ? [tr`已处理 ${briefSpan(o.workSec)}`, retry] : [retry, updatedSince(o.updatedAt, now)]
    }
    const now = c.minute()
    const upd = updatedSince(o.updatedAt, now)
    if (o.state === 'done') {
      const sec = o.workSec ?? o.leadSec
      return sec && sec > 0 ? [tr`用时 ${briefSpan(sec)}`, upd] : [upd]
    }
    if (o.workSec && o.workSec > 0) return [tr`已处理 ${briefSpan(o.workSec)}`, upd]
    return [tr`已等待 ${briefSpan(Math.max(0, (now - o.reportedAt) / 1000))}`, upd]
  }
  return (
    <span class="when" title={parts().filter(Boolean).join(' · ')}>
      <span class="when-main">{parts()[0]}</span>
      <Show when={parts()[1]}>{(sub) => <><span class="when-sep" aria-hidden="true">·</span><span class="when-sub">{sub()}</span></>}</Show>
    </span>
  )
}

/** 一个点是一个工单。只排一行，放不下的不画，总数看旁边的数字。 */
export const Beads = (props: { orders: Order[] }) => (
  <i class="beads" aria-hidden="true"><For each={props.orders} keyed={(o) => o.id}>{(o) => <i class={[toneOf(o()), { busy: !!o().live }]} />}</For></i>
)

/** 工单表。概览和工单页共用，桌面紧凑表格，手机独立卡片。 */
export function Table(props: { orders: Order[]; picks?: string[]; onPick?: (id: string) => void; selecting?: boolean; selectMode?: boolean; sort?: string }) {
  const c = useConsole()
  const [limit, setLimit] = createSignal(INITIAL_ROWS)
  // 筛选或排序切换时重置首屏窗口，避免一次性挂载数百行卡顿。
  const listKey = createMemo(() => `${props.sort ?? ''}:${props.orders.length}:${props.orders[0]?.id ?? ''}`)
  createEffect(listKey, () => { setLimit(INITIAL_ROWS) })
  const visible = createMemo(() => (props.orders.length > limit() ? props.orders.slice(0, limit()) : props.orders))
  const hasMore = () => props.orders.length > limit()

  let sentinel: HTMLDivElement | undefined
  onSettled(() => {
    if (!sentinel) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && props.orders.length > limit()) {
        setLimit((n) => Math.min(props.orders.length, n + PAGE_SIZE))
      }
    }, { rootMargin: '420px 0px' })
    observer.observe(sentinel)
    return () => observer.disconnect()
  })

  const orderIds = createMemo(() => new Set(props.orders.map((o) => o.id)))
  const nested = (o: Order) => !!o.parent && orderIds().has(o.parent)
  return (
    <>
      <table class={['orders', { picking: Boolean(props.selecting || props.picks?.length), 'sort-cost': props.sort === 'cost', 'sort-round': props.sort === 'round' }]}>
        <thead><tr><Show when={props.onPick}><th class="tick"><span class="hide">{tr`选择`}</span></th></Show><th>{tr`工单`}</th><th>{tr`状态`}</th><th class="say-now">{tr`说明`}</th><th class="num col-when">{tr`时间`}</th><th class="num col-round">{tr`轮次`}</th><th class="num col-cost">{tr`费用`}</th></tr></thead>
        <tbody>
          <For each={visible()} keyed={(o) => o.id}>
            {(o) => (
              <tr
                class={{ child: nested(o()), picked: Boolean(props.picks?.includes(o().id)) }}
                tabindex={0}
                aria-selected={c.currentId() === o().id ? 'true' : undefined}
                ref={(el) => bindContextMenu(el, () => orderContextMenu(c, o(), { picks: props.picks, onPick: props.onPick }))}
                onClick={() => {
                  if (shouldIgnoreRowClick()) return
                  if (props.selectMode && props.onPick) { props.onPick(o().id); return }
                  c.open(o().id)
                }}
                onKeyDown={(e) => onRowKeyDown(e, () => {
                  if (props.selectMode && props.onPick) props.onPick(o().id)
                  else c.open(o().id)
                })}
              >
                <Show when={props.onPick}>
                  <td class="tick" onClick={(e) => e.stopPropagation()}><label><input type="checkbox" aria-label={tr`选中 ${o().title}`} checked={props.picks!.includes(o().id)} onChange={() => props.onPick!(o().id)} /></label></td>
                </Show>
                <td class="what">
                  <span class="what-line">
                    <span class="src" title={tr(o().source)} aria-label={tr(o().source)}><Icon name={sourceIcon[o().source]} size={15} /></span>
                    <span class="order-title">{o().title}</span>
                    <small>{o().app}</small>
                  </span>
                  <Show when={!c.app() || o().person}>
                    <span class="who-line">
                      <Show when={!c.app()}><span class="who-app">{o().app}</span></Show>
                      <Show when={!c.app() && o().person}><span class="who-sep" aria-hidden="true">·</span></Show>
                      <Show when={o().person}>{(who) => <span class="who-name"><Icon name="user" size={11} /><span>{who()}</span></span>}</Show>
                    </span>
                  </Show>
                </td>
                <td class="state"><em class={toneOf(o())}><i class={o().live ? 'spin' : 'dot'} />{o().label}</em></td>
                <td class="say-now" title={o().now}>{o().now}</td>
                <td class="num col-when"><When order={o()} /></td>
                <td class="num col-round"><span class="metric-val">{o().round ? tr`${o().round} 轮` : '—'}</span><span class="metric-raw">{o().round || '—'}</span></td>
                <td class="num col-cost"><span class="metric-val">{o().cost === undefined ? tr`未记录` : money(o().cost!)}</span><span class="metric-raw">{o().cost === undefined ? '—' : money(o().cost!)}</span></td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
      <div class="table-sentinel" ref={(el) => { sentinel = el }} hidden={!hasMore()} aria-hidden="true" />
    </>
  )
}
