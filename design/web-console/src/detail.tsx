import { createEffect, createMemo, createSignal, For, Loading, onFlush, Show } from 'solid-js'
import { actionsFor, money, railOf, span, stages, toneOf, until, useConsole, verbFor, verbs } from './state'
import { Gallery } from './shots'
import { Story } from './story'
import type { Child, Detail, Order, Stage } from './types'
import { Icon, Menu } from './ui'

const stageName: Record<Stage, string> = { done: '完成', now: '进行中', fail: '停在这里', todo: '还没开始', skip: '不需要' }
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

/** 停在哪、Shipbox 接下来会怎么做、你能点哪一下。 */
function Now(props: { order: Order }) {
  const c = useConsole()
  const fault = () => c.faults().find((f) => f.id === props.order.fault)
  const others = () => c.orders.filter((o) => o.fault && o.fault === props.order.fault && o.id !== props.order.id).length
  return (
    <section class={['now', toneOf(props.order)]}>
      <Show when={fault()} fallback={<>
        <strong>{props.order.label}</strong><p>{props.order.now}</p>
        <Show when={props.order.state === 'hand'}><div class="acts"><button type="button" class="primary" onClick={() => c.run(props.order.id, 'handback')}>交还给 AI</button><button type="button" class="plain" onClick={() => c.say({ text: '已跳到接手窗口' })}>跳到窗口</button></div></Show>
        <Show when={props.order.state === 'later'}><div class="acts"><button type="button" class="primary" onClick={() => c.run(props.order.id, 'wake')}>放回来做</button></div></Show>
      </>}>
        {(f) => (
          <>
            <strong>{f().title}</strong>
            <p>{f().text}<Show when={f().due}> 下一次在 {until(f().due!, c.now())}。</Show><Show when={others()}> 还有 {others()} 单也在等。</Show></p>
            <div class="acts">
              <Show when={f().fix}>{(fix) => <button type="button" class="primary" onClick={() => c.inspect(fix().node)}>{fix().name}</button>}</Show>
              <Show when={f().state !== 'repairing' && (f().due || f().state === 'stopped')}><button type="button" class={f().fix ? 'plain' : 'primary'} onClick={() => c.recover(f())}>{f().state === 'stopped' ? '再发布一次' : '现在就试'}</button></Show>
            </div>
          </>
        )}
      </Show>
    </section>
  )
}

function Running(props: { order: Order }) {
  const c = useConsole()
  const live = () => props.order.live!
  return (
    <section class="running">
      <header><i class="spin" /><strong>{props.order.round ? `第 ${props.order.round} 轮，` : ''}{props.order.label}</strong><time>{span((c.now() - props.order.at) / 1000)}</time></header>
      <ul class="plan"><For each={live().steps} keyed={false}>{(step) => <li class={step().state}><i><Show when={step().state === 'done'}><Icon name="check" size={14} /></Show></i>{step().title}</li>}</For></ul>
      <Show when={live().said}><p class="said">{live().said}</p></Show>
      <Show when={live().helpers.length}><h3>子代理</h3>
        <ul class="helpers"><For each={live().helpers} keyed={(h) => h.id}>{(h) => <li><i class={h().active ? 'spin' : 'over'} /><span>{h().last}</span><small>{h().steps} 步 · {span(h().sec)}</small></li>}</For></ul>
      </Show>
      <Show when={live().files.length}><h3>正在改的文件</h3>
        <ul class="files"><For each={live().files} keyed={false}>{(f) => <li><b class={f()[0] === 'A' ? 'add' : ''}>{f()[0] === 'A' ? '新增' : '修改'}</b><code>{f().slice(2)}</code></li>}</For></ul>
      </Show>
    </section>
  )
}

