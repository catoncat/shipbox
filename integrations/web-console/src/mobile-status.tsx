import { createMemo, Show } from 'solid-js'
import { hasDecisionCard, splitPromptContent } from './decision-card'
import { Children, primaryActionOf, Rail, summary } from './detail'
import { tr } from './lang'
import { Resume, stuck } from './live'
import { Markdown } from './markdown'
import { railOf, showRail, span, toneOf, until, useConsole, verbFor } from './state'
import type { Detail, Live, Order } from './types'
import { Icon, TerminalCommand } from './ui'
import { accept, stages } from './words'

const EMPTY_LIVE: Live = { id: '', steps: [], helpers: [], files: [] }

function LiveFocus(props: { order: Order; onJumpLive: () => void }) {
  const c = useConsole()
  const live = (): Live => {
    const l = c.live()
    return l?.id === props.order.id ? l : EMPTY_LIVE
  }
  const doneSteps = () => live().steps.filter((s) => s.state === 'done').length
  const totalSteps = () => live().steps.length
  const currentStep = () => live().steps.find((s) => s.state === 'now') ?? live().steps.findLast((s) => s.state === 'done')
  const activeHelpers = () => live().helpers.filter((h) => h.active).length
  const activity = () => (live().said ?? props.order.note ?? '').trim()
  const pct = () => (totalSteps() ? Math.max(8, Math.round((doneSteps() / totalSteps()) * 100)) : 0)

  return (
    <section class="sheet-card run">
      <Show when={totalSteps() > 0}>
        <div class="sheet-progress">
          <div class="sheet-progress-head">
            <strong>{tr`步骤 ${doneSteps()}/${totalSteps()}`}</strong>
            <Show when={currentStep()}>{(step) => <span>{step().title}</span>}</Show>
          </div>
          <div class="sheet-bar"><i style={{ width: `${pct()}%` }} /></div>
        </div>
      </Show>
      <Show when={activity()} fallback={<Show when={!totalSteps()}><p class="sheet-note">{tr`AI 处理中`}</p></Show>}>
        {(text) => <p class="sheet-activity">{text()}</p>}
      </Show>
      <div class="sheet-live-foot">
        <Show when={live().files.length > 0 || activeHelpers() > 0}>
          <div class="sheet-chips">
            <Show when={live().files.length > 0}><span>{tr`已改 ${live().files.length} 个文件`}</span></Show>
            <Show when={activeHelpers() > 0}><span>{tr`${activeHelpers()} 个子代理`}</span></Show>
          </div>
        </Show>
        <button type="button" class="sheet-link" onClick={props.onJumpLive}>
          <span>{tr`查看实时进度`}</span>
          <Icon name="down" size={13} />
        </button>
      </div>
    </section>
  )
}

function StateFocus(props: {
  order: Order
  onClose: () => void
  onJumpLive: () => void
  onJumpDecision: () => void
}) {
  const c = useConsole()
  const fault = () => c.faults().find((f) => f.id === props.order.fault)
  const others = () => (fault()?.orders.length ?? 1) - 1
  const why = () => fault()?.apart.find((a) => a.id === props.order.id)?.why
  const next = createMemo(() => primaryActionOf(props.order))
  const inBody = () => hasDecisionCard(props.order)
  const decisionPreview = () => {
    const raw = (props.order.note || props.order.now || '').trim()
    return raw ? splitPromptContent(raw).focus : ''
  }
  const hasStateContent = () => Boolean(
    props.order.now
    || props.order.note
    || props.order.terminal
    || next()
    || (props.order.gate && props.order.gate !== 'owner'),
  )

  return (
    <Show when={fault()} fallback={
      <Show when={props.order.live} fallback={
        <Show when={inBody()} fallback={
          <Show when={hasStateContent()}>
            <section class={['sheet-card', toneOf(props.order)]}>
              <Show when={props.order.now}><p class="sheet-note">{props.order.now}</p></Show>
              <TerminalCommand of={props.order.terminal} say={c.say} />
              <Show when={props.order.note}>
                {(note) => (
                  <details class="logs">
                    <summary>{tr`详细说明`}<Icon name="down" size={14} /></summary>
                    <Markdown text={note()} />
                  </details>
                )}
              </Show>
              <Show when={next() || (props.order.state === 'hand' && !props.order.terminal && props.order.can.includes('takeover')) || (props.order.gate && props.order.gate !== 'owner')}>
                <div class="sheet-acts">
                  <Show when={next()} keyed>
                    {(name) => (
                      <button
                        type="button"
                        class="primary"
                        disabled={!!c.busy()[props.order.id]}
                        onClick={() => { props.onClose(); void c.run(props.order.id, name, name === 'note' ? accept : undefined) }}
                      >
                        {name === 'note' ? accept : verbFor(props.order, name)}
                      </button>
                    )}
                  </Show>
                  <Show when={props.order.state === 'hand' && !props.order.terminal && props.order.can.includes('takeover')}>
                    <button type="button" class="plain" onClick={() => { props.onClose(); void c.run(props.order.id, 'takeover') }}>
                      {props.order.ended ? tr`重新接管` : tr`切换到窗口`}
                    </button>
                  </Show>
                  <Show when={props.order.gate && props.order.gate !== 'owner'}>
                    <button type="button" class="plain" onClick={() => { props.onClose(); c.inspect(props.order.gate!, [props.order.app]) }}>
                      {tr`自动化设置`}
                    </button>
                  </Show>
                </div>
              </Show>
            </section>
          </Show>
        }>
          <section class={['sheet-card', toneOf(props.order)]}>
            <p class="sheet-note">{props.order.gate === 'owner' ? tr`需要负责人决定` : tr`等待提交人回复`}</p>
            <Show when={decisionPreview()}>{(text) => <p class="sheet-activity">{text()}</p>}</Show>
            <div class="sheet-acts">
              <Show when={props.order.advised && props.order.can.includes('note')}>
                <button
                  type="button"
                  class="primary"
                  disabled={!!c.busy()[props.order.id]}
                  onClick={() => { props.onClose(); void c.run(props.order.id, 'note', accept) }}
                >
                  {accept}
                </button>
              </Show>
              <Show when={props.order.state === 'reply' && props.order.can.includes('run')}>
                <button
                  type="button"
                  class="plain"
                  disabled={!!c.busy()[props.order.id]}
                  onClick={() => { props.onClose(); void c.run(props.order.id, 'run') }}
                >
                  {verbFor(props.order, 'run')}
                </button>
              </Show>
              <button type="button" class={props.order.advised ? 'plain' : 'primary'} onClick={props.onJumpDecision}>
                {tr`查看完整说明`}
              </button>
            </div>
          </section>
        </Show>
      }>
        <LiveFocus order={props.order} onJumpLive={props.onJumpLive} />
      </Show>
    }>
      {(f) => (
        <section class={['sheet-card', toneOf(props.order)]}>
          <p class="sheet-note">
            {[why() ?? (f().due ? tr`${until(f().due!, c.now())}重试` : f().text), others() && tr`另有 ${others()} 个工单受影响`].filter(Boolean).join(' · ')}
          </p>
          <Show when={f().error}>
            <details class="logs">
              <summary>{tr`报错原文`}<Icon name="down" size={14} /></summary>
              <code class="error">{f().error}</code>
            </details>
          </Show>
          <div class="sheet-acts">
            <Resume fault={f()} class={stuck(f()) ? 'plain' : 'primary'} />
            <Show when={f().fix}>
              {(fix) => (
                <button
                  type="button"
                  class={stuck(f()) ? 'primary' : 'plain'}
                  onClick={() => { props.onClose(); c.inspect(fix().node, f().apps) }}
                >
                  {fix().name}
                </button>
              )}
            </Show>
          </div>
        </section>
      )}
    </Show>
  )
}

