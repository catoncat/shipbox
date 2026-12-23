import { createEffect, createMemo, createSignal, For, Loading, onFlush, onSettled, Show } from 'solid-js'
import { byRank, primary, useConsole, verbFor, verbs } from './state'
import { Shot } from './shots'
import type { Detail, Order, Stage } from './types'
import { Icon, Menu } from './ui'

const stops = ['收到', '判断', '修改', '检查', '合入', '上线']
const stageName: Record<Stage, string> = { done: '完成', now: '进行中', fail: '没有通过', todo: '还没开始', skip: '不需要' }

/** 这张工单走到哪一步。合入和上线分开画，只有确认上线才算走完。 */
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

function Elapsed(props: { from: number }) {
  const [passed, setPassed] = createSignal(0)
  onSettled(() => {
    const timer = setInterval(() => setPassed((n) => n + 1), 1000)
    return () => clearInterval(timer)
  })
  const text = () => {
    const s = props.from + passed()
    return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, '0')} 秒`
  }
  return <time>{text()}</time>
}

function Talk(props: { order: Order; detail: Detail }) {
  return (
    <section class="talk">
      <For each={props.detail.messages} keyed={false}>
        {(m) => (
          <div class={['say', m().from]}>
            <small>{m().from === 'person' ? props.order.person : m().from === 'ai' ? '你转告 AI' : '你'} · {m().time}</small>
            <p>{m().text}</p>
          </div>
        )}
      </For>
    </section>
  )
}

function Body(props: { order: Order }) {
  const c = useConsole()
  return (
    <Show when={c.detail()}>
      {(d) => (
        <div class="page">
          <div class="story">
            <Show when={d().rail}>{(stages) => <Rail stages={stages()} />}</Show>
            <Show when={d().issue}>{(text) => <p class="issue"><Icon name="alert" size={17} /><span>{text()}</span></p>}</Show>
            <Show when={d().shot}>
              {(shot) => (
                <div class={['shots', { pair: !!d().proof }]}>
                  <figure><Shot name={shot()} /><figcaption>反馈时</figcaption></figure>
                  <Show when={d().proof}>{(proof) => <figure><Shot name={proof()} /><figcaption>修改后</figcaption></figure>}</Show>
                </div>
              )}
            </Show>
            <Talk order={props.order} detail={d()} />
            <Show when={d().verdict}>{(text) => <section><h2>判断</h2><p class="prose">{text()}</p></section>}</Show>
            <Show when={d().plan}>
              {(plan) => (
                <section>
                  <h2>进度<Show when={props.order.elapsed !== undefined}><Elapsed from={props.order.elapsed!} /></Show></h2>
                  <ul class="group plan">
                    <For each={plan()} keyed={false}>
                      {(step) => <li class={step().state}><i><Show when={step().state === 'done'}><Icon name="check" size={14} /></Show></i>{step().title}</li>}
                    </For>
                  </ul>
                </section>
              )}
            </Show>
            <Show when={d().change}>
              {(change) => (
                <section>
                  <h2>改了什么</h2>
                  <p class="prose">{change().text}</p>
                  <ul class="group files">
                    <For each={change().files} keyed={false}>
                      {(f) => <li><code>{f()[0]}</code><span class="add">+{f()[1]}</span><Show when={f()[2]}><span class="del">−{f()[2]}</span></Show></li>}
                    </For>
                    <li class="checks"><Icon name="check" size={15} />{change().checks}</li>
                  </ul>
                </section>
              )}
            </Show>
          </div>
          <dl class="facts"><For each={d().facts} keyed={false}>{(fact) => <div><dt>{fact()[0]}</dt><dd>{fact()[1]}</dd></div>}</For></dl>
        </div>
      )}
    </Show>
  )
}

/** 会影响线上项目的一步先说清后果，再点一次才执行。 */
function Lead(props: { order: Order; side?: 'up' }) {
  const c = useConsole()
  const name = createMemo(() => primary(props.order))
  return (
    <Show when={props.order.label !== '正在上线'} fallback={<button type="button" class="primary" disabled>正在上线</button>}>
      <Show when={name() === 'ship'} fallback={
        <Show when={name()}>{(n) => <button type="button" class="primary" onClick={() => c.run(props.order, n())}>{verbFor(props.order, n())}</button>}</Show>
      }>
        <Menu label="合入并上线" class="primary" side={props.side} trigger="合入并上线">
          <p class="menu-title">合入 main 并部署 {props.order.app}</p>
          <button type="button" class="primary wide" data-close onClick={() => c.run(props.order, 'ship')}>确认上线</button>
        </Menu>
      </Show>
    </Show>
  )
}

function More(props: { order: Order }) {
  const c = useConsole()
  const rest = createMemo(() => (c.detail()?.actions ?? []).filter((a) => a.name !== primary(props.order)).sort(byRank))
  return (
    <Menu label="更多操作" class="round" trigger={<Icon name="more" size={20} />}>
      <Loading on={c.currentId()}>
        <For each={rest()} keyed={(a) => a.name}>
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

function Composer(props: { order: Order }) {
  const c = useConsole()
  const [text, setText] = createSignal('')
  const canNote = createMemo(() => props.order.available.includes('note'))
  // 正在执行的工单默认说给 AI，其他情况回复提交人。换一张工单就回到默认。
  const [to, setTo] = createSignal<'reply' | 'note'>(() => (canNote() ? 'note' : 'reply'))
  createEffect(() => props.order.id, () => { setText('') }, { defer: true })
  const target = () => (to() === 'note' ? 'AI' : props.order.person)
  const targets: ('reply' | 'note')[] = ['reply', 'note']
  return (
    <form class="composer" onSubmit={async (e) => {
      e.preventDefault()
      const body = text().trim()
      if (!body) return
      // 输入框单独清空，不跟着请求一起等；没发出去就把原话放回来。
      onFlush(() => setText(''))
      if (!(await c.run(props.order, to(), body))) setText(body)
    }}>
      <Show when={canNote()}>
        <Menu label="说给谁" class="target" side="up" trigger={<>{target()}<Icon name="updown" size={12} /></>}>
          <For each={targets}>
            {(name) => (
              <button type="button" class="item" data-close onClick={() => setTo(name)}>
                <span>{name === 'note' ? 'AI' : props.order.person}<small>{name === 'note' ? '边做边补充要求' : '提交人会看到'}</small></span>
                <Show when={to() === name}><Icon name="check" size={16} /></Show>
              </button>
            )}
          </For>
        </Menu>
      </Show>
      <input id="reply" autocomplete="off" aria-label={to() === 'note' ? '补充要求' : `回复${props.order.person}`} placeholder={to() === 'note' ? '补充要求' : `回复${props.order.person}`}
        value={text()} onInput={(e) => setText(e.currentTarget.value)} />
      <button type="submit" class="send" aria-label="发送" disabled={!text().trim()}><Icon name="up" size={17} /></button>
    </form>
  )
}

export function DetailPane() {
  const c = useConsole()
  let scroller: HTMLDivElement | undefined
  createEffect(() => c.currentId(), () => { scroller?.scrollTo(0, 0) }, { defer: true })
  return (
    <main class="detail">
      <Loading>
        <Show when={c.current()} fallback={<div class="empty"><Icon name="inbox" size={34} /></div>}>
          {(order) => (
            <>
              <header class="bar">
                <button type="button" class="round phone-only" aria-label="返回列表" onClick={c.close}><Icon name="back" size={22} /></button>
                <p class={['status', order().tone]}>{order().label}<Show when={order().activity}><span>{order().activity}</span></Show></p>
                <More order={order()} />
                <span class="wide-only"><Lead order={order()} /></span>
              </header>
              <div class="scroll" ref={(el) => { scroller = el }}>
                <h1>{order().title}</h1>
                <Loading on={c.currentId()} fallback={<div class="empty slow">正在读取</div>}><Body order={order()} /></Loading>
              </div>
              <footer><div><Composer order={order()} /><span class="phone-only"><Lead order={order()} side="up" /></span></div></footer>
            </>
          )}
        </Show>
      </Loading>
    </main>
  )
}
