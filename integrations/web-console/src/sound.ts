import { tr } from './lang'
/**
 * 声音按交互的意思分，每种一个声：
 * press 点按钮和列表行；shift 换栏目；pick 在菜单里选中一项；open/close 弹出和收起；
 * on/off 开关；done 做成了；fail 没做成。滑动和打字不出声。
 */
export type Sound =
  | 'press'
  | 'shift'
  | 'pick'
  | 'open'
  | 'close'
  | 'on'
  | 'off'
  | 'done'
  | 'fail'

const DEDUPE_WINDOW_MS = 28
const WAV_SAMPLE_RATE = 22_050
/** 手机喇叭小，原来的音量要开到最大才听得见。 */
const TOUCH_BOOST = 10

interface SoundSpec {
  readonly tones: readonly {
    readonly fromHz: number
    readonly toHz: number
    readonly duration: number
    readonly delay?: number
    readonly gain: number
    readonly type: OscillatorType
  }[]
  readonly filterHz?: number
}

const SOUND_SPECS: Record<Sound, SoundSpec> = {
  press: {
    filterHz: 2400,
    tones: [{ fromHz: 960, toHz: 420, duration: 0.022, gain: 0.028, type: 'triangle' }]
  },
  shift: {
    filterHz: 2800,
    tones: [{ fromHz: 720, toHz: 910, duration: 0.026, gain: 0.024, type: 'sine' }]
  },
  on: {
    filterHz: 3200,
    tones: [
      { fromHz: 520, toHz: 580, duration: 0.022, gain: 0.022, type: 'sine' },
      { fromHz: 740, toHz: 820, duration: 0.032, delay: 0.018, gain: 0.024, type: 'sine' }
    ]
  },
  off: {
    filterHz: 2600,
    tones: [
      { fromHz: 680, toHz: 600, duration: 0.022, gain: 0.022, type: 'sine' },
      { fromHz: 480, toHz: 410, duration: 0.032, delay: 0.018, gain: 0.02, type: 'sine' }
    ]
  },
  pick: {
    filterHz: 3200,
    tones: [{ fromHz: 1320, toHz: 1100, duration: 0.014, gain: 0.02, type: 'triangle' }]
  },
  fail: {
    filterHz: 2400,
    tones: [
      { fromHz: 520, toHz: 500, duration: 0.07, gain: 0.024, type: 'sine' },
      { fromHz: 390, toHz: 360, duration: 0.12, delay: 0.075, gain: 0.026, type: 'sine' }
    ]
  },
  open: {
    filterHz: 2400,
    tones: [{ fromHz: 420, toHz: 590, duration: 0.042, gain: 0.018, type: 'sine' }]
  },
  close: {
    filterHz: 2000,
    tones: [{ fromHz: 520, toHz: 350, duration: 0.04, gain: 0.016, type: 'sine' }]
  },
  done: {
    filterHz: 3200,
    tones: [
      { fromHz: 523, toHz: 523, duration: 0.045, gain: 0.024, type: 'sine' },
      { fromHz: 659, toHz: 698, duration: 0.08, delay: 0.038, gain: 0.026, type: 'sine' }
    ]
  }
}

const HAPTIC_PATTERNS: Record<Sound, number | number[]> = {
  press: 6,
  shift: 8,
  on: 12,
  off: 8,
  pick: 5,
  fail: [16, 40, 16],
  open: 8,
  close: 6,
  done: [10, 24, 14]
}

let cachedTouchPrimary: boolean | null = null

function isTouchPrimaryDevice(): boolean {
  if (cachedTouchPrimary !== null) return cachedTouchPrimary
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  cachedTouchPrimary = Boolean(
    window.matchMedia('(pointer: coarse)').matches && !window.matchMedia('(hover: hover) and (pointer: fine)').matches
  )
  return cachedTouchPrimary
}

const soundBlobUrls = new Map<Sound, string>()
const audioElements = new Map<Sound, HTMLAudioElement>()
let lastPlayedAt = 0

function triggerUiHaptic(kind: Sound): void {
  if (!isTouchPrimaryDevice()) return
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return
  try {
    navigator.vibrate(HAPTIC_PATTERNS[kind])
  } catch {}
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i))
  }
}

