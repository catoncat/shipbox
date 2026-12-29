import { createEffect, createMemo, createSignal, For, Loading, onFlush, onSettled, Show } from 'solid-js'
import { OWNER_AUTHOR } from './adapt'
import type { WorkOrderAction } from '@shipbox/daemon/client'
import { orderContextMenu } from './context-actions'
import { bindContextMenu, onRowKeyDown, shouldIgnoreRowClick } from './context-menu'
import { DecisionCard, hasDecisionCard } from './decision-card'
import { Resume, stuck } from './live'
import { AttachButton, AttachedList, createAttachments } from './attach'
import { Markdown } from './markdown'
import { about, clock, menuFor, money, railOf, showRail, span, toneOf, until, useConsole, verbFor } from './state'
import { accept, askToSplit, sourceIcon, stages, verbs } from './words'
import { Gallery } from './shots'
import { Story } from './story'
import type { Child, Detail, Live, Order, Part, Stage } from './types'
import { agentLocator, copyText, Guard, Icon, Long, Menu, onSwitch, TerminalCommand } from './ui'
import { tr } from './lang'
import { isPhoneLayout } from './viewport'

const stageName: Record<Stage, string> = { done: tr`完成`, now: tr`进行中#这一轮`, fail: tr`异常`, todo: tr`未开始`, skip: tr`跳过` }
const Rail = (props: { at: Stage[] }) => (
  <ol class="rail">
    <For each={props.at} keyed={false}>
      {(stage, i) => (
        <li class={stage()} aria-label={`${stages[i]}：${stageName[stage()]}`}>
          <i><Show when={stage() === 'done'}><Icon name="check" size={11} /></Show><Show when={stage() === 'fail'}><Icon name="x" size={11} /></Show></i><span>{stages[i]}</span>
        </li>
      )}
    </For>
  </ol>
)

/** AI 或系统留下的原文。要人确认时直接展开，其余收起。 */
const Note = (props: { order: Order }) => (
  <Show when={props.order.note}>
    {(note) => <Show when={props.order.gate !== 'owner'} fallback={<Markdown text={note()} />}><details class="logs"><summary>{tr`详细说明`}<Icon name="down" size={14} /></summary><Markdown text={note()} /></details></Show>}
  </Show>
)

/** 没有异常但需要处理的工单，主要操作是什么。 */
export function primaryActionOf(order: Order): WorkOrderAction | undefined {
  const asks = order.gate === 'owner'
  const name = ({
    queue: (['split', 'run'] as const).find((n) => order.can.includes(n)),
    held: (order.advised ? ['note'] as const : asks ? ['split', 'run'] as const : ['ship', 'run', order.gate === 'merge' ? 'close' : 'triage'] as const).find((n) => order.can.includes(n)),
    later: 'run' as const,
    hand: 'handback' as const,
    done: order.resolution === 'merged_only' ? 'ship' as const : undefined,
  } as Partial<Record<Order['state'], WorkOrderAction>>)[order.state]
  return name && order.can.includes(name) ? name : undefined
}

