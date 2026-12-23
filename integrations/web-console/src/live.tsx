import { createMemo, createSignal, For, Show } from 'solid-js'
import { going, shipped, stages, toneOf, until, useConsole } from './state'
import * as api from './api'
import { Board } from './shell'
import { Table } from './table'
import type { Fault, Gate } from './types'
import { Icon } from './ui'

type Filter = { stage: number } | { fault: string } | { gate: Gate }
const gates: Record<Gate, { title: string; node?: string }> = {
  owner: { title: 'AI 看过了，要你拿主意' },
  judge: { title: '收到了，没有自动判断', node: '判断' }, check: { title: '说法还没核实', node: '核实' }, fix: { title: '判断好了，没有自动开始改', node: '修改' }, merge: { title: '改好了，没有自动上线', node: '并入' }
}

/** 一条流水线：每一环里有几张单、什么状态，一个点就是一张单。点一环，下面只看这一环。 */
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
            <button type="button" aria-pressed={props.at === i() ? 'true' : 'false'} disabled={!here(i()).length && !unread(i())} title={unread(i()) ? `${unread(i())} 条线索和报错还没开单` : undefined} onClick={() => (here(i()).length ? props.onPick(i()) : c.inspect('check'))}>
              <span>{name}</span><b>{here(i()).length + unread(i()) || ''}</b>
              <i class="beads" aria-hidden="true"><For each={here(i())} keyed={(o) => o.id}>{(o) => <i class={[toneOf(o()), { busy: !!o().live }]} />}</For></i>
            </button>
          </li>
        )}
      </For>
      <li class="out"><span><small>一天内上线</small><b>{out()}</b></span></li>
    </ol>
  )
}

/** 一下恢复这一处故障的所有单。 */
export function Resume(props: { fault: Fault; class: string }) {
  const c = useConsole()
  const f = () => props.fault
  const busy = () => f().state === 'trying' || f().state === 'resuming'
  const name = () => (f().state === 'trying' ? '正在试' : f().state === 'resuming' ? '等空位' : f().state === 'waiting' ? '现在就试' : f().orders.length - f().apart.length > 1 ? '一起恢复' : '接着做')
  return <button type="button" class={busy() ? 'plain' : props.class} disabled={busy() || f().apart.length === f().orders.length} onClick={() => c.recover(f())}>{name()}</button>
}

/** 一处故障：影响几单、Shipbox 在怎么处理、你能点哪一下。 */
function Trouble(props: { fault: Fault; on: boolean; onPick: () => void }) {
  const c = useConsole()
  const f = () => props.fault
  return (
    <li class={[f().state === 'stopped' ? 'fail' : 'wait', { on: props.on }]}>
      <button type="button" class="about" aria-pressed={props.on ? 'true' : 'false'} onClick={props.onPick}>
        <Show when={f().state === 'stopped'} fallback={<i class={f().state === 'waiting' ? 'rest' : 'spin'} />}><Icon name="alert" size={18} /></Show>
        <span><strong>{f().title}</strong><small>{f().text}<Show when={f().apart[0]}>{(a) => <>{f().orders.length > 1 ? `其中 ${f().apart.length} 单要单独处理：` : ''}{a().why}</>}</Show></small><Show when={f().error}><code>{f().error}</code></Show></span>
        <span class="hit">{f().orders.length} 单<Show when={f().due}><small>{until(f().due!, c.now())}去试</small></Show></span>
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
  const title = () => (fault() ? '受影响的单' : gate() ? gates[gate()!].title : stage() !== undefined ? `在「${stages[stage()!]}」的单` : '在途')
  return (
    <div class="now-page">
      <Line at={stage()} onPick={(i) => toggle({ stage: i })} />
      <Show when={c.faults().length}>
        <section><h2>故障<span>同一个原因的单一起恢复</span></h2>
          <ul class="troubles"><For each={c.faults()} keyed={(f) => f.id}>{(f) => <Trouble fault={f()} on={fault()?.id === f().id} onPick={() => toggle({ fault: f().id })} />}</For></ul>
        </section>
      </Show>
      <Show when={held().length}>
        <section><h2>停着<span>没有出错，在等你</span></h2>
          <ul class="troubles"><For each={held()} keyed={(g) => g.id}>
            {(g) => (
              <li class={['held', { on: gate() === g().id }]}>
                <button type="button" class="about" aria-pressed={gate() === g().id ? 'true' : 'false'} onClick={() => toggle({ gate: g().id })}>
                  <Icon name="pause" size={18} /><span><strong>{gates[g().id].title}</strong></span><span class="hit">{g().apps.length} 单</span>
                </button>
                <Show when={gates[g().id].node}>{(node) => <span class="acts"><button type="button" class="plain" onClick={() => c.inspect(g().id, g().apps)}>看「{node()}」的设置</button></span>}</Show>
              </li>
            )}
          </For></ul>
        </section>
      </Show>
      <section>
        <h2>{title()}<Show when={filter()} fallback={<span>{list().filter((o) => !o.split).length} 单</span>}><button type="button" class="more" onClick={() => setFilter(undefined)}>看全部</button></Show></h2>
        <Show when={list().length} fallback={<p class="none">没有在途的单</p>}><Table orders={list()} /></Show>
      </section>
    </div>
  )
}

function Verdict() {
  const c = useConsole()
  const stopped = () => c.faults().filter((f) => f.state === 'stopped').length
  const healing = () => c.faults().length - stopped()
  const count = (...s: string[]) => c.inApp().filter((o) => s.includes(o.state) && !o.split).length
  return (
    <>
      <Show when={c.loaded()} fallback="现场">
        <Show when={stopped()} fallback={healing() ? `${healing()} 处故障，正在自己恢复` : count('held') ? `${count('held')} 单停着` : '一切正常'}>{stopped()} 处故障停住了</Show>
      </Show>
      <small>{count('run', 'hand')} 单在做，{count('queue')} 单排队<Show when={stopped() && healing()}>，另有 {healing()} 处故障正在自己恢复</Show></small>
      <Show when={c.health().healing}><button type="button" class="more" onClick={() => c.attempt(() => api.watchHealing().then(() => undefined), { text: '已跳到排查窗口' })}>Shipbox 在查自己的问题</button></Show>
    </>
  )
}
export const LivePage = () => <Board name="现场" title={<Verdict />}><Now /></Board>
