import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { leadContextMenu } from './context-actions'
import { bindContextMenu } from './context-menu'
import { going, since, useConsole } from './state'
import { sourceIcon } from './words'
import { Board } from './shell'
import { Beads, Table } from './table'
import type { Flip, Num, Pick, Rules, Text } from './types'
import { Icon, Menu, Switch } from './ui'
import { agents } from './words'
import { tr, currency, money, perUnit } from './lang'

type Field =
  | { kind: 'flip'; key: Flip; name: string; on: string; off: string }
  | { kind: 'pick'; key: Pick; name: string; none?: string; note?: string }
  | { kind: 'num'; key: Num; name: string; note?: string; unit: string; min: number; max: number; step?: number }
  | { kind: 'text'; key: Text; name: string; note: string; hint: string; must?: boolean }
interface Node { id: string; name: string; icon: string; stage?: number; small?: boolean; about: string; line: (r: Rules) => string; off?: (r: Rules) => boolean; fields: Field[]; fix: [string, string][] }

const nameOf = (r: Rules, model: string) => r.models.find((m) => m.id === model)?.name ?? model
const languages = { auto: tr`跟随提交人`, zh: '中文', en: 'English' }
const nodes: Node[] = [
  { id: 'in', name: tr`接收`, icon: 'inbox', stage: 0, about: tr`接收反馈，合并重复内容`, line: () => tr`自动合并重复反馈`,
    fields: [{ kind: 'flip', key: 'append', name: tr`沿用已有会话`, on: tr`相同问题的新反馈发送到已打开的会话`, off: tr`每条反馈单独分诊` }], fix: [[tr`收件箱断开`, tr`重新连接后继续接收`]] },
  { id: 'check', name: tr`核实`, icon: 'search', stage: 1, about: tr`对照代码核实报错和线索`, line: (r) => (r.checking ? tr`自动核实#流程图` : r.on.autoCheck ? tr`需开启自动分诊` : tr`手动核实`), off: (r) => !r.checking,
    fields: [{ kind: 'flip', key: 'autoCheck', name: tr`自动核实`, on: tr`属实则开发，不属实则关闭，涉及权限或金额则由负责人决定`, off: tr`手动核实` }],
    fix: [[tr`核实失败 3 次`, tr`停止，等待处理`], [tr`额度不足或网络异常`, tr`稍后重试，不计次数`], [tr`不属实但缺少代码依据`, tr`由 AI 复现后处理`]] },
  { id: 'judge', name: tr`分诊`, icon: 'bulb', stage: 2, about: tr`确定处理方式和验收标准`, line: (r) => (r.on.judge ? nameOf(r, r.pick.triage) : tr`手动分诊`), off: (r) => !r.on.judge,
    fields: [
      { kind: 'flip', key: 'judge', name: tr`自动分诊`, on: tr`收到反馈后自动分诊`, off: tr`仅通知，不调用模型` },
      { kind: 'pick', key: 'triage', name: tr`分诊模型` },
      { kind: 'pick', key: 'language', name: tr`AI 说明的语言`, note: tr`标题、原因和问题，回复提交人时始终用对方的语言` },
      { kind: 'flip', key: 'answer', name: tr`自动回复`, on: tr`自动解答用法、追问缺失信息`, off: tr`手动回复` },
      { kind: 'flip', key: 'noise', name: tr`自动关闭无效反馈`, on: tr`自动关闭误触和测试反馈`, off: tr`手动关闭` },
      { kind: 'flip', key: 'shots', name: tr`识别截图`, on: tr`分诊时识别截图`, off: tr`仅使用文字` },
      { kind: 'text', key: 'extra', name: tr`附加提示词`, note: tr`每次分诊时附加`, hint: tr`例如：只改文案的反馈优先处理` }], fix: [[tr`分诊超时或无结果`, tr`自动重试 1 次`]] },
  { id: 'fix', name: tr`开发`, icon: 'wrench', stage: 3, about: tr`在独立的代码目录中开发`, line: (r) => tr`${agents[r.runner]} · 并行 ${r.num.workers}`, off: (r) => !r.on.fixBugs && !r.on.improve,
    fields: [
      { kind: 'flip', key: 'fixBugs', name: tr`自动修复缺陷`, on: tr`分诊后自动开始`, off: tr`手动开始` },
      { kind: 'flip', key: 'improve', name: tr`自动开发小改进`, on: tr`分诊后自动开始`, off: tr`手动开始` },
      { kind: 'pick', key: 'runner', name: 'Agent' },
      { kind: 'pick', key: 'bug', name: tr`缺陷修复模型` }, { kind: 'pick', key: 'improve', name: tr`小改进模型` },
      { kind: 'pick', key: 'light', name: tr`简单工单模型`, none: tr`默认` }, { kind: 'pick', key: 'heavy', name: tr`复杂工单模型`, none: tr`默认` },
      { kind: 'num', key: 'workers', name: tr`并行工单数`, unit: tr`个`, min: 1, max: 10 }, { kind: 'num', key: 'timeout', name: tr`单轮时限`, unit: tr`分钟`, min: 5, max: 120, step: 5 },
      { kind: 'text', key: 'setup', name: tr`依赖安装命令`, note: tr`开发前执行`, hint: tr`例如 bun install` }],
    fix: [[tr`额度不足`, tr`等待后重试 1 个工单，成功后恢复其余`], [tr`模型响应中断`, tr`稍后从中断处继续`], [tr`依赖安装失败`, tr`网络问题自动重试，其余停止并提示`], [tr`多次失败`, tr`基于最新主分支重做，使用复杂工单模型`]] },
  { id: 'test', name: tr`检查`, icon: 'check', stage: 4, about: tr`执行项目检查和 AI 复查`, line: (r) => (!r.text.verify ? tr`未设置检查命令` : r.on.review ? tr`检查和 AI 复查` : tr`仅检查`),
    fields: [
      { kind: 'text', key: 'generate', name: tr`构建命令`, note: tr`检查前同步主分支，再更新构建文件`, hint: tr`例如 bun run build` },
      { kind: 'text', key: 'verify', name: tr`检查命令`, note: tr`通过后才能合并`, hint: tr`例如 bun run check`, must: true },
      { kind: 'flip', key: 'review', name: tr`AI 复查`, on: tr`改动涉及权限、数据库或依赖时复查`, off: tr`仅执行检查命令` }, { kind: 'pick', key: 'review', name: tr`复查模型` }],
    fix: [[tr`复查未通过`, tr`在原会话中修改后重新检查`], [tr`复查未完成`, tr`自动重试，最多 3 次`]] },
  { id: 'merge', name: tr`合并`, icon: 'merge', stage: 5, about: tr`合并到主分支`, line: (r) => (r.on.autoShip ? tr`自动合并` : tr`手动上线`), off: (r) => !r.on.autoShip,
    fields: [{ kind: 'flip', key: 'autoShip', name: tr`自动合并和上线`, on: tr`检查通过后自动合并和上线`, off: tr`手动上线` }], fix: [[tr`代码合并冲突`, tr`在原会话中解决，失败则基于最新主分支重做`], [tr`主分支检查未通过`, tr`主分支恢复后自动重试`]] },
  { id: 'ship', name: tr`上线`, icon: 'up', stage: 6, about: tr`部署并确认线上版本`, line: (r) => (r.text.live ? tr`部署后确认版本` : tr`未设置版本查询`),
    fields: [
      { kind: 'text', key: 'ship', name: tr`部署命令`, note: tr`合并后执行，留空则使用项目的 deploy 脚本`, hint: tr`例如 bun run deploy` },
      { kind: 'text', key: 'live', name: tr`版本查询命令`, note: tr`用于确认部署结果`, hint: tr`例如 curl -s https://example.com/version`, must: true }],
    fix: [[tr`部署失败`, tr`自动重试，仍失败则由 AI 分析日志`], [tr`部署中断`, tr`确认未上线后重新部署，无法确认则停止`]] },
  { id: 'need', name: tr`需求池`, icon: 'layers', small: true, about: tr`负责人暂不开发的需求`, line: () => tr`由负责人开始`, fields: [], fix: [] },
  { id: 'split', name: tr`拆分`, icon: 'split', small: true, about: tr`将可独立验收的内容拆为子工单，按顺序处理`, line: (r) => (r.on.recover ? tr`自动拆分` : tr`确认后拆分`), off: (r) => !r.on.recover, fields: [], fix: [[tr`前置子工单未完成`, tr`后续子工单等待`]] },
  { id: 'reply', name: tr`回复`, icon: 'message', small: true, about: tr`解答用法，追问缺失信息`, line: (r) => (r.on.answer ? tr`自动回复#流程图` : tr`手动回复`), off: (r) => !r.on.answer, fields: [], fix: [] },
  { id: 'close', name: tr`关闭`, icon: 'ban', small: true, about: tr`关闭误触和测试反馈`, line: (r) => (r.on.noise ? tr`自动关闭` : tr`手动关闭`), off: (r) => !r.on.noise, fields: [], fix: [] },
  { id: 'tell', name: tr`通知`, icon: 'bell', small: true, about: tr`上线后通知提交人，提交人可重新打开工单`, line: () => tr`通知提交人`, fields: [], fix: [] },
  { id: 'heal', name: tr`自动恢复`, icon: 'redo', small: true, about: tr`在次数和费用上限内自动恢复异常工单`, line: (r) => (r.on.recover ? tr`单个工单上限 ${money(r.num.budget)}` : tr`手动恢复`), off: (r) => !r.on.recover,
    fields: [
      { kind: 'flip', key: 'recover', name: tr`自动恢复`, on: tr`自动重试或重做`, off: tr`手动恢复` },
      { kind: 'num', key: 'budget', name: tr`单个工单费用上限`, note: tr`每日总上限为该值的 5 倍`, unit: currency === 'usd' ? 'USD' : tr`元`, min: 5, max: 100, step: currency === 'usd' ? 1 : 5 },
      { kind: 'flip', key: 'heal', name: tr`Shipbox 自检`, on: tr`无法恢复时检查 Shipbox 自身问题`, off: tr`仅显示异常` },
      { kind: 'flip', key: 'repair', name: tr`自动修复 Shipbox`, on: tr`检查通过后更新并重启，失败则回退`, off: tr`仅分析原因` },
      { kind: 'num', key: 'launches', name: tr`每小时自检上限`, unit: tr`次`, min: 1, max: 10 }],
    fix: [[tr`改动已回退或代码被修改`, tr`停止，等待处理`], [tr`上线结果未确认`, tr`不重复部署`]] }
]
/** 这几项写给所有项目，不能只改一个项目。 */
const shared: string[] = ['heal', 'repair', 'launches']
const byId = (id: string) => nodes.find((n) => n.id === id)!
const main = ['in', 'check', 'judge', 'fix', 'test', 'merge', 'ship']

