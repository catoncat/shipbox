import { createSignal, onFlush, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { AttachButton, AttachedList, createAttachments } from './attach'
import { Icon, onSwitch } from './ui'
import { tr } from './lang'

/** 对话框底部的输入框。`of` 换了就清空，发送失败时把原话放回来。 */
export function Composer(props: { of: string; hint: string; busy?: boolean; button?: string; tools?: JSX.Element; send: (text: string, files: File[]) => Promise<boolean> }) {
  const [text, setText] = createSignal('')
  const files = createAttachments()
  let field: HTMLTextAreaElement | undefined
  const fit = () => {
    if (!field) return
    field.style.height = 'auto'
    field.style.height = `${field.scrollHeight}px`
  }
  onSwitch(() => props.of, () => { setText(''); files.clear(); if (field) field.style.height = '' })
  const submit = async () => {
    const body = text().trim(), at = props.of
    if (!body || props.busy) return
    const sent = files.take()
    onFlush(() => { setText(''); if (field) field.style.height = '' })
    if (await props.send(body, sent.map((f) => f.file))) return files.free(sent)
    // 等结果时可能已经换了一单，别把这句话放进另一单的输入框。
    if (props.of !== at) return files.free(sent)
    setText(body)
    files.restore(sent)
    requestAnimationFrame(fit)
  }
  return (
    <form class="composer" onDragOver={files.over} onDrop={files.drop} onPaste={files.paste} onSubmit={(e) => { e.preventDefault(); void submit() }}>
      <AttachedList of={files} />
      <Show when={files.refused()}><p class="danger" role="alert">{files.refused()}</p></Show>
      <textarea
        ref={(el) => { field = el }} rows={1} maxlength={4000} autocomplete="off" enterkeyhint="send" aria-label={props.hint} placeholder={props.hint} value={text()}
        onInput={(e) => { setText(e.currentTarget.value); fit() }}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.shiftKey || e.isComposing || matchMedia('(pointer: coarse)').matches) return
          e.preventDefault()
          e.currentTarget.form?.requestSubmit()
        }}
      />
      <div class="composer-bar">
        {props.tools}<span class="grow" />
        <AttachButton of={files} />
        <Show when={props.button} fallback={<button type="submit" class="send" aria-label={tr`发送`} disabled={!text().trim() || props.busy}><Icon name="up" size={17} /></button>}>
          <button type="submit" class="primary" disabled={!text().trim() || props.busy}>{props.button}</button>
        </Show>
      </div>
    </form>
  )
}
