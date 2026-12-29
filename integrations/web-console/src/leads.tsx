import { createMemo, For, Show } from 'solid-js'
import type { MutedErrorItem } from '@shipbox/daemon/client'
import { leadContextMenu } from './context-actions'
import { bindContextMenu } from './context-menu'
import { useConsole } from './state'
import { since } from './time'
import type { Lead } from './types'
import { Icon, Menu } from './ui'
import { sourceIcon, verbs } from './words'
import { tr } from './lang'

function leadFacts(l: Lead, now: number): string {
  return [
    l.app,
    (l.count15m ?? 0) > 0 && tr`近 15 分钟 ${l.count15m!} 次`,
    (l.sessions15m ?? 0) > 0 && tr`影响 ${l.sessions15m!} 会话`,
    l.count > 1 && tr`出现 ${l.count} 次`,
    (l.members?.length ?? 0) > 1 && tr`包含 ${l.members!.length} 项`,
    l.release,
    since(l.at, now),
  ].filter(Boolean).join(' · ')
}

function muteModeLabel(item: MutedErrorItem): string {
  if (item.mode === 'forever') return tr`永久静音`
  if (item.mode === 'release') return item.mutedRelease && item.mutedRelease !== 'unknown'
    ? tr`本版本静音 · ${item.mutedRelease}`
    : tr`本版本静音`
  return tr`静音 7 天`
}

