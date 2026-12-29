import { createMemo, createSignal, For, Loading, Show } from 'solid-js'
import { faultContextMenu, orderContextMenu } from './context-actions'
import { bindContextMenu, onRowKeyDown, shouldIgnoreRowClick } from './context-menu'
import { going, shipped, until, useConsole } from './state'
import { accept, gates, sourceIcon, stages } from './words'
import * as api from './api'
import { Board } from './shell'
import { Beads, Table } from './table'
import type { Fault, Gate, Lead, Source } from './types'
import { Icon } from './ui'
import { tr } from './lang'

type Filter = { stage: number } | { fault: string } | { gate: Gate }
/** 每个阶段在流程页对应的环节。 */
const nodes: Partial<Record<Gate, string>> = { judge: stages[2], check: stages[1], fix: stages[3], merge: stages[5] }

/** 一条流水线：每个阶段有几个工单、什么状态，一个点是一个工单。点一个阶段，下面只看这个阶段。 */
function Line(props: { at?: number; onPick: (stage: number) => void }) {
  const c = useConsole()
  const here = (i: number) => c.sorted(c.inApp().filter((o) => going(o) && !o.split && o.stage === i))
  const out = () => c.inApp().filter((o) => shipped(o) && c.now() - o.at < 86_400_000).length
  /** 还没读到过就不说是 0。 */
  const shown = (n: number) => (c.loaded() ? n : '—')
  const worst = (i: number) => { const f = c.faults().filter((x) => x.stage === i); return f.some((x) => x.state === 'stopped') ? 'fail' : f.length ? 'wait' : '' }
  return (
    <ol class="line">
      <For each={stages}>
        {(name, i) => (
          <li class={worst(i())}>
            <button type="button" aria-pressed={props.at === i() ? 'true' : 'false'} disabled={!here(i()).length} onClick={() => props.onPick(i())}>
              <span>{name}</span><b>{shown(here(i()).length)}</b><Beads orders={here(i())} />
            </button>
          </li>
        )}
      </For>
      <li class="out"><div><span>{tr`近一日上线`}</span><b class={out() ? 'done' : 'quiet'}>{shown(out())}</b></div></li>
    </ol>
  )
}

/** 线索和报错还不是工单，不算进流水线，单独说有几条。 */
function Unopened() {
  const c = useConsole()
  const count = (kind: Lead['kind']) => { const n = c.leads().filter((l) => l.kind === kind).length; return n ? kind === '报错' ? tr`${n} 条报错` : tr`${n} 条线索` : '' }
  return (
    <Show when={c.leads().length}>
      <section><h2>{tr`未开单`}</h2>
        <div class="group"><button type="button" class="line-row" onClick={() => c.inspect('check')}>
          <span><strong>{[count('报错'), count('线索')].filter(Boolean).join(tr`，`)}</strong></span><Icon name="right" size={15} />
        </button></div>
      </section>
    </Show>
  )
}

/** 恢复同一个原因的所有工单。 */
/** 能直接恢复时，恢复是主要操作；不能时先去改设置。 */
export const stuck = (f: Fault) => f.apart.length === f.orders.length
export function Resume(props: { fault: Fault; class: string }) {
  const c = useConsole()
  const f = () => props.fault
  const busy = () => f().state === 'trying' || f().state === 'resuming'
  const name = () => (f().state === 'trying' ? tr`重试中` : f().state === 'resuming' ? tr`等待执行` : f().state === 'waiting' ? tr`立即重试` : f().orders.length - f().apart.length > 1 ? tr`全部恢复` : tr`恢复`)
  // 每个工单都不能一起恢复时，原因已经写在旁边，不再放一个点不了的按钮。
  return <Show when={!stuck(f())}><button type="button" class={busy() ? 'plain' : props.class} disabled={busy()} onClick={() => c.recover(f())}>{name()}</button></Show>
}

/** 数量跟在标题后面，右侧只放按钮，每行有没有按钮都对得齐。 */
const Count = (props: { n: number }) => <span class="count">{tr`${props.n} 个工单`}</span>