type Box = [x: number, y: number, w: number, h: number]
type Point = [number, number]
interface Wire { to: string; at: Point[]; off?: boolean; both?: boolean; faint?: boolean; main?: boolean }

/** 折线转角磨圆。 */
function round([first, ...rest]: Point[], r = 12) {
  let d = `M${first!.join(' ')}`
  let last = first!
  rest.forEach((p, i) => {
    const next = rest[i + 1]
    if (!next) return void (d += `L${p.join(' ')}`)
    const near = (a: Point): Point => { const len = Math.hypot(a[0] - p[0], a[1] - p[1]) || 1; const k = Math.min(r, len / 2) / len; return [p[0] + (a[0] - p[0]) * k, p[1] + (a[1] - p[1]) * k] }
    d += `L${near(last).join(' ')}Q${p.join(' ')} ${near(next).join(' ')}`
    last = p
  })
  return d
}

/** 宽屏从左到右一行，窄屏从上到下一列，支路放在旁边。 */
function plan(width: number, r: Rules): { boxes: Record<string, Box>; wires: Wire[]; height: number; pills: Box } {
  const off = (id: string) => byId(id).off?.(r)
  const cx = ([x, , w]: Box) => x + w / 2
  const cy = ([, y, , h]: Box) => y + h / 2
  const end = ([, y, , h]: Box) => y + h
  const right = ([x, , w]: Box) => x + w
  if (width >= 760) {
    const gap = 28, w = (width - gap * 6) / 7, x = (i: number) => i * (w + gap), y = 126, h = 78
    const b: Record<string, Box> = { need: [x(2), 14, w, 62], split: [x(4), 14, w, 62], tell: [x(6), 14, w, 62], close: [x(1), 262, w, 62], reply: [x(2), 262, w, 62], heal: [x(3), 262, w * 4 + gap * 3, 62] }
    main.forEach((id, i) => { b[id] = [x(i), y, w, h] })
    const up = (id: string, to: string, shift = 0): Wire => ({ to, at: [[cx(b[id]!) + shift, b[id]![1]], [cx(b[to]!) + shift, end(b[to]!) + 5]] })
    const down = (id: string, to: string, more: Partial<Wire> = {}): Wire => ({ to, at: [[cx(b[id]!), end(b[id]!)], [cx(b[id]!), b[to]![1] - 5]], ...more })
    const f = b.fix!, mid = cy(b.need!)
    return { boxes: b, height: 330, pills: [x(0), 0, w, 92], wires: [
      { to: 'in', at: [[cx(b.in!), 94], [cx(b.in!), y - 5]] },
      ...main.slice(1).map((id, i): Wire => ({ to: id, at: [[right(b[main[i]!]!), cy(b[id]!)], [b[id]![0] - 5, cy(b[id]!)]], off: off(id), main: true })),
      up('ship', 'tell'), down('check', 'close'), down('judge', 'reply', { off: off('reply') }),
      { to: 'fix', at: [[right(b.need!), mid], [cx(f) - 16, mid], [cx(f) - 16, y - 5]] }, { to: 'split', both: true, at: [[cx(f) + 16, y - 5], [cx(f) + 16, mid], [b.split![0] - 5, mid]] },
      ...['test', 'merge', 'ship'].map((id) => down(id, 'heal', { faint: true, off: off('heal') })),
      { to: 'fix', faint: true, both: true, off: off('heal'), at: [[cx(f), 257], [cx(f), end(f) + 5]] }
    ] }
  }
  const x = 18, w = Math.round(width * 0.56) - x, sx = Math.round(width * 0.56) + 26, sw = width - sx, h = 74
  const ys = [58, 160, 262, 410, 512, 614, 716]
  const b: Record<string, Box> = { close: [sx, 166, sw, 62], reply: [sx, 254, sw, 62], need: [sx, 330, sw, 62], split: [sx, 416, sw, 62], tell: [sx, 722, sw, 62], heal: [0, 820, width, 66] }
  main.forEach((id, i) => { b[id] = [x, ys[i]!, w, h] })
  const across = (id: string, to: string, more: Partial<Wire> = {}): Wire => ({ to, at: [[right(b[id]!), cy(b[to]!)], [b[to]![0] - 5, cy(b[to]!)]], ...more })
  const f = b.fix!, n = b.need!
  return { boxes: b, height: 890, pills: [x, 0, w, 26], wires: [
    { to: 'in', at: [[cx(b.in!), 32], [cx(b.in!), 53]] },
    ...main.slice(1).map((id, i): Wire => ({ to: id, at: [[cx(b[id]!), end(b[main[i]!]!)], [cx(b[id]!), b[id]![1] - 5]], off: off(id), main: true })),
    across('check', 'close'), across('judge', 'reply', { off: off('reply') }), across('fix', 'split', { both: true }), across('ship', 'tell'),
    { to: 'fix', at: [[n[0], cy(n) + 14], [right(f) - 44, cy(n) + 14], [right(f) - 44, f[1] - 5]] },
    { to: 'heal', faint: true, off: off('heal'), at: [[cx(b.ship!), end(b.ship!)], [cx(b.ship!), 815]] }, { to: 'fix', faint: true, off: off('heal'), at: [[6, 820], [6, cy(f)], [f[0] - 5, cy(f)]] }
  ] }
}

