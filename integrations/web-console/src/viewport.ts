import { createSignal } from 'solid-js'

const STORAGE_KEY = 'desktop-view'
const DEFAULT_VIEWPORT = 'width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content'
export const DESKTOP_WIDTH = 1280
const PHONE_QUERY = '(width < 44rem)'

const hasDom = typeof window !== 'undefined' && typeof document !== 'undefined'
const phoneQuery = hasDom && typeof window.matchMedia === 'function' ? window.matchMedia(PHONE_QUERY) : undefined

const readSaved = (): boolean => {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export const [desktopView, setDesktopViewSignal] = createSignal(readSaved())
export const [narrow, setNarrow] = createSignal(phoneQuery?.matches ?? false)

phoneQuery?.addEventListener('change', (e) => setNarrow(e.matches))

/** 当前是否实际处于手机布局（未开启桌面视图且视口窄于 44rem）。 */
export const isPhoneLayout = () => !desktopView() && (phoneQuery?.matches ?? false)

export function desktopViewportContent(deviceWidth: number): string {
  const scale = deviceWidth > 0 && deviceWidth < DESKTOP_WIDTH
    ? Math.min(1, Math.max(0.25, +(deviceWidth / DESKTOP_WIDTH).toFixed(4)))
    : 1
  return `width=${DESKTOP_WIDTH},initial-scale=${scale},viewport-fit=cover,interactive-widget=resizes-content`
}

export function applyDesktopView(on: boolean): void {
  if (!hasDom) return
  const root = document.documentElement
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
  if (on) {
    const deviceWidth = window.innerWidth || window.screen.width || DESKTOP_WIDTH
    root.dataset.desktop = ''
    if (meta) meta.content = desktopViewportContent(deviceWidth)
  } else {
    delete root.dataset.desktop
    if (meta) meta.content = DEFAULT_VIEWPORT
  }
  window.scrollTo?.(0, 0)
}

export function setDesktopView(on: boolean): void {
  if (on === desktopView()) return
  if (hasDom) {
    for (const el of document.querySelectorAll<HTMLElement>('[popover]:popover-open')) {
      try { el.hidePopover() } catch { /* ignore */ }
    }
  }
  try {
    if (on) localStorage.setItem(STORAGE_KEY, '1')
    else localStorage.removeItem(STORAGE_KEY)
  } catch { /* ignore storage errors */ }
  applyDesktopView(on)
  setDesktopViewSignal(on)
}

// 刷新页面时在首次渲染前套用已保存的桌面视图，避免先闪出手机排版；同时禁止浏览器恢复根滚动偏移。
if (hasDom) {
  try {
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual'
  } catch { /* ignore */ }
  if (desktopView()) applyDesktopView(true)
  else window.scrollTo?.(0, 0)
}
