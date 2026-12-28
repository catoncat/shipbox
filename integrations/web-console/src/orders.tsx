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
const sorts: { id: string; name: string; hint?: string; cmp: (a: Order, b: Order) => number }[] = [
  { id: '', name: tr`按状态`, hint: tr`进行中在前`, cmp: () => 0 },
  { id: 'at', name: tr`最近更新`, hint: tr`按更新时间`, cmp: (a, b) => b.updatedAt - a.updatedAt },
  { id: 'cost', name: tr`费用最高`, cmp: (a, b) => (b.cost ?? -1) - (a.cost ?? -1) },
  { id: 'round', name: tr`轮次最多`, cmp: (a, b) => b.round - a.round },
]

type Suggestion =
  | { kind: 'person'; name: string; count: number }
  | { kind: 'title'; title: string; source: Source; label: string }

function Desk() {
  const c = useConsole()
  const [view, setView] = createSignal('all')
  const [query, setQuery] = createSignal('')
  const [source, setSource] = createSignal<Source | ''>('')
  const [person, setPerson] = createSignal('')
  const [sort, setSort] = createSignal('')
  const [picks, setPicks] = createSignal<string[]>([])
  const [suggestOpen, setSuggestOpen] = createSignal(false)
  const [activeIdx, setActiveIdx] = createSignal(-1)

  const inView = (id: string) => c.inApp().filter((o) => views.find((v) => v.id === id)!.has.includes(o.state))

  const people = createMemo(() => {
    const counts = new Map<string, number>()
    for (const o of c.inApp()) {
      const who = o.person?.trim()
      if (who) counts.set(who, (counts.get(who) ?? 0) + 1)
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hans-CN'))
  })

  const suggestions = createMemo<Suggestion[]>(() => {
    const word = query().trim().toLowerCase()
    if (!suggestOpen() || !word) return []
    const matchedPeople: Suggestion[] = people()
      .filter((p) => p.name.toLowerCase().includes(word))
      .slice(0, 5)
      .map((p) => ({ kind: 'person', name: p.name, count: p.count }))
    const seenTitles = new Set<string>()
    const matchedTitles: Suggestion[] = []
    for (const o of c.inApp()) {
      if (person() && o.person !== person()) continue
      if (seenTitles.has(o.title)) continue
      if (o.title.toLowerCase() === word) continue
      if ([o.title, o.rawTitle ?? ''].join(' ').toLowerCase().includes(word)) {
        seenTitles.add(o.title)
        matchedTitles.push({ kind: 'title', title: o.title, source: o.source, label: o.label })
        if (matchedTitles.length >= 6) break
      }
    }
    return [...matchedPeople, ...matchedTitles]
  })

  const pickSuggestion = (item: Suggestion) => {
    if (item.kind === 'person') {
      setPerson(item.name)
      setQuery('')
    } else {
      setQuery(item.title)
    }
    setSuggestOpen(false)
    setActiveIdx(-1)
  }

  const onSearchKeyDown = (e: KeyboardEvent) => {
    const items = suggestions()
    if (e.key === 'Escape') {
      setSuggestOpen(false)
      setActiveIdx(-1)
      return
    }
    if (!items.length) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIdx((i) => (i + 1) % items.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIdx((i) => (i <= 0 ? items.length - 1 : i - 1))
    } else if (e.key === 'Enter' && activeIdx() >= 0 && items[activeIdx()]) {
      e.preventDefault()
      pickSuggestion(items[activeIdx()]!)
    }
  }

  const list = createMemo(() => {
    const word = query().trim().toLowerCase()
    const found = inView(word ? 'all' : view()).filter((o) =>
      (!source() || o.source === source())
      && (!person() || o.person === person())
      && (!word || [o.title, o.rawTitle, o.id, o.person, o.label, o.now].join(' ').toLowerCase().includes(word)))
    return sort() ? [...found].sort(sorts.find((s) => s.id === sort())!.cmp) : c.sorted(found)
  })
  const flip = (id: string) => setPicks((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]))
  const able = (name: WorkOrderAction) => picks().filter((id) => c.orders().find((o) => o.id === id)?.can.includes(name))
  const all = (name: WorkOrderAction) => { const ids = able(name); setPicks([]); void c.runAll(ids, name) }

  return (
    <>
      <div class="tools">
        <div class="search-box">
          <label class="search">
            <Icon name="search" size={16} />
            <input
              id="search"
              type="search"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={suggestions().length > 0 ? 'true' : 'false'}
              aria-controls="search-suggest"
              placeholder={tr`搜索标题或提交人`}
              aria-label={tr`搜索工单`}
              value={query()}
              onFocus={() => setSuggestOpen(true)}
              onBlur={() => { setSuggestOpen(false); setActiveIdx(-1) }}
              onInput={(e) => { setQuery(e.currentTarget.value); setSuggestOpen(true); setActiveIdx(-1) }}
              onKeyDown={onSearchKeyDown}
            />
            <Show when={query()}>
              <button
                type="button"
                class="search-clear"
                aria-label={tr`清空搜索`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => { setQuery(''); setSuggestOpen(false); setActiveIdx(-1) }}
              >
                <Icon name="x" size={14} />
              </button>
            </Show>
          </label>
          <Show when={suggestions().length}>
            <div id="search-suggest" class="suggest" role="listbox" aria-label={tr`搜索建议`}>
              <For each={suggestions()}>
                {(item, idx) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={activeIdx() === idx() ? 'true' : 'false'}
                    class={['suggest-item', { active: activeIdx() === idx() }]}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pickSuggestion(item)}
                  >
                    <Show
                      when={item.kind === 'person'}
                      fallback={
                        <>
                          <Icon name={sourceIcon[(item as Extract<Suggestion, { kind: 'title' }>).source]} size={14} />
                          <span class="suggest-text">{(item as Extract<Suggestion, { kind: 'title' }>).title}</span>
                          <small>{(item as Extract<Suggestion, { kind: 'title' }>).label}</small>
                        </>
                      }
                    >
                      <Icon name="user" size={14} />
                      <span class="suggest-text">{(item as Extract<Suggestion, { kind: 'person' }>).name}</span>
                      <small>{tr`${(item as Extract<Suggestion, { kind: 'person' }>).count} 个工单`}</small>
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
        <div class="buckets" role="group" aria-label={tr`状态`}>
          <For each={views.filter((v) => v.id !== 'later' || inView('later').length)}>{(v) => <button type="button" aria-pressed={!query() && view() === v.id ? 'true' : 'false'} onClick={() => { setQuery(''); setPicks([]); setView(v.id) }}>{v.name}<small>{inView(v.id).filter((o) => !o.split).length}</small></button>}</For>
        </div>
        <span class="grow" />
        <div class="filters">
          <Menu label={tr`来源`} class="filter" trigger={<><Show when={source() || undefined}>{(s) => <Icon name={sourceIcon[s()]} size={14} />}</Show><span class="filter-label">{tr(source() || tr`全部来源`)}</span><Icon name="updown" size={13} /></>}>
            <For each={['', ...sources] as (Source | '')[]}>{(s) => <button type="button" class="item" data-close onClick={() => setSource(s)}><Icon name={s ? sourceIcon[s] : 'inbox'} size={16} /><span>{tr(s || tr`全部来源`)}</span><Show when={source() === s}><Icon name="check" size={16} /></Show></button>}</For>
          </Menu>
          <Menu label={tr`提交人`} class="filter" trigger={<><Show when={person()}><Icon name="user" size={14} /></Show><span class="filter-label">{person() || tr`全部提交人`}</span><Icon name="updown" size={13} /></>}>
            <button type="button" class="item" data-close onClick={() => setPerson('')}>
              <Icon name="user" size={16} />
              <span>{tr`全部提交人`}</span>
              <Show when={!person()}><Icon name="check" size={16} /></Show>
            </button>
            <For each={people()}>
              {(p) => (
                <button type="button" class="item" data-close onClick={() => setPerson(p.name)}>
                  <Icon name="user" size={16} />
                  <span>{p.name}</span>
                  <small>{p.count}</small>
                  <Show when={person() === p.name}><Icon name="check" size={16} /></Show>
                </button>
              )}
            </For>
          </Menu>
          <Menu label={tr`排序`} class="filter" trigger={<><span class="filter-label">{sorts.find((s) => s.id === sort())!.name}</span><Icon name="updown" size={13} /></>}>
            <For each={sorts}>
              {(s) => (
                <button type="button" class="item" data-close onClick={() => setSort(s.id)}>
                  <span class="sort-item">
                    <span>{s.name}</span>
                    <Show when={s.hint}><small>{s.hint}</small></Show>
                  </span>
                  <Show when={sort() === s.id}><Icon name="check" size={16} /></Show>
                </button>
              )}
            </For>
          </Menu>
        </div>
      </div>
      <Show when={list().length} fallback={<div class="empty"><Icon name={query() || person() || source() ? 'search' : 'check'} size={30} /><b>{query() || person() || source() ? tr`无搜索结果` : tr`暂无工单`}</b></div>}>
        <Table orders={list()} picks={picks()} onPick={flip} sort={sort()} />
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