/** 当前状态、原因和下一步操作。 */
function Now(props: { order: Order }) {
  const c = useConsole()
  const fault = () => c.faults().find((f) => f.id === props.order.fault)
  const others = () => (fault()?.orders.length ?? 1) - 1
  const why = () => fault()?.apart.find((a) => a.id === props.order.id)?.why
  const next = createMemo(() => primaryActionOf(props.order))
  const inBody = () => hasDecisionCard(props.order)
  return (
    <section class={['now', toneOf(props.order)]}>
      <Show when={fault()} fallback={
        <Show when={!inBody()} fallback={
          <div><strong>{props.order.label}</strong><p>{props.order.gate === 'owner' ? tr`需要负责人决定` : tr`等待提交人回复`}</p></div>
        }>
          <>
            <div><strong>{props.order.label}</strong><Show when={props.order.now}><p>{props.order.now}</p></Show><TerminalCommand of={props.order.terminal} say={c.say} /><Note order={props.order} /></div>
            <Show when={next()} keyed>
              {(name) => <div class="acts">
                <button type="button" class="primary" disabled={!!c.busy()[props.order.id]} onClick={() => c.run(props.order.id, name, name === 'note' ? accept : undefined)}>{name === 'note' ? accept : verbFor(props.order, name)}</button>
                <Show when={props.order.state === 'hand' && !props.order.terminal && props.order.can.includes('takeover')}><button type="button" class="plain" onClick={() => c.run(props.order.id, 'takeover')}>{props.order.ended ? tr`重新接管` : tr`切换到窗口`}</button></Show>
                <Show when={props.order.gate !== 'owner' && props.order.gate}>{(gate) => <button type="button" class="plain" onClick={() => c.inspect(gate(), [props.order.app])}>{tr`自动化设置`}</button>}</Show>
              </div>}
            </Show>
          </>
        </Show>
      }>
        {(f) => (
          <>
            <div><strong>{f().title}</strong>
            <p>{[why() ?? (f().due ? tr`${until(f().due!, c.now())}重试` : f().text), others() && tr`另有 ${others()} 个工单受影响`].filter(Boolean).join(' · ')}</p>
            <Show when={f().error}><details class="logs"><summary>{tr`报错原文`}<Icon name="down" size={14} /></summary><code class="error">{f().error}</code></details></Show></div>
            <div class="acts">
              <Show when={f().fix}>{(fix) => <button type="button" class={stuck(f()) ? 'primary' : 'plain'} onClick={() => c.inspect(fix().node, f().apps)}>{fix().name}</button>}</Show>
              <Resume fault={f()} class={stuck(f()) ? 'plain' : 'primary'} />
            </div>
          </>
        )}
      </Show>
    </section>
  )
}

function Running(props: { order: Order }) {
  const c = useConsole()
  const live = (): Live => { const l = c.live(); return l?.id === props.order.id ? l : { id: '', steps: [], helpers: [], files: [] } }
  return (
    <section class="running">
      <ul class="plan"><For each={live().steps} keyed={false}>{(step) => <li class={step().state}><i><Show when={step().state === 'done'}><Icon name="check" size={14} /></Show></i>{step().title}</li>}</For></ul>
      <Show when={live().said ?? props.order.note}>{(said) => <div class="said"><Long text={said()} /></div>}</Show>
      <Show when={live().helpers.length}><h3>{tr`子代理`}</h3>
        <ul class="helpers"><For each={live().helpers} keyed={(h) => h.id}>{(h) => <li><i class={h().active ? 'spin' : 'over'} /><span>{h().last}</span><small>{tr`${h().steps} 步`} · {span(h().sec)}</small></li>}</For></ul>
      </Show>
      <Show when={live().files.length}><h3>{tr`改动文件`}</h3>
        <ul class="files"><For each={live().files} keyed={false}>{(f) => <li><b class={added(f().mark) ? 'add' : ''}>{added(f().mark) ? tr`新增` : f().mark === 'D' ? tr`删除` : tr`修改`}</b><code>{f().path}</code></li>}</For></ul>
      </Show>
    </section>
  )
}

/** 进行中的工单，状态和中止留在上面，步骤和改动放在处理记录末尾。 */
function RunningNow(props: { order: Order }) {
  const c = useConsole()
  return (
    <section class="now run">
      <header><i class="spin" /><strong>{props.order.round ? tr`第 ${props.order.round} 轮 · ` : ''}{props.order.label}</strong><time>{span((c.now() - props.order.at) / 1000)}</time></header>
      <Show when={props.order.can.includes('cancel')}><div class="acts"><button type="button" class="plain" disabled={!!c.busy()[props.order.id]} onClick={() => c.run(props.order.id, 'cancel')}>{verbs.cancel.name}</button></div></Show>
    </section>
  )
}

const added = (mark: string) => mark === 'A' || mark === '??'

