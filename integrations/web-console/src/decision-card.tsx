import { readRequirementBrief } from '@shipbox/daemon/client'
import { For, Show } from 'solid-js'
import { Markdown } from './markdown'
import { useConsole, verbFor } from './state'
import { accept } from './words'
import type { Order } from './types'
import { Icon } from './ui'
import { tr } from './lang'

/** 是否在详情正文里以完整阅读卡展示追问或待确认推荐，而不是挤在顶部状态栏里。 */
export function hasDecisionCard(order: Order): boolean {
  if (order.live || order.fault) return false
  if (order.gate === 'owner') return Boolean(order.note || order.advised)
  if (order.state === 'reply') return Boolean(order.note || order.now)
  return false
}

/** 将包含「待决策点：」的长说明拆成背景分析与核心决策问题，便于扫读。 */
export function splitPromptContent(raw: string): { context: string; focus: string } {
  const brief = readRequirementBrief(raw)
  if (brief.question && brief.goal) return { context: brief.goal, focus: brief.question }
  return { context: '', focus: raw.trim() }
}

/** 面向手机与桌面的完整追问 / 推荐决策卡：全宽排版、无嵌套滚动条、底部操作区。 */
export function DecisionCard(props: { order: Order; onFocusInput?: () => void }) {
  const c = useConsole()
  const o = () => props.order
  const isOwner = () => o().gate === 'owner'
  const rawBody = () => (o().note || o().now || '').trim()
  const parts = () => splitPromptContent(rawBody())
  const busy = () => !!c.busy()[o().id]
  const quickReplies = () => o().quickReplies ?? []
  const subtitle = () => isOwner() ? tr`需要负责人决定` : tr`等待提交人回复`
  const canSplit = () => isOwner() && !o().advised && o().can.includes('split')
  const canRun = () => o().can.includes('run') && (!isOwner() || !o().advised)

  return (
    <section class={['decision-card', isOwner() ? 'owner' : 'reply']} aria-label={o().label}>
      <header class="decision-head">
        <span class="decision-badge">
          <i class={['dot', isOwner() ? 'wait' : 'quiet']} />
          <strong>{o().label}</strong>
        </span>
        <span class="decision-sub">{subtitle()}</span>
      </header>

      <Show when={rawBody()}>
        <div class="decision-body">
          <Show when={parts().context}>
            <div class="decision-context">
              <Markdown text={parts().context} />
            </div>
          </Show>
          <div class={parts().context ? 'decision-callout' : 'decision-main'}>
            <Show when={parts().context}>
              <p class="decision-kicker"><Icon name="alert" size={14} /><span>{tr`待决策点`}</span></p>
            </Show>
            <Markdown text={parts().focus} />
          </div>
        </div>
      </Show>

      <Show when={quickReplies().length}>
        <div class="decision-chips" aria-label={tr`可选回复`}>
          <Show when={!isOwner()}><span class="decision-chips-label">{tr`可选回复`}</span></Show>
          <div class="decision-chips-row">
            <For each={quickReplies()}>
              {(chip) => (
                <Show when={isOwner()} fallback={<span class="decision-chip passive">{chip}</span>}>
                  <button type="button" class="decision-chip" disabled={busy()} onClick={() => c.run(o().id, 'note', chip)}>{chip}</button>
                </Show>
              )}
            </For>
          </div>
        </div>
      </Show>

      <div class="decision-actions">
        <Show when={o().advised && o().can.includes('note')}>
          <button type="button" class="primary" disabled={busy()} onClick={() => c.run(o().id, 'note', accept)}>{accept}</button>
        </Show>
        <Show when={canSplit()}>
          <button type="button" class="primary" disabled={busy()} onClick={() => c.run(o().id, 'split')}>{verbFor(o(), 'split')}</button>
        </Show>
        <Show when={canRun()}>
          <button type="button" class={isOwner() ? 'primary' : 'plain'} disabled={busy()} onClick={() => c.run(o().id, 'run')}>{verbFor(o(), 'run')}</button>
        </Show>
        <Show when={props.onFocusInput}>
          <button type="button" class="plain" onClick={props.onFocusInput}>{isOwner() ? tr`写其他决定` : tr`补充说明`}</button>
        </Show>
      </div>
    </section>
  )
}