function Chart(props: { rules: Rules }) {
  const c = useConsole()
  let box!: HTMLDivElement
  const [width, setWidth] = createSignal(0)
  onSettled(() => {
    const initial = Math.floor(box.clientWidth)
    if (initial > 0) setWidth(initial)
    let frame = 0
    const watch = new ResizeObserver(([e]) => {
      const next = Math.floor(e!.contentRect.width)
      if (!next) return
      if (frame) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => { frame = 0; setWidth((prev) => (prev === next ? prev : next)) })
    })
    watch.observe(box)
    return () => { if (frame) cancelAnimationFrame(frame); watch.disconnect() }
  })
  const map = createMemo(() => plan(width() || 1000, props.rules))
  const place = ([left, top, w, h]: Box) => ({ left: `${left}px`, top: `${top}px`, width: `${w}px`, height: `${h}px` })
  const here = (n: Node) => (n.stage === undefined ? [] : c.sorted(c.inApp().filter((o) => going(o) && !o.split && o.stage === n.stage)))
  const count = (n: Node) => (n.id === 'check' ? c.leads().length : n.id === 'need' ? c.needs().length : n.id === 'reply' ? c.inApp().filter((o) => o.state === 'reply').length : 0)
  /** 已停止的异常排在前面。 */
  const fault = (n: Node) => c.faults().filter((f) => n.stage !== undefined && f.stage === n.stage).sort((a, b) => Number(b.state === 'stopped') - Number(a.state === 'stopped'))[0]
  const tone = (n: Node) => { const f = fault(n); return f ? (f.state === 'stopped' ? 'fail' : 'wait') : '' }
  const moving = (id: string) => here(byId(id)).some((o) => o.live)
  return (
    <div class="chart-flow" ref={(el) => { box = el }} style={{ height: `${map().height}px` }}>
      <Show when={width()}>
        <svg width={width()} height={map().height} aria-hidden="true">
          <defs><marker id="tip" viewBox="0 0 8 8" refX="5" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1.5 1 5.5 4 1.5 7" /></marker></defs>
          <For each={map().wires} keyed={false}>{(w) => <><path class={{ off: w().off, faint: w().faint }} d={round(w().at)} marker-end="url(#tip)" marker-start={w().both ? 'url(#tip)' : undefined} /><Show when={w().main && !w().off && moving(w().to)}><path class="go" d={round(w().at)} /></Show></>}</For>
        </svg>
        <div class={['pills', { across: map().pills[3] < 40 }]} style={place(map().pills)}><span>{tr`反馈`}</span><span>{tr`报错`}</span><span>{tr`线索`}</span></div>
        <For each={nodes}>
          {(n) => (
            <button type="button" class={['node', tone(n), { small: n.small, off: n.off?.(props.rules) }]} style={place(map().boxes[n.id]!)} aria-pressed={c.node() === n.id ? 'true' : 'false'} onClick={() => c.inspect(n.id)} title={n.about}>
              <span><Icon name={n.icon} size={15} /><b>{n.name}</b><Show when={here(n).length + count(n)}><small>{here(n).length + count(n)}</small></Show></span>
              <small>{fault(n)?.title ?? n.line(props.rules)}</small>
              <Show when={here(n).length}><Beads orders={here(n)} /></Show>
            </button>
          )}
        </For>
      </Show>
    </div>
  )
}

