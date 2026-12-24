import { createMemo, createSignal, For, Show } from 'solid-js'
import { going, shipped, toneOf, until, useConsole } from './state'
import { gates, stages } from './words'
import * as api from './api'
import { Board } from './shell'
import { Table } from './table'
import type { Fault, Gate } from './types'
import { Icon } from './ui'

type Filter = { stage: number } | { fault: string } | { gate: Gate }
/** 每个阶段在流程页对应的环节。 */
const nodes: Partial<Record<Gate, string>> = { judge: stages[2], check: stages[1], fix: stages[3], merge: stages[5] }

/** 一条流水线：每个阶段有几个工单、什么状态，一个点是一个工单。点一个阶段，下面只看这个阶段。 */
function Line(props: { at?: number; onPick: (stage: number) => void }) {
  const c = useConsole()
  const here = (i: number) => c.sorted(c.inApp().filter((o) => going(o) && !o.split && o.stage === i))
  const out = () => c.inApp().filter((o) => shipped(o) && c.now() - o.at < 86_400_000).length
  const unread = (i: number) => (i === 1 ? c.leads().length : 0)
  const worst = (i: number) => { const f = c.faults().filter((x) => x.stage === i); return f.some((x) => x.state === 'stopped') ? 'fail' : f.length ? 'wait' : '' }
  return (
    <ol class="line">
      <For each={stages}>
        {(name, i) => (
          <li class={worst(i())}>
            <button type="button" aria-pressed={props.at === i() ? 'true' : 'false'} disabled={!here(i()).length && !unread(i())} title={unread(i()) ? `${unread(i())} 条线索和报错待核实` : undefined} onClick={() => (here(i()).length ? props.onPick(i()) : c.inspect('check'))}>
              <span>{name}</span><b>{here(i()).length + unread(i()) || ''}</b>
              <i class="beads" aria-hidden="true"><For each={here(i())} keyed={(o) => o.id}>{(o) => <i class={[toneOf(o()), { busy: !!o().live }]} />}</For></i>
            </button>
          </li>
        )}
      </For>
      <li class="out"><span><small>近一日上线</small><b>{out()}</b></span></li>
    </ol>
  )
}

/** 恢复同一个原因的所有工单。 */
export function Resume(props: { fault: Fault; class: string }) {
  const c = useConsole()
  const f = () => props.fault
  const busy = () => f().state === 'trying' || f().state === 'resuming'
  const name = () => (f().state === 'trying' ? '重试中' : f().state === 'resuming' ? '等待执行' : f().state === 'waiting' ? '立即重试' : f().orders.length - f().apart.length > 1 ? '全部恢复' : '恢复')
  return <button type="button" class={busy() ? 'plain' : props.class} disabled={busy() || f().apart.length === f().orders.length} onClick={() => c.recover(f())}>{name()}</button>
}

/** 一个异常：影响几个工单、Shipbox 在怎么处理、能做什么。 */
function Trouble(props: { fault: Fault; on: boolean; onPick: () => void }) {
  const c = useConsole()
  const f = () => props.fault
  /** 只有一个工单、原因也相同时，不重复说。 */
  const apart = () => { const { apart: [first, ...rest], orders, text } = f(); return !first || first.why === text ? '' : orders.length > 1 ? `${rest.length + 1} 个需单独处理：${first.why}` : first.why }
  return (
    <li class={[f().state === 'stopped' ? 'fail' : 'wait', { on: props.on }]}>
      <button type="button" class="about" aria-pressed={props.on ? 'true' : 'false'} onClick={props.onPick}>
        <Show when={f().state === 'stopped'} fallback={<i class={f().state === 'waiting' ? 'rest' : 'spin'} />}><Icon name="alert" size={18} /></Show>
        <span><strong>{f().title}</strong><small>{f().text}</small><Show when={apart()}><small>{apart()}</small></Show></span>
        <span class="hit">{f().orders.length} 个工单<Show when={f().due}><small>{until(f().due!, c.now())}重试</small></Show></span>
      </button>
      <span class="acts">
        <Show when={f().fix}>{(fix) => <button type="button" class="primary" onClick={() => c.inspect(fix().node, f().apps)}>{fix().name}</button>}</Show>
        <Resume fault={f()} class={f().fix || f().state !== 'stopped' ? 'plain' : 'primary'} />
      </span>
    </li>
  )
}

