import { createSignal, For, onCleanup, onSettled, Show } from 'solid-js'
import { clampMenuPosition, shouldIgnoreContextTrigger, type ContextMenuSpec } from './context-menu-logic'
import { Icon, sheet } from './ui'
import { isPhoneLayout } from './viewport'
import { tr } from './lang'

export type { ClampedPosition, ContextAction, ContextMenuSpec } from './context-menu-logic'
export { clampMenuPosition, shouldIgnoreContextTrigger } from './context-menu-logic'

const PRESS_FEEDBACK_MS = 120
const LONG_PRESS_MS = 450
const MOVE_TOLERANCE_PX = 10
const CLICK_SUPPRESS_MS = 500

let suppressClickUntil = 0
let lastLongPressAt = 0
let swallowOutsideClickUntil = 0

/** 刚触发过长按菜单时忽略本次行点击，避免松手后误打开详情。 */
export function shouldIgnoreRowClick(): boolean {
  return Date.now() < suppressClickUntil
}

interface MenuState {
  spec: ContextMenuSpec
  x: number
  y: number
  target?: HTMLElement
}

const [menuState, setMenuState] = createSignal<MenuState>()
let hostPanel: HTMLDivElement | undefined
let activeTarget: HTMLElement | undefined

function clearActiveTarget() {
  if (activeTarget) {
    activeTarget.removeAttribute('data-context-open')
    activeTarget = undefined
  }
}

function positionDesktopPanel(panel: HTMLDivElement, x: number, y: number) {
  if (isPhoneLayout()) {
    panel.style.left = ''
    panel.style.top = ''
    panel.style.transformOrigin = ''
    return
  }
  const rect = panel.getBoundingClientRect()
  const width = rect.width || panel.offsetWidth || 240
  const height = rect.height || panel.offsetHeight || 200
  const pos = clampMenuPosition(x, y, width, height, window.innerWidth, window.innerHeight)
  panel.style.left = `${pos.left}px`
  panel.style.top = `${pos.top}px`
  panel.style.transformOrigin = `${pos.originX} ${pos.originY}`
}

export function closeContextMenu() {
  if (hostPanel?.matches(':popover-open')) hostPanel.hidePopover()
  clearActiveTarget()
  setMenuState(undefined)
}

export function openContextMenu(spec: ContextMenuSpec, x: number, y: number, target?: HTMLElement) {
  if (!spec.items.length || !hostPanel) return
  clearActiveTarget()
  activeTarget = target
  activeTarget?.setAttribute('data-context-open', '')
  setMenuState({ spec, x, y, target })
  if (!hostPanel.matches(':popover-open')) hostPanel.showPopover()
  positionDesktopPanel(hostPanel, x, y)
  requestAnimationFrame(() => {
    if (!hostPanel?.matches(':popover-open')) return
    positionDesktopPanel(hostPanel, x, y)
    hostPanel.focus({ preventScroll: true })
  })
}

/** 为列表行、卡片或实体项绑定桌面右键与移动端长按快捷菜单。 */
export function bindContextMenu(el: HTMLElement, getSpec: () => ContextMenuSpec | undefined) {
  el.setAttribute('data-context-target', '')
  let pressTimer = 0
  let feedbackTimer = 0
  let startX = 0
  let startY = 0
  let tracking = false
  let longPressTriggered = false

  const clearTimers = () => {
    if (pressTimer) { window.clearTimeout(pressTimer); pressTimer = 0 }
    if (feedbackTimer) { window.clearTimeout(feedbackTimer); feedbackTimer = 0 }
    tracking = false
    el.removeAttribute('data-pressing')
  }

  const onTouchStart = (e: TouchEvent) => {
    longPressTriggered = false
    if (document.querySelector('[popover]:popover-open')) { clearTimers(); return }
    if (e.touches.length !== 1) { clearTimers(); return }
    const target = e.target instanceof Element ? e.target : null
    if (shouldIgnoreContextTrigger(target, 'longpress')) return
    const touch = e.touches[0]!
    startX = touch.clientX
    startY = touch.clientY
    tracking = true
    feedbackTimer = window.setTimeout(() => {
      if (tracking) el.setAttribute('data-pressing', '')
    }, PRESS_FEEDBACK_MS)
    pressTimer = window.setTimeout(() => {
      const spec = getSpec()
      clearTimers()
      if (!spec || !spec.items.length) return
      const now = Date.now()
      longPressTriggered = true
      lastLongPressAt = now
      suppressClickUntil = now + CLICK_SUPPRESS_MS
      navigator.vibrate?.(12)
      openContextMenu(spec, startX, startY, el)
    }, LONG_PRESS_MS)
  }

  const onTouchMove = (e: TouchEvent) => {
    if (!tracking || e.touches.length !== 1) { clearTimers(); return }
    const touch = e.touches[0]!
    if (Math.hypot(touch.clientX - startX, touch.clientY - startY) > MOVE_TOLERANCE_PX) clearTimers()
  }

  const onTouchEnd = () => {
    clearTimers()
    if (longPressTriggered) {
      suppressClickUntil = Date.now() + CLICK_SUPPRESS_MS
      longPressTriggered = false
    }
  }

  const onContextMenu = (e: MouseEvent) => {
    const target = e.target instanceof Element ? e.target : null
    if (shouldIgnoreContextTrigger(target, 'contextmenu')) return
    if (longPressTriggered || Date.now() - lastLongPressAt < 700) {
      e.preventDefault()
      e.stopPropagation()
      return
    }
    const spec = getSpec()
    if (!spec || !spec.items.length) return
    e.preventDefault()
    e.stopPropagation()
    openContextMenu(spec, e.clientX, e.clientY, el)
  }

  el.addEventListener('touchstart', onTouchStart, { passive: true })
  el.addEventListener('touchmove', onTouchMove, { passive: true })
  el.addEventListener('touchend', onTouchEnd, { passive: true })
  el.addEventListener('touchcancel', onTouchEnd, { passive: true })
  el.addEventListener('contextmenu', onContextMenu)

  onCleanup(() => {
    clearTimers()
    if (activeTarget === el) clearActiveTarget()
    el.removeEventListener('touchstart', onTouchStart)
    el.removeEventListener('touchmove', onTouchMove)
    el.removeEventListener('touchend', onTouchEnd)
    el.removeEventListener('touchcancel', onTouchEnd)
    el.removeEventListener('contextmenu', onContextMenu)
  })
}