function Row(props: { field: Field; rules: Rules }) {
  const c = useConsole()
  const f = props.field
  const r = () => props.rules
  // 开关和模型各有一个叫 improve、review 的，记录里用后缀分开。
  const mark = f.kind === 'pick' && (f.key === 'improve' || f.key === 'review') ? `${f.key}-model` : f.key
  const own = () => !!c.app() && r().own.includes(mark)
  const locked = () => !!c.app() && shared.includes(f.key)
  const Name = () => <strong>{f.name}<Show when={own()}><em class="own">{tr`项目设置`}</em></Show><Show when={locked()}><em class="own">{tr`全局设置`}</em></Show></strong>
  if (f.kind === 'flip') return <div class="line-row"><span><Name /><small>{r().on[f.key] ? f.on : f.off}</small></span><Switch label={f.name} on={r().on[f.key]} onFlip={(on) => c.change({ on: { [f.key]: on } }, on ? tr`已开启` : tr`已关闭`)} /></div>
  if (f.kind === 'pick') {
    const fixed: Record<string, string> | undefined = f.key === 'runner' ? agents : f.key === 'language' ? languages : undefined
    const from = () => (fixed ? Object.entries(fixed).map(([id, name]) => ({ id, name })) : [...(f.none ? [{ id: '', name: f.none }] : []), ...r().models])
    const shown = () => (fixed ? fixed[r().pick[f.key]] : r().pick[f.key] ? nameOf(r(), r().pick[f.key]) : f.none ?? tr`未设置`)
    return (
      <div class="line-row"><span><Name /><Show when={f.note}><small>{f.note}</small></Show></span>
        <Menu label={f.name} class="filter" trigger={<><span class="value">{shown()}</span><Icon name="updown" size={13} /></>}>
          <p class="menu-title">{f.name}</p>
          <For each={from()} keyed={(m) => m.id}>{(m) => <button type="button" class="item" data-close onClick={() => c.change({ pick: { [f.key]: m().id } })}><span>{m().name}</span><Show when={r().pick[f.key] === m().id}><Icon name="check" size={16} /></Show></button>}</For>
        </Menu></div>
    )
  }
  if (f.kind === 'num') {
    const by = f.step ?? 1
    // 费用上限按人民币整数保存，用美元显示时在这里换算。
    const scale = f.key === 'budget' ? perUnit() : 1
    const min = Math.ceil(f.min / scale), max = Math.floor(f.max / scale)
    const value = () => Math.round(r().num[f.key] / scale)
    const set = (to: number) => c.change({ num: { [f.key]: Math.round(Math.min(max, Math.max(min, to)) * scale) } })
    return (
      <div class="line-row"><span><Name /><Show when={f.note}><small>{f.note}</small></Show></span>
        <span class="stepper" role="group" aria-label={f.name}>
          <button type="button" aria-label={tr`减少`} disabled={value() <= min} onClick={() => set(value() - by)}>−</button><b>{value()} {f.unit}</b>
          <button type="button" aria-label={tr`增加`} disabled={value() >= max} onClick={() => set(value() + by)}>+</button>
        </span></div>
    )
  }
  const lacks = () => f.must && !r().text[f.key]
  return (
    <form class={['line-row text', { lacks: lacks() }]} onSubmit={(e) => { e.preventDefault(); void c.change({ text: { [f.key]: e.currentTarget.querySelector('input')!.value.trim() } }) }}>
      <label for={`set-${f.key}`}><Name /><small>{lacks() ? tr`未设置 · ${f.note}` : f.note}</small></label>
      <span><input id={`set-${f.key}`} autocomplete="off" spellcheck={false} placeholder={f.hint} value={r().text[f.key]} /><button type="submit" class="plain">{tr`保存`}</button></span>
    </form>
  )
}

