import { For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { about, clock, money, span } from './state'
import { Markdown } from './markdown'
import type { Delivery, Entry, SayChannel, SayFrom } from './types'
import { Icon } from './ui'
import { tr } from './lang'

type Of<K extends Entry['kind']> = Extract<Entry, { kind: K }>

const Try = (props: { d: Delivery }) => (
  <li>
    <span class="trail"><For each={props.d.stages} keyed={false}>{(s) => <i class={s()[1]}>{s()[0]}</i>}</For></span>
    <em class={props.d.tone}>{props.d.label}</em><code>{props.d.sha}</code>
  </li>
)

/** 一轮的结果：AI 的话直接显示，耗时、费用和交付过程收在下面一行。 */
function Round(props: { entry: Of<'round'>; open: boolean }) {
  const e = () => props.entry
  return (
    <>
    <Show when={e().note}>{(note) => <Message from="ai" channel="result" name="AI" at={e().at}><Markdown text={note()} /></Message>}</Show>
    <details class="round-card" open={props.open}>
      <summary>
        <i class={['dot', e().tone]} />
        <strong>{tr`第 ${e().n} 轮`}<span>{e().trigger}</span></strong>
        <em class={e().tone}>{e().outcome}</em>
        <small>{[e().sec && span(e().sec!), e().cost !== undefined && about(e().cost!), e().billed !== undefined && tr`Amp 实扣 $${e().billed!.toFixed(2)}`, e().unknownCost && tr`费用未记录`].filter(Boolean).join(' · ')}</small>
        <Icon name="down" size={15} />
      </summary>
      <div>
        <Show when={e().error}><code class="error">{e().error}</code></Show>
        <Show when={e().deliveries.length}><ul class="tries"><For each={e().deliveries} keyed={(d) => d.sha}>{(d) => <Try d={d()} />}</For></ul></Show>
        <small>{[tr`${clock(e().at)} 结束`, e().model].filter(Boolean).join(' · ')}</small>
      </div>
    </details>
    </>
  )
}

/** 分诊是 AI 写给 AI 的记录，默认收起。 */
const Judge = (props: { entry: Of<'judge'> }) => (
  <details class="round-card">
    <summary><i class="dot quiet" /><strong>{tr`分诊`}</strong><small>{props.entry.cost ? money(props.entry.cost) : ''}</small><Icon name="down" size={15} /></summary>
    <div class="judge">
      <Markdown text={props.entry.text} />
      <Show when={props.entry.accept.length}><h3>{tr`验收标准`}</h3><ul><For each={props.entry.accept}>{(line) => <li><Icon name="check" size={13} />{line}</li>}</For></ul></Show>
      <small>{props.entry.model}</small>
    </div>
  </details>
)

const speaker = (from: SayFrom, name: string) => from === 'owner' ? tr`负责人` : from === 'ai' ? 'AI' : name;
const channelName = (from: SayFrom, channel: SayChannel) =>
  from === 'reporter' ? tr`提交人`
    : channel === 'report' ? tr`新建内容 · 仅负责人可见`
    : channel === 'thread' ? (from === 'shipbox' ? tr`自动回复提交人` : tr`回复提交人`)
      : channel === 'note' ? tr`补充说明 · 仅负责人可见`
        : channel === 'discuss' ? tr`问 AI · 仅负责人可见`
          : channel === 'result' ? tr`处理结果`
          : tr`仅负责人可见`;

export const Files = (props: { names?: string[] }) => <For each={props.names ?? []} keyed={false}>{(f) => <span class="file"><Icon name="file" size={14} />{f()}</span>}</For>

/** 一条对话记录：负责人靠右，其他人靠左；说话人和可见范围仍用文字标明。 */
export function Message(props: { from: SayFrom; channel: SayChannel; name?: string; at?: number; files?: string[]; seen?: string; children: JSX.Element }) {
  return (
    <article class="msg" data-from={props.from} data-channel={props.channel}>
      <span class="avatar"><Icon name={props.from === 'shipbox' ? 'box' : props.from === 'ai' ? 'bulb' : 'user'} size={14} /></span>
      <div class="body">
        <header>
          <strong>{speaker(props.from, props.name ?? '')}</strong>
          <span class="channel">{channelName(props.from, props.channel)}</span>
          <Show when={props.at}><time>{clock(props.at!)}</time></Show>
        </header>
        <div class="bubble">{props.children}</div>
        <Files names={props.files} />
        <Show when={props.seen}><small class="seen">{props.seen}</small></Show>
      </div>
    </article>
  )
}

/** 负责人与 AI 的只读问答，仅负责人可见。 */
export function Discuss(props: { entry: { at: number; question: string; files?: string[]; answer: string; model?: string; cost?: number } }) {
  const e = () => props.entry
  const meta = () => [e().cost !== undefined && about(e().cost!), e().model].filter(Boolean).join(' · ')
  return (
    <div class="discuss">
      <Message from="owner" channel="discuss" name={tr`负责人`} at={e().at} files={e().files}><p class="lines">{e().question}</p></Message>
      <Message from="ai" channel="answer" name="AI">
        <Markdown text={e().answer} />
        <Show when={meta()}><small>{meta()}</small></Show>
      </Message>
    </div>
  )
}

export const PendingDiscuss = (props: { question: string; files?: string[]; at: number }) => (
  <div class="discuss">
    <Message from="owner" channel="discuss" name={tr`负责人`} at={props.at} files={props.files}><p class="lines">{props.question}</p></Message>
    <Message from="ai" channel="answer" name="AI">
      <div class="thinking" role="status">
        <i class="spin" />
        <span>{tr`AI 正在查看代码`}</span>
      </div>
    </Message>
  </div>
)

/** 对话、分诊和每一轮处理按时间排在一起。实时进度跟着这一轮的开始，之后插的话排在它下面。 */
export function Story(props: { entries: Entry[]; pending?: { question: string; files?: string[]; at: number }; live: boolean; progress: JSX.Element }) {
  const last = () => props.entries.findLastIndex((e) => e.kind === 'round')
  /** 还没有结果的那一轮。详情晚一步到时找不到，进度先放在最后。 */
  const going = () => props.live ? props.entries.findLastIndex((e) => e.kind === 'start' && !props.entries.some((r) => r.kind === 'round' && r.n === e.n)) : -1
  return (
    <section class="talk">
      <h2>{tr`处理记录`}</h2>
      <For each={props.entries} keyed={false}>
        {(e, i) => (
          <>
            <Show when={e().kind === 'say' && (e() as Of<'say'>)}>
              {(m) => (
                <Message from={m().from} channel={m().channel} name={m().name} at={m().at} files={m().files} seen={m().seen}>
                  <Show when={m().from === 'shipbox' || m().from === 'ai'} fallback={<p class="lines">{m().text}</p>}>
                    <Markdown text={m().text} />
                  </Show>
                </Message>
              )}
            </Show>
            <Show when={e().kind === 'discuss' && (e() as Of<'discuss'>)}>{(m) => <Discuss entry={m()} />}</Show>
            <Show when={e().kind === 'judge' && (e() as Of<'judge'>)}>{(m) => <Judge entry={m()} />}</Show>
            <Show when={e().kind === 'round' && (e() as Of<'round'>)}>{(m) => <Round entry={m()} open={i === last() && !!m().error} />}</Show>
            <Show when={e().kind === 'start' && (e() as Of<'start'>)}>{(m) => <p class="gap"><time>{clock(m().at)}</time> {tr`开始第 ${m().n} 轮处理`}</p>}</Show>
            <Show when={i === going()}>{props.progress}</Show>
            <Show when={e().kind === 'gap' && (e() as Of<'gap'>)}>{(m) => <p class="gap"><time>{clock(m().at)}</time> {m().text}</p>}</Show>
          </>
        )}
      </For>
      <Show when={props.live && going() < 0}>{props.progress}</Show>
      <Show when={going() >= 0 && going() < props.entries.length - 1}><p class="thinking" role="status"><i class="spin" />{tr`AI 处理中`}</p></Show>
      <Show when={props.pending}>{(p) => <PendingDiscuss question={p().question} files={p().files} at={p().at} />}</Show>
    </section>
  )
}
