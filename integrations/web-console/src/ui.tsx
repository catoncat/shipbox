import { createEffect, createSignal, createUniqueId, Errored, onSettled, Show, type ParentProps } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { TerminalTakeover } from '@shipbox/daemon/client'
import { tr } from './lang'
import { isPhoneLayout } from './viewport'

/** 换了一条才做，刷新时不做。`defer` 只跳过第一次，之后值没变也会触发。 */
export const onSwitch = (id: () => string | undefined, then: () => void) => createEffect(id, (next, last) => { if (last !== undefined && next !== last) then() })

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* fall back below */ }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.cssText = 'position:fixed;top:-9999px;opacity:0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

type Say = (notice: { text: string; fail?: boolean }) => void
/** 一段要拿到别处用的文字，点击复制。 */
export const CopyLine = (props: { text: string; label: string; said: string; say: Say }) => (
  <button type="button" class="command" title={props.label} onClick={async () => props.say(await copyText(props.text) ? { text: props.said } : { text: tr`复制失败，请重试`, fail: true })}>
    <code>{props.text}</code><Icon name="copy" size={15} />
  </button>
)

/** 在终端运行的命令。已经运行时不再显示。 */
export function TerminalCommand(props: { of?: TerminalTakeover; say: Say }) {
  return <Show when={props.of && !props.of.started && props.of.command}>{(command) => <CopyLine text={command()} label={tr`复制命令`} said={tr`已复制命令`} say={props.say} />}</Show>
}

export function agentLocator(item: { id: string; app: string; title: string; route?: string }): string {
  return [
    `Shipbox ${item.id} (${item.app}) ${item.title}`,
    item.route ? `route: ${item.route}` : '',
    `order_get(id="${item.id}")`,
  ].filter(Boolean).join('\n')
}

const paths: Record<string, string> = {
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
  message: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
  layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/>',
  pause: '<circle cx="12" cy="12" r="10"/><path d="M10 15V9M14 15V9"/>',
  archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  install: '<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>',
  more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  updown: '<path d="m7 15 5 5 5-5M7 9l5-5 5 5"/>',
  up: '<path d="m5 12 7-7 7 7M12 19V5"/>',
  clip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  plus: '<path d="M5 12h14M12 5v14"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  play: '<path d="M6 4.5v15a1 1 0 0 0 1.53.85l12-7.5a1 1 0 0 0 0-1.7l-12-7.5A1 1 0 0 0 6 4.5z"/>',
  redo: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
  ban: '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
  alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>',
  bug: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4M12 17h.01"/>',
  bulb: '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5M9 18h6M10 22h4"/>',
  spark: '<path d="M12 3l1.9 5.1a3 3 0 0 0 1.8 1.8L21 12l-5.3 2.1a3 3 0 0 0-1.8 1.8L12 21l-1.9-5.1a3 3 0 0 0-1.8-1.8L3 12l5.3-2.1a3 3 0 0 0 1.8-1.8Z"/>',
  chart: '<path d="M3 3v16a2 2 0 0 0 2 2h16M18 17V9M13 17V5M8 17v-3"/>',
  split: '<path d="M16 3h5v5M8 3H3v5M12 22v-8.3a4 4 0 0 0-1.17-2.87L3 3M15 9l6-6"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3M12 17h.01"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  right: '<path d="m9 18 6-6-6-6"/>',
  merge: '<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/>',
  bell: '<path d="M10.27 21a2 2 0 0 0 3.46 0"/><path d="M3.26 15.33A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.67C19.41 13.96 18 12.5 18 8A6 6 0 0 0 6 8c0 4.5-1.41 5.96-2.74 7.33"/>',
  flow: '<rect width="8" height="8" x="3" y="3" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/><rect width="8" height="8" x="13" y="13" rx="2"/>',
  gear: '<path d="M20 7h-9M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
  filter: '<path d="M3 6h18M6.5 12h11M10 18h4"/>',
  monitor: '<rect width="18" height="13" x="3" y="4" rx="2"/><path d="M8 21h8M12 17v4"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2m-7.07-17.07 1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32 1.41-1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
}
export function Icon(props: { name: string; size?: number }) {
  return (
    <svg class="icon" aria-hidden="true" viewBox="0 0 24 24" width={props.size ?? 18} height={props.size ?? 18} innerHTML={paths[props.name]} />
  )
}