/** 待核实的线索和报错。线索确认后创建工单；报错标为已处理后，再次出现会重新显示。 */
function Leads() {
  const c = useConsole()
  return (
    <section><h2>{tr`待核实`}<span>{tr`${c.leads().length} 条`}</span></h2>
      <div class="group"><For each={c.leads()} keyed={(l) => l.kind + l.id}>
        {(l) => (
          <div class="line-row lead" ref={(el) => bindContextMenu(el, () => leadContextMenu(c, l()))}>
            <span class="lead-main">
              <span class="src" title={tr(l().kind)}><Icon name={sourceIcon[l().kind]} size={15} /></span>
              <span>
                <strong data-selectable-text>{l().title}</strong>
                <Show when={l().rawTitle}>{(raw) => <code class="lead-raw" data-selectable-text>{raw()}</code>}</Show>
                <small>{[tr(l().kind), l().app, l().count > 1 && tr`出现 ${l().count} 次`, since(l().at, c.now())].filter(Boolean).join(' · ')}</small>
              </span>
            </span>
            <Show when={l().kind === '线索'}><button type="button" class="plain" onClick={() => c.review(l(), 'confirm')}>{tr`创建工单`}</button></Show>
            <button type="button" class="plain" onClick={() => c.review(l(), 'dismiss')}>{l().kind === '线索' ? tr`关闭` : tr`标为已处理`}</button>
          </div>
        )}
      </For></div>
    </section>
  )
}