/** 拆分后有哪些子工单，确认前先看这里。 */
const Plan = (props: { parts: Part[] }) => (
  <section><h2>{tr`拆分方案`}</h2>
    <ol class="group kids">
      <For each={props.parts} keyed={false}>
        {(part, i) => (
          <li>
            <i class="no">{i + 1}</i>
            <span>
              <strong>{part().title}</strong><Show when={part().accept}><small>{part().accept}</small></Show>
              <Show when={part().after.length}><small>{tr`「${part().after.join(tr`」「`)}」完成后开始`}</small></Show>
              <small class="paths"><For each={part().paths}>{(p) => <code>{p}</code>}</For></small>
            </span>
            <em>{part().kind}</em>
          </li>
        )}
      </For>
    </ol>
  </section>
)

function Children(props: { kids: Child[]; parallel: boolean }) {
  const c = useConsole()
  return (
    <details class="logs family"><summary>{tr`子工单 ${props.kids.filter((k) => k.state === 'done').length}/${props.kids.length} 已完成`}<Icon name="down" size={14} /><small>{props.parallel ? tr`同时处理` : tr`依次处理`}</small></summary>
      <ol class={['group kids chain', { apart: props.parallel }]}>
        <For each={props.kids} keyed={(k) => k.id}>
          {(kid) => (
            <li
              class={kid().state}
              ref={(el) => bindContextMenu(el, () => {
                const found = c.orders().find((o) => o.id === kid().id)
                return found ? orderContextMenu(c, found) : undefined
              })}
            >
              <div
                role="button"
                tabindex={0}
                class="kid-row"
                onClick={() => { if (!shouldIgnoreRowClick()) c.open(kid().id) }}
                onKeyDown={(e) => onRowKeyDown(e, () => c.open(kid().id))}
              >
                <i class="no"><Show when={kid().state === 'done'} fallback={kid().seq}><Icon name="check" size={12} /></Show></i>
                <span><strong>{kid().title}</strong><small class="paths"><For each={kid().paths}>{(p) => <code>{p}</code>}</For></small></span>
                <em>{c.orders().find((o) => o.id === kid().id)?.label ?? kid().label}</em>
              </div>
            </li>
          )}
        </For>
      </ol>
    </details>
  )
}

function Facts(props: { order: Order; detail: Detail }) {
  const c = useConsole()
  const d = () => props.detail
  const list = (...parts: (string | false | 0 | undefined)[]) => parts.filter(Boolean).join(' · ')
  const rows = (): Detail['facts'] => [
    ...(props.order.rawTitle ? [{ name: tr`报错原文`, value: props.order.rawTitle, copy: true }] : []),
    ...(props.order.person ? [{ name: tr`提交人`, value: props.order.person }] : []), { name: tr`项目`, value: props.order.app },
    { name: tr`费用`, value: list(props.order.cost === undefined ? d().unknownCosts ? tr`未记录` : '—' : about(props.order.cost), d().triage && tr`分诊 ${money(d().triage)}`, d().unknownCosts && props.order.cost !== undefined && tr`另有 ${d().unknownCosts} 轮未记录`, d().billed !== undefined && tr`Amp 实扣 $${d().billed!.toFixed(2)}`) },
    ...(d().spent.total === undefined ? [] : [{ name: tr`用时`, value: list(span(d().spent.total!), d().spent.work && tr`AI 执行 ${span(d().spent.work!)}`, d().spent.wait && tr`等待提交人 ${span(d().spent.wait!)}`) }]),
    ...(props.order.round ? [{ name: tr`轮次`, value: list(tr`${props.order.round} 轮`, d().rework && tr`返工 ${d().rework} 次`, d().retry && tr`重试 ${d().retry} 次`) }] : []),
    ...d().facts,
  ]
  return (
    <div class="facts">
      <dl>
        <For each={rows()} keyed={false}>
          {(fact) => <div><dt>{fact().name}</dt><dd><Show when={fact().copy} fallback={fact().value}><button type="button" title={tr`复制 ${fact().value}`} onClick={() => { void navigator.clipboard?.writeText(fact().value); c.say({ text: tr`已复制${fact().name}` }) }}><code>{fact().short ?? fact().value}</code></button></Show></dd></div>}
        </For>
      </dl>
      <Show when={props.detail.linked.length}><details class="logs linked"><summary>{tr`关联反馈`}<small>{tr`${props.detail.linked.length} 条`}</small></summary><For each={props.detail.linked} keyed={false}>{(m) => <p><small>{m().name} · {clock(m().at)}</small>{m().text}</p>}</For></details></Show>
      <Show when={props.detail.logs.length}><details class="logs"><summary>{tr`页面诊断`}<small>{tr`${props.detail.logs.length} 条`}</small></summary><For each={props.detail.logs} keyed={false}>{(line) => <code>{line()}</code>}</For></details></Show>
    </div>
  )
}

