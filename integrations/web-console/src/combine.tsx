import { createMemo, createSignal, For, Show } from 'solid-js'
import { planMerge } from './merge-logic'
import { useConsole } from './state'
import type { Order } from './types'
import { Icon, Menu } from './ui'
import { tr } from './lang'

/** 开始或者结束选几条。 */
export function PickToggle() {
  const c = useConsole()
  return <button type="button" class="plain pick-toggle" disabled={!!c.pickAction()} aria-pressed={c.picks() ? 'true' : 'false'} onClick={() => c.setPicks(c.picks() ? undefined : [])}>{c.picks() ? tr`取消` : tr`多选`}</button>
}

/** 选中以后浮在底部。工单和想法可以一起选，换页不会丢。 */
export function PickBar() {
  const c = useConsole()
  const [text, setText] = createSignal('')
  const picked = c.selection
  const shipping = () => c.pickAction() === 'ship'
  const batch = () => shipping() || c.canShipBatch()
  const mergeLabel = () => batch() ? tr`合并工单` : tr`合并`
  const now = createMemo(() => planMerge(picked(), false))
  const later = createMemo(() => planMerge(picked(), true))
  const fate = (o: Order) => (o.state === 'done' && !o.idea ? tr`仅供参考，不受影响` : o.id === now().into?.id ? tr`保留` : tr`并入后关闭`)
  const go = async (idea: boolean) => { if (await c.combine(idea ? later() : now(), text().trim(), idea)) setText('') }
  return (
    <Show when={c.picks()}>
      <div class="pick-bar" role="group" aria-label={tr`已选内容`}>
        <span>{tr`已选 ${picked().length} 项`}</span>
        <Menu label={mergeLabel()} class={batch() ? 'plain' : 'primary'} side="up" disabled={picked().length < 2 || picked().length !== c.picks()?.length || c.pickBusy()} trigger={mergeLabel()}>
          <div class="combine">
            <p class="menu-title">{tr`将 ${picked().length} 项合并为一个工单`}</p>
            <ul class="group"><For each={picked()} keyed={(o) => o.id}>{(o) => <li><span><strong>{o().title}</strong><small>{fate(o())}</small></span></li>}</For></ul>
            <textarea rows={2} maxlength={4000} aria-label={tr`补充说明`} placeholder={tr`补充说明（选填）`} value={text()} onInput={(e) => setText(e.currentTarget.value)} />
            <Show when={now().issue}>{(why) => <p class="danger" role="alert">{why()}</p>}</Show>
            <button type="button" class="primary" data-close disabled={!!now().issue} onClick={() => void go(false)}>{tr`立即处理`}</button>
            <button type="button" class="plain" data-close disabled={!!later().issue} onClick={() => void go(true)}>{tr`保存为想法`}</button>
          </div>
        </Menu>
        <Show when={batch()}>
          <button type="button" class="primary ship-batch" disabled={c.pickBusy()} onClick={() => void c.shipBatch()}>{shipping() ? tr`正在上线` : tr`一起上线`}</button>
        </Show>
        <Show when={c.batchError()}>{(error) => <div class="error" role="alert">{error()}</div>}</Show>
        <button type="button" class="round" disabled={!!c.pickAction()} aria-label={tr`取消`} onClick={() => c.setPicks(undefined)}><Icon name="x" size={16} /></button>
      </div>
    </Show>
  )
}
