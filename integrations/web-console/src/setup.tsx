import { createMemo, createSignal, For, Loading, Show, type ParentProps } from 'solid-js'
import type { SetupAgent, SetupState } from '@shipbox/daemon/client'
import * as api from './api'
import { SettingsButton } from './shell'
import { useConsole } from './state'
import { CopyLine, Icon, Segments } from './ui'
import { agents, setupProblems } from './words'
import { tr } from './lang'

type StepState = 'done' | 'now' | 'todo'

/** 做完的一步收成一行，还没轮到的只显示名称。 */
function Step(props: ParentProps<{ n: number; name: string; note: string; state: StepState; result?: string }>) {
  return (
    <li class={props.state} aria-current={props.state === 'now' ? 'step' : undefined}>
      <header><span class="no"><Show when={props.state === 'done'} fallback={props.n}><Icon name="check" size={12} /></Show></span>
        <span><strong>{props.name}</strong><small>{props.state === 'done' ? props.result : props.note}</small></span></header>
      <Show when={props.state === 'now'}><div class="body">{props.children}</div></Show>
    </li>
  )
}

function Field(props: { id: string; name: string; note?: string; hint?: string; value: string; onInput: (value: string) => void; type?: 'password'; list?: string; required?: boolean }) {
  return (
    <div class="line-row text">
      <label for={props.id}><strong>{props.name}</strong><Show when={props.note}><small>{props.note}</small></Show></label>
      <span><input id={props.id} type={props.type ?? 'text'} list={props.list} required={props.required} autocomplete="off" autocapitalize="off" spellcheck={false} placeholder={props.hint} value={props.value} onInput={(e) => props.onInput(e.currentTarget.value)} /></span>
    </div>
  )
}

function Inbox() {
  const c = useConsole()
  const [where, setWhere] = createSignal<'here' | 'there'>('here')
  const [url, setUrl] = createSignal('')
  const [key, setKey] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const connect = async () => {
    if (busy()) return
    setBusy(true)
    await c.attempt(() => api.connectInbox(where() === 'here' ? { local: true } : { url: url().trim(), adminToken: key().trim() }), { text: tr`收件箱已连接` })
    c.recheck()
    setBusy(false)
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); void connect() }}>
      <Segments label={tr`收件箱`} value={where()} options={[['here', tr`本机`], ['there', tr`已有收件箱`]]} onPick={setWhere} />
      <Show when={where() === 'there'} fallback={<p class="none">{tr`只能接收在本机打开的网页，适合开发和试用`}</p>}>
        <div class="group">
          <Field id="setup-url" name={tr`地址`} hint="https://inbox.example.com" value={url()} onInput={setUrl} required />
          <Field id="setup-key" name={tr`管理密钥`} note={tr`部署收件箱时设置的 SHIPBOX_ADMIN_TOKEN`} type="password" value={key()} onInput={setKey} required />
        </div>
      </Show>
      <button type="submit" class="primary" disabled={busy()}>{busy() ? tr`连接中` : where() === 'here' ? tr`启用` : tr`连接`}</button>
    </form>
  )
}

function Project() {
  const c = useConsole()
  const [path, setPath] = createSignal('~/')
  const [name, setName] = createSignal('')
  const [site, setSite] = createSignal('')
  const [folders, setFolders] = createSignal<readonly string[]>([])
  const [busy, setBusy] = createSignal(false)
  const type = (text: string) => { setPath(text); void api.folders(text).then((found) => { if (path() === text) setFolders(found) }, () => {}) }
  const add = async () => {
    if (busy()) return
    setBusy(true)
    await c.attempt(async () => { c.setSetupApp(await api.addProject({ path: path().trim(), appId: name().trim(), site: site().trim() })) }, { text: tr`项目已接入` })
    setBusy(false)
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); void add() }}>
      <div class="group" onFocusIn={() => { if (!folders().length) type(path()) }}>
        <Field id="setup-path" name={tr`代码文件夹`} note={tr`本机上的 Git 仓库`} list="setup-folders" value={path()} onInput={type} required />
        <Field id="setup-name" name={tr`项目名`} note={tr`小写字母、数字和连字符`} hint={tr`默认使用文件夹名`} value={name()} onInput={setName} />
        <Field id="setup-site" name={tr`线上网址`} note={tr`选填，本机打开的网页无需填写`} hint="https://example.com" value={site()} onInput={setSite} />
      </div>
      <datalist id="setup-folders"><For each={folders()}>{(folder) => <option value={folder} />}</For></datalist>
      <button type="submit" class="primary" disabled={busy()}>{busy() ? tr`处理中` : tr`接入`}</button>
    </form>
  )
}

