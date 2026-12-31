import { createMemo, createSignal, For, Show } from 'solid-js'
import { isAgentRunnerKind, type AgentRunnerKind, type ModelPreset, type ModelRole } from '@shipbox/daemon/client'
import { tr } from './lang'
import { ModelChoices, modelName } from './model-menu'
import { assignment, assignTool, chooseModel, currentModels, roles, sameModels, savedModel, snapshot } from './model-presets'
import { Board } from './shell'
import { useConsole } from './state'
import type { Rules } from './types'
import { Icon, Menu } from './ui'
import { agents } from './words'
import './models.css'

const tools = Object.keys(agents).filter(isAgentRunnerKind)
const names: Record<ModelRole, string> = {
  triage: tr`分诊`, investigate: tr`调查`, bug: tr`缺陷修复`, improve: tr`小改进`,
  review: tr`AI 复查`, light: tr`简单工单`, heavy: tr`复杂工单`,
}

interface Editor {
  rules: Rules
  plan: ModelPreset
  edit: (next: ModelPreset) => void
}

function ToolMenu(props: Editor & { role?: ModelRole }) {
  const role = props.role
  const fixed = () => role && props.plan.modelRoutes[role]
  const parent = () => role && props.rules.parentRoutes[role]
  const current = () => fixed()?.runner ?? parent()?.runner ?? props.plan.runner
  const label = () => role ? names[role] + ' · ' + tr`工具` : tr`默认工具`
  const fallback = () => parent() ? tr`跟随全局` : tr`跟随默认工具`
  const preview = (id: AgentRunnerKind) => {
    if (!role) return id === 'amp-orb' ? tr`远程运行` : ''
    const value = fixed()?.runner === id ? fixed()!.model : savedModel(props.plan.runnerProfiles[id], role)
    return modelName(props.rules, id, value) || tr`工具默认模型`
  }
  const select = (runner: AgentRunnerKind) => {
    if (role && fixed()?.runner === runner) return
    props.edit(role ? assignTool(props.plan, role, runner) : { ...props.plan, runner })
  }
  return (
    <Menu label={label()} class="model-select tool-select" trigger={<>
      <span>{agents[current()]}</span>
      <Show when={role}><small>{fixed() ? tr`固定` : parent() ? tr`全局` : tr`默认`}</small></Show>
      <Icon name="updown" size={13} />
    </>}>
      <Show when={role}>{key =>
        <button type="button" class="item" data-close onClick={() => props.edit(assignTool(props.plan, key(), null))}>
          <span>{fallback()} · {agents[parent()?.runner ?? props.plan.runner]}</span>
          <Show when={!fixed()}><Icon name="check" size={16} /></Show>
        </button>
      }</Show>
      <p class="menu-title">{role ? tr`单独指定工具` : tr`默认工具`}</p>
      <For each={tools.filter(id => id !== 'amp-orb' || current() === id)}>{id =>
        <button type="button" class="item" data-close disabled={id === 'command' && !props.rules.customCommand} onClick={() => select(id)}>
          <span>{agents[id]}<Show when={preview(id)}><small>{preview(id)}</small></Show></span>
          <Show when={(role ? fixed()?.runner : current()) === id}><Icon name="check" size={16} /></Show>
        </button>
      }</For>
    </Menu>
  )
}

function ModelRow(props: Editor & { role: ModelRole }) {
  const role = props.role
  const [open, setOpen] = createSignal(false)
  const target = () => assignment(props.plan, props.rules.parentRoutes, role)
  const name = (id: string) => modelName(props.rules, target().runner, id) || tr`工具默认模型`
  const fallback = () => {
    if (props.plan.modelRoutes[role] || props.rules.parentRoutes[role]) return tr`工具默认模型`
    if (role === 'light' || role === 'heavy') return tr`按缺陷或小改进选择`
    if (role !== 'investigate') return tr`工具默认模型`
    const profile = props.plan.runnerProfiles[props.plan.runner]
    const triage = profile?.triageModel || ''
    const ask = profile?.economyWorkerModel || profile?.workerModelByTrack?.B || triage
    const research = triage || props.rules.profiles[props.plan.runner]?.workerModelByTrack.C || ''
    return ask === research ? name(ask) : tr`问答 · ${name(ask)}` + ' / ' + tr`方案调研 · ${name(research)}`
  }
  return (
    <div class="model-row">
      <strong>{names[role]}</strong>
      <ToolMenu {...props} />
      <Menu label={names[role] + ' · ' + tr`模型`} class="model-select model-value"
        onToggle={el => setOpen(!!el)}
        trigger={<><span>{target().model ? name(target().model) : fallback()}</span><Icon name="updown" size={13} /></>}>
        <Show when={open()}>
          <ModelChoices rules={props.rules} current={target()} emptyLabel={fallback()}
            onPick={choice => choice && props.edit(chooseModel(props.plan, props.rules.parentRoutes, role, choice.model))} />
        </Show>
      </Menu>
    </div>
  )
}

function Matrix(props: Editor) {
  const toolNames = () => [...new Set([props.plan.runner, ...roles.map(key => assignment(props.plan, props.rules.parentRoutes, key).runner)])].map(id => agents[id]).join(' · ')
  return (
    <>
      <div class="model-default">
        <strong>{tr`默认工具`}</strong><ToolMenu rules={props.rules} plan={props.plan} edit={props.edit} />
        <span>{tr`方案中的工具`}　{toolNames()}</span>
      </div>
      <div class="group">
        <div class="model-row model-head"><span>{tr`任务`}</span><span>{tr`工具`}</span><span>{tr`模型`}</span></div>
        <For each={roles.slice(0, 5)}>{role => <ModelRow {...props} role={role} />}</For>
        <h2 class="tier-title">{tr`开发时优先按复杂度选择`}</h2>
        <For each={roles.slice(5)}>{role => <ModelRow {...props} role={role} />}</For>
      </div>
    </>
  )
}