function Now() {
  const c = useConsole()
  const [filter, setFilter] = createSignal<Filter>()
  const toggle = (next: Filter) => setFilter((f) => (JSON.stringify(f) === JSON.stringify(next) ? undefined : next))
  const stage = () => { const f = filter(); return f && 'stage' in f ? f.stage : undefined }
  const fault = () => { const f = filter(); const id = f && 'fault' in f ? f.fault : undefined; return c.faults().find((x) => x.id === id) }
  const gate = () => { const f = filter(); return f && 'gate' in f ? f.gate : undefined }
  const held = createMemo(() => (Object.keys(gates) as Gate[]).map((id) => ({ id, apps: c.inApp().filter((o) => o.gate === id).map((o) => o.app) })).filter((g) => g.apps.length))
  const list = createMemo(() => c.sorted(c.inApp().filter((o) => going(o)
    && (stage() === undefined || (o.stage === stage() && !o.split)) && (!fault() || o.fault === fault()!.id) && (!gate() || o.gate === gate()))))
  const title = () => (fault() ? fault()!.title : gate() ? gates[gate()!].label : stage() !== undefined ? stages[stage()!] : '进行中')
  return (
    <div class="now-page">
      <Line at={stage()} onPick={(i) => toggle({ stage: i })} />
      <Show when={c.faults().length}>
        <section><h2>异常</h2>
          <ul class="troubles"><For each={c.faults()} keyed={(f) => f.id}>{(f) => <Trouble fault={f()} on={fault()?.id === f().id} onPick={() => toggle({ fault: f().id })} />}</For></ul>
        </section>
      </Show>
      <Show when={held().length}>
        <section><h2>待处理</h2>
          <ul class="troubles"><For each={held()} keyed={(g) => g.id}>
            {(g) => (
              <li class={['held', { on: gate() === g().id }]}>
                <button type="button" class="about" aria-pressed={gate() === g().id ? 'true' : 'false'} onClick={() => toggle({ gate: g().id })}>
                  <Icon name="pause" size={18} /><span><strong>{gates[g().id].label}</strong><small>{gates[g().id].note}</small></span><span class="hit">{g().apps.length} 个工单</span>
                </button>
                <Show when={nodes[g().id]}>{(node) => <span class="acts"><button type="button" class="plain" onClick={() => c.inspect(g().id, g().apps)}>{node()}设置</button></span>}</Show>
              </li>
            )}
          </For></ul>
        </section>
      </Show>
      <section>
        <h2>{title()}<Show when={filter()} fallback={<span>{list().filter((o) => !o.split).length} 个工单</span>}><button type="button" class="more" onClick={() => setFilter(undefined)}>显示全部</button></Show></h2>
        <Show when={list().length} fallback={<p class="none">暂无进行中的工单</p>}><Table orders={list()} /></Show>
      </section>
    </div>
  )
}

function Summary() {
  const c = useConsole()
  const count = (...s: string[]) => c.inApp().filter((o) => s.includes(o.state) && !o.split).length
  return (
    <>
      概览<Show when={c.loaded()}><small>处理中 {count('run', 'hand')} · 排队中 {count('queue')}</small></Show>
      <Show when={c.health().healing}><button type="button" class="more" onClick={() => c.attempt(() => api.watchHealing().then(() => undefined), { text: '已切换到自检窗口' })}>Shipbox 自检中</button></Show>
    </>
  )
}
export const LivePage = () => <Board name="概览" title={<Summary />}><Now /></Board>
