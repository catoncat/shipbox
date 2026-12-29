import { createSignal, For, Loading, Show } from 'solid-js'
import { PickToggle } from './combine'
import { Composer } from './composer'
import { Rows } from './rows'
import { BoardHeader } from './shell'
import { useConsole } from './state'
import { Icon } from './ui'
import { tr } from './lang'

/** 随手记一条。看着全部项目时，要先说是哪一个。 */
function Note() {
  const c = useConsole()
  const [where, setWhere] = createSignal('')
  const apps = () => c.configuredApps()
  const app = () => (apps().includes(c.app()) ? c.app() : where() || (apps().length === 1 ? apps()[0]! : ''))
  return (
    <Composer
      of="note" hint={tr`新建想法`} button={tr`保存`} busy={!app() || !!c.offline()} send={(text, files) => c.create(app(), true, text, files)}
      tools={
        <Show when={!apps().includes(c.app()) && apps().length > 1}>
          <label class="pick"><select aria-label={tr`项目`} value={app()} onChange={(e) => setWhere(e.currentTarget.value)}>
            <option value="" disabled>{tr`选择项目`}</option>
            <For each={apps()}>{(name) => <option value={name} selected={app() === name}>{name}</option>}</For>
          </select><Icon name="updown" size={13} /></label>
        </Show>
      }
    />
  )
}

export function IdeasPage() {
  const c = useConsole()
  return (
    <section class="board ideas" aria-label={tr`想法#页面`}>
      <BoardHeader name={tr`想法#页面`} title={c.picks() ? tr`选择要合并的内容` : tr`想法#页面`} />
      <div class="scroll"><div class="page">
        <div class="tools"><p class="calm">{tr`仅保存，手动开始后才会处理`}</p><PickToggle /></div>
        <Loading fallback={<div class="empty slow">{tr`加载中`}</div>}>
          <Show when={c.ideas().length} fallback={<div class="empty"><Icon name="spark" size={30} /><b>{tr`暂无想法`}</b></div>}><Rows orders={c.ideas()} /></Show>
        </Loading>
      </div></div>
      <Loading><Show when={!c.picks()}><footer><Note /></footer></Show></Loading>
    </section>
  )
}
