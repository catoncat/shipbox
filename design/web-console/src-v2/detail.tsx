import { createEffect, createMemo, createSignal, For, Loading, onFlush, Show } from 'solid-js'
import { byRank, money, span, useConsole, verbFor, verbs } from './state'
import { Gallery } from './shots'
import { SignalBody } from './signals'
import { Story } from './story'
import type { ActionName, After, Detail, Order, Stage } from './types'
import { Icon, Menu, Segments } from './ui'

const stops = ['收到', '判断', '修改', '检查', '并入', '上线']
const stageName: Record<Stage, string> = { done: '完成', now: '进行中', fail: '没有通过', todo: '还没开始', skip: '不需要' }

/** 这张工单走到哪一步。并入主代码和上线分开画，只有确认上线才算走完。 */
const Rail = (props: { stages: Stage[] }) => (
  <ol class="rail">
    <For each={props.stages} keyed={false}>
      {(stage, i) => (
        <li class={stage()} aria-label={`${stops[i]}：${stageName[stage()]}`}>
          <i><Show when={stage() === 'done'}><Icon name="check" size={11} /></Show><Show when={stage() === 'fail'}><Icon name="x" size={11} /></Show></i>
          <span>{stops[i]}</span>
        </li>
      )}
    </For>
  </ol>
)

/** 旧看板最常看的三件事：花了多少、用了多久、来回几轮。 */
function Meters(props: { order: Order; detail: Detail }) {
  const d = () => props.detail
  const redo = () => [d().rework && `返工 ${d().rework} 次`, d().retry && `重试 ${d().retry} 次`].filter(Boolean).join(' · ')
  return (
    <dl class="meters">
      <div><dt>花费</dt><dd>{money(d().spend.triage + d().spend.work)}</dd><small>{d().spend.work ? `处理 ${money(d().spend.work)} · 判断 ${money(d().spend.triage)}` : props.order.live ? '本轮结束后计入' : '只做了判断'}</small></div>
      <div><dt>{props.order.bucket === 'requirements' ? '收录' : '用时'}</dt><dd>{d().spent.total}</dd><small>{[d().spent.work && `AI 干活 ${d().spent.work}`, d().spent.wait].filter(Boolean).join(' · ')}</small></div>
      <Show when={props.order.bucket !== 'requirements'}>
        <div><dt>轮次</dt><dd>{props.order.round ? `${props.order.round} 轮` : '—'}</dd><small>{redo() || (props.order.round ? '没有返工' : '还没派发')}</small></div>
      </Show>
    </dl>
  )
}

function Act(props: { order: Order; name: ActionName; main?: boolean }) {
  const c = useConsole()
  const face = () => (props.main ? 'primary' : 'plain')
  return (
    <Show when={props.name === 'ship'} fallback={
      <button type="button" class={face()} onClick={() => (props.name === 'note' ? document.getElementById('reply')?.focus() : c.run(props.order, props.name))}>{props.name === 'research' && c.detail()?.need?.draft ? '重新预研' : verbFor(props.order, props.name)}</button>
    }>
      <Menu label="让它上线" class={face()} trigger="让它上线">
        <p class="menu-note">把这次改动并入 {props.order.app} 的主代码，然后部署到线上。</p>
        <button type="button" class="primary wide" data-close onClick={() => c.run(props.order, 'ship')}>确认上线</button>
      </Menu>
    </Show>
  )
}

/** 停在哪、为什么、下一步是什么，都在这一张卡里。 */
function Now(props: { order: Order; now: NonNullable<Detail['now']> }) {
  const shipping = () => props.order.label === '正在上线'
  return (
    <section class={['now', props.now.tone]}>
      <strong>{shipping() ? '正在上线' : props.now.title}</strong>
      <p>{shipping() ? '正在并入主代码并部署，完成后会通知提交人。' : props.now.text}</p>
      <Show when={!shipping() && (props.now.lead || props.now.second)}>
        <div class="acts">
          <Show when={props.now.lead}>{(name) => <Act order={props.order} name={name()} main />}</Show>
          <Show when={props.now.second}>{(name) => <Act order={props.order} name={name()} />}</Show>
        </div>
      </Show>
    </section>
  )
}

function Running(props: { order: Order }) {
  const c = useConsole()
  const live = () => props.order.live!
  return (
    <section class="running">
      <header><i class="spin" /><strong>第 {props.order.round} 轮正在执行</strong><time>{span((c.now() - live().since) / 1000)}</time></header>
      <ul class="plan">
        <For each={live().steps} keyed={false}>
          {(step) => <li class={step().state}><i><Show when={step().state === 'done'}><Icon name="check" size={14} /></Show></i>{step().title}</li>}
        </For>
      </ul>
      <Show when={live().said}><p class="said">{live().said}</p></Show>
      <Show when={live().helpers.length}>
        <h3>子代理</h3>
        <ul class="helpers">
          <For each={live().helpers} keyed={(h) => h.id}>
            {(h) => <li><i class={h().active ? 'spin' : 'over'} /><span>{h().last}</span><small>{h().steps} 步 · {span(h().sec)}</small></li>}
          </For>
        </ul>
      </Show>
      <Show when={live().files.length}>
        <h3>正在改的文件</h3>
        <ul class="files"><For each={live().files} keyed={false}>{(f) => <li><b class={f()[0] === 'A' ? 'add' : ''}>{f()[0] === 'A' ? '新增' : '修改'}</b><code>{f().slice(2)}</code></li>}</For></ul>
      </Show>
    </section>
  )
}

