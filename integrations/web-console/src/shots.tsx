import { createSignal, For, Show } from 'solid-js'
import type { Shot } from './types'
import { Icon } from './ui'
import { tr } from './lang'

/** 截图。点开看大图，左右键换张，Esc 关掉。 */
export function Gallery(props: { shots: Shot[] }) {
  let viewer!: HTMLDialogElement
  const [at, setAt] = createSignal(0)
  const shown = () => props.shots[Math.min(at(), props.shots.length - 1)]
  const step = (by: number) => setAt((i) => (i + by + props.shots.length) % props.shots.length)
  return (
    <section>
      <div class={['shots', { pair: props.shots.length > 1 }]}>
        <For each={props.shots} keyed={(s) => s.url}>
          {(s, i) => (
            <figure>
              <button type="button" aria-label={tr`放大：${s().label}`} onClick={() => { setAt(i()); viewer.showModal() }}><img class="shot" src={s().url} alt={s().label} loading="lazy" /></button>
              <figcaption>{s().label}<Show when={s().note}> · {s().note}</Show></figcaption>
            </figure>
          )}
        </For>
      </div>
      <dialog
        class="viewer" ref={(el) => { viewer = el }} aria-label={tr`大图`} onClick={(e) => { if (e.target === viewer) viewer.close() }}
        onKeyDown={(e) => { if (e.key === 'ArrowRight') step(1); else if (e.key === 'ArrowLeft') step(-1) }}
      >
        <Show when={shown()}>
          {(s) => (
            <>
              <header>
                <strong>{s().label}</strong><span class="grow" />
                <Show when={props.shots.length > 1}><button type="button" class="plain" onClick={() => step(1)}>{tr`下一张`} {at() + 1}/{props.shots.length}</button></Show>
                <button type="button" class="round" aria-label={tr`关闭`} onClick={() => viewer.close()}><Icon name="x" size={17} /></button>
              </header>
              <img class="shot" src={s().url} alt={s().label} />
            </>
          )}
        </Show>
      </dialog>
    </section>
  )
}
