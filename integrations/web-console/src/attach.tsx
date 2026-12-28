import { createSignal, For, Show } from 'solid-js'
import { isImageUploadFile, MAX_RAW_IMAGE_INPUT_BYTES } from '../../../packages/widget/src/image-compress'
import { ALLOWED_UPLOAD_EXTS, MAX_UPLOAD_BYTES, UPLOAD_ACCEPT_ATTR } from '../../../packages/widget/src/types-local'
import { Icon } from './ui'
import { tr } from './lang'

interface Attached { file: File; url?: string }
const free = (gone: Attached[]) => { for (const { url } of gone) if (url) URL.revokeObjectURL(url) }

/** 一个输入框里待发送的附件：选择、粘贴和拖入都放到这里。 */
export function createAttachments() {
  const [list, setList] = createSignal<Attached[]>([])
  const [refused, setRefused] = createSignal('')
  const add = (files: Iterable<File>) => {
    const room = 20 - list().length
    const added: Attached[] = []
    let why = ''
    for (const file of files) {
      const image = isImageUploadFile(file)
      if (!image && !ALLOWED_UPLOAD_EXTS.has(file.name.split('.').at(-1)!.toLowerCase())) why = tr`不支持此文件类型`
      else if (file.size > (image ? MAX_RAW_IMAGE_INPUT_BYTES : MAX_UPLOAD_BYTES)) why = image ? tr`图片不能超过 20 MB` : tr`附件不能超过 5 MB`
      else if (added.length >= room) why = tr`附件不能超过 20 个`
      else added.push({ file, url: image ? URL.createObjectURL(file) : undefined })
    }
    setRefused(why)
    setList((now) => [...now, ...added])
  }
  const remove = (gone: Attached[]) => {
    free(gone)
    setList((now) => now.filter((f) => !gone.includes(f)))
    setRefused('')
  }
  return {
    list, refused, add, remove, free,
    clear: () => remove(list()),
    /** 发送时先从输入框取走，失败再放回。 */
    take: () => { const now = list(); setList([]); setRefused(''); return now },
    restore: (back: Attached[]) => { setList((now) => [...back, ...now]) },
    over: (e: DragEvent) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault() },
    drop: (e: DragEvent) => { if (e.dataTransfer?.files.length) { e.preventDefault(); add(e.dataTransfer.files) } },
    /** 从表格复制时剪贴板里也有图片，这时只要文字。 */
    paste: (e: ClipboardEvent) => { const from = e.clipboardData; if (from?.files.length && !from.types.includes('text/plain')) { e.preventDefault(); add(from.files) } },
  }
}
type Attachments = ReturnType<typeof createAttachments>

export const AttachedList = (props: { of: Attachments; disabled?: boolean }) => (
  <Show when={props.of.list().length}>
    <ul class="attached" aria-label={tr`附件`}>
      <For each={props.of.list()}>
        {(f) => (
          <li>
            <Show when={f.url} fallback={<span class="file"><Icon name="file" size={14} /><span>{f.file.name}</span></span>}><img src={f.url} alt={f.file.name} /></Show>
            <button type="button" aria-label={tr`移除 ${f.file.name}`} disabled={props.disabled} onClick={() => props.of.remove([f])}><Icon name="x" size={12} /></button>
          </li>
        )}
      </For>
    </ul>
  </Show>
)

/** `wide` 是表单里的整行按钮，否则是输入框旁的图标。 */
export function AttachButton(props: { of: Attachments; wide?: boolean; disabled?: boolean }) {
  let picker!: HTMLInputElement
  return (
    <>
      <input ref={(el) => { picker = el }} type="file" multiple hidden accept={UPLOAD_ACCEPT_ATTR} onChange={(e) => { props.of.add(e.currentTarget.files ?? []); e.currentTarget.value = '' }} />
      <button type="button" class={props.wide ? 'item' : 'clip'} aria-label={tr`上传截图或附件`} disabled={props.disabled} onClick={() => picker.click()}>
        <Show when={props.wide}><span>{tr`上传截图或附件`}<small>{tr`可粘贴或拖入`}</small></span></Show><Icon name="clip" size={16} />
      </button>
    </>
  )
}