const goal = { spawn: '新开子单', backlog: '放进需求池', link: '并到已有' }
function Plan(props: { plan: NonNullable<Detail['plan']> }) {
  return (
    <section>
      <h2>拆分方案</h2>
      <p class="prose">{props.plan.why}</p>
      <ol class="group kids">
        <For each={props.plan.items} keyed={false}>
          {(item) => (
            <li>
              <i class="no">{item().key}</i>
              <span>
                <strong>{item().title}</strong>
                <Show when={item().accept}><small>做到：{item().accept}</small></Show>
                <Show when={item().reason}><small>{item().reason}</small></Show>
                <Show when={item().paths}>{(paths) => <small class="paths"><For each={paths()}>{(p) => <code>{p}</code>}</For></small>}</Show>
              </span>
              <em>{goal[item().to]}<Show when={item().after}><small>等第 {item().after} 单</small></Show></em>
            </li>
          )}
        </For>
      </ol>
    </section>
  )
}

function Children(props: { kids: NonNullable<Detail['children']> }) {
  const c = useConsole()
  return (
    <section>
      <h2>子单<span>{props.kids.mode}</span></h2>
      <ol class="group kids chain">
        <For each={props.kids.items} keyed={(k) => k.id}>
          {(kid) => (
            <li class={kid().state}>
              <button type="button" onClick={() => c.open({ id: kid().id })}>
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

function Need(props: { need: NonNullable<Detail['need']> }) {
  const c = useConsole()
  return (
    <>
      <section><h2>整理后的需求<span>{props.need.digest}</span></h2><p class="prose">{props.need.brief}</p></section>
      <Show when={props.need.draft}>{(text) => <section><h2>预研方案</h2><p class="prose card">{text()}</p></section>}</Show>
      <Show when={props.need.related.length}>
        <section><h2>相关的单</h2>
          <div class="group"><For each={props.need.related} keyed={false}>{(r) => <button type="button" class="line" onClick={() => c.open({ id: r()[0] })}><span><strong>{r()[1]}</strong></span><small>{r()[0]}</small><Icon name="right" size={16} /></button>}</For></div>
        </section>
      </Show>
    </>
  )
}

function Facts(props: { detail: Detail }) {
  const c = useConsole()
  return (
    <div class="facts">
      <dl>
        <For each={props.detail.facts} keyed={false}>
          {(fact) => (
            <div><dt>{fact()[0]}</dt>
              <dd><Show when={fact()[2]} fallback={fact()[1]}>
                <button type="button" title="复制" onClick={() => { void navigator.clipboard?.writeText(fact()[1]); c.say({ text: `已复制${fact()[0]}` }) }}><code>{fact()[1]}</code></button>
              </Show></dd>
            </div>
          )}
        </For>
      </dl>
      <Show when={props.detail.linked}>
        {(linked) => <details class="logs linked"><summary>合并的反馈<small>{linked().length} 条</small></summary><For each={linked()}>{(m) => <p><small>{m.name} · {m.time}</small>{m.text}</p>}</For></details>}
      </Show>
      <Show when={props.detail.logs}>
        {(logs) => <details class="logs"><summary>页面诊断<small>{logs().length} 条</small></summary><For each={logs()}>{(line) => <code>{line}</code>}</For></details>}
      </Show>
    </div>
  )
}

function Body(props: { order: Order }) {
  const c = useConsole()
  return (
    <Show when={c.detail()}>
      {(d) => (
        <>
          <Meters order={props.order} detail={d()} />
          <div class="page">
            <div class="story">
              <Show when={d().rail}>{(stages) => <Rail stages={stages()} />}</Show>
              <Show when={props.order.live} fallback={<Show when={d().now}>{(now) => <Now order={props.order} now={now()} />}</Show>}><Running order={props.order} /></Show>
              <Show when={d().need}>{(need) => <Need need={need()} />}</Show>
              <Show when={d().children}>{(kids) => <Children kids={kids()} />}</Show>
              <Show when={d().plan}>{(plan) => <Plan plan={plan()} />}</Show>
              <Show when={d().shot}>{(shot) => <Gallery before={shot()} after={d().proof} note={d().proofNote} />}</Show>
              <Story order={props.order} entries={d().story} />
            </div>
            <Facts detail={d()} />
          </div>
        </>
      )}
    </Show>
  )
}

function More(props: { order: Order }) {
  const c = useConsole()
  const rest = createMemo(() => [...(c.detail()?.actions ?? [])].filter((a) => a.name !== c.detail()?.now?.lead && a.name !== c.detail()?.now?.second).sort(byRank))
  return (
    <Menu label="更多操作" class="round" trigger={<Icon name="more" size={20} />}>
      <Loading on={c.currentId()}>
        <For each={rest()} keyed={(a) => a.name} fallback={<p class="menu-note">没有可用的操作</p>}>
          {(a) => (
            <button type="button" class={['item', { danger: a().name === 'drop' || a().name === 'cancel' }]} data-close disabled={!!a().blocked} onClick={() => c.run(props.order, a().name)}>
              <Icon name={verbs[a().name].icon} size={17} /><span>{verbFor(props.order, a().name)}<Show when={a().blocked}><small>{a().blocked}</small></Show></span>
            </button>
          )}
        </For>
      </Loading>
    </Menu>
  )
}

const after = [['', '不变'], ['needs_info', '等补充'], ['resolved', '已解决']] as [After, string][]

function Composer(props: { order: Order }) {
  const c = useConsole()
  const [text, setText] = createSignal('')
  const [then, setThen] = createSignal<After>('')
  const can = (name: ActionName) => props.order.available.includes(name)
  const canNote = createMemo(() => can('note') || !!props.order.hold || props.order.bucket === 'archived')
  // 正在执行和等你决定的工单默认说给 AI，其他情况回复提交人。换一张工单就回到默认。
  const [to, setTo] = createSignal<'reply' | 'note'>(() => (canNote() && props.order.bucket !== 'archived' ? 'note' : 'reply'))
  createEffect(() => props.order.id, () => { setText(''); setThen('') }, { defer: true })
  const targets = createMemo(() => (['note', 'reply'] as const).filter((t) => (t === 'note' ? canNote() : can('reply'))))
  const name = (t: 'reply' | 'note') => (t === 'note' ? 'AI' : props.order.person)
  const hint = () => (to() === 'reply' ? `回复${props.order.person}` : props.order.live ? '边做边补充要求' : props.order.bucket === 'archived' ? '哪里还不对，发出去就返工' : '告诉 AI 怎么做')
  return (
    <form class="composer" onSubmit={async (e) => {
      e.preventDefault()
      const body = text().trim()
      if (!body) return
      // 输入框单独清空，不跟着请求一起等；没发出去就把原话放回来。
      onFlush(() => setText(''))
      if (!(await c.run(props.order, to(), body, to() === 'reply' ? then() : ''))) setText(body)
    }}>
      <Show when={targets().length}>
        <Menu label="说给谁" class="target" side="up" trigger={<>{name(to())}<Icon name="updown" size={12} /></>}>
          <For each={targets()}>
            {(t) => (
              <button type="button" class="item" onClick={() => setTo(t)}>
                <span>{name(t)}<small>{t === 'note' ? '只有 AI 看得到' : '提交人会收到'}</small></span>
                <Show when={to() === t}><Icon name="check" size={16} /></Show>
              </button>
            )}
          </For>
          <Show when={to() === 'reply'}>
            <div class="cell"><span>发送后</span><Segments label="发送后的状态" value={then()} options={after} onPick={setThen} /></div>
          </Show>
        </Menu>
      </Show>
      <input id="reply" autocomplete="off" aria-label={hint()} placeholder={hint()} value={text()} onInput={(e) => setText(e.currentTarget.value)} />
      <button type="submit" class="send" aria-label="发送" disabled={!text().trim()}><Icon name="up" size={17} /></button>
    </form>
  )
}

export function DetailPane() {
  const c = useConsole()
  let scroller: HTMLDivElement | undefined
  createEffect(() => c.currentId() ?? c.signal()?.id, () => { scroller?.scrollTo(0, 0) }, { defer: true })
  const Back = () => <button type="button" class="round phone-only" aria-label="返回" onClick={c.close}><Icon name="back" size={22} /></button>
  return (
    <main class="detail">
      <Loading>
        <Show when={c.isSignal()} fallback={
          <Show when={c.current()} fallback={<div class="empty"><Icon name="inbox" size={34} /></div>}>
            {(order) => (
              <>
                <header class="bar">
                  <Back />
                  <p class="crumb">
                    <Show when={c.orders.find((o) => o.id === order().parent)} fallback={<>{order().app}<span>{order().person} · {order().day === '今天' ? order().time : `${order().day} ${order().time}`}</span></>}>
                      {(parent) => <button type="button" onClick={() => c.open(parent())}><Icon name="split" size={14} />{parent().title}</button>}
                    </Show>
                  </p>
                  <More order={order()} />
                </header>
                <div class="scroll" ref={(el) => { scroller = el }}>
                  <h1>{order().title}</h1>
                  <Loading on={c.currentId()} fallback={<div class="empty slow">正在读取</div>}><Body order={order()} /></Loading>
                </div>
                <footer><div><Composer order={order()} /></div></footer>
              </>
            )}
          </Show>
        }>
          <Show when={c.signal()} fallback={<div class="empty"><Icon name="check" size={34} /></div>}>
            {(item) => (
              <>
                <header class="bar"><Back /><p class="crumb">{item().app}</p></header>
                <div class="scroll" ref={(el) => { scroller = el }}><SignalBody item={item()} /></div>
              </>
            )}
          </Show>
        </Show>
      </Loading>
    </main>
  )
}