/** 一个异常：影响几个工单、Shipbox 在怎么处理、能做什么。 */
function Trouble(props: { fault: Fault; on: boolean; onPick: () => void }) {
  const c = useConsole()
  const f = () => props.fault
  /** 只有一个工单、原因也相同时，不重复说。 */
  const apart = () => { const { apart: [first, ...rest], orders, text } = f(); return !first || first.why === text ? '' : orders.length > 1 ? tr`${rest.length + 1} 个需单独处理：${first.why}` : first.why }
  return (
    <li
      class={[f().state === 'stopped' ? 'fail' : 'wait', { on: props.on }]}
      ref={(el) => bindContextMenu(el, () => faultContextMenu(c, f(), props.onPick, props.on))}
    >
      <div
        role="button"
        tabindex={0}
        class="about"
        aria-pressed={props.on ? 'true' : 'false'}
        onClick={() => { if (!shouldIgnoreRowClick()) props.onPick() }}
        onKeyDown={(e) => onRowKeyDown(e, props.onPick)}
      >
        <Show when={f().state === 'stopped'} fallback={<i class={f().state === 'waiting' ? 'rest' : 'spin'} />}><Icon name="alert" size={18} /></Show>
        <span><strong><span data-selectable-text>{f().title}</span><Count n={f().orders.length} /></strong><small>{f().state === 'waiting' && f().due ? tr`${until(f().due!, c.now())}自动重试` : f().text}</small><Show when={apart()}><small>{apart()}</small></Show></span>
      </div>
      <span class="acts">
        <Show when={f().fix}>{(fix) => <button type="button" class={stuck(f()) ? 'primary' : 'plain'} onClick={() => c.inspect(fix().node, f().apps)}>{fix().name}</button>}</Show>
        <Resume fault={f()} class={stuck(f()) || f().state !== 'stopped' ? 'plain' : 'primary'} />
      </span>
    </li>
  )
}

const allSources: Source[] = ['反馈', '报错', '线索', '需求', '拆分']
const coreSources = new Set<Source>(['反馈', '报错'])

