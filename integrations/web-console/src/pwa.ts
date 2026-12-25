import { createSignal } from 'solid-js'

/** 构建时按内容算出的版本，写在页面里。开发时没有，也就不检查。 */
const versionIn = (page: Document) => page.querySelector<HTMLMetaElement>('meta[name=build]')?.content
const running = versionIn(document)

/** ready 是有新版本等着，busy 是正在换。由人点了才换，正在写的回复不会突然没了。 */
export const [update, setUpdate] = createSignal<'' | 'ready' | 'busy'>('')

export async function checkUpdate() {
  if (!running || update() || document.hidden) return
  const html = await fetch('./', { cache: 'no-store' }).then((r) => (r.ok ? r.text() : ''), () => '')
  const latest = versionIn(new DOMParser().parseFromString(html, 'text/html'))
  if (latest && latest !== running) setUpdate('ready')
}
export function applyUpdate() {
  setUpdate('busy')
  location.reload()
}

/** 系统状态栏和窗口标题栏跟着页面底色走，手动选的外观也算。 */
export function tintBar() {
  const color = getComputedStyle(document.body).backgroundColor
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name=theme-color]')) meta.content = color
}

export function startPwa() {
  void navigator.serviceWorker?.register('sw.js').catch(() => {})
  // 装在主屏幕上的应用切回来不会重新载入，要自己问。
  document.addEventListener('visibilitychange', () => void checkUpdate())
  setInterval(() => void checkUpdate(), 60_000)
}
// 手机和电脑的底色不同，窗口变窄时也要跟着换。
for (const query of ['(prefers-color-scheme: dark)', '(width < 44rem)']) matchMedia(query).addEventListener('change', tintBar)
