import { createMemo, createSignal, For, Loading, onFlush, Show } from 'solid-js'
import { OWNER_AUTHOR } from './adapt'
import type { WorkOrderAction } from '@shipbox/daemon/client'
import { Resume } from './live'
import { AttachButton, AttachedList, createAttachments } from './attach'
import { about, clock, menuFor, money, railOf, showRail, span, toneOf, until, useConsole, verbFor } from './state'
import { stages, verbs } from './words'
import { Gallery } from './shots'
import { Story } from './story'
import type { Child, Detail, Live, Order, Part, Stage } from './types'
import { agentLocator, copyText, Guard, Icon, Long, Menu, onSwitch } from './ui'

const stageName: Record<Stage, string> = { done: '完成', now: '进行中', fail: '异常', todo: '未开始', skip: '跳过' }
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
    {(note) => <Show when={props.order.gate !== 'owner'} fallback={<p class="lines">{note()}</p>}><details class="logs"><summary>详细说明</summary><p class="lines">{note()}</p></details></Show>}
  </Show>
)

/** 当前状态、原因和下一步操作。 */
function Now(props: { order: Order }) {
  const c = useConsole()
  const fault = () => c.faults().find((f) => f.id === props.order.fault)
  const others = () => (fault()?.orders.length ?? 1) - 1
  const why = () => fault()?.apart.find((a) => a.id === props.order.id)?.why
  /** 待确认的工单先回答问题。上线收在菜单里，不放在问题旁边。 */
  const asks = () => props.order.gate === 'owner'
  /** 没有异常但需要处理的工单，主要操作是什么。 */
  const next = createMemo((): WorkOrderAction | undefined => { const name = ({ held: (['split', 'ship', 'run', 'triage'] as const).find((name) => !(asks() && name === 'ship') && props.order.can.includes(name)), later: 'wake' as const, hand: 'handback' as const } as Partial<Record<Order['state'], WorkOrderAction>>)[props.order.state]; return name && props.order.can.includes(name) ? name : undefined })
  return (
    <section class={['now', toneOf(props.order)]}>
      <Show when={fault()} fallback={<>
        <strong>{props.order.label}</strong><Show when={props.order.now}><p>{props.order.now}</p></Show><Note order={props.order} />
        <Show when={next()} keyed>
          {(name) => <div class="acts">
            <button type="button" class={asks() && name !== 'split' ? 'plain' : 'primary'} disabled={!!c.busy()[props.order.id]} onClick={() => c.run(props.order.id, name)}>{verbFor(props.order, name)}</button>
            <Show when={props.order.state === 'hand' && props.order.can.includes('takeover')}><button type="button" class="plain" onClick={() => c.run(props.order.id, 'takeover')}>切换到窗口</button></Show>
            <Show when={props.order.gate !== 'owner' && props.order.gate}>{(gate) => <button type="button" class="plain" onClick={() => c.inspect(gate(), [props.order.app])}>自动化设置</button>}</Show>
          </div>}
        </Show>
      </>}>
        {(f) => (
          <>
            <strong>{f().title}</strong>
            <p>{[why() ?? (f().due ? `${until(f().due!, c.now())}重试` : f().text), others() && `另有 ${others()} 个工单受影响`].filter(Boolean).join(' · ')}</p>
            <Show when={f().error}><code class="error">{f().error}</code></Show>
            <div class="acts">
              <Show when={f().fix}>{(fix) => <button type="button" class="primary" onClick={() => c.inspect(fix().node, f().apps)}>{fix().name}</button>}</Show>
              <Resume fault={f()} class={f().fix ? 'plain' : 'primary'} />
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
      <header><i class="spin" /><strong>{props.order.round ? `第 ${props.order.round} 轮 · ` : ''}{props.order.label}</strong><time>{span((c.now() - props.order.at) / 1000)}</time></header>
      <ul class="plan"><For each={live().steps} keyed={false}>{(step) => <li class={step().state}><i><Show when={step().state === 'done'}><Icon name="check" size={14} /></Show></i>{step().title}</li>}</For></ul>
      <Show when={live().said ?? props.order.note}>{(said) => <div class="said"><Long text={said()} /></div>}</Show>
      <Show when={live().helpers.length}><h3>子代理</h3>
        <ul class="helpers"><For each={live().helpers} keyed={(h) => h.id}>{(h) => <li><i class={h().active ? 'spin' : 'over'} /><span>{h().last}</span><small>{h().steps} 步 · {span(h().sec)}</small></li>}</For></ul>
      </Show>
      <Show when={live().files.length}><h3>改动文件</h3>
        <ul class="files"><For each={live().files} keyed={false}>{(f) => <li><b class={added(f().mark) ? 'add' : ''}>{added(f().mark) ? '新增' : f().mark === 'D' ? '删除' : '修改'}</b><code>{f().path}</code></li>}</For></ul>
      </Show>
    </section>
  )
}

const added = (mark: string) => mark === 'A' || mark === '??'

/** 拆分后有哪些子工单，确认前先看这里。 */
const Plan = (props: { parts: Part[] }) => (
  <section><h2>拆分方案</h2>
    <ol class="group kids">
      <For each={props.parts} keyed={false}>
        {(part, i) => (
          <li>
            <i class="no">{i + 1}</i>
            <span>
              <strong>{part().title}</strong><Show when={part().accept}><small>{part().accept}</small></Show>
              <Show when={part().after.length}><small>「{part().after.join('」「')}」完成后开始</small></Show>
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
    <section><h2>子工单<span>{props.parallel ? '同时处理' : '依次处理'}</span></h2>
      <ol class={['group kids chain', { apart: props.parallel }]}>
        <For each={props.kids} keyed={(k) => k.id}>
          {(kid) => (
            <li class={kid().state}>
              <button type="button" onClick={() => c.open(kid().id)}>
                <i class="no"><Show when={kid().state === 'done'} fallback={kid().seq}><Icon name="check" size={12} /></Show></i>
                <span><strong>{kid().title}</strong><small class="paths"><For each={kid().paths}>{(p) => <code>{p}</code>}</For></small></span>
                <em>{c.orders().find((o) => o.id === kid().id)?.label ?? kid().label}</em>
              </button>
            </li>
          )}
        </For>
      </ol>
    </section>
  )
}

function Facts(props: { order: Order; detail: Detail }) {
  const c = useConsole()
  const rows = (): Detail['facts'] => [...(props.order.person ? [{ name: '提交人', value: props.order.person }] : []), { name: '项目', value: props.order.app }, ...props.detail.facts]
  return (
    <div class="facts">
      <dl>
        <For each={rows()} keyed={false}>
          {(fact) => <div><dt>{fact().name}</dt><dd><Show when={fact().copy} fallback={fact().value}><button type="button" title={`复制 ${fact().value}`} onClick={() => { void navigator.clipboard?.writeText(fact().value); c.say({ text: `已复制${fact().name}` }) }}><code>{fact().short ?? fact().value}</code></button></Show></dd></div>}
        </For>
      </dl>
      <Show when={props.detail.linked.length}><details class="logs linked"><summary>关联反馈<small>{props.detail.linked.length} 条</small></summary><For each={props.detail.linked} keyed={false}>{(m) => <p><small>{m().name} · {clock(m().at)}</small>{m().text}</p>}</For></details></Show>
      <Show when={props.detail.logs.length}><details class="logs"><summary>页面诊断<small>{props.detail.logs.length} 条</small></summary><For each={props.detail.logs} keyed={false}>{(line) => <code>{line()}</code>}</For></details></Show>
    </div>
  )
}

function Meters(props: { order: Order; detail: Detail }) {
  const d = () => props.detail
  const redo = () => [d().rework && `返工 ${d().rework} 次`, d().retry && `重试 ${d().retry} 次`].filter(Boolean).join(' · ')
  const costs = () => [d().triage && `分诊 ${money(d().triage)}`, d().unknownCosts && props.order.cost !== undefined && `另有 ${d().unknownCosts} 轮未记录`, d().billed !== undefined && `Amp 实扣 $${d().billed!.toFixed(2)}`].filter(Boolean).join(' · ')
  return (
    <dl class="meters">
      <div><dt>费用</dt><dd>{props.order.cost === undefined ? d().unknownCosts ? '未记录' : '—' : about(props.order.cost)}</dd><small>{costs()}</small></div>
      <div><dt>用时</dt><dd>{d().spent.total === undefined ? '—' : span(d().spent.total!)}</dd><small>{[d().spent.work && `AI 执行 ${span(d().spent.work!)}`, d().spent.wait && `等待提交人 ${span(d().spent.wait!)}`].filter(Boolean).join(' · ')}</small></div>
      <div><dt>轮次</dt><dd>{props.order.round ? `${props.order.round} 轮` : '—'}</dd><small>{redo()}</small></div>
    </dl>
  )
}

function Body(props: { order: Order }) {
  const c = useConsole()
  const pending = () => c.askingFor(props.order.id) ?? (c.detail()?.id === props.order.id ? c.detail()?.pendingDiscussion : undefined)
  return (
    <Show when={c.detail()?.id === props.order.id && c.detail()} fallback={<div class="empty"><Icon name="alert" size={30} /><b>{c.detailError()}</b><button type="button" class="plain" onClick={c.reload}>重试</button></div>}>
      {(d) => (
        <div class="page">
          <div class="story">
            <Show when={showRail(props.order)}><Rail at={railOf(props.order)} /></Show>
            <Show when={props.order.live} fallback={<Now order={props.order} />}><Running order={props.order} /></Show>
            <Meters order={props.order} detail={d()} />
            <Show when={d().plan.length}><Plan parts={d().plan} /></Show>
            <Show when={d().children.length}><Children kids={d().children} parallel={d().parallel} /></Show>
            <Show when={d().shots.length}><Gallery shots={d().shots} /></Show>
            <Show when={d().story.length || pending()}><Story entries={d().story} pending={pending()} /></Show>
          </div>
          <Facts order={props.order} detail={d()} />
        </div>
      )}
    </Show>
  )
}

/** 待确认、待补充、已搁置且支持只读调查时默认问 AI；否则交给 AI 处理。 */
function Composer(props: { order: Order; onAsk?: () => void }) {
  const c = useConsole()
  const [text, setText] = createSignal('')
  const isAsking = () => Boolean(
    c.askingFor(props.order.id)
    || (c.detail()?.id === props.order.id && (c.detail()?.pendingDiscussion || c.detail()!.blocked.some((b) => b.name === 'discuss' && b.why.includes('稍候')))),
  )
  const canDiscuss = () => props.order.can.includes('discuss') || isAsking()
  const canReply = () => Boolean(props.order.person && props.order.person !== OWNER_AUTHOR && props.order.can.includes('reply'))
  const defaultTarget = (): 'discuss' | 'note' =>
    canDiscuss() && (props.order.state === 'held' || props.order.state === 'reply' || props.order.state === 'later')
      ? 'discuss'
      : 'note'
  const [to, setTo] = createSignal<'discuss' | 'note' | 'reply'>(defaultTarget())
  onSwitch(() => props.order.id, () => { setText(''); files.clear(); setTo(defaultTarget()) })
  const targets = () => [
    ...(canDiscuss() ? (['discuss'] as const) : []),
    'note' as const,
    ...(canReply() ? (['reply'] as const) : []),
  ]
  const activeTo = () => {
    const t = to()
    return targets().includes(t) ? t : defaultTarget()
  }
  const targetLabel = (t: 'discuss' | 'note' | 'reply') =>
    t === 'discuss' ? '问 AI' : t === 'note' ? '交给 AI 处理' : props.order.person!
  const targetNote = (t: 'discuss' | 'note' | 'reply') =>
    t === 'discuss' ? '只读代码，仅负责人可见'
      : t === 'note' ? (props.order.live ? '补充给进行中的 AI' : '交代 AI 开始处理')
        : '发送给提交人'
  const waitingAsk = () => activeTo() === 'discuss' && isAsking()
  const files = createAttachments()
  /** 问 AI 只读代码，看不到附件。 */
  const unsendable = () => activeTo() === 'discuss' && files.list().length > 0
  const why = () => files.refused() || (unsendable() ? '问 AI 不支持附件' : '')
  const hint = () => waitingAsk()
    ? 'AI 正在查看代码'
    : activeTo() === 'discuss'
      ? '问 AI 代码现状'
      : activeTo() === 'reply'
        ? `回复 ${props.order.person}`
        : props.order.state === 'done' ? '输入返工要求' : '补充说明'
  return (
    <form class="composer" onDragOver={files.over} onDrop={files.drop} onPaste={files.paste} onSubmit={async (e) => {
      e.preventDefault()
      const body = text().trim()
      if (!body || waitingAsk() || unsendable()) return
      const { id } = props.order
      const target = activeTo()
      onFlush(() => setText(''))
      if (target === 'discuss') {
        props.onAsk?.()
        if (!(await c.ask(id, body)) && props.order.id === id) setText(body)
        return
      }
      // 等结果时可能已经换了一单，别把这句话放进另一单的输入框。
      const sent = files.take()
      if (await c.run(id, target, body, sent.map((f) => f.file))) return files.free(sent)
      if (props.order.id !== id) return files.free(sent)
      setText(body)
      files.restore(sent)
    }}>
      <AttachedList of={files} />
      <Show when={why()}><p class="danger" role="alert">{why()}</p></Show>
      <Show when={targets().length > 1}>
        <Menu label="发送对象" class="target" side="up" trigger={<>{targetLabel(activeTo())}<Icon name="updown" size={12} /></>}>
          <For each={targets()}>
            {(t) => <button type="button" class="item" data-close onClick={() => setTo(t)}><span>{targetLabel(t)}<small>{targetNote(t)}</small></span><Show when={activeTo() === t}><Icon name="check" size={16} /></Show></button>}
          </For>
        </Menu>
      </Show>
      <input id="reply" autocomplete="off" aria-label={hint()} placeholder={hint()} value={text()} onInput={(e) => setText(e.currentTarget.value)} />
      <Show when={activeTo() !== 'discuss'}><AttachButton of={files} /></Show>
      <button type="submit" class="send" aria-label="发送" disabled={!text().trim() || waitingAsk() || unsendable()}><Icon name="up" size={17} /></button>
    </form>
  )
}

const askToSplit = '拆分成多个子工单，先查看代码，不做修改，只给出拆分方案'

/** 工单详情从右边滑出来，盖住一部分页面，左边的表还能点。 */
export function DetailPane() {
  const c = useConsole()
  let scroller: HTMLDivElement | undefined
  const scrollBottom = () => requestAnimationFrame(() => scroller?.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }))
  onSwitch(() => c.currentId(), () => scroller?.scrollTo(0, 0))
  const parent = createMemo(() => c.orders().find((o) => o.id === c.current()?.parent))
  const copyLocator = async (order: Order) => {
    const route = c.detail()?.id === order.id ? c.detail()?.facts.find((f) => f.name === '页面')?.value : undefined
    const ok = await copyText(agentLocator({ id: order.id, app: order.app, title: order.title, route }))
    c.say(ok ? { text: '已复制，可粘贴给 Agent' } : { text: '复制失败，请重试', fail: true })
  }
  return (
    <aside class="detail" aria-label="工单详情" data-open={c.opened() && c.currentId() ? '' : undefined}>
      <Guard back={c.close}><Loading>
        <Show when={c.current()}>
          {(order) => (
            <>
              <header class="bar">
                <button type="button" class="round" aria-label="关闭" onClick={c.close}><span class="phone-only"><Icon name="back" size={22} /></span><span class="wide-only"><Icon name="x" size={17} /></span></button>
                <p class="crumb"><Show when={parent()} fallback={`${order().app} · ${order().source}`}>{(p) => <button type="button" onClick={() => c.open(p().id)}><Icon name="split" size={14} />{p().title}</button>}</Show></p>
                <Menu label="更多操作" class="round" trigger={<Icon name="more" size={20} />}>
                  <button type="button" class="item" data-close onClick={() => void copyLocator(order())}><Icon name="copy" size={17} /><span>复制给本地 Agent</span></button>
                  <For each={menuFor(order())}>
                    {(name) => <>
                      <button type="button" class={['item', { danger: name === 'drop' || name === 'cancel' }]} data-close onClick={() => c.run(order().id, name)}><Icon name={verbs[name].icon} size={17} /><span>{verbFor(order(), name)}</span></button>
                      <Show when={name === 'run' && !order().can.includes('split') && !order().round && !order().parent}>
                        <button type="button" class="item" data-close onClick={() => {
                          if (order().can.includes('discuss')) { scrollBottom(); void c.ask(order().id, askToSplit) }
                          else void c.run(order().id, 'note', askToSplit)
                        }}><Icon name="split" size={17} /><span>生成拆分方案</span></button>
                      </Show>
                    </>}
                  </For>
                  <Loading><Show when={c.detail()?.id === order().id && c.detail()!.blocked.find((b) => b.name === 'run')}>{(b) => <p class="menu-note">{b().why}</p>}</Show></Loading>
                </Menu>
              </header>
              <div class="scroll" ref={(el) => { scroller = el }}>
                <h1>{order().title}</h1>
                <Loading on={c.currentId()} fallback={<div class="empty slow">加载中</div>}><Body order={order()} /></Loading>
              </div>
              <footer><Composer order={order()} onAsk={scrollBottom} /></footer>
            </>
          )}
        </Show>
      </Loading></Guard>
    </aside>
  )
}
