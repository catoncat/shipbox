import { createSignal, onSettled, Show } from 'solid-js'
import type { TelegramStatus } from '@shipbox/daemon/client'
import * as api from './api'
import { useConsole } from './state'
import { CopyLine } from './ui'
import { refusalOf } from './words'
import { tr } from './lang'

/** 有事等你时发到你的 Telegram：填 Token，在 Telegram 点开始，收到第一条消息就通了。 */
export function Telegram() {
  const c = useConsole()
  const [at, setAt] = createSignal<TelegramStatus>()
  const [error, setError] = createSignal('')
  const [token, setToken] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const read = () => api.telegram().then((next) => { setAt(next); setError('') }, (e: Error) => { setError(e.message) })
  onSettled(() => {
    void read()
    // 在 Telegram 点了开始以后，这里自己变成已连接。
    const timer = setInterval(() => { const now = at(); if (!document.hidden && !busy() && (!now || (now.bot && !now.chat))) void read() }, 2000)
    return () => clearInterval(timer)
  })
  const change = async (work: () => Promise<TelegramStatus>) => {
    if (busy()) return
    setBusy(true)
    if (await c.attempt(async () => { setAt(await work()) })) { setToken(''); c.hush() }
    setBusy(false)
  }
  const disconnect = () => void change(api.disconnectTelegram)
  const Problem = () => <Show when={at()?.problem}>{(why) => <p class="fail" role="alert">{refusalOf(why())}</p>}</Show>

  const Connect = () => (
    <form class="group" onSubmit={(e) => { e.preventDefault(); void change(() => api.connectTelegram(token())) }}>
      <div class="line-row">
        <span><strong>{tr`新建机器人`}</strong><small>{tr`向 @BotFather 发送 /newbot，按提示取名`}</small></span>
        <a class="plain" href="https://t.me/BotFather" target="_blank" rel="noreferrer">{tr`打开 BotFather`}</a>
      </div>
      <div class="line-row text">
        <label for="telegram-token"><strong>Token</strong><small>{tr`创建后由 BotFather 提供`}</small></label>
        <span><input id="telegram-token" type="password" required autocomplete="off" spellcheck={false} placeholder="123456:ABC…" value={token()} onInput={(e) => setToken(e.currentTarget.value)} />
          <button type="submit" class="plain" disabled={busy() || !token().trim()}>{busy() ? tr`连接中` : tr`连接`}</button></span>
      </div>
    </form>
  )
  const Start = (props: { link: string; bot: string }) => (
    <>
      <div class="group">
        <div class="line-row">
          <span><strong>@{props.bot}</strong><small>{tr`打开后点击「开始」，仅发送到此账号`}</small></span>
          <a class="primary" href={props.link} target="_blank" rel="noreferrer">{tr`打开 Telegram`}</a>
        </div>
        <div class="line-row"><span><small>{tr`Telegram 在其他设备时，在该设备打开此链接`}</small><CopyLine text={props.link} label={tr`复制链接`} said={tr`已复制链接`} say={c.say} /></span></div>
      </div>
      <Show when={at()?.problem} fallback={<p class="typing" role="status"><i class="spin" />{tr`等待点击「开始」`}</p>}><Problem /></Show>
      <div class="acts"><button type="button" class="plain" disabled={busy()} onClick={disconnect}>{tr`更换机器人`}</button></div>
    </>
  )
  const Connected = (props: { chat: string; bot: string }) => (
    <>
      <div class="group"><div class="line-row"><span><strong>{props.chat}</strong><small>{tr`由 @${props.bot} 发送`}</small></span><Show when={!at()?.problem}><small class="ok">{tr`已连接`}</small></Show></div></div>
      <Problem />
      <div class="acts">
        <button type="button" class="plain" onClick={() => void c.attempt(api.testTelegram, { text: tr`已发送，在 Telegram 查看` }).then(read)}>{tr`发送测试消息`}</button>
        <button type="button" class="plain" disabled={busy()} onClick={disconnect}>{tr`断开`}</button>
      </div>
    </>
  )
  return (
    <section class="telegram">
      <h2>{tr`Telegram 通知`}</h2>
      <p class="none">{tr`工单需要确认或上线后发送，关闭看板也能收到`}</p>
      <Show when={at()} fallback={<p class={error() ? 'fail' : 'none'}>{error() || tr`加载中`}</p>}>
        {(now) => (
          <Show when={now().bot} fallback={<Connect />}>
            {(bot) => <Show when={now().chat} fallback={<Start link={now().link ?? ''} bot={bot()} />}>{(chat) => <Connected chat={chat()} bot={bot()} />}</Show>}
          </Show>
        )}
      </Show>
    </section>
  )
}