function Plans(props: { rules: Rules }) {
  const c = useConsole()
  const active = createMemo(() => currentModels(props.rules))
  const presets = () => props.rules.presets
  const titles = createMemo(() => Object.keys(presets()).filter(key => presets()[key]))
  const activeName = createMemo(() => {
    const selected = props.rules.selectedPreset
    const matches = (key: string) => !!presets()[key] && sameModels(active(), presets()[key]!)
    return titles().includes(selected) && matches(selected) ? selected : titles().find(matches) || ''
  })
  const [draft, setDraft] = createSignal<{ title: string; plan: ModelPreset }>()
  const [creating, setCreating] = createSignal(false)
  const [input, setInput] = createSignal('')
  const [deleted, setDeleted] = createSignal<{ title: string; plan: ModelPreset }>()
  const title = () => draft()?.title ?? activeName()
  const plan = () => draft()?.plan ?? active()
  const name = () => creating() ? input().trim() : title()
  const invalid = () => !name() || [...name()].length > 60 || name() === 'prototype' || Object.hasOwn(Object.prototype, name())
  const taken = () => creating() && Object.hasOwn(presets(), name())
  const changed = () => title() !== activeName() || !sameModels(plan(), active())
  const edited = () => !!title() && !sameModels(plan(), presets()[title()] ?? active())
  const reset = () => { setDraft(undefined); setCreating(false); setInput('') }
  const edit = (next: ModelPreset) => setDraft({ title: title(), plan: next })
  const preview = (key: string) => {
    reset()
    if (key) setDraft({ title: key, plan: snapshot(presets()[key]!) })
  }
  const save = async () => {
    if (c.savingRules() || (creating() && (invalid() || taken()))) return
    const models = snapshot(plan())
    const presets = creating() || edited() ? { [name()]: models } : undefined
    if (await c.change({ models, presets, selectedPreset: name() }, tr`已应用`)) reset()
  }
  const remove = async () => {
    const entry = { title: title(), plan: presets()[title()]! }
    if (await c.change({ presets: { [entry.title]: null }, selectedPreset: title() === activeName() ? '' : activeName() }, tr`已删除方案`)) { reset(); setDeleted(entry) }
  }
  const undo = async () => {
    const previous = deleted()
    if (previous && await c.change({ presets: { [previous.title]: previous.plan } })) setDeleted(undefined)
  }
  return (
    <fieldset class="page model-plans" disabled={c.savingRules()}>
      <div class="plan-bar">
        <div class="plan-title">
          <small>{tr`使用中`}<Show when={changed() || edited()}> · {activeName() || tr`当前设置`}</Show></small>
          <Menu label={tr`选择方案`} class="plan-picker" trigger={<><b>{title() || tr`当前设置`}</b><Icon name="updown" size={16} /></>}>
            <p class="menu-title">{tr`选择方案`}</p>
            <For each={activeName() ? titles() : ['', ...titles()]}>{key =>
              <button type="button" class="item" data-close onClick={() => preview(key)}>
                <span>{key || tr`当前设置`}<Show when={key === activeName()}><small>{tr`使用中`}</small></Show></span>
                <Show when={key === title()}><Icon name="check" size={16} /></Show>
              </button>
            }</For>
            <Show when={title()}><button type="button" class="item fail" data-close onClick={remove}>{tr`删除方案`} · {title()}</button></Show>
          </Menu>
        </div>
        <Show when={!creating()} fallback={
          <form class="new-plan" onSubmit={e => { e.preventDefault(); void save() }}>
            <input aria-label={tr`方案名称`} placeholder={tr`方案名称`} value={input()} onInput={e => setInput(e.currentTarget.value)} />
            <button class="plain" type="button" onClick={() => setCreating(false)}>{tr`取消`}</button>
            <button class="primary" type="submit" disabled={invalid() || taken()}>{tr`保存并应用`}</button>
            <Show when={taken() || (name() && invalid())}><span class="fail">{taken() ? tr`方案名称已存在` : tr`请更换方案名称`}</span></Show>
          </form>
        }>
          <Show when={draft()}><button class="plain" type="button" onClick={reset}>{tr`取消`}</button></Show>
          <button class="plain" type="button" onClick={() => { setCreating(true); setInput('') }}>{titles().length ? tr`另存为` : tr`存为方案`}</button>
          <button class="primary" type="button" disabled={!changed() && !edited()} onClick={save}>{edited() ? tr`保存并应用` : tr`应用`}</button>
        </Show>
      </div>
      <Show when={deleted() && !presets()[deleted()!.title]}><button class="more" type="button" onClick={undo}>{tr`撤销删除`} · {deleted()!.title}</button></Show>
      <Matrix rules={props.rules} plan={plan()} edit={edit} />
    </fieldset>
  )
}

export function ModelsPage() {
  const c = useConsole()
  return (
    <Board name={tr`工具与模型`} title={tr`工具与模型`}>
      <Show when={c.rules() && 'scope:' + c.app()} keyed fallback={<div class="empty slow">{c.rulesError() || tr`加载中`}</div>}>
        {_scope => <Plans rules={c.rules()!} />}
      </Show>
    </Board>
  )
}
