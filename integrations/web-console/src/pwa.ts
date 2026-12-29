import { createSignal } from 'solid-js'

/** 构建时按内容算出的版本，写在页面里。开发时没有，也就不检查。 */
const versionIn = (page: Document) => page.querySelector<HTMLMetaElement>('meta[name=build]')?.content
const running = versionIn(document)
const GUARD_KEY = 'shipbox-auto-reload'
const RELOAD_COOLDOWN_MS = 30_000

/** ready 是有新版本等着，busy 是正在换。空闲且无草稿时自动刷新，避免打断输入。 */
export const [update, setUpdate] = createSignal<'' | 'ready' | 'busy'>('')

let pendingBuild = ''
let autoReloadGuard: () => boolean = () => true
export const setAutoReloadGuard = (fn: () => boolean) => { autoReloadGuard = fn }

function hasUnsentDraft(): boolean {
  for (const el of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')) {
    if (el.type === 'hidden' || el.type === 'checkbox' || el.type === 'radio' || el.disabled) continue
    if (el.value.trim()) return true
  }
  return false
}

export function hasOpenOverlay(doc: Pick<Document, 'querySelector'> = document): boolean {
  return Boolean(doc.querySelector('[popover]:popover-open, dialog[open], [data-shipbox-root][data-sheet-open]'))
}

export function closeOpenOverlays(doc: Pick<Document, 'querySelectorAll'> = document): void {
  for (const el of doc.querySelectorAll<HTMLElement>('[popover]:popover-open')) {
    try { el.hidePopover?.() } catch { /* ignore */ }
  }
  for (const el of doc.querySelectorAll<HTMLDialogElement>('dialog[open]')) {
    try { el.close?.() } catch { /* ignore */ }
  }
}

export const isSafeToReload = (doc: Pick<Document, 'hidden' | 'querySelector'> = document) =>
  !doc.hidden && autoReloadGuard() && !hasUnsentDraft() && !hasOpenOverlay(doc)

function tryAutoReload(latest: string): boolean {
  if (!latest || !isSafeToReload()) return false
  try {
    const prev = JSON.parse(sessionStorage.getItem(GUARD_KEY) || 'null') as { build?: string; at?: number } | null
    if (prev?.build === latest && typeof prev.at === 'number' && Date.now() - prev.at < RELOAD_COOLDOWN_MS) {
      return false
    }
    sessionStorage.setItem(GUARD_KEY, JSON.stringify({ build: latest, at: Date.now() }))
  } catch { /* ignore storage errors */ }
  applyUpdate()
  return true
}

export async function checkUpdate() {
  if (!running || update() === 'busy' || document.hidden) return
  if (update() === 'ready') {
    if (pendingBuild) tryAutoReload(pendingBuild)
    return
  }
  const html = await fetch('./', { cache: 'no-store' }).then((r) => (r.ok ? r.text() : ''), () => '')
  const latest = versionIn(new DOMParser().parseFromString(html, 'text/html'))
  if (latest && latest !== running) {
    pendingBuild = latest
    setUpdate('ready')
    tryAutoReload(latest)
  }
}

export function applyUpdate() {
  setUpdate('busy')
  closeOpenOverlays()
  location.reload()
}

/** 系统状态栏和窗口标题栏跟着页面底色走，手动选的外观也算。 */
export function tintBar() {
  const color = getComputedStyle(document.body).backgroundColor
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name=theme-color]')) meta.content = color
}

export function startPwa() {
  void navigator.serviceWorker?.register('sw.js').catch(() => {})
  // 装在主屏幕上的应用切回来不会重新载入，要自己问；同时校正顶栏配色与根滚动。
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      tintBar()
      window.scrollTo?.(0, 0)
      void checkUpdate()
    }
  })
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) closeOpenOverlays()
    tintBar()
    window.scrollTo?.(0, 0)
  })
  window.addEventListener('focus', () => void checkUpdate())
  setInterval(() => void checkUpdate(), 15_000)
  // 若因正在输入或弹层打开而暂缓自动刷新，空闲且页面可见后立刻换上新版本。
  setInterval(() => {
    if (!document.hidden && update() === 'ready' && pendingBuild) tryAutoReload(pendingBuild)
  }, 3_000)
}
// 手机、电脑和无边框窗口的底色或标题栏可能变化，都要同步更新。
for (const query of ['(prefers-color-scheme: dark)', '(width < 44rem)', '(display-mode: window-controls-overlay)']) matchMedia(query).addEventListener('change', tintBar)