/** 上面一行只写最常看的几项，其余在「详情」里。 */
const summary = (order: Order, d?: Detail) => [
  order.person && tr`${order.person} 提交`, order.cost === undefined ? '' : about(order.cost), d?.spent.total !== undefined && span(d.spent.total), order.round && tr`${order.round} 轮`,
].filter(Boolean).join(' · ')

function Body(props: { order: Order; onFocusInput?: () => void }) {
  const c = useConsole()
  const pending = () => c.askingFor(props.order.id) ?? (c.detail()?.id === props.order.id ? c.detail()?.pendingDiscussion : undefined)
  return (
    <Show
      when={c.detail()?.id === props.order.id && c.detail()}
      fallback={
        <Show when={c.detailError()} fallback={<div class="empty slow">{tr`加载中`}</div>}>
          <div class="empty"><Icon name="alert" size={30} /><b>{c.detailError()}</b><button type="button" class="plain" onClick={c.reload}>{tr`重试`}</button></div>
        </Show>
      }
    >
      {(d) => (
        <div class="story">
          <Show when={d().shots.length}><Gallery shots={d().shots} /></Show>
          <Show when={d().story.length || pending()}><Story entries={d().story} pending={pending()} /></Show>
          <Show when={d().decided}><section><h2>{tr`AI 的取舍`}</h2><Markdown text={d().decided!} /></section></Show>
          <Show when={d().plan.length}><Plan parts={d().plan} /></Show>
          <Show when={hasDecisionCard(props.order)}><DecisionCard order={props.order} onFocusInput={props.onFocusInput} /></Show>
          <Show when={props.order.live}><Running order={props.order} /></Show>
        </div>
      )}
    </Show>
  )
}

/** 手机端单行状态条：默认收起顶部状态卡片与进度条，把首屏留给对话和 AI 回复。 */
function MobileStatusBar(props: { order: Order; detail?: Detail; open: boolean; onToggle: () => void }) {
  const c = useConsole()
  const fault = () => c.faults().find((f) => f.id === props.order.fault)
  const next = createMemo(() => primaryActionOf(props.order))
  const meta = () => {
    const o = props.order
    if (o.live) return [o.round ? tr`第 ${o.round} 轮` : '', span((c.now() - o.at) / 1000)].filter(Boolean).join(' · ')
    if (showRail(o)) return `${stages[o.stage]} ${o.stage + 1}/${stages.length}`
    return summary(o, props.detail)
  }
  return (
    <div class={['mobile-status phone-only', toneOf(props.order)]} data-open={props.open ? '' : undefined}>
      <button
        type="button"
        class="status-toggle"
        aria-expanded={props.open ? 'true' : 'false'}
        aria-label={props.open ? tr`收起状态和进度` : tr`展开状态和进度`}
        onClick={props.onToggle}
      >
        <Show when={props.order.live || props.order.state === 'run'} fallback={<i class={['dot', toneOf(props.order)]} />}><i class="spin" /></Show>
        <strong>{fault()?.title ?? props.order.label}</strong>
        <Show when={meta()}>{(m) => <small>{m()}</small>}</Show>
        <Icon name="down" size={14} />
      </button>
      <Show when={!props.open && !hasDecisionCard(props.order)}>
        <Show when={fault()} fallback={
          <Show when={props.order.live && props.order.can.includes('cancel')} fallback={
            <Show when={next()} keyed>
              {(name) => (
                <button type="button" class="primary compact-act" disabled={!!c.busy()[props.order.id]} onClick={() => c.run(props.order.id, name, name === 'note' ? accept : undefined)}>
                  {name === 'note' ? accept : verbFor(props.order, name)}
                </button>
              )}
            </Show>
          }>
            <button type="button" class="plain compact-act" disabled={!!c.busy()[props.order.id]} onClick={() => c.run(props.order.id, 'cancel')}>{verbs.cancel.name}</button>
          </Show>
        }>
          {(f) => <Resume fault={f()} class={stuck(f()) ? 'plain compact-act' : 'primary compact-act'} />}
        </Show>
      </Show>
    </div>
  )
}

