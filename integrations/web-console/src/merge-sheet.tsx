import { createEffect, createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { analyzeMergeSelection, canChooseAsPrimary } from './merge-logic'
import { toneOf, useConsole } from './state'
import type { Order } from './types'
import { Icon } from './ui'
import { tr } from './lang'

export function MergeSheet(props: {
  open: boolean
  orders: Order[]
  onRemove: (id: string) => void
  onRemoveMany: (ids: string[]) => void
  onClose: () => void
  onDone: () => void
}) {
  const c = useConsole()
  const [primaryId, setPrimaryId] = createSignal('')
  const [dispatch, setDispatch] = createSignal(false)
  const [submitting, setSubmitting] = createSignal(false)

  const analysis = createMemo(() => analyzeMergeSelection(props.orders))

  createEffect(
    () => (props.open ? analysis() : undefined),
    (a) => {
      if (!a) return
      const current = primaryId()
      const validCurrent = a.eligible.find((o) => o.id === current)
      if (!validCurrent || !canChooseAsPrimary(validCurrent, a)) {
        setPrimaryId(a.defaultPrimaryId)
      }
    },
  )

  createEffect(
    () => props.open,
    (open) => { if (open) setDispatch(false) },
  )

  onSettled(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && props.open && !submitting()) props.onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const primary = createMemo(() => analysis().eligible.find((o) => o.id === primaryId()))
  const sources = createMemo(() => analysis().eligible.filter((o) => o.id !== primaryId()))
  const canDispatch = createMemo(() => {
    const p = primary()
    return Boolean(p && !p.live && p.state !== 'queue' && p.can.includes('run'))
  })

  const submit = async () => {
    const p = primary()
    const srcs = sources()
    if (!analysis().canConfirm || !p || !srcs.length || submitting()) return
    setSubmitting(true)
    const ok = await c.mergeOrders(p.id, srcs.map((s) => s.id), canDispatch() && dispatch())
    setSubmitting(false)
    if (ok) props.onDone()
  }

  return (
    <Show when={props.open}>
      <div
        class="merge-backdrop"
        role="presentation"
        onClick={(e) => { if (e.target === e.currentTarget && !submitting()) props.onClose() }}
      >
        <section class="merge-dialog" role="dialog" aria-modal="true" aria-label={tr`合并工单`}>
          <header class="merge-head">
            <div>
              <h2>{tr`合并工单`}</h2>
              <p>{tr`选择主工单，其余工单的反馈与说明将归入主工单`}</p>
            </div>
            <button type="button" class="round" aria-label={tr`关闭`} disabled={submitting()} onClick={props.onClose}>
              <Icon name="x" size={16} />
            </button>
          </header>

          <Show when={analysis().issue}>
            {(msg) => (
              <div class="merge-warn" role="alert">
                <Icon name="alert" size={16} />
                <span>{msg()}</span>
                <Show when={analysis().blocked.length > 0}>
                  <button
                    type="button"
                    class="plain"
                    onClick={() => props.onRemoveMany(analysis().blocked.map((b) => b.order.id))}
                  >
                    {tr`移除不可合并项`}
                  </button>
                </Show>
              </div>
            )}
          </Show>

          <div class="merge-list" role="radiogroup" aria-label={tr`选择主工单`}>
            <For each={analysis().eligible}>
              {(order) => {
                const isPrimary = () => order.id === primaryId()
                const pickable = () => canChooseAsPrimary(order, analysis())
                return (
                  <div class={['merge-item', { primary: isPrimary(), locked: !pickable() }]}>
                    <label class="merge-pick">
                      <input
                        type="radio"
                        name="merge-primary"
                        checked={isPrimary()}
                        disabled={!pickable() || submitting()}
                        onChange={() => setPrimaryId(order.id)}
                      />
                      <span class="merge-item-body">
                        <span class="merge-item-top">
                          <strong>{order.title}</strong>
                          <span class={['merge-tag', isPrimary() ? 'main' : 'sub']}>
                            {isPrimary() ? tr`主工单` : tr`将被合并`}
                          </span>
                        </span>
                        <span class="merge-item-meta">
                          <em class={toneOf(order)}>{order.label}</em>
                          <span>{order.app}</span>
                          <Show when={order.person}>{(who) => <span>{who()}</span>}</Show>
                          <Show when={!pickable() && analysis().liveOrders.length === 1}>
                            <span class="merge-hint">{tr`处理中的工单只能作为主工单`}</span>
                          </Show>
                        </span>
                      </span>
                    </label>
                    <Show when={props.orders.length > 2}>
                      <button
                        type="button"
                        class="merge-rm"
                        aria-label={tr`移除`}
                        disabled={submitting()}
                        onClick={() => props.onRemove(order.id)}
                      >
                        <Icon name="x" size={14} />
                      </button>
                    </Show>
                  </div>
                )
              }}
            </For>

            <For each={analysis().blocked}>
              {(item) => (
                <div class="merge-item blocked">
                  <span class="merge-item-body">
                    <span class="merge-item-top">
                      <strong>{item.order.title}</strong>
                      <span class="merge-tag bad">{tr`不可合并`}</span>
                    </span>
                    <span class="merge-item-meta">
                      <span class="merge-bad-reason">{item.reason}</span>
                      <span>{item.order.app}</span>
                    </span>
                  </span>
                  <button
                    type="button"
                    class="merge-rm"
                    aria-label={tr`移除`}
                    disabled={submitting()}
                    onClick={() => props.onRemove(item.order.id)}
                  >
                    <Icon name="x" size={14} />
                  </button>
                </div>
              )}
            </For>
          </div>

          <Show when={analysis().canConfirm && primary()}>
            <div class="merge-plan">
              <p>{tr`保留主工单，其余 ${sources().length} 个关闭并归入`}</p>
              <Show when={canDispatch()}>
                <label class="merge-dispatch">
                  <input
                    type="checkbox"
                    checked={dispatch()}
                    disabled={submitting()}
                    onChange={(e) => setDispatch(e.currentTarget.checked)}
                  />
                  <span>{tr`合并后立即开始处理`}</span>
                </label>
              </Show>
            </div>
          </Show>

          <footer class="merge-foot">
            <button type="button" class="plain" disabled={submitting()} onClick={props.onClose}>{tr`取消`}</button>
            <button
              type="button"
              class="primary"
              disabled={!analysis().canConfirm || submitting()}
              onClick={() => void submit()}
            >
              <Icon name="merge" size={15} />
              <span>{submitting() ? tr`合并中` : tr`确认合并`}</span>
            </button>
          </footer>
        </section>
      </div>
    </Show>
  )
}