function LeadRow(props: { lead: Lead; quiet?: boolean }) {
  const c = useConsole()
  const l = () => props.lead
  const isError = () => l().kind === '报错'
  const hasDetail = () => Boolean(l().rawTitle || (l().members?.length ?? 0) > 1 || l().routes?.length)
  return (
    <div class={['line-row lead', { 'lead-quiet': props.quiet }]} ref={(el) => bindContextMenu(el, () => leadContextMenu(c, l()))}>
      <span class="lead-main">
        <span class="src" title={tr(l().kind)}><Icon name={sourceIcon[l().kind]} size={15} /></span>
        <span>
          <span class="lead-head">
            <strong>{l().title}</strong>
            <Show when={l().lane === 'upstream' && l().ongoing}><em class="lead-tag warn">{tr`持续波动`}</em></Show>
            <Show when={l().lane === 'upstream' && !l().ongoing}><em class="lead-tag">{tr`已平息`}</em></Show>
            <Show when={l().lane === 'noise'}><em class="lead-tag">{tr`偶发`}</em></Show>
          </span>
          <Show when={l().cause}>{(cause) => <p class="lead-note">{cause()}</p>}</Show>
          <Show when={l().recommendation}>{(rec) => <p class="lead-rec">{rec()}</p>}</Show>
          <small>{leadFacts(l(), c.minute())}</small>
          <Show when={isError() && l().priorWorkOrderId && l().lane !== 'linked'}>
            <button type="button" class="lead-prior" title={l().priorWorkOrderTitle} onClick={() => c.open(l().priorWorkOrderId!)}>{tr`查看相关工单`}</button>
          </Show>
          <Show when={isError() && hasDetail()}>
            <details class="lead-details">
              <summary>{tr`查看原文`}</summary>
              <Show when={l().rawTitle && (l().members?.length ?? 0) <= 1}>
                <code class="lead-raw">{l().rawTitle}</code>
              </Show>
              <Show when={(l().members?.length ?? 0) > 1}>
                <ul class="lead-members">
                  <For each={l().members ?? []} keyed={(m) => m.id}>
                    {(m) => (
                      <li>
                        <code class="lead-raw">{m().rawTitle ?? m().title}</code>
                        <small>{[m().count > 1 && tr`出现 ${m().count} 次`, m().count15m > 0 && tr`近 15 分钟 ${m().count15m} 次`, m().routes.slice(0, 2).join(', ')].filter(Boolean).join(' · ')}</small>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </details>
          </Show>
        </span>
      </span>
      <span class="lead-acts">
        <Show
          when={l().lane === 'linked' && l().linkedWorkOrderId}
          fallback={<button type="button" class="plain" onClick={() => c.review(l(), 'confirm')}>{tr`创建工单`}</button>}
        >
          {(woId) => <button type="button" class="plain" onClick={() => c.open(woId())}>{tr`查看工单`}</button>}
        </Show>
        <Show
          when={isError()}
          fallback={<button type="button" class="plain" onClick={() => c.review(l(), 'dismiss')}>{verbs.drop.name}</button>}
        >
          <Menu label={tr`静音`} class="plain" trigger={<>{tr`静音`}<Icon name="down" size={12} /></>}>
            <button type="button" class="item" data-close onClick={() => c.review(l(), 'dismiss', '7d')}><span>{tr`静音 7 天`}</span></button>
            <button type="button" class="item" data-close onClick={() => c.review(l(), 'dismiss', 'release')}><span>{tr`本版本静音`}</span></button>
            <button type="button" class="item" data-close onClick={() => c.review(l(), 'dismiss', 'forever')}><span>{tr`永久静音`}</span></button>
            <button type="button" class="item" data-close onClick={() => c.review(l(), 'dismiss', 'once')}><span>{tr`仅本次关闭`}</span></button>
          </Menu>
        </Show>
      </span>
    </div>
  )
}

/** 还没开单的线索和报错。按决策价值分流：建议修复、持续波动、已关联工单与已收纳。 */
export function Leads() {
  const c = useConsole()
  const fix = createMemo(() => c.leads().filter((l) => l.kind === '报错' && (!l.lane || l.lane === 'fix')))
  const ongoingUpstream = createMemo(() => c.leads().filter((l) => l.kind === '报错' && l.lane === 'upstream' && l.ongoing))
  const findings = createMemo(() => c.leads().filter((l) => l.kind === '线索'))
  const linked = createMemo(() => c.leads().filter((l) => l.kind === '报错' && l.lane === 'linked'))
  const folded = createMemo(() => c.leads().filter((l) => l.kind === '报错' && (l.lane === 'noise' || (l.lane === 'upstream' && !l.ongoing))))
  const foldedTotal = createMemo(() => folded().length + c.mutedErrors().length)

  return (
    <div class="leads-stack">
      <Show when={fix().length}>
        <section class="leads-sec">
          <h2>{tr`建议修复`}<span>{tr`${fix().length} 条`}</span></h2>
          <div class="group">
            <For each={fix()} keyed={(l) => l.kind + l.id}>{(l) => <LeadRow lead={l()} />}</For>
          </div>
        </section>
      </Show>
      <Show when={ongoingUpstream().length}>
        <section class="leads-sec">
          <h2>{tr`持续波动`}<span>{tr`${ongoingUpstream().length} 条`}</span></h2>
          <div class="group">
            <For each={ongoingUpstream()} keyed={(l) => l.kind + l.id}>{(l) => <LeadRow lead={l()} />}</For>
          </div>
        </section>
      </Show>
      <Show when={findings().length}>
        <section class="leads-sec">
          <h2>{tr`线索`}<span>{tr`${findings().length} 条`}</span></h2>
          <div class="group">
            <For each={findings()} keyed={(l) => l.kind + l.id}>{(l) => <LeadRow lead={l()} />}</For>
          </div>
        </section>
      </Show>
      <Show when={linked().length}>
        <section class="leads-sec">
          <h2>{tr`已关联工单`}<span>{tr`${linked().length} 条`}</span></h2>
          <div class="group">
            <For each={linked()} keyed={(l) => l.kind + l.id}>{(l) => <LeadRow lead={l()} quiet />}</For>
          </div>
        </section>
      </Show>
      <Show when={foldedTotal()}>
        <details class="leads-folded">
          <summary>
            <span>{tr`已收纳`}</span>
            <small>{tr`${foldedTotal()} 条`}</small>
          </summary>
          <Show when={folded().length}>
            <div class="leads-folded-bar">
              <button type="button" class="plain" onClick={() => c.muteBatch(folded(), '7d')}>{tr`全部静音 7 天`}</button>
            </div>
            <div class="group">
              <For each={folded()} keyed={(l) => l.kind + l.id}>{(l) => <LeadRow lead={l()} quiet />}</For>
            </div>
          </Show>
          <Show when={c.mutedErrors().length}>
            <div class="group">
              <For each={c.mutedErrors()} keyed={(m) => m.familyId}>
                {(m) => (
                  <div class="line-row lead lead-quiet">
                    <span class="lead-main">
                      <span class="src"><Icon name="ban" size={15} /></span>
                      <span>
                        <strong>{m().title}</strong>
                        <small>{[m().appId, muteModeLabel(m()), since(Date.parse(m().mutedAt) || 0, c.minute())].filter(Boolean).join(' · ')}</small>
                      </span>
                    </span>
                    <button type="button" class="plain" onClick={() => c.unmuteError(m().familyId)}>{tr`恢复显示`}</button>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </details>
      </Show>
    </div>
  )
}

/** 首页上的入口，只计入需要关注的线索、建议修复与持续波动，已收纳的不打扰。 */
export function LeadsEntry() {
  const c = useConsole()
  const count = (kind: Lead['kind']) => c.actionableLeads().filter((l) => l.kind === kind).length
  const text = () => [count('报错') && tr`${count('报错')} 条报错`, count('线索') && tr`${count('线索')} 条线索`].filter(Boolean).join(tr`，`)
  return (
    <Show when={c.actionableLeads().length}>
      <button type="button" class="entry" onClick={c.openLeads}><Icon name="bug" size={16} /><span>{tr`${text()}未创建工单`}</span><Icon name="right" size={15} /></button>
    </Show>
  )
}

/** 盖在工单页上的一页。 */
export function LeadsPage() {
  const c = useConsole()
  const busy = () => c.organizingErrors() || c.errorDesk().organizing
  const hasErrors = () => c.leads().some((l) => l.kind === '报错')
  const hasAny = () => c.leads().length > 0 || c.mutedErrors().length > 0
  return (
    <aside class="subpage" data-open={c.leadsOpen() ? '' : undefined} aria-hidden={c.leadsOpen() ? undefined : 'true'}>
      <Show when={c.leadsOpen()}>
        <header>
          <button type="button" class="round phone-only" aria-label={tr`返回`} onClick={c.close}><Icon name="back" size={22} /></button>
          <h1>{tr`未创建工单`}</h1>
          <span class="grow" />
          <Show when={hasErrors()}>
            <button type="button" class="plain" disabled={busy()} onClick={c.organizeErrors}>{busy() ? tr`整理中` : tr`重新整理`}</button>
          </Show>
          <button type="button" class="plain" onClick={() => c.inspect('check')}>{tr`核实设置`}</button>
          <button type="button" class="round wide-only" aria-label={tr`关闭`} onClick={c.close}><Icon name="x" size={18} /></button>
        </header>
        <div class="scroll">
          <Show when={hasAny()} fallback={<div class="empty"><Icon name="check" size={30} /><b>{tr`暂无报错和线索`}</b></div>}><Leads /></Show>
        </div>
      </Show>
    </aside>
  )
}
