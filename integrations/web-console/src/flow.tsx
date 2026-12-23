import { createMemo, createSignal, For, onSettled, Show } from 'solid-js'
import { going, since, toneOf, useConsole } from './state'
import { Board } from './shell'
import { Table } from './table'
import type { Flip, Num, Pick, Rules, Text } from './types'
import { Icon, Menu, Switch } from './ui'

type Field =
  | { kind: 'flip'; key: Flip; name: string; on: string; off: string }
  | { kind: 'pick'; key: Pick; name: string; none?: string }
  | { kind: 'num'; key: Num; name: string; note?: string; unit: string; min: number; max: number; step?: number }
  | { kind: 'text'; key: Text; name: string; note: string; hint: string; must?: boolean }
interface Node { id: string; name: string; icon: string; stage?: number; small?: boolean; about: string; line: (r: Rules) => string; off?: (r: Rules) => boolean; fields: Field[]; fix: [string, string][] }

const agents: Record<Rules['runner'], string> = { claude: 'Claude Code', codex: 'Codex', 'agy-acp': 'agy', command: '自己的命令', 'amp-orb': 'Amp', pi: 'pi' }
const nameOf = (r: Rules, model: string) => r.models.find((m) => m.id === model)?.name ?? model
const nodes: Node[] = [
  { id: 'in', name: '收到', icon: 'inbox', stage: 0, about: '反馈从这里进来，同一件事只开一张单。', line: () => '同一件事只开一单',
    fields: [{ kind: 'flip', key: 'append', name: '接着原来的窗口做', on: '同一件事的新反馈，交给已经开着的窗口', off: '每次都从头判断' }], fix: [['收件箱断线', '连上后从上次读到的地方接着收，不会漏']] },
  { id: 'check', name: '核实', icon: 'search', stage: 1, about: '报错、AI 自己发现的线索和判断不了的单，先看是不是真的，再往下走。', line: (r) => (r.checking ? '自动对照代码' : r.on.autoCheck ? '要先打开判断' : '等你确认'), off: (r) => !r.checking,
    fields: [{ kind: 'flip', key: 'autoCheck', name: '自动核实', on: '属实就开工，不属实附上依据关掉，牵涉权限或金额的进需求池。要同时打开「让 AI 判断」', off: '线索、报错和判断不了的单都等你看' }],
    fix: [['核实三次都没做成', '停下来等你'], ['额度用完或断线', '等一会儿再核实，不算次数'], ['说不属实，但拿不出代码依据', '不关掉，交给 AI 先复现']] },
  { id: 'judge', name: '判断', icon: 'bulb', stage: 2, about: '看懂这件事，写清做到什么算好，再决定往哪走。', line: (r) => (r.on.judge ? nameOf(r, r.pick.triage) : '停在这里等你'), off: (r) => !r.on.judge,
    fields: [
      { kind: 'flip', key: 'judge', name: '让 AI 判断', on: '收到就判断，决定修、回复还是关掉', off: '只记下来通知你，不花模型的钱' },
      { kind: 'pick', key: 'triage', name: '用哪个模型' },
      { kind: 'flip', key: 'answer', name: '直接回复提交人', on: '问用法的直接答，缺信息的去追问', off: '需要回复的都留着' },
      { kind: 'flip', key: 'noise', name: '关掉无效反馈', on: '误触和测试直接关', off: '都留着，等你看' },
      { kind: 'flip', key: 'shots', name: '看截图', on: '判断时一起看截图', off: '只看文字，省一点钱' },
      { kind: 'text', key: 'extra', name: '额外嘱咐', note: '每次判断都会带上这句话', hint: '比如：金额相关的一律进需求池' }], fix: [['判断超时或没答出来', '隔一会儿再判断一次']] },
  { id: 'fix', name: '修改', icon: 'wrench', stage: 3, about: '每张单在自己的一份代码里改，互不影响。', line: (r) => `${agents[r.runner]} · 同时 ${r.num.workers} 单`, off: (r) => !r.on.fixBugs && !r.on.improve,
    fields: [
      { kind: 'flip', key: 'fixBugs', name: '自动修故障', on: '判断清楚的故障直接改', off: '故障停在这里，等你点开始' },
      { kind: 'flip', key: 'improve', name: '自动做小改进', on: '说得清楚的改进直接做', off: '改进停在这里，等你点开始' },
      { kind: 'pick', key: 'runner', name: '用哪个 Agent' },
      { kind: 'pick', key: 'bug', name: '修故障的模型' }, { kind: 'pick', key: 'improve', name: '做改进的模型' },
      { kind: 'pick', key: 'light', name: '简单的单', none: '和其他单一样' }, { kind: 'pick', key: 'heavy', name: '难的单和重做', none: '和其他单一样' },
      { kind: 'num', key: 'workers', name: '同时做几单', unit: '单', min: 1, max: 10 }, { kind: 'num', key: 'timeout', name: '一轮最多多久', unit: '分', min: 5, max: 120, step: 5 },
      { kind: 'text', key: 'setup', name: '装依赖的命令', note: '每份代码开始前先跑', hint: '例如 bun install' }],
    fix: [['额度用完', '等着，到点先放一单去试，通了再放其余的'], ['连接断了', '等一会儿在原处接着做，每多断一次就等得更久'], ['装不上依赖', '网络问题就等着再装；缺命令或要登录就停下来告诉你'], ['试了几次还不行', '留底后从最新主线重做一次，换难单的模型']] },
  { id: 'test', name: '检查', icon: 'check', stage: 4, about: '跑项目自己的检查，再决定能不能交付。', line: (r) => (!r.text.verify ? '没有检查命令' : r.on.review ? '检查 + 复查' : '只跑检查'),
    fields: [
      { kind: 'text', key: 'verify', name: '检查命令', note: '不通过就不会往下走', hint: '例如 bun run check', must: true },
      { kind: 'flip', key: 'review', name: '换个 AI 复查', on: '改到权限、数据库或依赖时，另一个 AI 再看一遍', off: '不复查，只看检查结果' }, { kind: 'pick', key: 'review', name: '复查的模型' }],
    fix: [['复查发现问题', '退回原来的会话改，改完重新检查'], ['复查没跑完', '对同一份改动再查，最多 3 次']] },
  { id: 'merge', name: '并入', icon: 'merge', stage: 5, about: '把改动并进主线。并入和上线用同一个开关。', line: (r) => (r.on.autoShip ? '通过就并入' : '停在这里等你'), off: (r) => !r.on.autoShip,
    fields: [{ kind: 'flip', key: 'autoShip', name: '自动并入和上线', on: '检查通过就直接并入并发布', off: '改好的单停在这里，等你点上线' }], fix: [['和别人的改动冲突', '先在原会话里解，解不开就从最新主线重做'], ['主线自己坏了', '等主线修好，先放一单去试']] },
  { id: 'ship', name: '上线', icon: 'up', stage: 6, about: '发布，然后确认线上真的是新版。', line: (r) => (r.text.live ? '发布后确认版本' : '没法确认版本'),
    fields: [
      { kind: 'text', key: 'ship', name: '发布命令', note: '并入后运行。空着就用项目里的 deploy 脚本，都没有就只推送代码', hint: '例如 bun run deploy' },
      { kind: 'text', key: 'live', name: '查线上版本的命令', note: '发布中断时，靠它确认有没有发出去', hint: '例如 curl -s https://example.com/version', must: true }],
    fix: [['发布命令报错', '网络问题就重试；看不懂的再发一次，还不行让 AI 读日志'], ['发到一半断了', '先查线上版本，确认没发出去才重发。查不了就停下来告诉你']] },
  { id: 'need', name: '需求池', icon: 'layers', small: true, about: '牵涉取舍、权限或收钱的事，由你来定。', line: () => '要你定的事', fields: [], fix: [] },
  { id: 'split', name: '拆单', icon: 'split', small: true, about: '一张单里有几件能分开验收的事，就拆成几张，按先后顺序做。', line: (r) => (r.on.recover ? '大单自动拆' : '拆法等你点头'), off: (r) => !r.on.recover, fields: [], fix: [['拆完后前一单没做成', '后面的单先等着，不会硬做']] },
  { id: 'reply', name: '回复', icon: 'message', small: true, about: '用法直接答，缺信息就追问。提交人补充后重新判断。', line: (r) => (r.on.answer ? '答用法、追问' : '等你回复'), off: (r) => !r.on.answer, fields: [], fix: [] },
  { id: 'close', name: '关闭', icon: 'ban', small: true, about: '误触和测试不开工，直接关掉。关掉的单在「做完」里还能找到。', line: (r) => (r.on.noise ? '误触和测试' : '等你关'), off: (r) => !r.on.noise, fields: [], fix: [] },
  { id: 'tell', name: '通知', icon: 'bell', small: true, about: '上线后告诉提交人。他说还不对，这张单会重新打开。', line: () => '告诉提交人', fields: [], fix: [] },
  { id: 'heal', name: '出错时自己恢复', icon: 'redo', small: true, about: '哪一环停下，就按那一环的办法接着做。次数和花费都有上限，不会一直花钱。', line: (r) => (r.on.recover ? `每单最多自动花 ¥${r.num.budget}` : '停下的单都等你'), off: (r) => !r.on.recover,
    fields: [
      { kind: 'flip', key: 'recover', name: '停下的单自动接着做', on: '等一会儿、换个办法或从头重做，直到做完或到上限', off: '停下的单都等你来点' },
      { kind: 'num', key: 'budget', name: '每单最多自动花', note: '所有单一天合计最多花它的 5 倍', unit: '元', min: 5, max: 100, step: 5 },
      { kind: 'flip', key: 'heal', name: '查 Shipbox 自己的问题', on: '恢复不了时，开一个窗口查是不是 Shipbox 坏了', off: '不查，只在现场标出来' },
      { kind: 'flip', key: 'repair', name: '修好 Shipbox 并重启', on: '改 Shipbox 自己的代码，全部检查通过才换上，不行就退回', off: '只查原因，不改 Shipbox' },
      { kind: 'num', key: 'launches', name: '一小时最多查几次', unit: '次', min: 1, max: 10 }],
    fix: [['改动已被撤回，或者你改过代码', '不自动动它，停下来告诉你'], ['说不清有没有上线', '不重复发布']] }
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
  const here = (n: Node) => (n.stage === undefined ? [] : c.sorted(c.inApp().filter((o) => going(o) && !o.split && o.stage === n.stage)))
  const count = (n: Node) => (n.id === 'check' ? c.leads().length : n.id === 'need' ? c.needs().length : n.id === 'reply' ? c.inApp().filter((o) => o.state === 'reply').length : 0)
  /** 停住的故障排在前面。 */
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
        <div class={['pills', { across: map().pills[3] < 40 }]} style={place(map().pills)}><span>反馈</span><span>报错</span><span>线索</span></div>
        <For each={nodes}>
          {(n) => (
            <button type="button" class={['node', tone(n), { small: n.small, off: n.off?.(props.rules) }]} style={place(map().boxes[n.id]!)} aria-pressed={c.node() === n.id ? 'true' : 'false'} onClick={() => c.inspect(n.id)} title={n.about}>
              <span><Icon name={n.icon} size={15} /><b>{n.name}</b><Show when={here(n).length + count(n)}><small>{here(n).length + count(n)}</small></Show></span>
              <small>{fault(n)?.title ?? n.line(props.rules)}</small>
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
  const r = () => props.rules
  // 开关和模型各有一个叫 improve、review 的，记录里用后缀分开。
  const mark = f.kind === 'pick' && (f.key === 'improve' || f.key === 'review') ? `${f.key}-model` : f.key
  const own = () => !!c.app() && r().own.includes(mark)
  const locked = () => !!c.app() && shared.includes(f.key)
  const Name = () => <strong>{f.name}<Show when={own()}><em class="own">这个项目单独设置</em></Show><Show when={locked()}><em class="own">所有项目共用</em></Show></strong>
  if (f.kind === 'flip') return <div class="line-row"><span><Name /><small>{r().on[f.key] ? f.on : f.off}</small></span><Switch label={f.name} on={r().on[f.key]} onFlip={(on) => c.change({ on: { [f.key]: on } }, on ? '已打开' : '已关掉')} /></div>
  if (f.kind === 'pick') {
    const from = () => (f.key === 'runner' ? Object.entries(agents).map(([id, name]) => ({ id, name })) : [...(f.none ? [{ id: '', name: f.none }] : []), ...r().models])
    const shown = () => (f.key === 'runner' ? agents[r().runner] : r().pick[f.key] ? nameOf(r(), r().pick[f.key]) : f.none ?? '没有设置')
    return (
      <div class="line-row"><span><Name /></span>
        <Menu label={f.name} class="filter" trigger={<><span class="value">{shown()}</span><Icon name="updown" size={13} /></>}>
          <p class="menu-title">{f.name}</p>
          <For each={from()} keyed={(m) => m.id}>{(m) => <button type="button" class="item" data-close onClick={() => c.change({ pick: { [f.key]: m().id } })}><span>{m().name}</span><Show when={r().pick[f.key] === m().id}><Icon name="check" size={16} /></Show></button>}</For>
        </Menu></div>
    )
  }
  if (f.kind === 'num') {
    const by = f.step ?? 1
    const value = () => r().num[f.key]
    const set = (to: number) => c.change({ num: { [f.key]: Math.min(f.max, Math.max(f.min, to)) } })
    return (
      <div class="line-row"><span><Name /><Show when={f.note}><small>{f.note}</small></Show></span>
        <span class="stepper" role="group" aria-label={f.name}>
          <button type="button" aria-label="减少" disabled={value() <= f.min} onClick={() => set(value() - by)}>−</button><b>{value()} {f.unit}</b>
          <button type="button" aria-label="增加" disabled={value() >= f.max} onClick={() => set(value() + by)}>+</button>
        </span></div>
    )
  }
  const lacks = () => f.must && !r().text[f.key]
  return (
    <form class={['line-row text', { lacks: lacks() }]} onSubmit={(e) => { e.preventDefault(); void c.change({ text: { [f.key]: e.currentTarget.querySelector('input')!.value.trim() } }) }}>
      <label for={`set-${f.key}`}><Name /><small>{lacks() ? `还没设置。${f.note}` : f.note}</small></label>
      <span><input id={`set-${f.key}`} autocomplete="off" spellcheck={false} placeholder={f.hint} value={r().text[f.key]} /><button type="submit" class="plain">保存</button></span>
    </form>
  )
}

/** 还没开单的线索和报错。线索确认了就开单；报错处理好了就标掉，再出现会重新冒出来。 */
function Leads() {
  const c = useConsole()
  return (
    <section><h2>还没开单的<span>{c.leads().length} 条</span></h2>
      <div class="group"><For each={c.leads()} keyed={(l) => l.kind + l.id}>
        {(l) => (
          <div class="line-row lead">
            <span><strong>{l().title}</strong><small>{[l().kind, l().app, l().count > 1 && `出现 ${l().count} 次`, since(l().at, c.now())].filter(Boolean).join(' · ')}</small></span>
            <Show when={l().kind === '线索'}><button type="button" class="plain" onClick={() => c.review(l(), 'confirm')}>开单</button></Show>
            <button type="button" class="plain" onClick={() => c.review(l(), 'dismiss')}>{l().kind === '线索' ? '不成立' : '已处理'}</button>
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
              <button type="button" class="round phone-only" aria-label="返回" onClick={c.close}><Icon name="back" size={22} /></button>
              <h1>{n.name}</h1>
            </header>
            <div class="scroll">
              <p class="prose">{n.about}</p>
              <Show when={n.id === 'check' && c.leads().length}><Leads /></Show>
              <Show when={n.id === 'need'}><button type="button" class="primary" onClick={() => c.visit('needs')}>打开需求池</button></Show>
              <div class="halves">
                <Show when={n.fields.length}><section><h2>怎么做</h2><div class="group"><For each={n.fields}>{(f) => <Show when={f.kind !== 'pick' || f.key === 'runner' || props.rules.models.length}><Row field={f} rules={props.rules} /></Show>}</For></div></section></Show>
                <Show when={n.fix.length}><section><h2>出问题时<Show when={!props.rules.on.recover && !['in', 'judge', 'split'].includes(n.id)}><span>「自动接着做」没打开，多数会停下来等你</span></Show></h2><dl class="group fixes"><For each={n.fix}>{([when, then]) => <div><dt>{when}</dt><dd>{then}</dd></div>}</For></dl></section></Show>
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
  return <Show when={c.rules()} fallback={<Show when={c.rulesError()}>{(why) => <div class="empty"><Icon name="alert" size={30} /><b>{why()}</b></div>}</Show>}>{(r) => <div class="flow-page" data-open={c.nodeOpen() ? '' : undefined}><Chart rules={r()} /><Inspector rules={r()} /></div>}</Show>
}
export const FlowPage = () => <Board name="流程" class="flow" title="流程"><Page /></Board>
