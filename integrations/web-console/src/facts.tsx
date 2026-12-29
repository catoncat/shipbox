import { For, Show } from 'solid-js'
import { useConsole } from './state'
import { about, clock, span } from './time'
import type { Detail, Order } from './types'
import { Icon } from './ui'
import { money, tr } from './lang'

const list = (...parts: (string | false | 0 | undefined)[]) => parts.filter(Boolean).join(' · ')

/** 费用、用时和编号，平时不看，要核对时才打开。 */
export function Facts(props: { order: Order; detail: Detail }) {
  const c = useConsole()
  const o = () => props.order
  const d = () => props.detail
  const rows = (): Detail['facts'] => [
    { name: tr`标题`, value: o().title },
    ...(o().rawTitle ? [{ name: tr`报错原文`, value: o().rawTitle!, copy: true }] : []),
    ...(o().person ? [{ name: tr`客户`, value: o().person! }] : []), { name: tr`项目`, value: o().app },
    { name: tr`费用`, value: list(o().cost === undefined ? (d().unknownCosts ? tr`未记录` : '—') : about(o().cost!), d().triage && tr`分诊 ${money(d().triage)}`, d().unknownCosts && o().cost !== undefined && tr`另有 ${d().unknownCosts} 轮未记录`, d().billed !== undefined && tr`Amp 实扣 $${d().billed!.toFixed(2)}`) },
    ...(d().spent.total === undefined ? [] : [{ name: tr`用时`, value: list(span(d().spent.total!), d().spent.work && tr`AI 执行 ${span(d().spent.work!)}`, d().spent.wait && tr`等客户 ${span(d().spent.wait!)}`) }]),
    ...(o().round ? [{ name: tr`轮次`, value: list(tr`${o().round} 轮`, d().rework && tr`返工 ${d().rework} 次`, d().retry && tr`重试 ${d().retry} 次`) }] : []),
    ...d().facts,
  ]
  return (
    <div class="facts">
      <dl>
        <For each={rows()} keyed={false}>
          {(fact) => <div><dt>{fact().name}</dt><dd><Show when={fact().copy} fallback={fact().value}><button type="button" title={tr`复制 ${fact().value}`} onClick={() => { void navigator.clipboard?.writeText(fact().value); c.say({ text: tr`已复制${fact().name}` }) }}><code>{fact().short ?? fact().value}</code></button></Show></dd></div>}
        </For>
      </dl>
      <Show when={d().linked.length}><details class="logs linked"><summary>{tr`一起处理的反馈`}<small>{tr`${d().linked.length} 条`}</small></summary><For each={d().linked} keyed={false}>{(m) => <p><small>{m().name} · {clock(m().at)}</small>{m().text}</p>}</For></details></Show>
      <Show when={d().logs.length}><details class="logs"><summary>{tr`页面诊断`}<small>{tr`${d().logs.length} 条`}<Icon name="down" size={13} /></small></summary><For each={d().logs} keyed={false}>{(line) => <code>{line()}</code>}</For></details></Show>
    </div>
  )
}
