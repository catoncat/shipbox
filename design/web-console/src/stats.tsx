import { createMemo, For, Show } from 'solid-js'
import * as api from './api'
import { money, useConsole } from './state'
import { Board } from './shell'

function Spans(props: { list: { name: string; count: number }[] }) {
  const top = () => Math.max(...props.list.map((s) => s.count))
  const all = () => props.list.reduce((n, s) => n + s.count, 0)
  return (
    <ol class="chart" aria-label="从收到到解决用了多久">
      <For each={props.list}>
        {(s) => (
          <li tabindex="0" aria-label={`${s.name}：${s.count} 单`} data-tip={`${s.count} 单，占 ${Math.round((s.count / all()) * 100)}%`}>
            <b>{s.count}</b><i style={{ height: `${(s.count / top()) * 7.5}rem` }} /><span>{s.name}</span>
          </li>
        )}
      </For>
    </ol>
  )
}

function Report() {
  const c = useConsole()
  const data = createMemo(() => api.stats())
  const mine = <T extends { app: string }>(list: T[]) => list.filter((x) => !c.app() || x.app === c.app())
  return (
    <div class="report">
      <section class="alone">
        <p><b>{data().alone}</b> / {data().total} 单</p>
        <span><strong>没有人插手就做完了</strong><small>最近 7 天</small></span>
        <i aria-hidden="true"><For each={Array.from({ length: data().total }, (_, i) => i < data().alone)}>{(on) => <i class={{ on }} />}</For></i>
      </section>
      <dl class="meters tiles"><For each={data().tiles}>{(t) => <div><dt>{t.name}</dt><dd>{t.value}</dd><small>{t.note}</small></div>}</For></dl>
      <Show when={mine(data().hands).length}>
        <section><h2>你插手过的<span>每一单都说明 Shipbox 还有地方要改</span></h2>
          <div class="group"><For each={mine(data().hands)} keyed={(h) => h.id}>
            {(h) => <button type="button" class="line-row" onClick={() => c.open(h().id)}><span><strong>{h().title}</strong><small>{h().why}</small></span><small>{h().did}</small></button>}
          </For></div>
        </section>
      </Show>
      <div class="pairs">
        <section><h2>解决时间分布<span>{data().total} 单</span></h2><Spans list={data().spans} /></section>
        <section><h2>个人方案<span>人数</span></h2><div class="group"><For each={data().people} keyed={false}>{(p) => <p class="line-row"><span>{p()[0]}</span><b>{p()[1]}</b></p>}</For></div></section>
      </div>
      <div class="pairs even">
        <section><h2>返工和重试最多的</h2>
          <div class="group"><For each={mine(data().redo)} keyed={(r) => r.id}>
            {(r) => <button type="button" class="line-row" onClick={() => c.open(r().id)}><span><strong>{r().title}</strong><small>{[`${r().rounds} 轮`, r().rework && `返工 ${r().rework} 次`, r().retry && `重试 ${r().retry} 次`, r().lead].filter(Boolean).join(' · ')}</small></span><small>{money(r().cost)}</small></button>}
          </For></div>
        </section>
        <section><h2>最近上线</h2>
          <div class="group"><For each={mine(data().shipped)} keyed={(s) => s.id}>
            {(s) => <button type="button" class="line-row" onClick={() => c.open(s().id)}><span><strong>{s().title}</strong><small>{s().app} · {s().time}</small></span><small>{money(s().cost)}</small></button>}
          </For></div>
        </section>
      </div>
    </div>
  )
}
export const StatsPage = () => <Board name="交付" title="交付"><Report /></Board>
