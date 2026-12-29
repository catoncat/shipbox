import { createSignal, For, Loading, onFlush, Show } from 'solid-js'
import { needContextMenu } from './context-actions'
import { bindContextMenu, onRowKeyDown, shouldIgnoreRowClick } from './context-menu'
import { Gallery } from './shots'
import { Discuss, Files, Message, PendingDiscuss } from './story'
import { AttachButton, AttachedList, createAttachments } from './attach'
import { splitPromptContent } from './decision-card'
import { Markdown } from './markdown'
import { clock, menuForNeed, money, since, useConsole } from './state'
import { accept, verbs } from './words'
import { BoardHeader } from './shell'
import type { Need, NeedDetail } from './types'
import { agentLocator, copyText, Icon, Long, Menu, onSwitch, TerminalCommand } from './ui'
import { tr } from './lang'

const groups: { id: Need['state']; name: string }[] = [{ id: 'ask', name: tr`待确认` }, { id: 'ready', name: tr`待开发` }, { id: 'raw', name: tr`待整理` }]

function List() {
  const c = useConsole()
  return (
    <section class="list" aria-label={tr`需求`}>
      <BoardHeader name={tr`需求池`} title={tr`需求池`} createKind="requirement" />
      <div class="scroll">
        <Loading fallback={<div class="empty slow">{tr`加载中`}</div>}>
          <Show when={c.needs().length} fallback={<div class="empty"><Icon name="check" size={30} /><b>{tr`暂无需求`}</b></div>}>
            <For each={groups}>
              {(g) => (
                <Show when={c.needs().some((n) => n.state === g.id)}>
                  <h2>{g.name}</h2>
                  <div class="rows">
                    <For each={c.needs().filter((n) => n.state === g.id).sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.at - a.at)} keyed={(n) => n.id}>
                      {(n) => (
                        <div
                          role="button"
                          tabindex={0}
                          class="row"
                          aria-current={c.need()?.id === n().id ? 'true' : undefined}
                          ref={(el) => bindContextMenu(el, () => needContextMenu(c, n()))}
                          onClick={() => { if (!shouldIgnoreRowClick()) c.open(n().id) }}
                          onKeyDown={(e) => onRowKeyDown(e, () => c.open(n().id))}
                        >
                          <strong data-selectable-text>{n().title}</strong><time>{since(n().at, c.now())}</time>
                          <small>{n().from}</small><em class={n().urgent ? 'wait' : 'quiet'}>{n().urgent ? tr`紧急` : n().topic ?? n().app}</em>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              )}
            </For>
          </Show>
        </Loading>
      </div>
    </section>
  )
}

/** 写一句话发出去。默认按这句话开始开发，也可以只问 AI。 */
function Say(props: { need: Need; id: string; hint: string; button?: string; allowDiscuss?: boolean; onAsk?: () => void }) {
  const c = useConsole()
  const [text, setText] = createSignal('')
  const isAsking = () => Boolean(c.askingFor(props.need.id) || (c.needDetail()?.id === props.need.id && c.needDetail()?.pendingDiscussion))
  const canDiscuss = () => Boolean(props.allowDiscuss && (props.need.can.includes('discuss') || isAsking()))
  const [to, setTo] = createSignal<'discuss' | 'note'>('note')
  onSwitch(() => props.need.id, () => { setText(''); files.clear(); setTo('note') })
  const activeTo = () => (canDiscuss() ? to() : 'note')
  const waitingAsk = () => activeTo() === 'discuss' && isAsking()
  const files = createAttachments()
  const hint = () => (waitingAsk() ? tr`AI 正在查看代码` : activeTo() === 'discuss' ? tr`问 AI 代码现状` : props.hint)
  return (
    <form class="composer" onDragOver={files.over} onDrop={files.drop} onPaste={files.paste} onSubmit={async (e) => {
      e.preventDefault()
      const body = text().trim()
      if (!body || waitingAsk()) return
      const { id } = props.need
      const action = activeTo()
      onFlush(() => setText(''))
      const sent = files.take(), picked = sent.map((f) => f.file)
      if (action === 'discuss') props.onAsk?.()
      if (await (action === 'discuss' ? c.ask(id, body, picked) : c.run(id, action, body, picked))) return files.free(sent)
      if (props.need.id !== id) return files.free(sent)
      setText(body)
      files.restore(sent)
    }}>
      <AttachedList of={files} />
      <Show when={files.refused()}><p class="danger" role="alert">{files.refused()}</p></Show>
      <Show when={canDiscuss()}>
        <Menu label={tr`发送对象`} class="target" side="up" trigger={<>{activeTo() === 'discuss' ? tr`问 AI` : verbs.develop.name}<Icon name="updown" size={12} /></>}>
          <button type="button" class="item" data-close onClick={() => setTo('discuss')}><span>{tr`问 AI`}<small>{tr`只读代码，仅负责人可见`}</small></span><Show when={activeTo() === 'discuss'}><Icon name="check" size={16} /></Show></button>
          <button type="button" class="item" data-close onClick={() => setTo('note')}><span>{verbs.develop.name}<small>{tr`发送后开始`}</small></span><Show when={activeTo() === 'note'}><Icon name="check" size={16} /></Show></button>
        </Menu>
      </Show>
      <input id={props.id} autocomplete="off" aria-label={hint()} placeholder={hint()} value={text()} onInput={(e) => setText(e.currentTarget.value)} />
      <AttachButton of={files} />
      <Show when={props.button} fallback={<button type="submit" class="send" aria-label={tr`发送`} disabled={!text().trim() || waitingAsk()}><Icon name="up" size={17} /></button>}>
        <button type="submit" class="primary" disabled={!text().trim() || waitingAsk()}>{props.button}</button>
      </Show>
    </form>
  )
}

function Extra(props: { detail: NeedDetail }) {
  const c = useConsole()
  const d = () => props.detail
  return (
    <>
      <Show when={d().research}><section><h2>{tr`方案调研`}</h2><Long text={d().research!} /></section></Show>
      <Show when={d().shots.length}><Gallery shots={d().shots} /></Show>
      <Show when={d().quotes.length}>
        <section><h2>{tr`原始反馈`}</h2><ul class="quotes"><For each={d().quotes} keyed={false}>{(q) => <li><p>{q().text}</p><Files names={q().files} /><small>{q().name} · {clock(q().at)}</small></li>}</For></ul></section>
      </Show>
      <Show when={d().related.length}>
        <section><h2>{tr`相关需求`}</h2><div class="group"><For each={d().related} keyed={(r) => r.id}>{(r) => <button type="button" class="line-row" onClick={() => c.open(r().id)}><span><strong>{r().title}</strong></span><Icon name="right" size={15} /></button>}</For></div></section>
      </Show>
    </>
  )
}

function Paper(props: { need: Need }) {
  const c = useConsole()
  const n = () => props.need
  const detail = () => { const d = c.needDetail(); return d?.id === n().id ? d : undefined }
  const thinking = () => { const name = c.busy()[n().id]; return name === 'digest' ? name : undefined }
  return (
    <div class="paper">
      <Show when={thinking()}><p class="typing"><i class="spin" />{tr`AI 整理中`}</p></Show>
      <Show when={n().terminal && !n().terminal!.started}><section><h2>{tr`在终端继续对话`}</h2><TerminalCommand of={n().terminal} say={c.say} /></section></Show>
      <Show when={n().state === 'ask'}>
        <section class="asks"><h2>{tr`待确认问题`}</h2>
          {(() => {
            const parts = () => splitPromptContent(n().question ?? '')
            return (
              <div class="ask">
                <div class="decision-body">
                  <Show when={parts().context}><div class="decision-context"><Markdown text={parts().context} /></div></Show>
                  <div class={parts().context ? 'decision-callout' : 'decision-main'}>
                    <Show when={parts().context}><p class="decision-kicker"><Icon name="alert" size={14} /><span>{tr`待决策点`}</span></p></Show>
                    <Markdown text={parts().focus} />
                  </div>
                </div>
                <div class="acts"><button type="button" class="primary" disabled={!!c.busy()[n().id]} onClick={() => c.run(n().id, 'note', accept)}>{accept}</button></div>
                <Say need={n()} id="answer" hint={tr`输入决定`} button={tr`提交`} />
              </div>
            )
          })()}
        </section>
      </Show>
      <Show when={n().goal}><section><h2>{tr`需求说明`}</h2><Long text={n().goal} /></section></Show>
      <Show when={n().state === 'raw' && !thinking()}>
        <Show when={n().can.includes('digest')}><section><button type="button" class="plain fit" onClick={() => c.run(n().id, 'digest')}>{tr`AI 整理`}</button></section></Show>
      </Show>
      <Loading on={n().id} fallback={<div class="empty slow">{tr`加载中`}</div>}>
        <Show when={detail()?.notes.length}>
          <section><h2>{tr`补充说明`}</h2><div class="talk">
            <For each={detail()!.notes} keyed={(x) => x.id}>{(x) => <Message from="owner" channel="note" name={tr`负责人`} at={x().at} files={x().files}><p>{x().text}</p></Message>}</For>
          </div></section>
        </Show>
        <Show when={detail()?.discussions.length || c.askingFor(n().id) || detail()?.pendingDiscussion}>
          <section><h2>{tr`问 AI 记录`}</h2><div class="talk">
            <For each={detail()?.discussions ?? []} keyed={(x) => x.id}>{(d) => <Discuss entry={d()} />}</For>
            <Show when={c.askingFor(n().id) ?? detail()?.pendingDiscussion}>{(p) => <PendingDiscuss question={p().question} files={p().files} at={p().at} />}</Show>
          </div></section>
        </Show>
        <Show when={detail()} fallback={<Show when={c.needError()}><p class="none">{tr`原始反馈加载失败：${c.needError()}`}</p></Show>}>{(d) => <Extra detail={d()} />}</Show>
      </Loading>
      <p class="none">{[n().app, n().topic, n().cost ? tr`费用 ${money(n().cost!)}` : ''].filter(Boolean).join(' · ')}</p>
    </div>
  )
}

/** 一条需求：待确认的问题、需求说明和原始反馈。 */
function Desk(props: { need: Need }) {
  const c = useConsole()
  let scroller: HTMLDivElement | undefined
  const scrollBottom = () => requestAnimationFrame(() => scroller?.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }))
  onSwitch(() => props.need.id, () => scroller?.scrollTo(0, 0))
  const ready = () => props.need.can.includes('develop') && !c.busy()[props.need.id]
  const copyLocator = async (need: Need) => {
    const ok = await copyText(agentLocator({ id: need.id, app: need.app, title: need.title }))
    c.say(ok ? { text: tr`已复制，可粘贴给 Agent` } : { text: tr`复制失败，请重试`, fail: true })
  }
  return (
    <main class="need">
      <header class="bar">
        <button type="button" class="round phone-only" aria-label={tr`返回`} onClick={c.close}><Icon name="back" size={22} /></button>
        <h1>{props.need.title}</h1>
        <Menu label={tr`更多操作`} class="round" trigger={<Icon name="more" size={20} />}>
          <button type="button" class="item" data-close onClick={() => void copyLocator(props.need)}><Icon name="copy" size={17} /><span>{tr`复制给本地 Agent`}</span></button>
          <For each={menuForNeed(props.need)}>
            {(name) => <button type="button" class={['item', { danger: name === 'drop' }]} data-close onClick={() => c.run(props.need.id, name)}><Icon name={verbs[name].icon} size={17} /><span>{verbs[name].name}</span></button>}
          </For>
        </Menu>
        <Show when={props.need.state !== 'ask'}><button type="button" class="primary" disabled={!ready()} onClick={() => c.start(props.need)}>{verbs.develop.name}</button></Show>
      </header>
      <div class="scroll" ref={(el) => { scroller = el }}><Paper need={props.need} /></div>
      <Show when={props.need.state !== 'ask'}><footer><Say need={props.need} id="tell" hint={tr`补充要求并开始开发`} allowDiscuss onAsk={scrollBottom} /></footer></Show>
    </main>
  )
}

export function NeedsPage() {
  const c = useConsole()
  return (
    <div class="needs" data-open={c.needOpen() ? '' : undefined}>
      <List />
      <Loading><Show when={c.need()} fallback={<main class="need"><div class="empty"><Icon name="layers" size={34} /><Show when={c.needs().length}><p>{tr`未选择需求`}</p></Show></div></main>}>{(n) => <Desk need={n()} />}</Show></Loading>
    </div>
  )
}
