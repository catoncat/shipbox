import { createSignal } from 'solid-js'

export type FeedbackTarget = 'history' | 'mark'

interface FeedbackWidget {
  open?: (target: string) => void
}

const widget = () => (typeof window === 'undefined' ? undefined : (window as Window & { ShipboxFeedback?: FeedbackWidget }).ShipboxFeedback)
const read = () => typeof widget()?.open === 'function'
const [available, setAvailable] = createSignal(read())

if (typeof document !== 'undefined' && !available()) {
  const script = document.getElementById('shipbox-console-widget')
  if (script) script.addEventListener('load', () => setAvailable(read()), { once: true })
}

export const feedbackAvailable = available
export const openFeedback = (target: FeedbackTarget) => { void widget()?.open?.(target) }