function Now() {
  const c = useConsole()
  const [filter, setFilter] = createSignal<Filter>()
  const [source, setSource] = createSignal<Source | ''>('')
  const toggle = (next: Filter) => setFilter((f) => (JSON.stringify(f) === JSON.stringify(next) ? undefined : next))
  const stage = () => { const f = filter(); return f && 'stage' in f ? f.stage : undefined }
  const fault = () => { const f = filter(); const id = f && 'fault' in f ? f.fault : undefined; return c.faults().find((x) => x.id === id) }
  const gate = () => { const f = filter(); return f && 'gate' in f ? f.gate : undefined }
  const asks = createMemo(() => c.sorted(c.inApp().filter((o) => o.gate === 'owner')))
  const held = createMemo(() => (Object.keys(gates) as Gate[]).filter((id) => id !== 'owner').map((id) => ({ id, apps: c.inApp().filter((o) => o.gate === id).map((o) => o.app) })).filter((g) => g.apps.length))
  const baseList = createMemo(() => c.sorted(c.inApp().filter((o) => going(o)
    && (stage() === undefined || (o.stage === stage() && !o.split)) && (!fault() || o.fault === fault()!.id) && (!gate() || o.gate === gate()))))
  const sourceCount = (s: Source | '') => baseList().filter((o) => !o.split && (!s || o.source === s)).length
  const visibleSources = createMemo(() => allSources.filter((s) => coreSources.has(s) || sourceCount(s) > 0 || source() === s))
  const list = createMemo(() => {
    const s = source()
    return s ? baseList().filter((o) => o.source === s) : baseList()
  })
  const title = () => (fault() ? fault()!.title : gate() ? gates[gate()!].label : stage() !== undefined ? stages[stage()!] : tr`进行中`)
  return (
    <div class="now-page">
      <Line at={stage()} onPick={(i) => toggle({ stage: i })} />
      <Show when={asks().length}>
        <section><h2>{gates.owner.label}</h2>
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
                  <Icon name="message" size={18} /><span><strong><span data-selectable-text>{o().title}</span><span class="count">{o().app}</span></strong><small class="question">{o().note ?? o().now}</small></span>
                </div>
                <Show when={o().advised && o().can.includes('note')}><span class="acts"><button type="button" class="primary" disabled={!!c.busy()[o().id]} onClick={() => c.run(o().id, 'note', accept)}>{accept}</button></span></Show>
              </li>
            )}
          </For></ul>
        </section>
      </Show>
      <Show when={c.faults().length}>
        <section><h2>{tr`异常`}</h2>
          <ul class="troubles"><For each={c.faults()} keyed={(f) => f.id}>{(f) => <Trouble fault={f()} on={fault()?.id === f().id} onPick={() => toggle({ fault: f().id })} />}</For></ul>
        </section>
      </Show>
      <Show when={held().length}>
        <section><h2>{tr`待处理`}</h2>
          <ul class="troubles"><For each={held()} keyed={(g) => g.id}>
            {(g) => (
              <li class={['held', { on: gate() === g().id }]}>
                <button type="button" class="about" aria-pressed={gate() === g().id ? 'true' : 'false'} onClick={() => toggle({ gate: g().id })}>
                  <Icon name="pause" size={18} /><span><strong>{gates[g().id].label}<Count n={g().apps.length} /></strong><small>{gates[g().id].note}</small></span>
                </button>
                <Show when={nodes[g().id]}>{(node) => <span class="acts"><button type="button" class="plain" onClick={() => c.inspect(g().id, g().apps)}>{tr`${node()}设置`}</button></span>}</Show>
              </li>
            )}
          </For></ul>
        </section>
      </Show>
      <Loading><Unopened /></Loading>
      <Show when={baseList().length || filter() || source()}><section>
        <h2>{title()}<Show when={filter() || source()} fallback={<span>{tr`${list().filter((o) => !o.split).length} 个工单`}</span>}><button type="button" class="more" onClick={() => { setFilter(undefined); setSource('') }}>{tr`显示全部`}</button></Show></h2>
        <Show when={baseList().length || source()}>
          <div class="buckets source-tabs" role="group" aria-label={tr`来源`}>
            <button type="button" aria-pressed={source() === '' ? 'true' : 'false'} onClick={() => setSource('')}>{tr`全部`}<small>{sourceCount('')}</small></button>
            <For each={visibleSources()}>
              {(s) => <button type="button" aria-pressed={source() === s ? 'true' : 'false'} onClick={() => setSource(s)}><Icon name={sourceIcon[s]} size={14} />{tr(s)}<small>{sourceCount(s)}</small></button>}
            </For>
          </div>
        </Show>
        <Show when={list().length} fallback={<p class="none">{tr`暂无工单`}</p>}><Table orders={list()} /></Show>
      </section></Show>
    </div>
  )
}

function SummaryMeta() {
  const c = useConsole()
  const active = () => c.inApp().filter((o) => (o.state === 'run' || o.state === 'hand') && !o.split).length
  const queued = () => c.inApp().filter((o) => o.state === 'queue' && !o.split).length
  return (
    <Show when={c.loaded() || c.health().healing}>
      <div class="head-meta">
        <Show when={c.loaded()}>
          <span class={['head-stat', { active: active() > 0 }]}>
            <i class="dot" aria-hidden="true" />
            <span>{tr`处理中#概览`}</span>
            <b>{active()}</b>
          </span>
          <span class={['head-stat', { queued: queued() > 0 }]}>
            <i class="dot" aria-hidden="true" />
            <span>{tr`排队中`}</span>
            <b>{queued()}</b>
          </span>
        </Show>
        <Show when={c.health().healing}>
          <button type="button" class="more" onClick={() => c.attempt(() => api.watchHealing().then(() => undefined), { text: tr`已切换到自检窗口` })}>{tr`Shipbox 自检中`}</button>
        </Show>
      </div>
    </Show>
  )
}
export const LivePage = () => <Board name={tr`概览`} create title={tr`概览`} meta={<SummaryMeta />}><Now /></Board>