function Children(props: { kids: Child[] }) {
  const c = useConsole()
  return (
    <section><h2>子单<span>按顺序做</span></h2>
      <ol class="group kids chain">
        <For each={props.kids} keyed={(k) => k.id}>
          {(kid) => (
            <li class={kid().state}>
              <button type="button" onClick={() => c.open(kid().id)}>
                <i class="no"><Show when={kid().state === 'done'} fallback={kid().seq}><Icon name="check" size={12} /></Show></i>
                <span><strong>{kid().title}</strong><small class="paths"><For each={kid().paths}>{(p) => <code>{p}</code>}</For></small></span>
                <em>{c.orders.find((o) => o.id === kid().id)?.label ?? kid().label}<Show when={kid().state === 'todo' && kid().after}><small>等第 {kid().after} 单</small></Show></em>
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
  const rows = (): Detail['facts'] => [...(props.order.person ? [['提交人', props.order.person]] as Detail['facts'] : []), ['项目', props.order.app], ...props.detail.facts]
  return (
    <div class="facts">
      <dl>
        <For each={rows()} keyed={false}>
          {(fact) => <div><dt>{fact()[0]}</dt><dd><Show when={fact()[2]} fallback={fact()[1]}><button type="button" title="复制" onClick={() => { void navigator.clipboard?.writeText(fact()[1]); c.say({ text: `已复制${fact()[0]}` }) }}><code>{fact()[1]}</code></button></Show></dd></div>}
        </For>
      </dl>
      <Show when={props.detail.linked}>{(l) => <details class="logs linked"><summary>合并的反馈<small>{l().length} 条</small></summary><For each={l()}>{(m) => <p><small>{m.name} · {m.time}</small>{m.text}</p>}</For></details>}</Show>
      <Show when={props.detail.logs}>{(l) => <details class="logs"><summary>页面诊断<small>{l().length} 条</small></summary><For each={l()}>{(line) => <code>{line}</code>}</For></details>}</Show>
    </div>
  )
}

function Meters(props: { order: Order; detail: Detail }) {
  const d = () => props.detail
  const redo = () => [d().rework && `返工 ${d().rework} 次`, d().retry && `自动再试 ${d().retry} 次`].filter(Boolean).join(' · ')
  return (
    <dl class="meters">
      <div><dt>花费</dt><dd>{money(props.order.cost)}</dd><small>{d().triage ? `其中判断 ${money(d().triage)}` : ''}</small></div>
      <div><dt>用时</dt><dd>{d().spent.total}</dd><small>{[d().spent.work && `AI 干活 ${d().spent.work}`, d().spent.wait].filter(Boolean).join(' · ')}</small></div>
      <div><dt>轮次</dt><dd>{props.order.round ? `${props.order.round} 轮` : '—'}</dd><small>{redo() || (props.order.round ? '没有返工' : '还没开始改')}</small></div>
    </dl>
  )
}

function Body(props: { order: Order }) {
  const c = useConsole()
  return (
    <Show when={c.detail()?.id === props.order.id && c.detail()}>
      {(d) => (
        <div class="page">
          <div class="story">
            <Rail at={railOf(props.order, d())} />
            <Show when={props.order.live} fallback={<Now order={props.order} />}><Running order={props.order} /></Show>
            <Meters order={props.order} detail={d()} />
            <Show when={d().children}>{(kids) => <Children kids={kids()} />}</Show>
            <Show when={d().raw}>{(raw) => <section><h2>报错<span>出现 {raw().count} 次 · {raw().routes.join('、')}</span></h2><pre class="stack"><b>{raw().message}</b>{'\n'}{raw().stack}</pre></section>}</Show>
            <Show when={d().shot}>{(shot) => <Gallery before={shot()} after={d().proof} note={d().proofNote} />}</Show>
            <Show when={d().story.length}><Story entries={d().story} /></Show>
          </div>
          <Facts order={props.order} detail={d()} />
        </div>
      )}
    </Show>
  )
}

/** 默认说给 AI。要直接回提交人时再切换。 */
function Composer(props: { order: Order }) {
  const c = useConsole()
  const [text, setText] = createSignal('')
  const [to, setTo] = createSignal<'note' | 'reply'>('note')
  createEffect(() => props.order.id, () => { setText(''); setTo('note') }, { defer: true })
  const hint = () => (to() === 'reply' ? `回复${props.order.person}` : props.order.live ? '边做边补充要求' : props.order.state === 'done' ? '哪里还不对，发出去就返工' : '告诉 AI 怎么做，发出去就接着做')
  return (
    <form class="composer" onSubmit={async (e) => {
      e.preventDefault()
      const body = text().trim()
      if (!body) return
      onFlush(() => setText(''))
      if (!(await c.run(props.order.id, to(), body))) setText(body)
    }}>
      <Show when={props.order.person}>
        <Menu label="说给谁" class="target" side="up" trigger={<>{to() === 'note' ? 'AI' : props.order.person}<Icon name="updown" size={12} /></>}>
          <For each={['note', 'reply'] as const}>
            {(t) => <button type="button" class="item" data-close onClick={() => setTo(t)}><span>{t === 'note' ? 'AI' : props.order.person}<small>{t === 'note' ? '只有 AI 看得到' : '提交人会收到'}</small></span><Show when={to() === t}><Icon name="check" size={16} /></Show></button>}
          </For>
        </Menu>
      </Show>
      <input id="reply" autocomplete="off" aria-label={hint()} placeholder={hint()} value={text()} onInput={(e) => setText(e.currentTarget.value)} />
      <button type="submit" class="send" aria-label="发送" disabled={!text().trim()}><Icon name="up" size={17} /></button>
    </form>
  )
}

/** 工单详情从右边滑出来，盖住一部分页面，左边的表还能点。 */
export function DetailPane() {
  const c = useConsole()
  let scroller: HTMLDivElement | undefined
  createEffect(() => c.currentId(), () => { scroller?.scrollTo(0, 0) }, { defer: true })
  const parent = createMemo(() => c.orders.find((o) => o.id === c.current()?.parent))
  return (
    <aside class="detail" aria-label="工单详情" data-open={c.currentId() ? '' : undefined}>
      <Loading>
        <Show when={c.current()}>
          {(order) => (
            <>
              <header class="bar">
                <button type="button" class="round" aria-label="关闭" onClick={c.close}><span class="phone-only"><Icon name="back" size={22} /></span><span class="wide-only"><Icon name="x" size={17} /></span></button>
                <p class="crumb"><Show when={parent()} fallback={`${order().app} · ${order().source}`}>{(p) => <button type="button" onClick={() => c.open(p().id)}><Icon name="split" size={14} />{p().title}</button>}</Show></p>
                <Menu label="更多操作" class="round" trigger={<Icon name="more" size={20} />}>
                  <For each={actionsFor(order())}>
                    {(name) => <button type="button" class={['item', { danger: name === 'drop' || name === 'cancel' }]} data-close onClick={() => c.run(order().id, name)}><Icon name={verbs[name].icon} size={17} /><span>{verbFor(order(), name)}</span></button>}
                  </For>
                </Menu>
              </header>
              <div class="scroll" ref={(el) => { scroller = el }}>
                <h1>{order().title}</h1>
                <Loading on={c.currentId()} fallback={<div class="empty slow">正在读取</div>}><Body order={order()} /></Loading>
              </div>
              <footer><Composer order={order()} /></footer>
            </>
          )}
        </Show>
      </Loading>
    </aside>
  )
}