/** 直接算出一小段 WAV，不用建 AudioContext。 */
function buildWavBlobUrl(spec: SoundSpec): string | null {
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return null
  }
  let maxEndSec = 0
  for (const tone of spec.tones) {
    const endSec = (tone.delay ?? 0) + tone.duration
    if (endSec > maxEndSec) maxEndSec = endSec
  }
  const sampleCount = Math.max(1, Math.ceil((maxEndSec + 0.01) * WAV_SAMPLE_RATE))
  const mix = new Float32Array(sampleCount)

  for (const tone of spec.tones) {
    const startIdx = Math.max(0, Math.floor((tone.delay ?? 0) * WAV_SAMPLE_RATE))
    const len = Math.max(1, Math.ceil(tone.duration * WAV_SAMPLE_RATE))
    const endIdx = Math.min(sampleCount, startIdx + len)
    const attackSamples = Math.max(1, Math.floor(Math.min(0.006, tone.duration * 0.25) * WAV_SAMPLE_RATE))
    const decaySamples = Math.max(1, len - attackSamples)
    const toHz = Math.max(40, tone.toHz)
    const freqRatio = toHz / Math.max(40, tone.fromHz)
    const decayRate = Math.pow(0.0001 / Math.max(0.0002, tone.gain), 1 / decaySamples)
    let phase = 0
    let env = 0.0001

    for (let i = startIdx; i < endIdx; i += 1) {
      const n = i - startIdx
      const tNorm = n / len
      const freq = tone.toHz !== tone.fromHz ? tone.fromHz * Math.pow(freqRatio, tNorm) : tone.fromHz
      phase += (2 * Math.PI * freq) / WAV_SAMPLE_RATE
      const rawWave = tone.type === 'triangle' ? (2 / Math.PI) * Math.asin(Math.sin(phase)) : Math.sin(phase)
      if (n < attackSamples) {
        env = 0.0001 + (tone.gain - 0.0001) * ((n + 1) / attackSamples)
      } else {
        env *= decayRate
      }
      mix[i] = (mix[i] ?? 0) + rawWave * env
    }
  }

  // 按 filterHz 轻轻滤掉高频。
  const cutoffHz = spec.filterHz ?? 2600
  const rc = 1 / (2 * Math.PI * cutoffHz)
  const dt = 1 / WAV_SAMPLE_RATE
  const alpha = dt / (rc + dt)
  let filtered = 0
  const volume = isTouchPrimaryDevice() ? TOUCH_BOOST : 1

  const dataBytes = sampleCount * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, WAV_SAMPLE_RATE, true)
  view.setUint32(28, WAV_SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataBytes, true)

  for (let i = 0; i < sampleCount; i += 1) {
    filtered += alpha * ((mix[i] ?? 0) - filtered)
    const clamped = Math.max(-1, Math.min(1, filtered * volume))
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true)
  }

  return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }))
}

function getSoundAudio(kind: Sound): HTMLAudioElement | null {
  if (typeof Audio === 'undefined') return null
  let el = audioElements.get(kind)
  if (el) return el
  let url = soundBlobUrls.get(kind)
  if (!url) {
    const built = buildWavBlobUrl(SOUND_SPECS[kind])
    if (!built) return null
    soundBlobUrls.set(kind, built)
    url = built
  }
  el = new Audio(url)
  el.preload = 'auto'
  audioElements.set(kind, el)
  return el
}

export function play(kind: Sound): void {
  if (typeof window === 'undefined') return
  const nowMs = performance.now()
  // 完成和出错的提示总要响，哪怕刚点过按钮。
  if (nowMs - lastPlayedAt < DEDUPE_WINDOW_MS && !['done', 'fail'].includes(kind)) return
  lastPlayedAt = nowMs

  triggerUiHaptic(kind)

  const el = getSoundAudio(kind)
  if (!el) return
  try {
    if (!el.paused) el.currentTime = 0
    const p = el.play()
    if (p && typeof p.catch === 'function') void p.catch(() => {})
  } catch {}
}

/** 点的是什么就出什么声，看元素本身就知道。要特别的在元素上写 data-sound。 */
function soundOf(el: HTMLElement): Sound {
  if (el.dataset.sound) return el.dataset.sound as Sound
  if (el.role === 'switch') return el.ariaChecked === 'true' ? 'off' : 'on'
  if ([tr`返回`, tr`关闭`, tr`取消选择`].includes(el.ariaLabel ?? '')) return 'close'
  if (el.matches('[popovertarget]')) return 'open'
  if (el.closest('nav, .segments, .buckets')) return 'shift'
  if (el.closest('.menu')) return 'pick'
  return 'press'
}
/** 全站的按钮都在这里出声，页面不用自己加。 */
addEventListener('click', (e) => {
  const el = e.isTrusted && (e.target as Element).closest<HTMLElement>('button, a[href], tbody tr')
  if (el) play(soundOf(el))
}, true)