function Inspector(props: { rules: Rules }) {
  const c = useConsole()
  const list = createMemo(() => c.sorted(c.inApp().filter((o) => { const n = byId(c.node()); return n.id === 'reply' ? o.state === 'reply' : going(o) && !o.split && n.stage === o.stage })))
  return (
    <section class="inspector">
      <Show when={byId(c.node())} keyed>
        {(n) => (
          <>
            <header>
              <button type="button" class="round phone-only" aria-label={tr`返回`} onClick={c.close}><Icon name="back" size={22} /></button>
              <h1>{n.name}</h1>
            </header>
            <div class="scroll">
              <p class="prose">{n.about}</p>
              <Show when={n.id === 'check' && c.leads().length}><Leads /></Show>
              <Show when={n.id === 'need'}><button type="button" class="primary" onClick={() => c.visit('needs')}>{tr`打开需求池`}</button></Show>
              <div class="halves">
                <Show when={n.fields.length}><section><h2>{tr`设置`}</h2><div class="group"><For each={n.fields}>{(f) => <Show when={(f.kind !== 'pick' || f.key === 'runner' || props.rules.models.length) && (f.key !== 'repair' || props.rules.selfRepairable)}><Row field={f} rules={props.rules} /></Show>}</For></div></section></Show>
                <Show when={n.fix.length}><section><h2>{tr`异常处理`}<Show when={!props.rules.on.recover && !['in', 'judge', 'split'].includes(n.id)}><span>{tr`自动恢复未开启`}</span></Show></h2><dl class="group fixes"><For each={n.fix}>{([when, then]) => <div><dt>{when}</dt><dd>{then}</dd></div>}</For></dl></section></Show>
              </div>
              <Show when={list().length}><section><h2>{tr`当前工单`}<span>{tr`${list().length} 个`}</span></h2><Table orders={list()} /></section></Show>
            </div>
          </>
        )}
      </Show>
    </section>
  )
}

function Page() {
  const c = useConsole()
  return (
    <Show
      when={c.rules()}
      fallback={
        <Show when={c.rulesError()} fallback={<div class="empty slow">{tr`加载中`}</div>}>
          {(why) => <div class="empty"><Icon name="alert" size={30} /><b>{why()}</b></div>}
        </Show>
      }
    >
      {(r) => <div class="flow-page" data-open={c.nodeOpen() ? '' : undefined}><Chart rules={r()} /><Inspector rules={r()} /></div>}
    </Show>
  )
}
export const FlowPage = () => <Board name={tr`流程`} class="flow" title={tr`流程`}><Page /></Board>
