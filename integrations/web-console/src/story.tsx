import { createMemo, createSignal, For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { money, tr } from './lang'
import { Markdown } from './markdown'
import { Gallery } from './shots'
import { useConsole } from './state'
import { about, clock, span } from './time'
import type { Delivery, Detail, Entry, Order, SayFrom } from './types'
import { Icon, onSwitch } from './ui'
import { verbs } from './words'

type Of<K extends Entry['kind']> = Extract<Entry, { kind: K }>

/** 人说的话有气泡，你的靠右，客户的靠左。AI 写的直接平铺，不写名字。 */
export function Message(props: { from: SayFrom; name: string; at?: number; files?: string[]; foot?: string; children: JSX.Element }) {
  return (
    <article class="msg" data-from={props.from} aria-label={props.name}>
      <Show when={props.from !== 'ai'} fallback={props.children}>
        <header><Show when={props.from === 'reporter'}><strong>{props.name}</strong></Show><Show when={props.at}><time>{clock(props.at!)}</time></Show></header>
        <div class="bubble">{props.children}</div>
      </Show>
      <For each={props.files ?? []} keyed={false}>{(f) => <span class="file"><Icon name="file" size={14} />{f()}</span>}</For>
      <Show when={props.foot}><small class="foot">{props.from === 'ai' && props.at ? `${clock(props.at)} · ` : ''}{props.foot}</small></Show>
    </article>
  )
}

/** 过程只占一行，点开看细节。 */
const Work = (props: { text: string; tone?: string; children: JSX.Element }) => (
  <details class="work"><summary class={props.tone}>{props.text}<Icon name="down" size={13} /></summary><div>{props.children}</div></details>
)

const Try = (props: { d: Delivery }) => (
  <li>
    <span class="trail"><For each={props.d.stages} keyed={false}>{(s) => <i class={s()[1]}>{s()[0]}</i>}</For></span>
    <em class={props.d.tone}>{props.d.label}</em><code>{props.d.sha}</code>
  </li>
)

/** 一轮做完：先是一行过程，再是 AI 说的结果。 */
function Round(props: { entry: Of<'round'> }) {
  const e = () => props.entry
  const cost = () => [e().sec && tr`用时 ${span(e().sec!)}`, e().cost !== undefined && about(e().cost!), e().unknownCost && tr`费用未记录`]
  return (
    <>
      <Work text={[tr`第 ${e().n} 轮${e().outcome}`, ...cost()].filter(Boolean).join(' · ')} tone={e().tone === 'fail' ? 'fail' : undefined}>
        <Show when={e().error}><code class="error">{e().error}</code></Show>
        <Show when={e().deliveries.length}><ul class="tries"><For each={e().deliveries} keyed={(d) => d.sha}>{(d) => <Try d={d()} />}</For></ul></Show>
        <small>{[tr`${clock(e().at)} 结束`, e().trigger, e().model, e().billed !== undefined && tr`Amp 实扣 $${e().billed!.toFixed(2)}`].filter(Boolean).join(' · ')}</small>
      </Work>
      <Show when={e().note}>{(note) => <Message from="ai" name="AI" at={e().at}><Markdown text={note()} /></Message>}</Show>
      <Show when={e().decided}>{(decided) => <Message from="ai" name="AI"><strong>{tr`以下内容由 AI 决定`}</strong><Markdown text={decided()} /></Message>}</Show>
    </>
  )
}

/** 分诊是 AI 写给 AI 的，默认收起。 */
const Judge = (props: { entry: Of<'judge'> }) => (
  <Work text={[tr`分诊结论`, props.entry.cost && money(props.entry.cost)].filter(Boolean).join(' · ')}>
    <Markdown text={props.entry.text} />
    <Show when={props.entry.accept.length}><h3>{tr`验收标准`}</h3><ul class="accept"><For each={props.entry.accept}>{(line) => <li><Icon name="check" size={13} />{line}</li>}</For></ul></Show>
    <small>{props.entry.model}</small>
  </Work>
)

/** 你问了一句，AI 只看代码、不动手。没有答案又不在回答时，可以原样再问一次。已完成的工单里也可能是要求，这时先不说做不做修改。 */
const Asked = (props: { idea: boolean; question: string; files?: string[]; at: number; answer?: string; cost?: number; again?: () => void }) => (
  <>
    <Message from="owner" name={tr`你`} at={props.at} files={props.files}><p class="lines">{props.question}</p></Message>
    <Message from="ai" name="AI" foot={props.cost ? about(props.cost) : undefined}>
      <Show when={props.answer} fallback={<Show when={props.again} fallback={<p class="thinking" role="status"><i class="spin" />{props.idea ? tr`正在查看代码，不做修改` : tr`AI 正在查看消息`}</p>}>{(again) => <p class="thinking">{tr`AI 未回答`}<button type="button" class="plain" onClick={() => again()()}>{tr`重试`}</button></p>}</Show>}>{(text) => <Markdown text={text()} />}</Show>
    </Message>
  </>
)

/** 会改动线上版本，所以多问一步。失败以后的选择在 Halt 里。 */
function Undo(props: { order: Order }) {
  const c = useConsole()
  const [sure, setSure] = createSignal(false)
  onSwitch(() => props.order.id, () => setSure(false))
  return (
    <Show when={props.order.can.includes('undo') && !props.order.undoFailed}>
      <Show when={sure()} fallback={<button type="button" class="undo" onClick={() => setSure(true)}>{verbs.undo.name}</button>}>
        <article class="halt">
          <p class="ask-text">{tr`恢复到改动前并重新上线，已保存的数据不变`}</p>
          <div class="acts">
            <button type="button" class="primary" disabled={!!c.busy()[props.order.id]} onClick={() => { setSure(false); void c.run(props.order.id, 'undo') }}>{tr`撤回`}</button>
            <button type="button" class="plain" onClick={() => setSure(false)}>{tr`取消`}</button>
          </div>
        </article>
      </Show>
    </Show>
  )
}

/** 新消息插进来时，展开的那一条还是那一条。 */
const keyOf = (e: Entry) => [e.kind, e.at, 'n' in e ? e.n : 'text' in e ? e.text : ''].join(' ')

/** 从头到尾一个对话，按时间排。你插的话留在原处，结果排在它下面。 */
export function Story(props: { order: Order; detail: Detail; pending?: { question: string; files?: string[]; at: number }; progress: JSX.Element }) {
  const c = useConsole()
  const o = () => props.order
  /** 开始和结果之间没人说话，就只写结果那一行。 */
  const list = createMemo(() => props.detail.story.filter((e, i, all) => { const next = all[i + 1]; return !(e.kind === 'start' && next?.kind === 'round' && next.n === e.n) }))
  const last = () => list().findLastIndex((e) => e.kind === 'round')
  /** 还没有结果的那一轮。详情晚一步到时找不到，进度先放在最后。 */
  const going = () => (o().live ? list().findLastIndex((e) => e.kind === 'start' && !list().some((r) => r.kind === 'round' && r.n === e.n)) : -1)
  const proofs = () => props.detail.shots.filter((s) => s.proof)
  const shots = () => props.detail.shots.filter((s) => !s.proof)
  const foot = (m: Of<'say'>) => m.seen ?? (m.channel === 'thread' && m.from !== 'reporter' ? tr`已发送给客户` : undefined)
  return (
    <section class="talk" aria-label={tr`对话`}>
      <Show when={shots().length}><Gallery shots={shots()} /></Show>
      <For each={list()} keyed={keyOf}>
        {(e, i) => (
          <>
            <Show when={e().kind === 'say' && (e() as Of<'say'>)}>
              {(m) => (
                <Message from={m().from} name={m().name} at={m().at} files={m().files} foot={foot(m())}>
                  <Show when={m().from === 'ai'} fallback={<p class="lines">{m().text}</p>}><Markdown text={m().text} /></Show>
                </Message>
              )}
            </Show>
            <Show when={e().kind === 'discuss' && (e() as Of<'discuss'>)}>{(m) => <Asked idea={o().idea} question={m().question} files={m().files} at={m().at} answer={m().answer} cost={m().cost} again={() => { if (!props.pending) void c.ask(o().id, m().question) }} />}</Show>
            <Show when={e().kind === 'judge' && (e() as Of<'judge'>)}>{(m) => <Judge entry={m()} />}</Show>
            <Show when={e().kind === 'round' && (e() as Of<'round'>)}>{(m) => <Round entry={m()} />}</Show>
            <Show when={e().kind === 'merged' && (e() as Of<'merged'>)}>{(m) => <Work text={tr`已并入 ${m().count} 项，保留对话和截图`}><Markdown text={m().text} /></Work>}</Show>
            <Show when={e().kind === 'start' && (e() as Of<'start'>)}>{(m) => <p class="work"><time>{clock(m().at)}</time> {m().n > 1 ? tr`AI 开始第 ${m().n} 轮处理` : tr`AI 开始处理`}</p>}</Show>
            <Show when={e().kind === 'gap' && (e() as Of<'gap'>)}>{(m) => <p class="work"><time>{clock(m().at)}</time> {m().text}</p>}</Show>
            <Show when={i() === last() && proofs().length}><Gallery shots={proofs()} /></Show>
            <Show when={i() === going()}>{props.progress}</Show>
          </>
        )}
      </For>
      <Show when={o().live && going() < 0}>{props.progress}</Show>
      <Show when={going() >= 0 && going() < list().length - 1}><p class="thinking" role="status"><i class="spin" />{tr`AI 处理中`}</p></Show>
      <Undo order={o()} />
      <Show when={props.pending}>{(p) => <Asked idea={o().idea} question={p().question} files={p().files} at={p().at} />}</Show>
    </section>
  )
}
