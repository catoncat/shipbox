import { createMemo, createSignal, For, Show } from 'solid-js'
import { stages, toneOf, until, useConsole, views } from './state'
import { Board } from './shell'
import { Table } from './table'
import type { Fault } from './types'
import { Icon } from './ui'

const going = views[0]!.has
type Filter = { stage: number } | { fault: string }

/** 一条流水线：每一环里有几张单、什么状态，一个点就是一张单。点一环，下面只看这一环。 */
function Line(props: { at?: number; onPick: (stage: number) => void }) {
  const c = useConsole()
  const here = (i: number) => c.sorted(c.inApp().filter((o) => going.includes(o.state) && !o.split && o.stage === i))
  const shipped = () => c.inApp().filter((o) => o.label === '已上线' && c.now() - o.at < 86_400_000).length
  const worst = (i: number) => { const f = c.faults().filter((x) => x.stage === i); return f.some((x) => x.state === 'stopped') ? 'fail' : f.length ? 'wait' : '' }
  return (
    <ol class="line">
      <For each={stages}>
        {(name, i) => (
          <li class={worst(i())}>
            <button type="button" aria-pressed={props.at === i() ? 'true' : 'false'} disabled={!here(i()).length} onClick={() => props.onPick(i())}>
              <span>{name}</span><b>{here(i()).length || ''}</b>
              <i class="beads" aria-hidden="true"><For each={here(i())} keyed={(o) => o.id}>{(o) => <i class={[toneOf(o()), { busy: !!o().live }]} />}</For></i>
            </button>
          </li>
        )}
      </For>
      <li class="out"><span><small>一天内上线</small><b>{shipped()}</b></span></li>
    </ol>
  )
}

/** 一处故障：影响几单、Shipbox 在怎么处理、你能点哪一下。 */
function Trouble(props: { fault: Fault; on: boolean; onPick: () => void }) {
  const c = useConsole()
  const f = () => props.fault
  const hit = () => c.orders.filter((o) => o.fault === f().id).length
  return (
    <li class={[f().state === 'stopped' ? 'fail' : 'wait', { on: props.on }]}>
      <button type="button" class="about" aria-pressed={props.on ? 'true' : 'false'} onClick={props.onPick}>
        <Show when={f().state === 'stopped'} fallback={<i class="spin" />}><Icon name="alert" size={18} /></Show>
        <span><strong>{f().title}</strong><small>{f().text}</small><Show when={f().error}><code>{f().error}</code></Show></span>
        <span class="hit">{hit()} 单<Show when={f().due}><small>{until(f().due!, c.now())}去试</small></Show></span>
      </button>
      <span class="acts">
        <Show when={f().fix}>{(fix) => <button type="button" class="primary" onClick={() => c.inspect(fix().node)}>{fix().name}</button>}</Show>
        <Show when={f().state === 'repairing'} fallback={<button type="button" class="plain" disabled={f().state === 'waiting' && !f().due} onClick={() => c.recover(f())}>{f().state === 'stopped' ? '再发布一次' : f().due ? '现在就试' : '正在试'}</button>}>
          <button type="button" class="plain" onClick={() => c.say({ text: '已打开 Shipbox 排查的窗口' })}>看它在查什么</button>
        </Show>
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
  const list = createMemo(() => c.sorted(c.inApp().filter((o) => going.includes(o.state)
    && (stage() === undefined || (o.stage === stage() && !o.split)) && (!fault() || o.fault === fault()!.id))))
  const title = () => (fault() ? '受影响的单' : stage() !== undefined ? `在「${stages[stage()!]}」的单` : '在途')
  return (
    <div class="now-page">
      <Line at={stage()} onPick={(i) => toggle({ stage: i })} />
      <Show when={c.faults().length}>
        <section><h2>故障<span>同一个原因的单一起恢复</span></h2>
          <ul class="troubles"><For each={c.faults()} keyed={(f) => f.id}>{(f) => <Trouble fault={f()} on={fault()?.id === f().id} onPick={() => toggle({ fault: f().id })} />}</For></ul>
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
      <Show when={stopped()} fallback={healing() ? `${healing()} 处故障，正在自己恢复` : '一切正常'}>{stopped()} 处故障停住了</Show>
      <small>{count('run', 'hand')} 单在做，{count('queue')} 单排队<Show when={stopped() && healing()}>，另有 {healing()} 处故障正在自己恢复</Show></small>
    </>
  )
}
export const LivePage = () => <Board name="现场" title={<Verdict />}><Now /></Board>
