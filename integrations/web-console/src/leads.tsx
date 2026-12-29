import { For, Show } from 'solid-js'
import { leadContextMenu } from './context-actions'
import { bindContextMenu } from './context-menu'
import { useConsole } from './state'
import { since } from './time'
import type { Lead } from './types'
import { Icon } from './ui'
import { sourceIcon, verbs } from './words'
import { tr } from './lang'

/** 还没开单的线索和报错。可以自己开单，或者关掉，报错再出现时会重新显示。 */
export function Leads() {
  const c = useConsole()
  return (
    <div class="group">
      <For each={c.leads()} keyed={(l) => l.kind + l.id}>
        {(l) => (
          <div class="line-row lead" ref={(el) => bindContextMenu(el, () => leadContextMenu(c, l()))}>
            <span class="lead-main">
              <span class="src" title={tr(l().kind)}><Icon name={sourceIcon[l().kind]} size={15} /></span>
              <span>
                <strong>{l().title}</strong>
                <Show when={l().rawTitle}>{(raw) => <code class="lead-raw">{raw()}</code>}</Show>
                <small>{[tr(l().kind), l().app, l().count > 1 && tr`出现 ${l().count} 次`, since(l().at, c.minute())].filter(Boolean).join(' · ')}</small>
              </span>
            </span>
            <button type="button" class="plain" onClick={() => c.review(l(), 'confirm')}>{tr`创建工单`}</button>
            <button type="button" class="plain" onClick={() => c.review(l(), 'dismiss')}>{verbs.drop.name}</button>
          </div>
        )}
      </For>
    </div>
  )
}

/** 首页上的入口，没有就不显示。 */
export function LeadsEntry() {
  const c = useConsole()
  const count = (kind: Lead['kind']) => c.leads().filter((l) => l.kind === kind).length
  const text = () => [count('报错') && tr`${count('报错')} 条报错`, count('线索') && tr`${count('线索')} 条线索`].filter(Boolean).join(tr`，`)
  return (
    <Show when={c.leads().length}>
      <button type="button" class="entry" onClick={c.openLeads}><Icon name="bug" size={16} /><span>{tr`${text()}未创建工单`}</span><Icon name="right" size={15} /></button>
    </Show>
  )
}

/** 盖在工单页上的一页。 */
export function LeadsPage() {
  const c = useConsole()
  return (
    <aside class="subpage" data-open={c.leadsOpen() ? '' : undefined} aria-hidden={c.leadsOpen() ? undefined : 'true'}>
      <Show when={c.leadsOpen()}>
        <header>
          <button type="button" class="round phone-only" aria-label={tr`返回`} onClick={c.close}><Icon name="back" size={22} /></button>
          <h1>{tr`未创建工单`}</h1>
          <span class="grow" />
          <button type="button" class="plain" onClick={() => c.inspect('check')}>{tr`核实设置`}</button>
          <button type="button" class="round wide-only" aria-label={tr`关闭`} onClick={c.close}><Icon name="x" size={18} /></button>
        </header>
        <div class="scroll">
          <Show when={c.leads().length} fallback={<div class="empty"><Icon name="check" size={30} /><b>{tr`暂无报错和线索`}</b></div>}><Leads /></Show>
        </div>
      </Show>
    </aside>
  )
}
