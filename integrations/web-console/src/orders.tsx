import { createMemo, createSignal, For, Show } from 'solid-js'
import type { WorkOrderAction } from '@shipbox/daemon/client'
import { useConsole } from './state'
import { sourceIcon, verbs, views } from './words'
import { Board } from './shell'
import { Table } from './table'
import type { Order, Source } from './types'
import { Icon, Menu } from './ui'
import { tr } from './lang'

const sources: Source[] = ['反馈', '报错', '线索', '拆分', '需求']
const sorts: [string, string, (a: Order, b: Order) => number][] = [
  ['', tr`按进度`, () => 0], ['at', tr`最近更新`, (a, b) => b.at - a.at], ['cost', tr`费用最高`, (a, b) => (b.cost ?? -1) - (a.cost ?? -1)], ['round', tr`轮次最多`, (a, b) => b.round - a.round]
]

function Desk() {
  const c = useConsole()
  const [view, setView] = createSignal('all')
  const [query, setQuery] = createSignal('')
  const [source, setSource] = createSignal<Source | ''>('')
  const [sort, setSort] = createSignal('')
  const [picks, setPicks] = createSignal<string[]>([])
  const inView = (id: string) => c.inApp().filter((o) => views.find((v) => v.id === id)!.has.includes(o.state))
  const list = createMemo(() => {
    const word = query().trim().toLowerCase()
    const found = inView(word ? 'all' : view()).filter((o) => (!source() || o.source === source()) && (!word || [o.title, o.rawTitle, o.id, o.person, o.label, o.now].join(' ').toLowerCase().includes(word)))
    return sort() ? [...found].sort(sorts.find((s) => s[0] === sort())![2]) : c.sorted(found)
  })
  const flip = (id: string) => setPicks((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]))
  const able = (name: WorkOrderAction) => picks().filter((id) => c.orders().find((o) => o.id === id)?.can.includes(name))
  const all = (name: WorkOrderAction) => { const ids = able(name); setPicks([]); void c.runAll(ids, name) }
  return (
    <>
      <div class="tools">
        <label class="search"><Icon name="search" size={16} /><input id="search" type="search" placeholder={tr`搜索标题、提交人、编号`} aria-label={tr`搜索工单`} value={query()} onInput={(e) => setQuery(e.currentTarget.value)} /></label>
        <div class="buckets" role="group" aria-label={tr`状态`}>
          <For each={views.filter((v) => v.id !== 'later' || inView('later').length)}>{(v) => <button type="button" aria-pressed={!query() && view() === v.id ? 'true' : 'false'} onClick={() => { setQuery(''); setPicks([]); setView(v.id) }}>{v.name}<small>{inView(v.id).filter((o) => !o.split).length}</small></button>}</For>
        </div>
        <span class="grow" />
        <Menu label={tr`来源`} class="filter" trigger={<><Show when={source() || undefined}>{(s) => <Icon name={sourceIcon[s()]} size={14} />}</Show>{tr(source() || tr`全部来源`)}<Icon name="updown" size={13} /></>}>
          <For each={['', ...sources] as (Source | '')[]}>{(s) => <button type="button" class="item" data-close onClick={() => setSource(s)}><Icon name={s ? sourceIcon[s] : 'inbox'} size={16} /><span>{tr(s || tr`全部来源`)}</span><Show when={source() === s}><Icon name="check" size={16} /></Show></button>}</For>
        </Menu>
        <Menu label={tr`排序`} class="filter" trigger={<>{sorts.find((s) => s[0] === sort())![1]}<Icon name="updown" size={13} /></>}>
          <For each={sorts}>{(s) => <button type="button" class="item" data-close onClick={() => setSort(s[0])}><span>{s[1]}</span><Show when={sort() === s[0]}><Icon name="check" size={16} /></Show></button>}</For>
        </Menu>
      </div>
      <Show when={list().length} fallback={<div class="empty"><Icon name={query() ? 'search' : 'check'} size={30} /><b>{query() ? tr`无搜索结果` : tr`暂无工单`}</b></div>}>
        <Table orders={list()} picks={picks()} onPick={flip} />
      </Show>
      <Show when={picks().length}>
        <div class="bulk" role="group" aria-label={tr`批量操作`}>
          <b>{tr`已选 ${picks().length} 个`}</b>
          <For each={['run', 'to_requirement', 'drop'] as WorkOrderAction[]}>{(name) => <button type="button" class="plain" disabled={!able(name).length} onClick={() => all(name)}>{verbs[name].name}<Show when={able(name).length && able(name).length < picks().length}> {able(name).length}</Show></button>}</For>
          <button type="button" class="round" aria-label={tr`取消选择`} onClick={() => setPicks([])}><Icon name="x" size={16} /></button>
        </div>
      </Show>
    </>
  )
}
export const OrdersPage = () => <Board name={tr`工单#页面`} create title={tr`工单#页面`}><Desk /></Board>