/** 默认交给 AI 处理：写给停着的工单就开始，写给进行中的工单就补充进去。 */
function Composer(props: { order: Order; onAsk?: () => void; onFocus?: () => void }) {
  const c = useConsole()
  const [text, setText] = createSignal('')
  let field: HTMLTextAreaElement | undefined
  const syncHeight = () => {
    if (!field) return
    field.style.height = 'auto'
    field.style.height = `${field.scrollHeight}px`
  }
  const isAsking = () => Boolean(
    c.askingFor(props.order.id)
    || (c.detail()?.id === props.order.id && (c.detail()?.pendingDiscussion || c.detail()!.blocked.some((b) => b.name === 'discuss' && b.busy))),
  )
  const canDiscuss = () => props.order.can.includes('discuss') || isAsking()
  const canReply = () => Boolean(props.order.person && props.order.person !== OWNER_AUTHOR && props.order.can.includes('reply'))
  const [to, setTo] = createSignal<'discuss' | 'note' | 'reply'>('note')
  onSwitch(() => props.order.id, () => { setText(''); files.clear(); setTo('note'); if (field) field.style.height = '' })
  const targets = () => [
    'note' as const,
    ...(canDiscuss() ? (['discuss'] as const) : []),
    ...(canReply() ? (['reply'] as const) : []),
  ]
  const activeTo = () => {
    const t = to()
    return targets().includes(t) ? t : 'note'
  }
  const targetLabel = (t: 'discuss' | 'note' | 'reply') =>
    t === 'discuss' ? tr`问 AI` : t === 'note' ? tr`交给 AI 处理` : props.order.person!
  const targetNote = (t: 'discuss' | 'note' | 'reply') =>
    t === 'discuss' ? tr`只读代码，仅负责人可见`
      : t === 'note' ? (props.order.live ? tr`补充给进行中的 AI` : c.health().draining ? tr`等待 Shipbox 重启后开始` : tr`发送后开始处理`)
        : tr`发送给提交人`
  const waitingAsk = () => activeTo() === 'discuss' && isAsking()
  const files = createAttachments()
  const hint = () => waitingAsk()
    ? tr`AI 正在查看代码`
    : activeTo() === 'discuss'
      ? tr`问 AI 代码现状`
      : activeTo() === 'reply'
        ? tr`回复 ${props.order.person}`
        : props.order.state === 'done' ? tr`输入返工要求` : props.order.gate === 'owner' ? tr`输入决定` : tr`补充要求`
  return (
    <form class="composer composer-chat" onDragOver={files.over} onDrop={files.drop} onPaste={files.paste} onSubmit={async (e) => {
      e.preventDefault()
      const body = text().trim()
      if (!body || waitingAsk()) return
      const { id } = props.order
      const target = activeTo()
      onFlush(() => { setText(''); if (field) field.style.height = '' })
      // 等结果时可能已经换了一单，别把这句话放进另一单的输入框。
      const sent = files.take(), picked = sent.map((f) => f.file)
      if (target === 'discuss') props.onAsk?.()
      if (await (target === 'discuss' ? c.ask(id, body, picked) : c.run(id, target, body, picked))) return files.free(sent)
      if (props.order.id !== id) return files.free(sent)
      setText(body)
      files.restore(sent)
      requestAnimationFrame(syncHeight)
    }}>
      <AttachedList of={files} />
      <Show when={files.refused()}><p class="danger" role="alert">{files.refused()}</p></Show>
      <textarea
        ref={(el) => { field = el }}
        id="reply"
        rows={1}
        autocomplete="off"
        enterkeyhint="send"
        aria-label={hint()}
        placeholder={hint()}
        value={text()}
        onFocus={() => props.onFocus?.()}
        onInput={(e) => { setText(e.currentTarget.value); syncHeight() }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches) {
            e.preventDefault()
            e.currentTarget.form?.requestSubmit()
          }
        }}
      />
      <div class="composer-bar">
        <Show when={targets().length > 1}>
          <Menu label={tr`发送对象`} class="target" side="up" trigger={<>{targetLabel(activeTo())}<Icon name="updown" size={12} /></>}>
            <For each={targets()}>
              {(t) => <button type="button" class="item" data-close onClick={() => setTo(t)}><span>{targetLabel(t)}<small>{targetNote(t)}</small></span><Show when={activeTo() === t}><Icon name="check" size={16} /></Show></button>}
            </For>
          </Menu>
        </Show>
        <div class="composer-actions">
          <AttachButton of={files} />
          <button type="submit" class="send" aria-label={tr`发送`} disabled={!text().trim() || waitingAsk()}><Icon name="up" size={17} /></button>
        </div>
      </div>
    </form>
  )
}

