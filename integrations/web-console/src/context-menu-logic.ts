export interface ContextAction {
  id: string
  label: string
  icon?: string
  danger?: boolean
  disabled?: boolean
  apart?: boolean
  run: () => void
}

export interface ContextMenuSpec {
  title?: string
  meta?: string
  items: ContextAction[]
}

export interface ClampedPosition {
  left: number
  top: number
  originX: 'left' | 'right'
  originY: 'top' | 'bottom'
}

const EDGE_PAD = 8

/** 计算桌面右键菜单坐标，超边界时自动翻转并夹紧在视口内。 */
export function clampMenuPosition(
  x: number,
  y: number,
  width: number,
  height: number,
  viewportW: number,
  viewportH: number,
  pad = EDGE_PAD,
): ClampedPosition {
  const maxLeft = Math.max(pad, viewportW - width - pad)
  const maxTop = Math.max(pad, viewportH - height - pad)
  let left = x
  let originX: 'left' | 'right' = 'left'
  if (x + width + pad > viewportW) {
    left = x - width
    originX = 'right'
  }
  let top = y
  let originY: 'top' | 'bottom' = 'top'
  if (y + height + pad > viewportH) {
    top = y - height
    originY = 'bottom'
  }
  return {
    left: Math.min(Math.max(left, pad), maxLeft),
    top: Math.min(Math.max(top, pad), maxTop),
    originX,
    originY,
  }
}

const NATIVE_INPUT_SELECTOR = 'input, textarea, select, [contenteditable="true"], a[href], [popover]'
const LONG_PRESS_IGNORE_SELECTOR = `${NATIVE_INPUT_SELECTOR}, button, label, [data-selectable-text]`

/** 判断当前目标是否应保留原生交互（输入、链接、标题选字等），不触发快捷菜单。 */
export function shouldIgnoreContextTrigger(
  target: Element | null,
  selectionText: string,
  mode: 'contextmenu' | 'longpress',
  selectionContainsTarget = true,
): boolean {
  if (!target) return false
  if (mode === 'longpress') return Boolean(target.closest(LONG_PRESS_IGNORE_SELECTOR))
  if (target.closest(NATIVE_INPUT_SELECTOR)) return true
  if (selectionText.trim().length > 0 && selectionContainsTarget && target.closest('[data-selectable-text]')) return true
  return false
}
