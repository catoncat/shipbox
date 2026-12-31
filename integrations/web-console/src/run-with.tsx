import { createSignal, Show } from 'solid-js'
import { rules } from './api'
import { tr } from './lang'
import { ModelChoices, modelName } from './model-menu'
import { useConsole } from './state'
import type { ModelChoice, Order, Rules } from './types'
import { Icon, Menu } from './ui'
import { agents } from './words'

export function RunWith(props: { order: Order; action: { act: 'run' | 'handback'; name: string } }) {
  const c = useConsole()
  const allowed = () => {
    const a = props.action, o = props.order
    return o.can.includes(a.act)
      && c.configuredApps().includes(o.app) && !c.offline() && !c.health().draining ? a.act : undefined
  }
  const busy = () => !!c.busy()[props.order.id]
  const [panel, setPanel] = createSignal<HTMLDivElement>()

  // Mount the draft only while the menu is open. Closing it also discards a late catalog response.
  function Draft() {
    const id = props.order.id
    const [catalog, setCatalog] = createSignal<Rules>()
    const [choice, setChoice] = createSignal<ModelChoice | null>(null)
    const [error, setError] = createSignal('')
    const load = () => {
      setError('')
      void rules(props.order.app).then(setCatalog, () => setError(tr`加载失败`))
    }
    load()
    const submit = async () => {
      const act = allowed(), target = choice(), menu = panel()
      if (!act || !target || busy() || !menu || id !== c.currentId()) return
      setError('')
      if (await c.run(id, act, undefined, undefined, target)) {
        if (menu.matches(':popover-open')) menu.hidePopover()
      } else setError(c.notice()?.text || tr`操作失败，请重试`)
    }
    return (
      <Show when={catalog()} fallback={
        <Show when={error()} fallback={<p class="menu-note">{tr`加载中`}</p>}>
          <button type="button" class="item" onClick={load}>{tr`加载失败`} · {tr`重试`}</button>
        </Show>
      }>
        {(r) => <>
          <ModelChoices once rules={r()} current={choice()} start={props.order.lastRunner}
            onPick={next => { setChoice(next); setError('') }} />
          <div class="run-once">
            <div>{tr`仅本次处理`}<Show when={choice()}>{t => <strong>{agents[t().runner]} · {t().model ? modelName(r(), t().runner, t().model) : tr`仅选择工具`}</strong>}</Show></div>
            <Show when={error()}><p role="alert">{error()}</p></Show>
            <div>
              <button type="button" class="plain" data-close disabled={busy()}>{tr`取消`}</button>
              <button type="button" class="primary" disabled={!choice() || busy() || !allowed()} onClick={submit}>{busy() ? tr`处理中` : props.action.name}</button>
            </div>
          </div>
        </>}
      </Show>
    )
  }
  return (
    <Show when={allowed() && props.order.id} keyed>
      <Menu label={tr`切换工具或模型`} class="filter" side="up" disabled={busy()} onToggle={setPanel}
        trigger={<>{tr`切换工具或模型`}<Icon name="updown" size={13} /></>}>
        <Show when={panel()}><Draft /></Show>
      </Menu>
    </Show>
  )
}
