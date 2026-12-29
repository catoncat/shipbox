import { For, Show } from 'solid-js'
import { useConsole } from './state'
import { Board } from './shell'
import { clock, span } from './time'
import type { Stats } from './types'
import { tr, money } from './lang'

const buckets: Record<string, string> = { '≤5m': tr`≤5 分钟`, '5–15m': tr`5–15 分钟`, '15–30m': tr`15–30 分钟`, '30–60m': tr`30–60 分钟`, '>1h': tr`>1 小时` }
function Spans(props: { list: Stats['leadBuckets'] }) {
  const top = () => Math.max(1, ...props.list.map((s) => s.count))
  const all = () => props.list.reduce((n, s) => n + s.count, 0) || 1
  return (
    <ol class="chart" aria-label={tr`解决用时分布`}>
      <For each={props.list} keyed={false}>
        {(s) => (
          <li tabindex="0" aria-label={tr`${buckets[s().label] ?? s().label}：${s().count} 个`} data-tip={tr`${s().count} 个，占 ${Math.round((s().count / all()) * 100)}%`}>
            <b>{s().count}</b><i style={{ height: `${(s().count / top()) * 7.5}rem` }} /><span>{buckets[s().label] ?? s().label}</span>
          </li>
        )}
      </For>
    </ol>
  )
}

const tiles = (s: Stats): [name: string, value: string, note: string][] => [
  [tr`已上线`, `${s.deployedCount}`, tr`全自动 ${s.autoDeployedCount} · 人工参与 ${s.assistedDeployedCount} · 进行中 ${s.openCount}`],
  [tr`解决用时中位数`, s.medianLeadSec === null ? '—' : span(s.medianLeadSec), s.p90LeadSec === null ? '' : `P90 ${span(s.p90LeadSec)}`],
  [tr`一次通过率`, s.oneShotRate === null ? '—' : `${Math.round(s.oneShotRate * 100)}%`, tr`返工 ${s.reworkOrders} 个工单`],
  [tr`平均费用`, s.avgCostCny === null ? '—' : money(s.avgCostCny), tr`合计 ${money(s.totalOwnCostCny)}`],
  ...(s.week ? [[tr`近 7 天待确认`, `${s.week.asked}`, tr`按推荐 ${s.week.accepted} · AI 决定 ${s.week.decided} · 返工 ${s.week.overturned}`] as [string, string, string]] : [])
]

function Report() {
  const c = useConsole()
  const hard = (s: Stats) => s.highlights.filter((h) => h.roundCount > 1 || h.reworkCount || h.retryCount)
  return (
    <Show
      when={c.stats()}
      fallback={
        <Show when={c.statsError()} fallback={<div class="empty slow">{tr`加载中`}</div>}>
          <div class="empty"><b>{tr`加载失败`}</b><button type="button" class="plain" onClick={c.reload}>{tr`重试`}</button></div>
        </Show>
      }
    >
      {(s) => (
        <div class="report">
          <dl class="meters tiles"><For each={tiles(s())} keyed={false}>{(t) => <div><dt>{t()[0]}</dt><dd>{t()[1]}</dd><small>{t()[2]}</small></div>}</For></dl>
          <section><h2>{tr`解决用时分布`}<span>{tr`${s().shippedCount} 个工单`}</span></h2><Spans list={s().leadBuckets} /></section>
          <div class="pairs even">
            <section><h2>{tr`返工和重试最多`}</h2>
              <Show when={hard(s()).length} fallback={<p class="none">{tr`暂无`}</p>}>
                <div class="group"><For each={hard(s())} keyed={(h) => h.workOrderId}>
                  {(h) => (
                    <button type="button" class="line-row" onClick={() => c.open(h().workOrderId)}>
                      <span><strong>{h().title}</strong><small>{[tr`${h().roundCount} 轮`, h().reworkCount && tr`返工 ${h().reworkCount} 次`, h().retryCount && tr`重试 ${h().retryCount} 次`, h().totalLeadSec !== null && span(h().totalLeadSec!)].filter(Boolean).join(' · ')}</small></span>
                    </button>
                  )}
                </For></div>
              </Show>
            </section>
            <section><h2>{tr`最近上线`}</h2>
              <Show when={s().recentDeployments.length} fallback={<p class="none">{tr`暂无`}</p>}>
                <div class="group"><For each={s().recentDeployments} keyed={(d) => d.workOrderId}>
                  {(d) => <button type="button" class="line-row" onClick={() => c.open(d().workOrderId)}><span><strong>{d().title}</strong><small>{d().appId}<Show when={d().shippedAt}> · {clock(Date.parse(d().shippedAt!))}</Show></small></span><small>{money(d().ownCostCny)}</small></button>}
                </For></div>
              </Show>
            </section>
          </div>
        </div>
      )}
    </Show>
  )
}
export const StatsPage = () => <Board name={tr`统计`} title={tr`统计`}><Report /></Board>
