import { createSignal } from 'solid-js'

export type FeedbackTarget = 'history' | 'mark'

interface FeedbackWidget {
  open?: (target: string) => void
  setReporterAssertion?: (assertion: string) => void
}

const widget = () => (typeof window === 'undefined' ? undefined : (window as Window & { ShipboxFeedback?: FeedbackWidget }).ShipboxFeedback)
const read = () => typeof widget()?.open === 'function'
const [available, setAvailable] = createSignal(read())

if (typeof document !== 'undefined' && !available()) {
  const script = document.getElementById('shipbox-console-widget')
  if (script) script.addEventListener('load', () => setAvailable(read()), { once: true })
}

/** The page carries a signed identity that expires after a week, and an installed console can stay open longer. */
const renewIdentity = async () => {
  const page = await fetch('/console/').then((r) => (r.ok ? r.text() : ''), () => '')
  const script = new DOMParser().parseFromString(page, 'text/html').getElementById('shipbox-console-widget')
  if (script?.dataset.assertion) widget()?.setReporterAssertion?.(script.dataset.assertion)
}
if (typeof document !== 'undefined' && document.getElementById('shipbox-console-widget')) setInterval(() => void renewIdentity(), 3_600_000)

export const feedbackAvailable = available
export const openFeedback = (target: FeedbackTarget) => { void widget()?.open?.(target) }
