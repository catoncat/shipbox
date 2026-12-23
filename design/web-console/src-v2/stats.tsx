import { createMemo, For, Loading, Show } from 'solid-js'
import * as api from './api'
import { money, useConsole } from './state'
import { AppMenu } from './shell'

function Spans(props: { list: { name: string; count: number }[] }) {
  const top = () => Math.max(...props.list.map((s) => s.count))
  const all = () => props.list.reduce((n, s) => n + s.count, 0)
  return (
    <ol class="chart" aria-label="从反馈到解决用了多久">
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
      <dl class="meters tiles"><For each={data().tiles}>{(t) => <div><dt>{t.name}</dt><dd>{t.value}</dd><small>{t.note}</small></div>}</For></dl>
      <div class="pairs">
        <section><h2>解决时间分布<span>28 单</span></h2><Spans list={data().spans} /></section>
        <section><h2>个人方案<span>人数</span></h2>
          <div class="group"><For each={data().people} keyed={false}>{(p) => <p class="line"><span>{p()[0]}</span><b>{p()[1]}</b></p>}</For></div>
        </section>
      </div>
      <section>
        <h2>返工和重试最多的</h2>
        <div class="group">
          <For each={mine(data().redo)} keyed={(r) => r.id}>
            {(r) => (
              <button type="button" class="line" onClick={() => c.open({ id: r().id })}>
                <span><strong>{r().title}</strong><small>{r().app} · {r().lead}</small></span>
                <span class="end"><em>{[`${r().rounds} 轮`, r().rework && `返工 ${r().rework}`, r().retry && `重试 ${r().retry}`].filter(Boolean).join(' · ')}</em><small>{money(r().cost)}</small></span>
              </button>
            )}
          </For>
        </div>
      </section>
      <section>
        <h2>最近上线</h2>
        <div class="group">
          <For each={mine(data().shipped)} keyed={(s) => s.id}>
            {(s) => (
              <button type="button" class="line" onClick={() => c.open({ id: s().id })}>
                <span><strong>{s().title}</strong><small>{s().app} · {s().time}<Show when={s().shots}> · {s().shots} 张验收图</Show></small></span>
                <span class="end"><em>{money(s().cost)}</em><small>自己承担 {money(s().own)}</small></span>
              </button>
            )}
          </For>
        </div>
      </section>
    </div>
  )
}

export const StatsPage = () => (
  <section class="board" aria-label="交付">
    <header><h1>交付</h1><Loading><AppMenu /></Loading></header>
    <div class="scroll"><Loading fallback={<div class="empty slow">正在读取</div>}><Report /></Loading></div>
  </section>
)