export function BrandMark() {
  return (
    <svg class="mark" aria-hidden="true" viewBox="0 0 64 64" width="28" height="28" fill="none">
      <defs>
        <linearGradient id="sb-logo-bg" x1="8" y1="4" x2="56" y2="62" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#26252c" />
          <stop offset="100%" stop-color="#15151a" />
        </linearGradient>
        <radialGradient id="sb-logo-glow" cx="32" cy="12" r="38" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#f5b363" stop-opacity="0.19" />
          <stop offset="100%" stop-color="#f5b363" stop-opacity="0" />
        </radialGradient>
        <linearGradient id="sb-logo-cat" x1="32" y1="11" x2="32" y2="34" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#ffffff" />
          <stop offset="100%" stop-color="#e9eef7" />
        </linearGradient>
        <linearGradient id="sb-logo-box" x1="32" y1="32" x2="32" y2="53.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#f5b764" />
          <stop offset="100%" stop-color="#d47820" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="16" fill="url(#sb-logo-bg)" />
      <rect width="64" height="64" rx="16" fill="url(#sb-logo-glow)" />
      <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="15.25" stroke="#ffffff" stroke-opacity="0.14" stroke-width="1.5" />
      <path d="M15.8 33.8C15.5 30.2 15.8 26.8 16.6 23.6C17.0 19.8 17.5 15.8 18.8 12.8C19.5 11.1 21.7 10.7 23.1 11.9L27.7 15.6C29.1 15.2 30.5 15.0 32 15.0C33.5 15.0 34.9 15.2 36.3 15.6L40.9 11.9C42.3 10.7 44.5 11.1 45.2 12.8C46.5 15.8 47.0 19.8 47.4 23.6C48.2 26.8 48.5 30.2 48.2 33.8H15.8Z" fill="url(#sb-logo-cat)" />
      <ellipse cx="25.8" cy="25.0" rx="2.35" ry="2.65" fill="#161822" />
      <ellipse cx="38.2" cy="25.0" rx="2.35" ry="2.65" fill="#161822" />
      <path d="M14.2 33.0L8.8 37.2C8.0 37.8 8.4 39.2 9.5 39.2H15.2V33.0H14.2Z" fill="#bf681a" />
      <path d="M49.8 33.0L55.2 37.2C56.0 37.8 55.6 39.2 54.5 39.2H48.8V33.0H49.8Z" fill="#bf681a" />
      <rect x="13.5" y="32.4" width="37" height="20.8" rx="4.5" fill="url(#sb-logo-box)" />
      <rect x="27.5" y="37.4" width="9" height="2.6" rx="1.3" fill="#944b0f" fill-opacity="0.45" />
    </svg>
  )
}

/** 一块画不出来时只换掉这一块，别的地方照常能点，也能返回。 */
export const Guard = (props: ParentProps<{ back?: () => void }>) => (
  <Errored fallback={(error, reset) => {
    console.error(error())
    const again = () => { props.back?.(); reset() }
    return <div class="empty" role="alert"><Icon name="alert" size={30} /><b>{tr`内容加载失败`}</b><button type="button" class="plain" onClick={again}>{props.back ? tr`返回` : tr`重试`}</button></div>
  }}>{props.children}</Errored>
)

/** 手机上把底部面板往下拖就关掉。电脑上是普通菜单，不受影响。 */
export function sheet(el: HTMLElement) {
  let from = 0
  let moved = 0
  el.addEventListener('touchstart', (e) => { from = isPhoneLayout() && el.scrollTop <= 0 ? e.touches[0]!.clientY : 0 }, { passive: true })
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

/** AI 写的长文先显示几行，展开后看全文。 */
export function Long(props: { text: string }) {
  const [open, setOpen] = createSignal(false)
  onSwitch(() => props.text, () => setOpen(false))
  const long = () => props.text.length > 160
  return (
    <>
      <p class={['prose lines', { clamp: long() && !open() }]}>{props.text}</p>
      <Show when={long()}><button type="button" class="more" aria-expanded={open() ? 'true' : 'false'} onClick={() => setOpen(!open())}>{open() ? tr`收起` : tr`展开全文`}</button></Show>
    </>
  )
}

/** 菜单。电脑上贴着按钮弹出，手机上是底部面板。层级、点外面关闭和 Esc 都由浏览器的 Popover 负责。 */
export function Menu(props: { label: string; class?: JSX.HTMLAttributes<HTMLButtonElement>['class']; side?: 'up'; disabled?: boolean; trigger: JSX.Element; children: JSX.Element; onToggle?: (panel?: HTMLDivElement) => void }) {
  const id = createUniqueId()
  let panel!: HTMLDivElement
  return (
    <>
      <button type="button" class={props.class} aria-label={props.label} disabled={props.disabled} popovertarget={id}>{props.trigger}</button>
      <div
        id={id} popover="auto" class={['menu', props.side]} ref={[(el: HTMLDivElement) => { panel = el }, sheet]}
        onToggle={(e) => props.onToggle?.(e.newState === 'open' ? panel : undefined)}
        onClick={(e) => { if ((e.target as Element).closest('[data-close]')) panel.hidePopover() }}
      >
        {props.children}
      </div>
    </>
  )
}

export function Segments<T extends string>(props: { label: string; value: T; options: [T, string, string?][]; onPick: (value: T) => void }) {
  const iconOnly = () => props.options.every(([, , icon]) => !!icon)
  return (
    <div class={['segments', { icons: iconOnly() }]} role="group" aria-label={props.label} style={{ '--n': props.options.length, '--i': props.options.findIndex(([v]) => v === props.value) }}>
      {props.options.map(([value, name, icon]) => (
        <button
          type="button"
          aria-pressed={props.value === value ? 'true' : 'false'}
          aria-label={icon ? name : undefined}
          title={icon ? name : undefined}
          onClick={() => props.onPick(value)}
        >{icon ? <Icon name={icon} size={15} /> : name}</button>
      ))}
    </div>
  )
}

export const Switch = (props: { label: string; on: boolean; onFlip: (on: boolean) => void }) => (
  <button type="button" role="switch" class="switch" aria-label={props.label} aria-checked={props.on ? 'true' : 'false'} onClick={() => props.onFlip(!props.on)} />
)

export function useKey(handler: (e: KeyboardEvent) => void) {
  onSettled(() => {
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  })
}
