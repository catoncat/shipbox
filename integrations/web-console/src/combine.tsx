import { createMemo, createSignal, For, Show } from 'solid-js'
import { planMerge } from './merge-logic'
import { useConsole } from './state'
import type { Order } from './types'
import { Icon, Menu } from './ui'
import { tr } from './lang'

/** 开始或者结束选几条。 */
export function PickToggle() {
  const c = useConsole()
  return <button type="button" class="plain pick-toggle" aria-pressed={c.picks() ? 'true' : 'false'} onClick={() => c.setPicks(c.picks() ? undefined : [])}>{c.picks() ? tr`取消` : tr`选几条`}</button>
}

/** 选中以后浮在底部。工单和想法可以一起选，换页不会丢。 */
export function PickBar() {
  const c = useConsole()
  const [text, setText] = createSignal('')
  const picked = createMemo(() => (c.picks() ?? []).map((id) => c.all().find((o) => o.id === id)).filter((o): o is Order => !!o))
  const now = createMemo(() => planMerge(picked(), false))
  const later = createMemo(() => planMerge(picked(), true))
  const fate = (o: Order) => (o.state === 'done' && !o.idea ? tr`只作参考，不受影响` : o.id === now().into?.id ? tr`留下这一条` : tr`合进来后关闭`)
  const go = async (idea: boolean) => { if (await c.combine(idea ? later() : now(), text().trim(), idea)) setText('') }
  return (
    <Show when={c.picks()}>
      <div class="pick-bar" role="group" aria-label={tr`已选的几条`}>
        <span>{tr`已选 ${picked().length} 条`}</span>
        <Menu label={tr`合起来`} class="primary" side="up" disabled={picked().length < 2} trigger={tr`合起来`}>
          <div class="combine">
            <p class="menu-title">{tr`把这 ${picked().length} 条合成一个工单`}</p>
            <ul class="group"><For each={picked()} keyed={(o) => o.id}>{(o) => <li><span><strong>{o().title}</strong><small>{fate(o())}</small></span></li>}</For></ul>
            <textarea rows={2} maxlength={4000} aria-label={tr`想怎么改`} placeholder={tr`想怎么改？可以不写`} value={text()} onInput={(e) => setText(e.currentTarget.value)} />
            <Show when={now().issue}>{(why) => <p class="danger" role="alert">{why()}</p>}</Show>
            <button type="button" class="primary" data-close disabled={!!now().issue} onClick={() => void go(false)}>{tr`现在做`}</button>
            <button type="button" class="plain" data-close disabled={!!later().issue} onClick={() => void go(true)}>{tr`先记成想法`}</button>
          </div>
        </Menu>
        <button type="button" class="round" aria-label={tr`取消`} onClick={() => c.setPicks(undefined)}><Icon name="x" size={16} /></button>
      </div>
    </Show>
  )
}
