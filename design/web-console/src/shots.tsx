import { createSignal, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './ui'

const ink = '#2a2d34', soft = '#8a8f9a', rule = '#e6e8ec'
const T = (p: { x: number; y: number; s?: number; c?: string; w?: number; end?: boolean; children: JSX.Element }) => (
  <text x={p.x} y={p.y} font-size={String(p.s ?? 15)} fill={p.c ?? ink} font-weight={String(p.w ?? 400)} text-anchor={p.end ? 'end' : 'start'}>{p.children}</text>
)
const Sheet = (p: { amounts: string[] }) => (
  <>
    <rect width="480" height="300" fill="#fff" />
    <rect width="480" height="40" fill="#f3f5f4" />
    <T x={20} y={26} s={14} w={600}>orders-12月.xlsx</T>
    {['订单', '客户', '金额'].map((name, i) => <T x={[20, 170, 452][i]!} y={70} s={13} c={soft} end={i === 2}>{name}</T>)}
    {['A-2091', 'A-2090', 'A-2088', 'A-2085', 'A-2084'].map((id, i) => (
      <>
        <rect x="0" y={84 + i * 42} width="480" height="1" fill={rule} />
        <T x={20} y={111 + i * 42}>{id}</T>
        <T x={170} y={111 + i * 42}>{['林秋', '陈默', '白舟', '宋词', '何遇'][i]!}</T>
        <T x={452} y={111 + i * 42} w={600} end>{p.amounts[i]!}</T>
      </>
    ))}
  </>
)
const Mark = (p: { x: number; y: number; w: number; h: number }) => (
  <>
    <rect x={p.x} y={p.y} width={p.w} height={p.h} rx="8" fill="#dc4c4f" fill-opacity=".07" stroke="#dc4c4f" stroke-width="3" />
    <circle cx={p.x} cy={p.y} r="12" fill="#dc4c4f" />
    <text x={p.x} y={p.y + 5} font-size="14" font-weight="700" fill="#fff" text-anchor="middle">1</text>
  </>
)
const keys = [10, 9, 7]

const shots: Record<string, { name: string; draw: () => JSX.Element }> = {
  'export-before': { name: '导出的表格，金额列没有小数', draw: () => <><Sheet amounts={['128', '86', '1,240', '59', '312']} /><Mark x={384} y={88} w={82} h={200} /></> },
  'export-after': { name: '修改后导出的表格，金额保留两位小数', draw: () => <Sheet amounts={['128.50', '86.00', '1,240.80', '59.90', '312.40']} /> },
  keyboard: {
    name: '手机上的新建订单页，键盘盖住了提交按钮',
    draw: () => (
      <>
        <rect width="480" height="300" fill="#e9ebef" />
        <rect x="120" y="0" width="240" height="300" fill="#fff" />
        <T x={140} y={36} s={17} w={700}>新建订单</T>
        <rect x="140" y="52" width="200" height="34" rx="8" fill="#f3f4f6" /><T x={152} y={74} s={13}>林秋</T>
        <rect x="140" y="94" width="200" height="44" rx="8" fill="#f3f4f6" /><T x={152} y={114} s={13}>周五之前送到</T>
        <rect x="140" y="148" width="200" height="36" rx="18" fill="#2f6df0" /><T x={222} y={171} s={14} c="#fff" w={600}>提交</T>
        <rect x="120" y="164" width="240" height="136" fill="#d3d6dd" />
        {keys.map((n, row) => Array.from({ length: n }, (_, i) => (
          <rect x={120 + (240 - n * 23) / 2 + i * 23 + 1.5} y={174 + row * 32} width="20" height="26" rx="4" fill="#fff" />
        )))}
        <rect x="180" y="270" width="120" height="26" rx="4" fill="#fff" />
        <Mark x={134} y={143} w={212} h={26} />
      </>
    )
  }
}
export const Shot = (props: { name: string }) => (
  <svg class="shot" viewBox="0 0 480 300" role="img" aria-label={shots[props.name]!.name}>{shots[props.name]!.draw()}</svg>
)

/** 反馈截图和验收截图并排，点开看大图，左右键切换。 */
export function Gallery(props: { before: string; after?: string; note?: string }) {
  let viewer!: HTMLDialogElement
  const [at, setAt] = createSignal(0)
  const list = () => [props.before, props.after].filter((x) => x !== undefined)
  const label = (i: number) => (i ? '修改后' : '反馈时')
  const show = (i: number) => { setAt(i); viewer.showModal() }
  const step = () => setAt((i) => (i + 1) % list().length)
  return (
    <section>
      <h2>截图<span>{props.note}</span></h2>
      <div class={['shots', { pair: !!props.after }]}>
        <figure><button type="button" aria-label="看大图：反馈时" onClick={() => show(0)}><Shot name={props.before} /></button><figcaption>{label(0)}</figcaption></figure>
        <Show when={props.after}>{(name) => <figure><button type="button" aria-label="看大图：修改后" onClick={() => show(1)}><Shot name={name()} /></button><figcaption>{label(1)}</figcaption></figure>}</Show>
      </div>
      <dialog class="viewer" aria-label="截图" ref={(el) => { viewer = el }} onClick={(e) => { if (e.target === viewer) viewer.close() }}
        onKeyDown={(e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); step() } }}>
        <header><b>{label(at())}</b><small>{at() + 1} / {list().length}</small><span class="grow" />
          <Show when={list().length > 1}><button type="button" class="plain" onClick={step}>换另一张</button></Show>
          <button type="button" class="round" aria-label="关闭" onClick={() => viewer.close()}><Icon name="x" /></button>
        </header>
        <Shot name={list()[at()] ?? props.before} />
      </dialog>
    </section>
  )
}
