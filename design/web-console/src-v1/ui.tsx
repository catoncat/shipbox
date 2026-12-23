import { createUniqueId, onSettled } from 'solid-js'
import type { JSX } from '@solidjs/web'

const paths: Record<string, string> = {
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  message: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
  layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/>',
  pause: '<circle cx="12" cy="12" r="10"/><path d="M10 15V9M14 15V9"/>',
  archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  updown: '<path d="m7 15 5 5 5-5M7 9l5-5 5 5"/>',
  up: '<path d="m5 12 7-7 7 7M12 19V5"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  play: '<path d="M6 4.5v15a1 1 0 0 0 1.53.85l12-7.5a1 1 0 0 0 0-1.7l-12-7.5A1 1 0 0 0 6 4.5z"/>',
  redo: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
  ban: '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>',
  box: '<path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/><path d="M12 22V12M3.3 7 12 12l8.7-5"/>',
  gear: '<path d="M20 7h-9M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>'
}
export function Icon(props: { name: string; size?: number }) {
  return (
    <svg class="icon" aria-hidden="true" viewBox="0 0 24 24" width={props.size ?? 18} height={props.size ?? 18} innerHTML={paths[props.name]} />
  )
}

/** 手机上把底部面板往下拖就关掉。电脑上是普通菜单，不受影响。 */
function sheet(el: HTMLElement) {
  let from = 0
  let moved = 0
  const phone = matchMedia('(width < 44rem)')
  el.addEventListener('touchstart', (e) => { from = phone.matches && el.scrollTop <= 0 ? e.touches[0]!.clientY : 0 }, { passive: true })
  el.addEventListener('touchmove', (e) => {
    if (!from) return
    moved = Math.max(0, e.touches[0]!.clientY - from)
    if (moved && e.cancelable) e.preventDefault()
    el.style.translate = `0 ${moved}px`
    el.style.transitionDuration = '0s'
  }, { passive: false })
  const end = () => {
    el.style.translate = el.style.transitionDuration = ''
    if (moved > el.offsetHeight / 4) el.hidePopover()
    from = moved = 0
  }
  el.addEventListener('touchend', end)
  el.addEventListener('touchcancel', end)
}

/** 菜单。电脑上贴着按钮弹出，手机上是底部面板。层级、点外面关闭和 Esc 都由浏览器的 Popover 负责。 */
export function Menu(props: { label: string; class?: string; side?: 'up'; trigger: JSX.Element; children: JSX.Element }) {
  const id = createUniqueId()
  let panel!: HTMLDivElement
  return (
    <>
      <button type="button" class={props.class} aria-label={props.label} popovertarget={id}>{props.trigger}</button>
      <div
        id={id} popover="auto" class={['menu', props.side]} ref={[(el: HTMLDivElement) => { panel = el }, sheet]}
        onClick={(e) => { if ((e.target as Element).closest('[data-close]')) panel.hidePopover() }}
      >
        {props.children}
      </div>
    </>
  )
}

export function Segments<T extends string>(props: { label: string; value: T; options: [T, string][]; onPick: (value: T) => void }) {
  return (
    <div class="segments" role="group" aria-label={props.label} style={{ '--n': props.options.length, '--i': props.options.findIndex(([v]) => v === props.value) }}>
      {props.options.map(([value, name]) => (
        <button type="button" aria-pressed={props.value === value ? 'true' : 'false'} onClick={() => props.onPick(value)}>{name}</button>
      ))}
    </div>
  )
}

export function useKey(handler: (e: KeyboardEvent) => void) {
  onSettled(() => {
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  })
}
