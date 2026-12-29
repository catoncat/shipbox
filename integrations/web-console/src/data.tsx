import { createSignal, For, onSettled, Show } from 'solid-js'
import type { DataStatus, PersonData } from '@shipbox/daemon/client'
import * as api from './api'
import { useConsole } from './state'
import { clock } from './time'
import { Icon, Menu } from './ui'
import { tr } from './lang'

const choices = [null, 30, 90, 180, 365]
const daysOf = (days: number | null) => (days === null ? tr`永久` : tr`${days} 天`)
type Ask = { name: string; note: string; go: string; run: () => Promise<unknown>; said: string }

/** 收件箱每天自己备份。恢复和自动删除都先说清影响，再点一次才做。 */
export function DataCare() {
  const c = useConsole()
  const [at, setAt] = createSignal<DataStatus>()
  const [error, setError] = createSignal('')
  const [ask, setAsk] = createSignal<Ask>()
  const [busy, setBusy] = createSignal(false)
  const read = () => api.dataStatus().then((next) => { setAt(next); setError('') }, (e: Error) => { setError(e.message) })
  onSettled(() => { void read() })
  const change = async (work: () => Promise<unknown>, said: string) => {
    if (busy()) return
    setBusy(true)
    if (await c.attempt(work, { text: said })) setAsk(undefined)
    await read()
    setBusy(false)
  }
  const keep = async (days: number | null) => {
    setAsk(undefined)
    const run = () => api.keepFeedback(days)
    if (days === null) return change(run, tr`已保存`)
    let expired = 0
    if (!await c.attempt(async () => { expired = (await api.dataStatus(days)).expired ?? 0 })) return
    if (!expired) return change(run, tr`已保存`)
    setAsk({ name: tr`保留 ${days} 天`, note: tr`将删除 ${expired} 条已结束的反馈，备份在 7 天后清除`, go: tr`确认删除`, run, said: tr`已保存` })
  }
  const restore = (name: string, when: string) => setAsk({ name: tr`恢复到 ${when} 的备份`, note: tr`之后收到的反馈不再显示，保留时间改为永久`, go: tr`恢复#备份`, run: () => api.restoreBackup(name), said: tr`已恢复备份` })
  return (
    <section class="data-care">
      <h2>{tr`备份和保留时间`}</h2>
      <Show when={at()} fallback={<p class={error() ? 'fail' : 'none'}>{error() || tr`加载中`}</p>}>
        {(now) => (
          <>
            <div class="group">
              <div class="line-row">
                <span><strong>{tr`收件箱备份`}</strong><small>{now().backups[0] ? tr`每天自动备份，最近一次 ${clock(Date.parse(now().backups[0]!.at))}` : tr`每天自动备份，暂无备份`}</small></span>
                <button type="button" class="plain" disabled={busy()} onClick={() => void change(api.backUp, tr`已备份`)}>{tr`立即备份`}</button>
              </div>
              <Show when={now().backups.length}>
                <div class="line-row">
                  <span><strong>{tr`恢复备份`}</strong><small>{tr`恢复前先备份现有数据`}</small></span>
                  <Menu label={tr`恢复备份`} class="filter" disabled={busy()} trigger={<><span class="value">{tr`选择`}</span><Icon name="updown" size={13} /></>}>
                    <p class="menu-title">{tr`恢复到`}</p>
                    <For each={now().backups} keyed={(b) => b.name}>{(b) => <button type="button" class="item" data-close onClick={() => restore(b().name, clock(Date.parse(b().at)))}><span>{clock(Date.parse(b().at))}</span></button>}</For>
                  </Menu>
                </div>
              </Show>
              <div class="line-row">
                <span><strong>{tr`反馈保留时间`}</strong><small>{tr`已结束的反馈和截图，超过此时间无更新则删除`}</small></span>
                <Menu label={tr`反馈保留时间`} class="filter" disabled={busy()} trigger={<><span class="value">{daysOf(now().keepDays)}</span><Icon name="updown" size={13} /></>}>
                  <p class="menu-title">{tr`反馈保留时间`}</p>
                  <For each={choices.includes(now().keepDays) ? choices : [...choices, now().keepDays]}>{(days) => <button type="button" class="item" data-close onClick={() => void keep(days)}><span>{daysOf(days)}</span><Show when={now().keepDays === days}><Icon name="check" size={16} /></Show></button>}</For>
                </Menu>
              </div>
              <Show when={ask()}>{(a) => (
                <div class="line-row sure" role="alert">
                  <span><strong>{a().name}</strong><small>{a().note}</small></span>
                  <span class="acts"><button type="button" class="plain" disabled={busy()} onClick={() => setAsk(undefined)}>{tr`取消`}</button>
                  <button type="button" class="plain danger" disabled={busy()} onClick={() => void change(a().run, a().said)}>{a().go}</button></span>
                </div>
              )}</Show>
            </div>
            <Show when={now().backupError}>{(why) => <><p class="fail" role="alert">{tr`备份失败，稍后自动重试`}</p><code class="error">{why()}</code></>}</Show>
            <p class="none">{now().orderBackups[0] ? tr`工单和设置另在本机备份，最近一次 ${clock(Date.parse(now().orderBackups[0]!.at))}` : tr`工单和设置另在本机每天备份`}</p>
          </>
        )}
      </Show>
    </section>
  )
}

/** 一位客户在这个项目里的全部反馈，打开后才读取。 */
export function PersonCare(props: { feedback: string }) {
  const c = useConsole()
  const [who, setWho] = createSignal<PersonData>()
  const [error, setError] = createSignal('')
  const [sure, setSure] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const open = (el: HTMLDetailsElement) => {
    if (!el.open) return void setSure(false)
    void api.person(props.feedback).then((next) => { setWho(next); setError('') }, (e: Error) => { setError(e.message) })
  }
  const erase = async () => {
    setBusy(true)
    await c.attempt(() => api.erasePerson(props.feedback), { text: tr`已删除，本机的副本稍后清除` })
    setBusy(false)
  }
  return (
    <details class="ending" onToggle={(e) => open(e.currentTarget)}>
      <summary class="item"><span>{tr`客户数据`}</span><Icon name="down" size={15} /></summary>
      <Show when={who()} fallback={<p class={['menu-note', { fail: !!error() }]}>{error() || tr`加载中`}</p>}>
        {(p) => (
          <>
            <p class="menu-note">{p().anonymous ? tr`匿名提交，仅包含此条反馈` : tr`${p().name ?? tr`客户`} · ${p().feedback} 条反馈`}</p>
            <a class="item" data-close href={api.personExport(props.feedback)} download="">{tr`导出反馈和附件`}</a>
            <Show when={sure()} fallback={<button type="button" class="item danger" onClick={() => setSure(true)}><span>{tr`删除全部反馈`}</span></button>}>
              <p class="menu-note">{tr`同时删除本机记录和备份，无法恢复`}</p>
              <button type="button" class="item danger" data-close disabled={busy()} onClick={() => void erase()}><span>{tr`确认删除 ${p().feedback} 条反馈`}</span></button>
            </Show>
          </>
        )}
      </Show>
    </details>
  )
}