/** 手机端状态条 + 浮层状态面板：浮层脱离文档流，展开/收起不触发布局重排，响应 <50ms。 */
export function MobileStatusDrawer(props: {
  order: Order
  detail?: Detail
  parent?: Order
  open: boolean
  onToggle: () => void
  onClose: () => void
  onJumpLive: () => void
  onJumpDecision: () => void
}) {
  const c = useConsole()
  const fault = () => c.faults().find((f) => f.id === props.order.fault)
  const next = createMemo(() => primaryActionOf(props.order))
  const meta = () => {
    const o = props.order
    if (o.live) return [o.round ? tr`第 ${o.round} 轮` : '', span((c.now() - o.at) / 1000)].filter(Boolean).join(' · ')
    const f = fault()
    if (f) return f.due ? tr`${until(f.due, c.now())}重试` : f.text
    if (o.state === 'done') return summary(o, props.detail)
    if (o.now) return o.now
    if (showRail(o)) return `${stages[o.stage]} ${o.stage + 1}/${stages.length}`
    return summary(o, props.detail)
  }

  return (
    <div class={['mobile-status-wrap phone-only', toneOf(props.order)]} data-open={props.open ? '' : undefined}>
      <div class={['mobile-status', toneOf(props.order)]} data-open={props.open ? '' : undefined}>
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
            <Show when={!props.order.live && next()} keyed>
              {(name) => (
                <button
                  type="button"
                  class="primary compact-act"
                  disabled={!!c.busy()[props.order.id]}
                  onClick={() => c.run(props.order.id, name, name === 'note' ? accept : undefined)}
                >
                  {name === 'note' ? accept : verbFor(props.order, name)}
                </button>
              )}
            </Show>
          }>
            {(f) => <Resume fault={f()} class={stuck(f()) ? 'plain compact-act' : 'primary compact-act'} />}
          </Show>
        </Show>
      </div>

      <Show when={props.open}>
        <div class="mobile-sheet-scrim" aria-hidden="true" onClick={props.onClose} />
        <div class="mobile-sheet" role="region" aria-label={tr`状态`}>
          <div class="sheet-head">
            <h2>{props.order.title}</h2>
            <Show when={props.order.rawTitle}>{(raw) => <code class="raw-title">{raw()}</code>}</Show>
            <Show when={props.parent}>
              {(p) => (
                <button type="button" class="sheet-parent" onClick={() => { props.onClose(); c.open(p().id) }}>
                  <Icon name="split" size={13} />
                  <span>{tr`父工单`}：{p().title}</span>
                </button>
              )}
            </Show>
            <Show when={summary(props.order, props.detail)}>{(s) => <p class="sheet-meta">{s()}</p>}</Show>
          </div>

          <Show when={showRail(props.order)}>
            <div class="sheet-rail">
              <Rail at={railOf(props.order)} />
            </div>
          </Show>

          <StateFocus
            order={props.order}
            onClose={props.onClose}
            onJumpLive={() => { props.onClose(); props.onJumpLive() }}
            onJumpDecision={() => { props.onClose(); props.onJumpDecision() }}
          />

          <Show when={props.detail?.children.length ? props.detail : undefined}>
            {(d) => <Children kids={d().children} parallel={d().parallel} defaultOpen={props.order.split} />}
          </Show>
        </div>
      </Show>
    </div>
  )
}