/** 工单详情从右边滑出来，盖住一部分页面，左边的表还能点。 */
export function DetailPane() {
  const c = useConsole()
  let scroller: HTMLDivElement | undefined
  /** 停在末尾时跟着新内容走，往回翻看时不动。 */
  let follow = true
  const [away, setAway] = createSignal(false)
  const [topOpen, setTopOpen] = createSignal(false)
  const atEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 60
  const settle = () => { if (!scroller) return; if (follow) scroller.scrollTop = scroller.scrollHeight; setAway(!atEnd(scroller)) }
  const scrollBottom = () => { follow = true; requestAnimationFrame(settle) }
  let settleFrame = 0
  const sizes = new ResizeObserver(() => {
    if (settleFrame) return
    settleFrame = requestAnimationFrame(() => { settleFrame = 0; settle() })
  })
  onSettled(() => () => { if (settleFrame) cancelAnimationFrame(settleFrame); sizes.disconnect() })
  onSwitch(() => c.currentId(), scrollBottom)
  createEffect(() => c.currentId(), () => {
    setTopOpen(false)
  })
  const focusComposer = () => {
    const el = document.getElementById('reply')
    if (el instanceof HTMLTextAreaElement) {
      el.focus()
      el.scrollIntoView({ block: 'nearest' })
    }
  }
  const loaded = (id: string) => { const d = c.detail(); return d?.id === id ? d : undefined }
  const parent = createMemo(() => c.orders().find((o) => o.id === c.current()?.parent))
  const copyLocator = async (order: Order) => {
    const route = c.detail()?.id === order.id ? c.detail()?.facts.find((f) => f.name === tr`页面`)?.value : undefined
    const ok = await copyText(agentLocator({ id: order.id, app: order.app, title: order.title, route }))
    c.say(ok ? { text: tr`已复制，可粘贴给 Agent` } : { text: tr`复制失败，请重试`, fail: true })
  }
  return (
    <aside class="detail" aria-label={tr`工单详情`} data-open={c.opened() && c.currentId() ? '' : undefined}>
      <Guard back={c.close}><Loading>
        <Show when={c.current()}>
          {(order) => (
            <>
              <header class="bar">
                <button type="button" class="round" aria-label={tr`关闭`} onClick={c.close}><span class="phone-only"><Icon name="back" size={22} /></span><span class="wide-only"><Icon name="x" size={17} /></span></button>
                <p class="crumb wide-only"><Show when={parent()} fallback={<span class="crumb-src"><Icon name={sourceIcon[order().source]} size={14} />{order().app} · {tr(order().source)}</span>}>{(p) => <button type="button" onClick={() => c.open(p().id)}><Icon name="split" size={14} />{p().title}</button>}</Show></p>
                <div class="bar-title phone-only">
                  <strong>{order().title}</strong>
                  <small><Show when={parent()} fallback={`${order().app} · ${tr(order().source)}`}>{(p) => p().title}</Show></small>
                </div>
                <Menu label={tr`详情`} class="plain" trigger={tr`详情`}>
                  <Loading><Show when={loaded(order().id)} fallback={<p class="menu-note">{tr`加载中`}</p>}>{(d) => <Facts order={order()} detail={d()} />}</Show></Loading>
                </Menu>
                <Menu label={tr`更多操作`} class="round" trigger={<Icon name="more" size={20} />}>
                  <Show when={order().advised && order().can.includes('note')}>
                    <button type="button" class="item" data-close onClick={() => c.run(order().id, 'note', accept)}><Icon name="check" size={17} /><span>{accept}</span></button>
                  </Show>
                  <button type="button" class="item" data-close onClick={() => void copyLocator(order())}><Icon name="copy" size={17} /><span>{tr`复制给本地 Agent`}</span></button>
                  <For each={menuFor(order())}>
                    {(name) => <>
                      <button type="button" class={['item', { danger: name === 'drop' || name === 'cancel' }]} data-close onClick={() => c.run(order().id, name)}><Icon name={verbs[name].icon} size={17} /><span>{verbFor(order(), name)}</span></button>
                      <Show when={name === 'run' && !order().can.includes('split') && !order().round && !order().parent}>
                        <button type="button" class="item" data-close onClick={() => {
                          void c.run(order().id, 'note', askToSplit)
                        }}><Icon name="split" size={17} /><span>{tr`生成拆分方案`}</span></button>
                      </Show>
                    </>}
                  </For>
                  <Loading><Show when={c.detail()?.id === order().id && c.detail()!.blocked.find((b) => b.name === 'run')}>{(b) => <p class="menu-note">{b().why}</p>}</Show></Loading>
                </Menu>
              </header>
              <MobileStatusBar order={order()} detail={loaded(order().id)} open={topOpen()} onToggle={() => setTopOpen((v) => !v)} />
              <div class="top" data-open={topOpen() ? '' : undefined}>
                <h1>{order().title}</h1>
                <Show when={order().rawTitle}>{(raw) => <code class="raw-title">{raw()}</code>}</Show>
                <Loading fallback={<p class="sum">{summary(order())}</p>}><p class="sum">{summary(order(), loaded(order().id))}</p></Loading>
                <Show when={order().live} fallback={<Show when={!hasDecisionCard(order())}><Now order={order()} /></Show>}><RunningNow order={order()} /></Show>
                <Show when={showRail(order())}><Rail at={railOf(order())} /></Show>
                <Loading><Show when={loaded(order().id)?.children.length ? loaded(order().id) : undefined}>{(d) => <Children kids={d().children} parallel={d().parallel} />}</Show></Loading>
              </div>
              <div class="scroll" ref={(el) => { sizes.disconnect(); scroller = el; sizes.observe(el) }} onScroll={(e) => { follow = atEnd(e.currentTarget); setAway(!follow) }}
                onClick={(e) => { if ((e.target as Element).closest('summary, .more')) follow = false }}>
                <div ref={(el) => sizes.observe(el)}><Loading on={c.currentId()} fallback={<div class="empty slow">{tr`加载中`}</div>}><Body order={order()} onFocusInput={focusComposer} /></Loading></div>
              </div>
              <footer><Show when={away()}><button type="button" class="latest" onClick={scrollBottom}>{tr`回到最新`}</button></Show><Composer order={order()} onAsk={scrollBottom} onFocus={() => { if (isPhoneLayout()) setTopOpen(false) }} /></footer>
            </>
          )}
        </Show>
      </Loading></Guard>
    </aside>
  )
}
