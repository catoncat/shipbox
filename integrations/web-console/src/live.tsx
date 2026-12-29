import { createMemo, For, Loading, Show } from 'solid-js'
import { faultContextMenu, leadContextMenu, orderContextMenu } from './context-actions'
import { bindContextMenu, onRowKeyDown, shouldIgnoreRowClick } from './context-menu'
import { briefSpan, going, shipped, since, span, until, useConsole } from './state'
import { accept, gates, sourceIcon, stages } from './words'
import * as api from './api'
import { Board } from './shell'
import { Table } from './table'
import type { Fault, Gate, Lead, Order } from './types'
import { Icon } from './ui'
import { tr } from './lang'

/** 每个阶段在流程页对应的环节。 */
const nodes: Partial<Record<Gate, string>> = { judge: stages[2], check: stages[1], fix: stages[3], merge: stages[5] }
const LIVE_LIMIT = 6

/** 能直接恢复时，恢复是主要操作；不能时先去改设置。 */
export const stuck = (f: Fault) => f.apart.length === f.orders.length
export function Resume(props: { fault: Fault; class: string }) {
  const c = useConsole()
  const f = () => props.fault
  const busy = () => f().state === 'trying' || f().state === 'resuming'
  const name = () => (f().state === 'trying' ? tr`重试中` : f().state === 'resuming' ? tr`等待执行` : f().state === 'waiting' ? tr`立即重试` : f().orders.length - f().apart.length > 1 ? tr`全部恢复` : tr`恢复`)
  return <Show when={!stuck(f())}><button type="button" class={busy() ? 'plain' : props.class} disabled={busy()} onClick={() => c.recover(f())}>{name()}</button></Show>
}

const Count = (props: { n: number }) => <span class="count">{tr`${props.n} 个工单`}</span>

/** 异常条目：影响单个工单直进详情，影响多个直进工单页异常视图。 */
function Trouble(props: { fault: Fault }) {
  const c = useConsole()
  const f = () => props.fault
  const apart = () => { const { apart: [first, ...rest], orders, text } = f(); return !first || first.why === text ? '' : orders.length > 1 ? tr`${rest.length + 1} 个需单独处理：${first.why}` : first.why }
  const openAffected = () => {
    const ids = f().orders
    if (ids.length === 1 && ids[0]) c.open(ids[0])
    else c.openOrders('broken')
  }
  return (
    <li
      class={f().state === 'stopped' ? 'fail' : 'wait'}
      ref={(el) => bindContextMenu(el, () => faultContextMenu(c, f(), openAffected, false))}
    >
      <div
        role="button"
        tabindex={0}
        class="about"
        onClick={() => { if (!shouldIgnoreRowClick()) openAffected() }}
        onKeyDown={(e) => onRowKeyDown(e, openAffected)}
      >
        <Show when={f().state === 'stopped'} fallback={<i class={f().state === 'waiting' ? 'rest' : 'spin'} />}><Icon name="alert" size={18} /></Show>
        <span>
          <strong><span data-selectable-text>{f().title}</span><Count n={f().orders.length} /></strong>
          <small>{f().state === 'waiting' && f().due ? tr`${until(f().due!, c.now())}自动重试` : f().text}</small>
          <Show when={apart()}><small>{apart()}</small></Show>
        </span>
      </div>
      <span class="acts">
        <Show when={f().fix}>{(fix) => <button type="button" class={stuck(f()) ? 'primary' : 'plain'} onClick={() => c.inspect(fix().node, f().apps)}>{fix().name}</button>}</Show>
        <Resume fault={f()} class={stuck(f()) || f().state !== 'stopped' ? 'plain' : 'primary'} />
      </span>
    </li>
  )
}

/** 未开单入口卡：点击推入独立二级页直接处理。 */
function UnopenedCard() {
  const c = useConsole()
  const count = (kind: Lead['kind']) => {
    const n = c.leads().filter((l) => l.kind === kind).length
    return n ? kind === '报错' ? tr`${n} 条报错` : tr`${n} 条线索` : ''
  }
  return (
    <Show when={c.leads().length}>
      <section class="cmd-leads">
        <h2>{tr`未开单`}</h2>
        <button type="button" class="cmd-nav-card" onClick={() => c.setLiveSheet('leads')}>
          <span class="cmd-nav-icon warn"><Icon name="bug" size={17} /></span>
          <span class="cmd-nav-text">
            <strong>{[count('报错'), count('线索')].filter(Boolean).join(tr`，`)}</strong>
          </span>
          <span class="cmd-nav-end">
            <Icon name="right" size={15} />
          </span>
        </button>
      </section>
    </Show>
  )
}