/** 键盘触发行/卡片点击（Enter / Space）。 */
export function onRowKeyDown(e: KeyboardEvent, open: () => void) {
  if (e.target !== e.currentTarget) return
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    open()
  }
}

export function ContextMenuHost() {
  onSettled(() => {
    const onResize = () => { if (hostPanel?.matches(':popover-open')) closeContextMenu() }
    const onScroll = (e: Event) => {
      if (!hostPanel?.matches(':popover-open') || isPhoneLayout()) return
      if (e.target instanceof Node && hostPanel.contains(e.target)) return
      closeContextMenu()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && hostPanel?.matches(':popover-open')) {
        e.preventDefault()
        e.stopPropagation()
        closeContextMenu()
      }
    }
    const onPointerDownOutside = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      const open = [...document.querySelectorAll<HTMLElement>('[popover]:popover-open')]
      if (!open.length) return
      const target = e.target instanceof Node ? e.target : null
      if (target && open.some((el) => el.contains(target))) return
      e.preventDefault()
      e.stopPropagation()
      swallowOutsideClickUntil = Date.now() + 450
      for (const el of open) el.hidePopover()
      if (hostPanel && open.includes(hostPanel)) {
        clearActiveTarget()
        setMenuState(undefined)
      }
    }
    const onClickOutside = (e: MouseEvent) => {
      if (Date.now() >= swallowOutsideClickUntil) return
      swallowOutsideClickUntil = 0
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
    }
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', onPointerDownOutside, true)
    document.addEventListener('click', onClickOutside, true)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', onPointerDownOutside, true)
      document.removeEventListener('click', onClickOutside, true)
    }
  })

  const onKeyDown = (e: KeyboardEvent) => {
    if (!hostPanel?.matches(':popover-open')) return
    const buttons = [...hostPanel.querySelectorAll<HTMLButtonElement>('button.item:not(:disabled)')]
    if (!buttons.length) return
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      buttons[(idx + 1) % buttons.length]!.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      buttons[idx <= 0 ? buttons.length - 1 : idx - 1]!.focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      buttons[0]!.focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      buttons[buttons.length - 1]!.focus()
    }
  }

  return (
    <div
      popover="auto"
      role="menu"
      tabindex={-1}
      aria-label={tr`快捷操作`}
      class="menu context-menu"
      ref={[(el: HTMLDivElement) => { hostPanel = el }, sheet]}
      onKeyDown={onKeyDown}
      onToggle={(e) => {
        if (e.newState === 'closed') {
          clearActiveTarget()
          setMenuState(undefined)
        }
      }}
    >
      <Show when={menuState()}>
        {(state) => (
          <>
            <Show when={state().spec.title || state().spec.meta}>
              <div class="ctx-head">
                <Show when={state().spec.title}>{(title) => <strong>{title()}</strong>}</Show>
                <Show when={state().spec.meta}>{(meta) => <small>{meta()}</small>}</Show>
              </div>
            </Show>
            <For each={state().spec.items} keyed={(item) => item.id}>
              {(item) => (
                <button
                  type="button"
                  role="menuitem"
                  class={['item', { danger: item().danger, apart: item().apart }]}
                  disabled={item().disabled}
                  onClick={() => {
                    const run = item().run
                    closeContextMenu()
                    run()
                  }}
                >
                  <Show when={item().icon}>{(name) => <Icon name={name()} size={17} />}</Show>
                  <span>{item().label}</span>
                </button>
              )}
            </For>
          </>
        )}
      </Show>
    </div>
  )
}
