import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { toneOf, useConsole, views } from './state'
import { Board } from './shell'
import { Table } from './table'
import type { Flip, Rules } from './types'
import { Icon, Menu, Switch } from './ui'

type Field =
  | { kind: 'flip'; key: Flip; name: string; on: string; off: string }
  | { kind: 'pick'; key: string; name: string; from: string[] }
  | { kind: 'num'; key: string; name: string; note?: string; unit: string; min: number; max: number; step?: number }
  | { kind: 'text'; key: string; name: string; note: string; hint: string; must?: boolean }
interface Node { id: string; name: string; icon: string; stage?: number; small?: boolean; about: string; line: (r: Rules) => string; off?: (r: Rules) => boolean; fields: Field[]; fix: [string, string][] }

const models = ['haiku-5.5', 'sonnet-5.6', 'opus-5.6']
const nodes: Node[] = [
  { id: 'in', name: '收到', icon: 'inbox', stage: 0, about: '反馈、报错和线索都从这里进来，同一件事只开一张单。', line: () => '同一件事只开一单',
    fields: [{ kind: 'flip', key: 'append', name: '接着原来的窗口做', on: '同一件事的新反馈，交给已经开着的窗口', off: '每次都从头判断' }], fix: [['收件箱断线', '连上后从上次读到的地方接着收，不会漏']] },
  { id: 'check', name: '核实', icon: 'search', stage: 1, about: '报错和线索先对着最新代码查一遍。是真的就往下走，不是就关掉，并写明证据。', line: (r) => (r.on.check ? '先查证，再开工' : '停在这里等你'), off: (r) => !r.on.check,
    fields: [{ kind: 'flip', key: 'check', name: '自动核实', on: '同样的报错出现 3 次就去查，线索一来就查', off: '报错和线索停在这里，等你点开始' }], fix: [['第一次说不成立', '换一个 AI 独立再查一遍，两次都不成立才关'], ['会影响权限或收钱', '不管真假，都先进需求池问你']] },
  { id: 'judge', name: '判断', icon: 'bulb', stage: 2, about: '看懂这件事，写清做到什么算好，再决定往哪走。', line: (r) => r.pick.triage!,
    fields: [
      { kind: 'pick', key: 'triage', name: '用哪个模型', from: models },
      { kind: 'flip', key: 'answer', name: '直接回复提交人', on: '问用法的直接答，缺信息的去追问', off: '需要回复的都留着' },
      { kind: 'flip', key: 'noise', name: '关掉无效反馈', on: '误触和测试直接关', off: '都留着，等你看' },
      { kind: 'flip', key: 'shots', name: '看截图', on: '判断时一起看截图', off: '只看文字，省一点钱' },
      { kind: 'text', key: 'extra', name: '额外嘱咐', note: '每次判断都会带上这句话', hint: '比如：金额相关的一律进需求池' }], fix: [['判断超时或没答出来', '过 15 分钟再试一次']] },
  { id: 'fix', name: '修改', icon: 'wrench', stage: 3, about: '每张单在自己的一份代码里改，互不影响。', line: (r) => `${r.pick.runner} · 同时 ${r.num.workers} 单`, off: (r) => !r.on.fixBugs && !r.on.improve,
    fields: [
      { kind: 'flip', key: 'fixBugs', name: '自动修故障', on: '判断清楚的故障直接改', off: '故障停在这里，等你点开始' },
      { kind: 'flip', key: 'improve', name: '自动做小改进', on: '说得清楚的改进直接做', off: '改进停在这里，等你点开始' },
      { kind: 'pick', key: 'runner', name: '用哪个 Agent', from: ['claude', 'codex', 'pi', 'agy'] },
      { kind: 'pick', key: 'bug', name: '修故障的模型', from: models }, { kind: 'pick', key: 'improve', name: '做改进的模型', from: models }, { kind: 'pick', key: 'heavy', name: '难的单和重做', from: models },
      { kind: 'num', key: 'workers', name: '同时做几单', note: '所有项目合计', unit: '单', min: 1, max: 10 }, { kind: 'num', key: 'timeout', name: '一轮最多多久', unit: '分', min: 5, max: 60, step: 5 },
      { kind: 'text', key: 'setup', name: '装依赖的命令', note: '每份代码开始前先跑', hint: '例如 bun install' }],
    fix: [['额度用完', '等着，到点先放一单去试，通了再放其余的'], ['连接断了', '1 分钟后在原处接着做，每多断一次就多等一倍'], ['试了几次还不行', '留底后从最新主线重做一次，换难单的模型']] },
  { id: 'test', name: '检查', icon: 'check', stage: 4, about: '跑项目自己的检查，对比前后截图，再决定能不能交付。', line: (r) => (r.on.review ? '检查 + 复查' : '只跑检查'),
    fields: [
      { kind: 'text', key: 'verify', name: '检查命令', note: '不通过就不会往下走', hint: '例如 bun run check', must: true },
      { kind: 'flip', key: 'review', name: '换个 AI 复查', on: '改到权限、数据库或依赖时，另一个 AI 再看一遍', off: '不复查，只看检查结果' }, { kind: 'pick', key: 'review', name: '复查的模型', from: models }],
    fix: [['复查发现问题', '退回原来的会话改，改完重新检查'], ['复查没跑完', '对同一份改动再查，最多 3 次']] },
  { id: 'merge', name: '并入', icon: 'merge', stage: 5, about: '把改动并进主线。并入和上线用同一个开关。', line: (r) => (r.on.autoShip ? '通过就并入' : '停在这里等你'), off: (r) => !r.on.autoShip,
    fields: [{ kind: 'flip', key: 'autoShip', name: '自动并入和上线', on: '检查通过就直接并入并发布', off: '改好的单停在这里，等你点上线' }], fix: [['和别人的改动冲突', '先在原会话里解，解不开就从最新主线重做'], ['主线自己坏了', '等主线修好，先放一单去试']] },
  { id: 'ship', name: '上线', icon: 'up', stage: 6, about: '发布，然后确认线上真的是新版。', line: (r) => (r.text.live ? '发布后确认版本' : '没法确认版本'),
    fields: [
      { kind: 'text', key: 'ship', name: '发布命令', note: '并入后运行', hint: '例如 bun run deploy', must: true },
      { kind: 'text', key: 'live', name: '查线上版本的命令', note: '发布中断时，靠它确认有没有发出去', hint: '例如 curl -s https://example.com/version', must: true }],
    fix: [['发布命令报错', '网络问题就重试；看不懂的再发一次，还不行让 AI 读日志'], ['发到一半断了', '先查线上版本，确认没发出去才重发。查不了就停下来告诉你']] },
  { id: 'need', name: '需求池', icon: 'layers', small: true, about: '牵涉取舍、权限或收钱的事，由你和 AI 一起定。', line: () => '要你定的事', fields: [], fix: [] },
  { id: 'split', name: '拆单', icon: 'split', small: true, about: '一张单里有几件能分开验收的事，就自动拆开，按先后顺序做。', line: () => '大单自动拆', fields: [], fix: [['拆完后前一单没做成', '后面的单先等着，不会硬做']] },
  { id: 'reply', name: '回复', icon: 'message', small: true, about: '用法直接答，缺信息就追问。提交人补充后重新判断。', line: (r) => (r.on.answer ? '答用法、追问' : '等你回复'), off: (r) => !r.on.answer, fields: [], fix: [] },
  { id: 'close', name: '关闭', icon: 'ban', small: true, about: '核实两次都不成立才会关，证据留在工单里。', line: () => '不成立，附证据', fields: [], fix: [] },
  { id: 'tell', name: '通知', icon: 'bell', small: true, about: '上线后告诉提交人，请他试一下。他说不对就自动返工。', line: () => '告诉提交人', fields: [], fix: [] },
  { id: 'heal', name: '出错时自己恢复', icon: 'redo', small: true, about: '哪一环停下，就按那一环的办法接着做。次数和花费都有上限，不会一直花钱。', line: (r) => (r.on.recover ? `每单最多自动花 ¥${r.num.budget}` : '停下的单都等你'), off: (r) => !r.on.recover,
    fields: [
      { kind: 'flip', key: 'recover', name: '停下的单自动接着做', on: '等一会儿、换个办法或从头重做，直到做完或到上限', off: '停下的单都等你来点' },
      { kind: 'num', key: 'budget', name: '每单最多自动花', note: '所有单一天合计最多花它的 5 倍', unit: '元', min: 5, max: 100, step: 5 },
      { kind: 'flip', key: 'heal', name: '查 Shipbox 自己的问题', on: '恢复不了时，开一个窗口查是不是 Shipbox 坏了', off: '不查，只在现场标出来' },
      { kind: 'flip', key: 'repair', name: '修好 Shipbox 并重启', on: '改 Shipbox 自己的代码，全部检查通过才换上，不行就退回', off: '只查原因，不改 Shipbox' },
      { kind: 'num', key: 'launches', name: '一小时最多查几次', unit: '次', min: 1, max: 10 }],
    fix: [['改动已被撤回，或者你改过代码', '不自动动它，停下来告诉你'], ['说不清有没有上线', '不重复发布']] }
]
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
      up('judge', 'need'), up('ship', 'tell'), down('check', 'close'), down('judge', 'reply', { off: off('reply') }),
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
  const j = b.judge!, f = b.fix!, n = b.need!
  return { boxes: b, height: 890, pills: [x, 0, w, 26], wires: [
    { to: 'in', at: [[cx(b.in!), 32], [cx(b.in!), 53]] },
    ...main.slice(1).map((id, i): Wire => ({ to: id, at: [[cx(b[id]!), end(b[main[i]!]!)], [cx(b[id]!), b[id]![1] - 5]], off: off(id), main: true })),
    across('check', 'close'), across('judge', 'reply', { off: off('reply') }), across('fix', 'split', { both: true }), across('ship', 'tell'),
    { to: 'need', at: [[right(j) - 26, end(j)], [right(j) - 26, cy(n) - 8], [n[0] - 5, cy(n) - 8]] }, { to: 'fix', at: [[n[0], cy(n) + 14], [right(f) - 44, cy(n) + 14], [right(f) - 44, f[1] - 5]] },
    { to: 'heal', faint: true, off: off('heal'), at: [[cx(b.ship!), end(b.ship!)], [cx(b.ship!), 815]] }, { to: 'fix', faint: true, off: off('heal'), at: [[6, 820], [6, cy(f)], [f[0] - 5, cy(f)]] }
  ] }
}

