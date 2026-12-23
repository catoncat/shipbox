import { createMemo, For, Loading, Show } from 'solid-js'
import * as api from './api'
import { holds, money, span, useConsole } from './state'
import type { Order, Step } from './types'
import { AppMenu, Settings } from './shell'
import { Icon, Menu } from './ui'

/** 一格一步，看得出走了多少、还剩多少。 */
export const Steps = (props: { steps: Step[] }) => (
  <span class="steps" aria-hidden="true"><For each={props.steps} keyed={false}>{(step) => <i class={step().state} />}</For></span>
)
export const stepAt = (steps: Step[]) => Math.max(0, steps.findIndex((s) => s.state === 'now'))

function Worker(props: { order: Order }) {
  const c = useConsole()
  const live = () => props.order.live!
  const facts = () => [
    `第 ${props.order.round} 轮`,
    props.order.trigger !== '首次处理' && props.order.trigger,
    props.order.model,
    live().helpers.length > 0 && `${live().helpers.filter((h) => h.active).length} 个子代理在跑`,
    live().files.length > 0 && `改了 ${live().files.length} 个文件`
  ].filter(Boolean).join(' · ')
  return (
    <button type="button" class="worker" onClick={() => c.open(props.order)}>
      <span class="top"><i class="spin" /><time>{span((c.now() - live().since) / 1000)}</time><small>{props.order.app}</small></span>
      <strong>{props.order.title}</strong>
      <Steps steps={live().steps} />
      <span class="at"><b>{live().steps[stepAt(live().steps)]?.title}</b><small>{stepAt(live().steps) + 1}/{live().steps.length}</small></span>
      <small>{facts()}</small>
    </button>
  )
}

const Line = (props: { order: Order; note?: string }) => {
  const c = useConsole()
  return (
    <button type="button" class="line" onClick={() => c.open(props.order)}>
      <span><strong>{props.order.title}</strong><small>{props.note}</small></span>
      <span class="end">
        <em class={props.order.tone}>{props.order.label}</em>
        <small>{[props.order.round > 1 && `${props.order.round} 轮`, props.order.cost > 0 && money(props.order.cost)].filter(Boolean).join(' · ')}</small>
      </span>
    </button>
  )
}

function Board() {
  const c = useConsole()
  const running = createMemo(() => c.inApp().filter((o) => o.live))
  const queued = createMemo(() => c.inApp().filter((o) => o.queue))
  const held = createMemo(() => c.inApp().filter((o) => o.hold))
  const busy = () => c.orders.filter((o) => o.live).length
  const heal = () => { const h = c.health()?.heal; return h && (!c.app() || h.app === c.app()) ? h : undefined }
  const shipped = createMemo(() => api.stats())
  return (
    <div class="columns">
      <div class="main">
        <section>
          <h2>正在执行<span>{busy()} / {c.rules()?.workers ?? busy()} 个位置</span></h2>
          <div class="workers">
            <For each={running()} keyed={(o) => o.id} fallback={<p class="none">没有在跑的工单</p>}>{(o) => <Worker order={o()} />}</For>
          </div>
          <Show when={queued().length}>
            <div class="group">
              <For each={queued()} keyed={(o) => o.id}>{(o) => <Line order={o()} note={o().queue} />}</For>
            </div>
          </Show>
        </section>
        <For each={holds}>
          {(hold) => (
            <Show when={held().some((o) => o.hold === hold.id)}>
              <section>
                <h2><b><Icon name={hold.icon} size={15} />{hold.name}</b><span>{held().filter((o) => o.hold === hold.id).length} 单</span></h2>
                <Show when={hold.id === 'fail' && heal()}>
                  {(h) => (
                    <p class="notice"><Icon name="wrench" size={17} /><span><b>自动排障在查这 {h().orders.length} 单</b>同一步报了同样的错，{h().since}开始查，修好后接着跑。<code>{h().error}</code>
                      <span class="acts"><button type="button" class="plain" onClick={() => c.say({ text: '已打开排障窗口' })}>打开排障窗口</button><button type="button" class="plain" onClick={() => c.say({ text: '已清除提示，排障窗口没有关闭' })}>清除提示</button></span></span></p>
                  )}
                </Show>
                <div class="group">
                  <For each={held().filter((o) => o.hold === hold.id)} keyed={(o) => o.id}>{(o) => <Line order={o()} note={o().why} />}</For>
                </div>
              </section>
            </Show>
          )}
        </For>
      </div>
      <aside>
        <section>
          <h2>新发现</h2>
          <div class="group">
            <button type="button" class="line" onClick={() => c.visit('errors')}><Icon name="bug" /><span><strong>报错</strong><small>{c.faults()[0]?.seen ? `最近一次 ${c.faults()[0]!.seen}` : '没有未处理的'}</small></span><b>{c.faults().length}</b></button>
            <button type="button" class="line" onClick={() => c.visit('finds')}><Icon name="bulb" /><span><strong>线索</strong><small>AI 自己发现的，等核实</small></span><b>{c.finds().length}</b></button>
          </div>
        </section>
        <section>
          <h2>最近上线<button type="button" class="more" onClick={() => c.visit('stats')}>交付情况</button></h2>
          <div class="group">
            <For each={shipped().shipped.filter((s) => !c.app() || s.app === c.app())} keyed={(s) => s.id} fallback={<p class="none">还没有</p>}>
              {(s) => (
                <button type="button" class="line" onClick={() => c.open({ id: s().id })}>
                  <span><strong>{s().title}</strong><small>{s().time}</small></span><small>{money(s().cost)}</small>
                </button>
              )}
            </For>
          </div>
        </section>
      </aside>
    </div>
  )
}

export function LivePage() {
  return (
    <section class="board" aria-label="现场">
      <header>
        <h1>现场</h1>
        <Loading><AppMenu /></Loading>
        <span class="phone-only"><Menu label="设置" class="round" trigger={<Icon name="gear" size={20} />}><Settings /></Menu></span>
      </header>
      <div class="scroll"><Loading fallback={<div class="empty slow">正在读取</div>}><Board /></Loading></div>
    </section>
  )
}
