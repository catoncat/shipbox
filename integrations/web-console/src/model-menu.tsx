import { createMemo, createSignal, For, Show } from 'solid-js'
import { isAgentRunnerKind, isModelCompatibleWithRunner } from '@shipbox/daemon/client'
import { tr } from './lang'
import { clock } from './time'
import { useConsole } from './state'
import type { Rules } from './types'
import { Icon, Menu } from './ui'
import { agents } from './words'

// Only AGY supplies friendly names. Other tools can use the same ID for a different model.
export const modelName = (rules: Rules, runner: Rules['runner'], id: string) =>
  runner === 'agy-acp' ? rules.labels[id] ?? id : id

function catalogLabel(rules: Rules, runner: Rules['runner'], count: number) {
  if (runner === 'command') return tr`手动输入`
  if (!count) return tr`暂无模型目录`
  if (runner === 'pi') return tr`本机配置`
  const status = rules.discovery?.[runner === 'agy-acp' ? 'agy' : runner]
  const source = status?.source === 'live' ? tr`实时目录` : status?.source === 'cache' ? tr`缓存目录` : tr`预设目录`
  const at = Date.parse(status?.refreshedAt ?? '')
  return Number.isFinite(at) ? source + ' ' + clock(at) : source
}

export function ModelMenu(props: { role: keyof Rules['routes']; label: string; rules: Rules }) {
  const c = useConsole()
  const binding = () => props.rules.routes[props.role]
  const selected = () => binding()?.runner ?? props.rules.runner
  const [tool, setTool] = createSignal<Rules['runner'] | undefined>(undefined)
  const runner = () => tool() ?? selected()
  const [search, setSearch] = createSignal('')
  const title = (id: string) => modelName(props.rules, runner(), id)
  const models = createMemo(() => (props.rules.choices[runner()] ?? []).filter(id => isModelCompatibleWithRunner(runner(), id)))
  const matches = createMemo(() => models().filter(id => (id + ' ' + title(id)).toLowerCase().includes(search().trim().toLowerCase())))
  const choose = (model: string | null) => {
    c.change({ routes: { [props.role]: model === null ? null : { runner: runner(), model } } })
    setTool(undefined)
    setSearch('')
  }
  const shown = () => {
    const id = props.rules.pick[props.role]
    const name = id ? modelName(props.rules, selected(), id) : binding() ? tr`工具默认模型` : tr`默认`
    return binding() ? name + ' · ' + agents[selected()] : name
  }
  const manual = () => search().trim()
  const unlisted = () => runner() === selected() && props.rules.pick[props.role] && !models().includes(props.rules.pick[props.role])
  return (
    <Menu label={props.label} class="filter" trigger={<><span class="value">{shown()}</span><Icon name="updown" size={13} /></>}>
      <div class="model-choices">
        <select aria-label={tr`选择工具`} value={runner()} onChange={e => {
          const value = e.currentTarget.value
          if (isAgentRunnerKind(value)) { setTool(value); setSearch('') }
        }}>
          <For each={Object.keys(agents).filter(isAgentRunnerKind)}>{id =>
            <option value={id}>{agents[id]}{id === 'amp-orb' ? ' · ' + tr`远程运行` : ''}</option>
          }</For>
        </select>
        <input type="search" aria-label={tr`搜索模型或输入完整名称`} placeholder={tr`搜索模型或输入完整名称`} value={search()} onInput={e => setSearch(e.currentTarget.value)} />
      </div>
      <p class="menu-title">{catalogLabel(props.rules, runner(), models().length)} · {tr`额度未知`}</p>
      <Show when={unlisted()}><p class="menu-note">{props.rules.pick[props.role]} · {tr`未在目录中`}</p></Show>
      <Show when={binding()}><button type="button" class="item" data-close onClick={() => choose(null)}>{tr`沿用项目设置`}</button></Show>
      <button type="button" class="item" data-close onClick={() => choose('')}><span>{tr`工具默认模型`}</span><Show when={binding()?.runner === runner() && !binding()?.model}><Icon name="check" size={16} /></Show></button>
      <Show when={manual() && !models().includes(manual()) && isModelCompatibleWithRunner(runner(), manual()) && /^[\w.:+/[\]-]+$/.test(manual())}>
        <button type="button" class="item" data-close onClick={() => choose(manual())}><span>{tr`使用输入的名称`}<small>{tr`未在目录中`}</small></span></button>
      </Show>
      <For each={matches()}>{id => (
        <button type="button" class="item" data-close onClick={() => choose(id)}>
          <span>{title(id)}</span><Show when={runner() === selected() && id === props.rules.pick[props.role]}><Icon name="check" size={16} /></Show>
        </button>
      )}</For>
    </Menu>
  )
}
