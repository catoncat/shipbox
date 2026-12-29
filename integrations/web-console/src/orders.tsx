import { createMemo, createSignal, For, Loading, Show } from 'solid-js'
import * as api from './api'
import { AskCard } from './ask'
import { PickToggle } from './combine'
import { LeadsEntry, LeadsPage } from './leads'
import { Rows } from './rows'
import { BoardHeader } from './shell'
import { useConsole } from './state'
import type { Order, State } from './types'
import { Icon } from './ui'
import { states } from './words'
import { tr } from './lang'

const wordsOf = (o: Order) => [o.title, o.rawTitle, o.id, o.person, o.app, tr(o.source), o.label, o.now].join(' ').toLowerCase()

function Group(props: { of: State; orders: Order[]; count?: boolean }) {
  return (
    <Show when={props.orders.length}>
      <section><h2>{states[props.of].name}<Show when={props.count}><span>{props.orders.length}</span></Show></h2><Rows orders={props.orders} /></section>
    </Show>
  )
}

/** Shipbox 正在查自己的问题时才出现。 */
const Healing = () => {
  const c = useConsole()
  return <Show when={c.health().healing}><button type="button" class="more" onClick={() => c.attempt(() => api.watchHealing().then(() => undefined), { text: tr`已切换到自检窗口` })}>{tr`Shipbox 自检中`}</button></Show>
}

function Lists() {
  const c = useConsole()
  const [query, setQuery] = createSignal('')
  const word = () => query().trim().toLowerCase()
  /** 搜索不分工单和想法，做完的也算。 */
  const found = createMemo(() => (word() ? c.sorted([...c.orders(), ...c.ideas()].filter((o) => wordsOf(o).includes(word()))) : []))
  const by = (state: State) => c.sorted(c.orders().filter((o) => o.state === state))
  return (
    <>
      <div class="tools">
        <label class="search">
          <Icon name="search" size={16} />
          <input id="search" type="search" placeholder={tr`搜标题、客户或状态`} aria-label={tr`搜索工单`} value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
          <Show when={query()}><button type="button" class="search-clear" aria-label={tr`清空搜索`} onClick={() => setQuery('')}><Icon name="x" size={14} /></button></Show>
        </label>
        <PickToggle />
      </div>
      <Show when={!word()} fallback={<Show when={found().length} fallback={<div class="empty"><Icon name="search" size={30} /><b>{tr`没有找到`}</b></div>}><Rows orders={found()} named /></Show>}>
        <Show when={c.loaded()} fallback={<div class="empty slow">{tr`加载中`}</div>}>
          <Show when={c.picks()} fallback={<Show when={c.asks().length}><section class="asks"><For each={c.asks()} keyed={(o) => o.id}>{(o) => <AskCard order={o()} />}</For></section></Show>}>
            <Group of="you" orders={by('you')} count />
          </Show>
          <Group of="ai" orders={by('ai')} count />
          <Group of="customer" orders={by('customer')} count />
          <Loading><LeadsEntry /></Loading>
          <Group of="done" orders={by('done')} />
          <Show when={!c.orders().length}><div class="empty"><Icon name="inbox" size={30} /><b>{tr`还没有工单`}</b></div></Show>
        </Show>
      </Show>
    </>
  )
}

export function OrdersPage() {
  const c = useConsole()
  const title = () => (c.picks() ? tr`选几条合起来` : !c.loaded() ? tr`工单#页面` : c.asks().length ? tr`有 ${c.asks().length} 件事等你` : tr`没有要你定的事`)
  return (
    <>
      <section class="board" aria-label={tr`工单#页面`}>
        <BoardHeader name={tr`工单#页面`} create title={title()} meta={<Healing />} />
        <div class="scroll"><div class="page"><Loading fallback={<div class="empty slow">{tr`加载中`}</div>}><Lists /></Loading></div></div>
      </section>
      <LeadsPage />
    </>
  )
}