function Chart(props: { rules: Rules }) {
  const c = useConsole()
  let box!: HTMLDivElement
  const [width, setWidth] = createSignal(0)
  onSettled(() => {
    const watch = new ResizeObserver(([e]) => setWidth(Math.floor(e!.contentRect.width)))
    watch.observe(box)
    return () => watch.disconnect()
  })
  const map = createMemo(() => plan(width() || 1000, props.rules))
  const place = ([left, top, w, h]: Box) => ({ left: `${left}px`, top: `${top}px`, width: `${w}px`, height: `${h}px` })
  const here = (n: Node) => (n.stage === undefined ? [] : c.sorted(c.inApp().filter((o) => views[0]!.has.includes(o.state) && !o.split && o.stage === n.stage)))
  const count = (n: Node) => (n.id === 'need' ? c.needs().length : n.id === 'reply' ? c.inApp().filter((o) => o.state === 'reply').length : 0)
  const fault = (n: Node) => { const f = c.faults().filter((x) => x.stage === n.stage && n.stage !== undefined); return f.some((x) => x.state === 'stopped') ? 'fail' : f.length ? 'wait' : '' }
  const moving = (id: string) => here(byId(id)).some((o) => o.live)
  return (
    <div class="chart-flow" ref={(el) => { box = el }} style={{ height: `${map().height}px` }}>
      <Show when={width()}>
        <svg width={width()} height={map().height} aria-hidden="true">
          <defs><marker id="tip" viewBox="0 0 8 8" refX="5" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M1.5 1 5.5 4 1.5 7" /></marker></defs>
          <For each={map().wires} keyed={false}>{(w) => <><path class={{ off: w().off, faint: w().faint }} d={round(w().at)} marker-end="url(#tip)" marker-start={w().both ? 'url(#tip)' : undefined} /><Show when={w().main && !w().off && moving(w().to)}><path class="go" d={round(w().at)} /></Show></>}</For>
        </svg>
        <div class={['pills', { across: map().pills[3] < 40 }]} style={place(map().pills)}><span>反馈</span><span>报错</span><span>线索</span></div>
        <For each={nodes}>
          {(n) => (
            <button type="button" class={['node', fault(n), { small: n.small, off: n.off?.(props.rules) }]} style={place(map().boxes[n.id]!)} aria-pressed={c.node() === n.id ? 'true' : 'false'} onClick={() => c.inspect(n.id)}>
              <span><Icon name={n.icon} size={15} /><b>{n.name}</b><Show when={here(n).length || count(n)}><small>{here(n).length || count(n)}</small></Show></span>
              <small>{n.line(props.rules)}</small>
              <Show when={here(n).length}><i class="beads" aria-hidden="true"><For each={here(n)} keyed={(o) => o.id}>{(o) => <i class={[toneOf(o()), { busy: !!o().live }]} />}</For></i></Show>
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
  const own = () => !!c.app() && props.rules.own.includes(f.key)
  const Name = () => <strong>{f.name}<Show when={own()}><em class="own">这个项目单独设置</em></Show></strong>
  if (f.kind === 'flip') return <div class="line-row"><span><Name /><small>{props.rules.on[f.key] ? f.on : f.off}</small></span><Switch label={f.name} on={props.rules.on[f.key]} onFlip={(on) => c.change({ on: { [f.key]: on } }, on ? '已打开' : '已关掉')} /></div>
  if (f.kind === 'pick') return (
    <div class="line-row"><span><Name /></span>
      <Menu label={f.name} class="filter" trigger={<>{props.rules.pick[f.key]}<Icon name="updown" size={13} /></>}>
        <p class="menu-title">{f.name}</p>
        <For each={f.from}>{(m) => <button type="button" class="item" data-close onClick={() => c.change({ pick: { [f.key]: m } })}><span>{m}</span><Show when={props.rules.pick[f.key] === m}><Icon name="check" size={16} /></Show></button>}</For>
      </Menu></div>
  )
  if (f.kind === 'num') {
    const by = f.step ?? 1
    const value = () => props.rules.num[f.key]!
    return (
      <div class="line-row"><span><Name /><Show when={f.note}><small>{f.note}</small></Show></span>
        <span class="stepper" role="group" aria-label={f.name}>
          <button type="button" aria-label="减少" disabled={value() <= f.min} onClick={() => c.change({ num: { [f.key]: value() - by } })}>−</button><b>{value()} {f.unit}</b>
          <button type="button" aria-label="增加" disabled={value() >= f.max} onClick={() => c.change({ num: { [f.key]: value() + by } })}>+</button>
        </span></div>
    )
  }
  const lacks = () => f.must && !props.rules.text[f.key]
  return (
    <form class={['line-row text', { lacks: lacks() }]} onSubmit={(e) => { e.preventDefault(); void c.change({ text: { [f.key]: e.currentTarget.querySelector('input')!.value.trim() } }) }}>
      <label for={`set-${f.key}`}><Name /><small>{lacks() ? `还没设置。${f.note}` : f.note}</small></label>
      <span><input id={`set-${f.key}`} autocomplete="off" spellcheck={false} placeholder={f.hint} value={props.rules.text[f.key]} /><button type="submit" class="plain">保存</button></span>
    </form>
  )
}

function Inspector(props: { rules: Rules }) {
  const c = useConsole()
  const list = createMemo(() => c.sorted(c.inApp().filter((o) => { const n = byId(c.node()); return n.id === 'reply' ? o.state === 'reply' : views[0]!.has.includes(o.state) && !o.split && n.stage === o.stage })))
  return (
    <section class="inspector">
      <Show when={byId(c.node())} keyed>
        {(n) => (
          <>
            <header>
              <button type="button" class="round phone-only" aria-label="返回" onClick={c.close}><Icon name="back" size={22} /></button>
              <h1>{n.name}</h1>
            </header>
            <div class="scroll">
              <p class="prose">{n.about}</p>
              <Show when={n.id === 'need'}><button type="button" class="primary" onClick={() => c.visit('needs')}>打开需求池</button></Show>
              <div class="halves">
                <Show when={n.fields.length}><section><h2>怎么做</h2><div class="group"><For each={n.fields}>{(f) => <Row field={f} rules={props.rules} />}</For></div></section></Show>
                <Show when={n.fix.length}><section><h2>出问题时</h2><dl class="group fixes"><For each={n.fix}>{([when, then]) => <div><dt>{when}</dt><dd>{then}</dd></div>}</For></dl></section></Show>
              </div>
              <Show when={list().length}><section><h2>现在在这里<span>{list().length} 单</span></h2><Table orders={list()} /></section></Show>
            </div>
          </>
        )}
      </Show>
    </section>
  )
}

function Page() {
  const c = useConsole()
  return <Show when={c.rules()}>{(r) => <div class="flow-page" data-open={c.nodeOpen() ? '' : undefined}><Chart rules={r()} /><Inspector rules={r()} /></div>}</Show>
}
export const FlowPage = () => <Board name="流程" class="flow" title="流程"><Page /></Board>