/** 单条实时运行/排队紧凑卡片。 */
function LiveCard(props: { order: Order }) {
  const c = useConsole()
  const o = () => props.order
  const duration = () => {
    const now = c.now()
    return o().live ? span((now - o().at) / 1000) : briefSpan((now - o().reportedAt) / 1000)
  }
  return (
    <div
      role="button"
      tabindex={0}
      class={['live-card', { running: o().live }]}
      ref={(el) => bindContextMenu(el, () => orderContextMenu(c, o()))}
      onClick={() => { if (!shouldIgnoreRowClick()) c.open(o().id) }}
      onKeyDown={(e) => onRowKeyDown(e, () => c.open(o().id))}
    >
      <span class="live-card-top">
        <i class={o().live ? 'spin' : 'dot quiet'} aria-hidden="true" />
        <strong class="live-card-title" title={o().title} data-selectable-text>{o().title}</strong>
        <Icon name="right" size={15} />
      </span>
      <span class="live-card-meta">
        <em class={['live-stage', { run: o().live }]}>{stages[o().stage]}</em>
        <span class="live-src"><Icon name={sourceIcon[o().source]} size={13} /></span>
        <Show when={!c.app()}><span class="live-app">{o().app}</span></Show>
        <span class="live-time">{duration()}</span>
      </span>
    </div>
  )
}

/** 桌面右栏：7 阶段只读分布，明确区分信息展示与可点击跳转。 */
function StageDistribution() {
  const c = useConsole()
  const rows = createMemo(() => {
    const items = stages.map((name, i) => {
      const orders = c.inApp().filter((o) => going(o) && !o.split && o.stage === i)
      const faults = c.faults().filter((f) => f.stage === i)
      const tone = faults.some((f) => f.state === 'stopped') ? 'fail' : faults.length ? 'wait' : orders.some((o) => o.live) ? 'run' : ''
      return { name, count: orders.length, tone }
    })
    const max = Math.max(1, ...items.map((x) => x.count))
    return items.map((x) => ({ ...x, pct: x.count ? Math.max(10, Math.round((x.count / max) * 100)) : 0 }))
  })
  return (
    <section class="cmd-stages">
      <h2>
        {tr`阶段分布`}
        <button type="button" class="more" onClick={() => c.visit('flow')}>{tr`流程`}</button>
      </h2>
      <ol class="stage-list">
        <For each={rows()}>
          {(row) => (
            <li class={[row.tone, { zero: !row.count }]}>
              <span class="stage-name">{row.name}</span>
              <span class="stage-bar" aria-hidden="true"><i style={{ width: `${row.pct}%` }} /></span>
              <b class="stage-num">{c.loaded() ? row.count : '—'}</b>
            </li>
          )}
        </For>
      </ol>
    </section>
  )
}

