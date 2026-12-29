import { createMemo, createSignal, For, Loading, Show } from 'solid-js'
import type { WorkOrderAction } from '@shipbox/daemon/client'
import { useConsole } from './state'
import { sourceIcon, verbs, views } from './words'
import { BoardHeader } from './shell'
import { MergeSheet } from './merge-sheet'
import { Table } from './table'
import type { Order, Source } from './types'
import { Icon, Menu } from './ui'
import { isPhoneLayout } from './viewport'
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
  const view = c.orderView
  const setView = c.setOrderView
  const [query, setQuery] = createSignal('')
  const [source, setSource] = createSignal<Source | ''>('')
  const [person, setPerson] = createSignal('')
  const [sort, setSort] = createSignal('')
  const [picks, setPicks] = createSignal<string[]>([])
  const [selectMode, setSelectMode] = createSignal(false)
  const [mergeOpen, setMergeOpen] = createSignal(false)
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
  const flip = (id: string) => {
    setPicks((p) => {
      const next = p.includes(id) ? p.filter((x) => x !== id) : [...p, id]
      if (next.length > 0 && isPhoneLayout() && !selectMode()) setSelectMode(true)
      return next
    })
  }
  const clearPicks = () => { setPicks([]); setSelectMode(false); setMergeOpen(false) }
  const toggleSelectMode = () => {
    if (selectMode() || picks().length) clearPicks()
    else setSelectMode(true)
  }
  const pickedOrders = createMemo(() => picks().map((id) => c.orders().find((o) => o.id === id)).filter((o): o is Order => Boolean(o)))
  const able = (name: WorkOrderAction) => picks().filter((id) => c.orders().find((o) => o.id === id)?.can.includes(name))
  const all = (name: WorkOrderAction) => { const ids = able(name); clearPicks(); void c.runAll(ids, name) }

  const activeFilterCount = () => (source() ? 1 : 0) + (person() ? 1 : 0) + (sort() ? 1 : 0)
  const resetFilters = () => { setSource(''); setPerson(''); setSort('') }
  const coreViews = new Set(['all', 'going', 'done'])

  return (
    <section class="board orders-board" aria-label={tr`工单#页面`}>
      <BoardHeader name={tr`工单#页面`} create title={tr`工单#页面`} />
      <div class="orders-head">
        <div class="tools">
          <div class="search-row">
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
            <button
              type="button"
              class={['select-trigger phone-only', { active: selectMode() || picks().length > 0 }]}
              aria-pressed={selectMode() || picks().length > 0 ? 'true' : 'false'}
              onClick={toggleSelectMode}
            >
              {selectMode() || picks().length > 0 ? tr`完成选择` : tr`多选`}
            </button>
            <span class="phone-only">
              <Menu
                label={tr`筛选`}
                class={['filter-trigger', { active: activeFilterCount() > 0 }]}
                trigger={<><Icon name="filter" size={18} /><Show when={activeFilterCount() > 0}><small class="filter-badge">{activeFilterCount()}</small></Show></>}
              >
                <div class="filter-sheet">
                  <div class="filter-sheet-head">
                    <p class="set-head">{tr`筛选`}</p>
                    <Show when={activeFilterCount() > 0}>
                      <button type="button" class="more" onClick={resetFilters}>{tr`重置`}</button>
                    </Show>
                  </div>
                  <div class="filter-group">
                    <p class="filter-group-title">{tr`排序`}</p>
                    <div class="set-card">
                      <For each={sorts}>
                        {(s) => (
                          <button type="button" class="set-row set-btn" aria-pressed={sort() === s.id ? 'true' : 'false'} onClick={() => setSort(s.id)}>
                            <span class="sort-item">
                              <span>{s.name}</span>
                              <Show when={s.hint}><small>{s.hint}</small></Show>
                            </span>
                            <Show when={sort() === s.id}><Icon name="check" size={16} /></Show>
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                  <div class="filter-group">
                    <p class="filter-group-title">{tr`来源`}</p>
                    <div class="chip-grid" role="group" aria-label={tr`来源`}>
                      <For each={['', ...sources] as (Source | '')[]}>
                        {(s) => (
                          <button type="button" class="chip" aria-pressed={source() === s ? 'true' : 'false'} onClick={() => setSource(s)}>
                            <Show when={s}><Icon name={sourceIcon[s as Source]} size={14} /></Show>
                            <span>{tr(s || tr`全部来源`)}</span>
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                  <Show when={people().length}>
                    <div class="filter-group">
                      <p class="filter-group-title">{tr`提交人`}</p>
                      <div class="set-card filter-people">
                        <button type="button" class="set-row set-btn" aria-pressed={!person() ? 'true' : 'false'} onClick={() => setPerson('')}>
                          <span>{tr`全部提交人`}</span>
                          <Show when={!person()}><Icon name="check" size={16} /></Show>
                        </button>
                        <For each={people()}>
                          {(p) => (
                            <button type="button" class="set-row set-btn" aria-pressed={person() === p.name ? 'true' : 'false'} onClick={() => setPerson(p.name)}>
                              <span class="person-opt"><span>{p.name}</span><small>{p.count}</small></span>
                              <Show when={person() === p.name}><Icon name="check" size={16} /></Show>
                            </button>
                          )}
                        </For>
                      </div>
                    </div>
                  </Show>
                  <button type="button" class="primary" data-close>{tr`完成`}</button>
                </div>
              </Menu>
            </span>
          </div>
          <div class="buckets" role="group" aria-label={tr`状态`}>
            <For each={views.filter((v) => v.id !== 'later' || inView('later').length)}>
              {(v) => {
                const count = () => inView(v.id).filter((o) => !o.split).length
                return (
                  <button
                    type="button"
                    class={{ 'hide-empty-phone': !coreViews.has(v.id) && view() !== v.id && count() === 0 }}
                    aria-pressed={!query() && view() === v.id ? 'true' : 'false'}
                    onClick={() => { setQuery(''); clearPicks(); setView(v.id) }}
                  >
                    {v.name}<small>{count()}</small>
                  </button>
                )
              }}
            </For>
          </div>
          <span class="grow" />
          <div class="filters wide-only">
            <button
              type="button"
              class={['filter select-btn', { active: selectMode() || picks().length > 0 }]}
              aria-pressed={selectMode() || picks().length > 0 ? 'true' : 'false'}
              onClick={toggleSelectMode}
            >
              <Icon name="check" size={14} />
              <span>{selectMode() || picks().length > 0 ? tr`完成选择` : tr`多选`}</span>
            </button>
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
        <Show when={activeFilterCount() > 0}>
          <div class="active-chips phone-only">
            <Show when={source()}>
              <button type="button" class="active-chip" aria-label={tr`移除筛选 ${tr(source())}`} onClick={() => setSource('')}>
                <Icon name={sourceIcon[source() as Source]} size={13} /><span>{tr(source())}</span><Icon name="x" size={12} />
              </button>
            </Show>
            <Show when={person()}>
              <button type="button" class="active-chip" aria-label={tr`移除筛选 ${person()}`} onClick={() => setPerson('')}>
                <Icon name="user" size={13} /><span>{person()}</span><Icon name="x" size={12} />
              </button>
            </Show>
            <Show when={sort()}>
              <button type="button" class="active-chip" aria-label={tr`移除筛选 ${sorts.find((s) => s.id === sort())!.name}`} onClick={() => setSort('')}>
                <span>{sorts.find((s) => s.id === sort())!.name}</span><Icon name="x" size={12} />
              </button>
            </Show>
          </div>
        </Show>
      </div>
      <div class="scroll">
        <Loading fallback={<div class="empty slow">{tr`加载中`}</div>}>
          <Show when={list().length} fallback={<div class="empty"><Icon name={query() || person() || source() ? 'search' : 'check'} size={30} /><b>{query() || person() || source() ? tr`无搜索结果` : tr`暂无工单`}</b></div>}>
            <Table orders={list()} picks={picks()} onPick={flip} selecting={selectMode()} selectMode={selectMode()} sort={sort()} />
          </Show>
        </Loading>
      </div>
      <Show when={picks().length}>
        <div class="bulk" role="group" aria-label={tr`批量操作`}>
          <b>{tr`已选 ${picks().length} 个`}</b>
          <button
            type="button"
            class={picks().length >= 2 ? 'primary' : 'plain'}
            disabled={picks().length < 2}
            onClick={() => setMergeOpen(true)}
          >
            <Icon name="merge" size={14} />
            <span>{tr`合并处理`}</span>
          </button>
          <For each={['run', 'to_requirement', 'drop'] as WorkOrderAction[]}>{(name) => <button type="button" class="plain" disabled={!able(name).length} onClick={() => all(name)}>{verbs[name].name}<Show when={able(name).length && able(name).length < picks().length}> {able(name).length}</Show></button>}</For>
          <button type="button" class="round" aria-label={tr`取消选择`} onClick={clearPicks}><Icon name="x" size={16} /></button>
        </div>
      </Show>
      <MergeSheet
        open={mergeOpen()}
        orders={pickedOrders()}
        onRemove={(id) => setPicks((p) => p.filter((x) => x !== id))}
        onRemoveMany={(ids) => setPicks((p) => p.filter((x) => !ids.includes(x)))}
        onClose={() => setMergeOpen(false)}
        onDone={clearPicks}
      />
    </section>
  )
}
export const OrdersPage = () => <Desk />