function Agent(props: { found: readonly SetupAgent[] }) {
  const c = useConsole()
  const [picked, setPicked] = createSignal<SetupAgent['runner']>()
  const choice = createMemo(() => { const usable = props.found.filter((a) => a.signedIn !== false).map((a) => a.runner); return usable.find((runner) => runner === picked()) ?? usable[0] })
  const signIn: Partial<Record<SetupAgent['runner'], string>> = { claude: 'claude auth login', codex: 'codex login' }
  return (
    <form onSubmit={(e) => { e.preventDefault(); const to = choice(); if (to) void c.attempt(() => api.chooseAgent(to), { text: tr`已保存` }).then(() => c.recheck()) }}>
      <Show when={props.found.length} fallback={<p class="none">{tr`未找到 Agent，支持 Claude Code、Codex、agy、pi 和 Amp`}</p>}>
        <div class="group" role="radiogroup" aria-label="Agent"><For each={props.found} keyed={(a) => a.runner}>
          {(a) => (
            <Show when={a().signedIn !== false} fallback={<div class="line-row"><span><strong>{agents[a().runner]}</strong><small class="fail">{tr`未登录，在终端运行后重新检查`}</small><CopyLine text={signIn[a().runner] ?? a().command} label={tr`复制命令`} said={tr`已复制命令`} say={c.say} /></span></div>}>
              <button type="button" role="radio" class="line-row" aria-checked={choice() === a().runner ? 'true' : 'false'} onClick={() => setPicked(a().runner)}>
                <span><strong>{agents[a().runner]}</strong><small>{a().signedIn ? tr`已登录` : tr`已安装，无法检查登录状态`}</small></span>
                <Show when={choice() === a().runner}><Icon name="check" size={17} /></Show>
              </button>
            </Show>
          )}
        </For></div>
      </Show>
      <p class="none">{tr`收到反馈后默认仅通知，在「流程」中开启自动处理`}</p>
      <div class="acts">
        <button type="submit" class="primary" disabled={!choice()}>{tr`使用`}</button>
        <button type="button" class="plain" onClick={() => c.recheck(true)}>{tr`重新检查`}</button>
      </div>
    </form>
  )
}

function Code(props: { project: SetupState['projects'][number]; local: boolean }) {
  const c = useConsole()
  return (
    <>
      <CopyLine text={props.project.code ?? ''} label={tr`复制网页代码`} said={tr`已复制网页代码`} say={c.say} />
      <Show when={props.project.needsSignature}><p class="wait">{tr`此项目要求提交人签名，还需由网站后端提供签名`}</p></Show>
      <p class="typing" role="status"><i class="spin" />{props.local ? tr`在本机打开网页并提交一条反馈，等待接收` : tr`打开网页并提交一条反馈，等待接收`}</p>
    </>
  )
}

function Steps(props: { of: SetupState }) {
  const c = useConsole()
  const inbox = () => props.of.inbox
  const project = () => (c.setupApp() ? props.of.projects.find((p) => p.appId === c.setupApp()) : undefined)
  const added = () => !!project()?.code && !project()?.problem
  const done = () => [inbox().state === 'connected', added(), !!props.of.runner, !!project()?.reported]
  const state = (i: number): StepState => (done()[i] ? 'done' : done().slice(0, i).every(Boolean) ? 'now' : 'todo')
  return (
    <>
      <Show when={!done().every(Boolean)}>
        <section class="handover">
          <strong>{tr`交给 Agent 接入`}</strong><small>{tr`在项目文件夹中打开 Agent 并发送这句话，进度显示在下方`}</small>
          <CopyLine text={tr`运行 ~/.local/bin/shipbox setup --guide，按说明把当前项目接入 Shipbox`} label={tr`复制提示词`} said={tr`已复制提示词`} say={c.say} />
        </section>
        <h2>{tr`步骤，也可手动完成`}</h2>
      </Show>
      <Show when={!props.of.git}><p class="danger" role="alert">{tr`本机未安装 Git，安装后重新检查`}</p></Show>
      <ol class="steps">
        <Step n={1} name={tr`收件箱`} note={tr`保存网页提交的反馈`} state={state(0)} result={inbox().local ? tr`本机` : inbox().url ?? ''}>
          <Show when={inbox().state === 'missing'} fallback={<><p class="fail">{inbox().state === 'refused' ? tr`管理密钥不正确` : tr`无法连接收件箱`}</p><CopyLine text="shipbox doctor" label={tr`复制命令`} said={tr`已复制命令`} say={c.say} /><button type="button" class="plain" onClick={() => c.recheck(true)}>{tr`重新检查`}</button></>}><Inbox /></Show>
        </Step>
        <Step n={2} name={tr`项目`} note={tr`网页的代码所在的文件夹`} state={state(1)} result={[project()?.appId, project()?.repoPath].filter(Boolean).join(' · ')}>
          <Show when={project()?.problem}>{(why) => <p class="fail">{setupProblems[why()]}</p>}</Show><Project />
        </Step>
        <Step n={3} name="Agent" note={tr`修改代码的程序`} state={state(2)} result={props.of.runner ? agents[props.of.runner] : ''}><Agent found={props.of.agents} /></Step>
        <Step n={4} name={tr`网页代码`} note={tr`粘贴到网页的 </body> 前`} state={state(3)} result={tr`已收到反馈`}>
          <Show when={project()}>{(p) => <Code project={p()} local={inbox().local} />}</Show>
        </Step>
      </ol>
      <Show when={done().every(Boolean)}><button type="button" class="primary fit" onClick={() => c.visit('orders')}>{tr`查看工单`}</button></Show>
    </>
  )
}

export function SetupPage() {
  const c = useConsole()
  return (
    <section class="board" aria-label={tr`接入项目`}>
      <header><h1>{tr`接入项目`}</h1><SettingsButton /></header>
      <div class="scroll"><Loading fallback={<div class="empty slow">{tr`加载中`}</div>}>
        <div class="setup"><Show when={c.setup()} fallback={<Show when={c.setupError()}>{(why) => <div class="empty" role="alert"><Icon name="alert" size={30} /><b>{why()}</b></div>}</Show>}>{(s) => <Steps of={s()} />}</Show></div>
      </Loading></div>
    </section>
  )
}