/** 近一日上线战果卡：点击查看 24h 已上线清单，底部一键直达全部已完成工单。 */
function ShippedCard(props: { orders: Order[]; doneCount: number }) {
  const c = useConsole()
  const preview = () => props.orders.slice(0, 2)
  const open = () => {
    if (props.orders.length) c.setLiveSheet('shipped')
    else c.openOrders('done')
  }
  return (
    <section class="cmd-shipped">
      <h2>{tr`近一日上线`}</h2>
      <div class="shipped-group">
        <button type="button" class="shipped-card" onClick={open}>
          <span class="shipped-top">
            <span class={['cmd-nav-icon', props.orders.length ? 'ok' : 'muted']}><Icon name="check" size={16} /></span>
            <span class="shipped-label">{tr`近一日上线`}</span>
            <b class={props.orders.length ? 'done' : 'quiet'}>{c.loaded() ? props.orders.length : '—'}</b>
            <Icon name="right" size={15} />
          </span>
          <Show when={preview().length}>
            <ul class="shipped-preview">
              <For each={preview()}>
                {(o) => (
                  <li>
                    <span>{o.title}</span>
                    <small>{since(o.at, c.now())}</small>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </button>
        <Show when={props.doneCount > 0}>
          <button type="button" class="cmd-more" onClick={() => c.openOrders('done')}>
            <span>{tr`全部已完成`}</span>
            <span class="cmd-nav-end"><b>{tr`${props.doneCount} 个工单`}</b><Icon name="right" size={15} /></span>
          </button>
        </Show>
      </div>
    </section>
  )
}

/** 独立二级页：未开单（直接核实/关闭）与近一日上线清单。 */
function LiveSheets(props: { shipped: Order[] }) {
  const c = useConsole()
  const sheet = () => c.liveSheet()
  const close = () => c.setLiveSheet('')
  return (
    <aside class="subpage" data-open={sheet() ? '' : undefined} aria-hidden={sheet() ? undefined : 'true'}>
      <Show when={sheet() === 'leads'}>
        <header>
          <button type="button" class="round phone-only" aria-label={tr`返回`} onClick={close}><Icon name="back" size={22} /></button>
          <h1>{tr`未开单`}</h1>
          <Show when={c.leads().length}><span class="subpage-count">{tr`${c.leads().length} 条`}</span></Show>
          <span class="grow" />
          <button type="button" class="plain" onClick={() => c.inspect('check')}>{tr`${stages[1]}设置`}</button>
          <button type="button" class="round wide-only" aria-label={tr`关闭`} onClick={close}><Icon name="x" size={18} /></button>
        </header>
        <div class="scroll">
          <Show when={c.leads().length} fallback={<div class="empty"><Icon name="check" size={30} /><b>{tr`暂无未开单`}</b></div>}>
            <div class="group">
              <For each={c.leads()} keyed={(l) => l.kind + l.id}>
                {(l) => (
                  <div class="line-row lead" ref={(el) => bindContextMenu(el, () => leadContextMenu(c, l()))}>
                    <span class="lead-main">
                      <span class="src" title={tr(l().kind)}><Icon name={sourceIcon[l().kind]} size={15} /></span>
                      <span>
                        <strong data-selectable-text>{l().title}</strong>
                        <Show when={l().rawTitle}>{(raw) => <code class="lead-raw" data-selectable-text>{raw()}</code>}</Show>
                        <small>{[tr(l().kind), l().app, l().count > 1 && tr`出现 ${l().count} 次`, since(l().at, c.now())].filter(Boolean).join(' · ')}</small>
                      </span>
                    </span>
                    <Show when={l().kind === '线索'}><button type="button" class="plain" onClick={() => c.review(l(), 'confirm')}>{tr`创建工单`}</button></Show>
                    <button type="button" class="plain" onClick={() => c.review(l(), 'dismiss')}>{l().kind === '线索' ? tr`关闭` : tr`标为已处理`}</button>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>
      <Show when={sheet() === 'shipped'}>
        <header>
          <button type="button" class="round phone-only" aria-label={tr`返回`} onClick={close}><Icon name="back" size={22} /></button>
          <h1>{tr`近一日上线`}</h1>
          <Show when={props.shipped.length}><span class="subpage-count">{tr`${props.shipped.length} 个工单`}</span></Show>
          <span class="grow" />
          <button type="button" class="plain" onClick={() => c.openOrders('done')}>{tr`全部已完成`}</button>
          <button type="button" class="round wide-only" aria-label={tr`关闭`} onClick={close}><Icon name="x" size={18} /></button>
        </header>
        <div class="scroll">
          <Show when={props.shipped.length} fallback={<div class="empty"><Icon name="check" size={30} /><b>{tr`暂无工单`}</b></div>}>
            <Table orders={props.shipped} />
          </Show>
        </div>
      </Show>
    </aside>
  )
}

function Now(props: { shipped: Order[] }) {
  const c = useConsole()
  const asks = createMemo(() => c.sorted(c.inApp().filter((o) => o.gate === 'owner')))
  const held = createMemo(() => (Object.keys(gates) as Gate[]).filter((id) => id !== 'owner').map((id) => ({ id, apps: c.inApp().filter((o) => o.gate === id).map((o) => o.app) })).filter((g) => g.apps.length))
  const goingList = createMemo(() => c.sorted(c.inApp().filter((o) => going(o) && !o.split)))
  const doneCount = createMemo(() => c.inApp().filter((o) => o.state === 'done' && !o.split).length)
  const activeOrders = createMemo(() => goingList().filter((o) => o.state === 'run' || o.state === 'hand' || o.state === 'queue'))
  const runningCount = () => activeOrders().filter((o) => o.state === 'run' || o.state === 'hand').length
  const queuedCount = () => activeOrders().filter((o) => o.state === 'queue').length
  const hasActions = () => asks().length > 0 || c.faults().length > 0 || held().length > 0
  const liveSummary = () => {
    if (!c.loaded()) return ''
    const parts: string[] = []
    if (runningCount()) parts.push(`${tr`处理中#概览`} ${runningCount()}`)
    if (queuedCount()) parts.push(`${tr`排队中`} ${queuedCount()}`)
    return parts.join(' · ')
  }

  return (
    <div class="cmd-layout">
      <div class="cmd-main">
        <Show when={hasActions()}>
          <div class="cmd-actions">
            <Show when={asks().length}>
              <section>
                <h2>{gates.owner.label}<span>{asks().length}</span></h2>
                <ul class="troubles"><For each={asks()} keyed={(o) => o.id}>
                  {(o) => (
                    <li class="held" ref={(el) => bindContextMenu(el, () => orderContextMenu(c, o()))}>
                      <div
                        role="button"
                        tabindex={0}
                        class="about"
                        onClick={() => { if (!shouldIgnoreRowClick()) c.open(o().id) }}
                        onKeyDown={(e) => onRowKeyDown(e, () => c.open(o().id))}
                      >
                        <Icon name="message" size={18} />
                        <span><strong><span data-selectable-text>{o().title}</span><Show when={!c.app()}><span class="count">{o().app}</span></Show></strong><small class="question">{o().note ?? o().now}</small></span>
                      </div>
                      <Show when={o().advised && o().can.includes('note')}>
                        <span class="acts"><button type="button" class="primary" disabled={!!c.busy()[o().id]} onClick={() => c.run(o().id, 'note', accept)}>{accept}</button></span>
                      </Show>
                    </li>
                  )}
                </For></ul>
              </section>
            </Show>
            <Show when={c.faults().length}>
              <section>
                <h2>{tr`异常`}<span>{c.faults().length}</span></h2>
                <ul class="troubles"><For each={c.faults()} keyed={(f) => f.id}>{(f) => <Trouble fault={f()} />}</For></ul>
              </section>
            </Show>
            <Show when={held().length}>
              <section>
                <h2>{tr`待处理`}<span>{held().reduce((n, g) => n + g.apps.length, 0)}</span></h2>
                <ul class="troubles"><For each={held()} keyed={(g) => g.id}>
                  {(g) => (
                    <li class="held">
                      <button type="button" class="about" onClick={() => c.openOrders('held')}>
                        <Icon name="pause" size={18} />
                        <span><strong>{gates[g().id].label}<Count n={g().apps.length} /></strong><small>{gates[g().id].note}</small></span>
                      </button>
                      <Show when={nodes[g().id]}>{(node) => <span class="acts"><button type="button" class="plain" onClick={() => c.inspect(g().id, g().apps)}>{tr`${node()}设置`}</button></span>}</Show>
                    </li>
                  )}
                </For></ul>
              </section>
            </Show>
          </div>
        </Show>

        <section class="cmd-live">
          <h2>
            {tr`进行中`}
            <Show when={liveSummary()} fallback={<Show when={c.loaded()}><span>{tr`${goingList().length} 个工单`}</span></Show>}>
              <span class="live-summary">{liveSummary()}</span>
            </Show>
          </h2>
          <Show
            when={activeOrders().length}
            fallback={
              <Show
                when={goingList().length}
                fallback={
                  <div class="cmd-clear">
                    <span class="cmd-clear-main">
                      <Icon name="check" size={18} />
                      <span>{tr`当前无进行中工单`}</span>
                    </span>
                    <button type="button" class="more" onClick={() => c.openOrders('all')}>{tr`查看全部工单`}</button>
                  </div>
                }
              >
                <button type="button" class="cmd-more standalone" onClick={() => c.openOrders('going')}>
                  <span>{tr`查看全部进行中`}</span>
                  <span class="cmd-nav-end"><b>{tr`${goingList().length} 个工单`}</b><Icon name="right" size={15} /></span>
                </button>
              </Show>
            }
          >
            <div class="live-group">
              <div class="live-cards">
                <For each={activeOrders().slice(0, LIVE_LIMIT)} keyed={(o) => o.id}>
                  {(o) => <LiveCard order={o()} />}
                </For>
              </div>
              <button type="button" class="cmd-more" onClick={() => c.openOrders('going')}>
                <span>{tr`查看全部进行中`}</span>
                <span class="cmd-nav-end"><b>{tr`${goingList().length} 个工单`}</b><Icon name="right" size={15} /></span>
              </button>
            </div>
          </Show>
        </section>
      </div>

      <div class="cmd-rail">
        <StageDistribution />
        <Loading><UnopenedCard /></Loading>
        <ShippedCard orders={props.shipped} doneCount={doneCount()} />
      </div>
    </div>
  )
}

function SummaryMeta() {
  const c = useConsole()
  return (
    <Show when={c.health().healing}>
      <div class="head-meta">
        <button type="button" class="more" onClick={() => c.attempt(() => api.watchHealing().then(() => undefined), { text: tr`已切换到自检窗口` })}>{tr`Shipbox 自检中`}</button>
      </div>
    </Show>
  )
}

export function LivePage() {
  const c = useConsole()
  const shipped24h = createMemo(() => c.sorted(c.inApp().filter((o) => shipped(o) && c.now() - o.at < 86_400_000)))
  return (
    <>
      <Board name={tr`概览`} create title={tr`概览`} meta={<SummaryMeta />}>
        <Now shipped={shipped24h()} />
      </Board>
      <LiveSheets shipped={shipped24h()} />
    </>
  )
}
