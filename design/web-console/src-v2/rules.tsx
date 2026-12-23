import { For, Loading, Show } from 'solid-js'
import { useConsole } from './state'
import type { Rules, Switch as Name } from './types'
import { AppMenu } from './shell'
import { Icon, Menu, Segments, Switch } from './ui'

const delivery: [Name, string, string][] = [
  ['autoShip', '自动上线', '检查和验图都通过就直接上线，卡住了才来找你'],
  ['review', '上线前再复查一遍', '改到依赖、数据库或权限时，换一个模型重看一次']
]
const intake: [Name, string, string][] = [
  ['fixBugs', '自动修明确的缺陷', '能重现、知道改到什么算好的，直接开工'],
  ['improve', '自动做明确的改进', '范围不清或牵涉取舍的，仍然留给你'],
  ['answer', '允许 AI 直接回复', '解答用法、追问关键信息'],
  ['noise', '自动关闭无效反馈', '误触、测试和不用处理的'],
  ['shots', '判断时附上截图', '']
]
const modes: [Rules['mode'], string][] = [['notify', '只通知'], ['triage', 'AI 处理'], ['direct', '都给我']]
const about = { notify: '收进来就好，不自动判断', triage: '先判断，再按下面的开关决定做不做', direct: '每条都直接打开接手窗口' }
const models = ['haiku-5.5', 'sonnet-5.6', 'opus-5.6']

function Page(props: { rules: Rules }) {
  const c = useConsole()
  const Own = (p: { name: string }) => <Show when={c.app() && props.rules.own.includes(p.name)}><em class="own">单独设置</em></Show>
  const Flip = (p: { row: [Name, string, string] }) => (
    <div class="line"><span><strong>{p.row[1]}<Own name={p.row[0]} /></strong><Show when={p.row[2]}><small>{p.row[2]}</small></Show></span>
      <Switch label={p.row[1]} on={props.rules.switches[p.row[0]]} onFlip={(on) => c.flip(p.row[0], on)} /></div>
  )
  return (
    <div class="settings"><div>
      <section><h2>交付</h2>
        <div class="group">
          <For each={delivery}>{(row) => <Flip row={row} />}</For>
          <div class="line"><span><strong>同时执行</strong><small>所有项目合计</small></span>
            <span class="stepper" role="group" aria-label="同时执行的数量">
              <button type="button" aria-label="减少" disabled={props.rules.workers <= 1} onClick={() => c.resize(props.rules.workers - 1)}>−</button><b>{props.rules.workers}</b>
              <button type="button" aria-label="增加" disabled={props.rules.workers >= 10} onClick={() => c.resize(props.rules.workers + 1)}>+</button>
            </span>
          </div>
        </div>
      </section>
      <section><h2>收到反馈以后</h2><div class="group">
        <div class="line"><span><strong>处理方式</strong><small>{about[props.rules.mode]}</small></span><Segments label="处理方式" value={props.rules.mode} options={modes} onPick={(mode) => c.choose({ mode })} /></div>
        <For each={intake}>{(row) => <Flip row={row} />}</For></div></section>
      <section><h2>排障和技能</h2>
        <div class="group">
          <Flip row={['heal', '多单报同样的错时自动排查', '同项目至少两单才启动，避免白花钱']} />
          <Flip row={['append', '相关反馈交给已开的窗口', '同一个问题接着在原来的会话里处理']} />
          <For each={props.rules.skills} keyed={false}>{(s) => <div class="line"><span><strong>{s()[0]}时带上</strong></span><small>{s()[1]}</small></div>}</For>
        </div>
      </section>
      </div><div>
      <section><h2>模型</h2>
        <div class="group">
          <div class="line"><span><strong>执行工具</strong><small>换了工具，下面的模型跟着换</small></span>
            <Segments label="执行工具" value={props.rules.runner} options={[['claude', 'claude'], ['codex', 'codex'], ['pi', 'pi']]} onPick={(runner) => c.choose({ runner })} /></div>
          <For each={Object.keys(props.rules.models)}>
            {(role) => (
              <div class="line"><span><strong>{role}<Own name={role} /></strong></span>
                <Menu label={`${role}用的模型`} class="filter" trigger={<>{props.rules.models[role]}<Icon name="updown" size={13} /></>}>
                  <p class="menu-title">{role}</p>
                  <For each={models}>{(m) => <button type="button" class="item" data-close onClick={() => c.assign(role, m)}><span>{m}</span><Show when={props.rules.models[role] === m}><Icon name="check" size={16} /></Show></button>}</For>
                  <form class="cell" onSubmit={(e) => { e.preventDefault(); const field = e.currentTarget.querySelector('input')!; if (field.value.trim()) c.assign(role, field.value.trim()); field.closest<HTMLElement>('[popover]')?.hidePopover() }}>
                    <span>其他</span><input placeholder="模型 ID，回车确认" aria-label="其他模型 ID" /></form>
                </Menu>
              </div>
            )}
          </For>
        </div>
      </section>
      <section><h2>计费<span>美元，每百万 token</span></h2>
        <div class="group">
          <For each={props.rules.prices}>
            {(p) => (
              <Menu label={`${p.match} 的单价`} class="line" trigger={<><span><strong>{p.match}</strong><small class={p.set ? '' : 'wait'}>{p.set ? `输入 ${p.set[0]} · 输出 ${p.set[3]}` : '没有单价，先按兜底价估算'}</small></span><Icon name="right" size={16} /></>}>
                <p class="menu-title">{p.match}</p>
                {['输入', '缓存读取', '缓存写入', '输出'].map((name, i) => <label class="cell"><span>{name}</span><input inputmode="decimal" placeholder="未填" value={p.set?.[i] ?? ''} /></label>)}
                <button type="button" class="primary wide" data-close onClick={() => c.say({ text: '已保存，下一次调用生效' })}>保存</button>
                <button type="button" class="item danger" data-close onClick={() => c.say({ text: '已删除，改用内置价格' })}><Icon name="x" size={17} /><span>删除这条</span></button>
              </Menu>
            )}
          </For>
          <button type="button" class="line add-line" onClick={() => c.say({ text: '正式版在这里新增一条' })}><span>添加单价</span></button>
        </div>
      </section>
    </div></div>
  )
}

export function RulesPage() {
  const c = useConsole()
  return (
    <section class="board" aria-label="自动化">
      <header><h1>自动化</h1><Loading><AppMenu /></Loading></header>
      <div class="scroll"><Loading fallback={<div class="empty slow">正在读取</div>}><Show when={c.rules()}>{(rules) => <Page rules={rules()} />}</Show></Loading></div>
    </section>
  )
}
