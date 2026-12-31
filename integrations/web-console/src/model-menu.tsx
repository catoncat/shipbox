import { createMemo, createSignal, For, Show } from 'solid-js'
import { isAgentRunnerKind, isModelCompatibleWithRunner } from '@shipbox/daemon/client'
import { tr } from './lang'
import { useConsole } from './state'
import type { Rules } from './types'
import { Icon, Menu } from './ui'
import { agents } from './words'

export function ModelMenu(props: { role: keyof Rules['routes']; label: string; rules: Rules }) {
  const c = useConsole()
  const binding = () => props.rules.routes[props.role]
  const selected = () => binding()?.runner ?? props.rules.runner
  const [tool, setTool] = createSignal<Rules['runner'] | undefined>(undefined)
  const runner = () => tool() ?? selected()
  const [search, setSearch] = createSignal('')
  const title = (id: string) => props.rules.labels[id] ?? id
  const models = createMemo(() => (props.rules.choices[runner()] ?? []).filter(id => isModelCompatibleWithRunner(runner(), id)))
  const matches = createMemo(() => models().filter(id => (id + ' ' + title(id)).toLowerCase().includes(search().trim().toLowerCase())))
  const choose = (model: string | null) => {
    c.change({ routes: { [props.role]: model === null ? null : { runner: runner(), model } } })
    setTool(undefined)
    setSearch('')
  }
  const shown = () => {
    const id = props.rules.pick[props.role]
    const name = id ? title(id) : binding() ? tr`工具默认模型` : tr`默认`
    return binding() ? name + ' · ' + agents[selected()] : name
  }
  const manual = () => search().trim()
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
      <Show when={binding()}><button type="button" class="item" data-close onClick={() => choose(null)}>{tr`沿用项目设置`}</button></Show>
      <button type="button" class="item" data-close onClick={() => choose('')}>{tr`工具默认模型`}</button>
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
