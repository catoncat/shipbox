import { answersOf, menuOf, nameOf } from './answers'
import type { ContextAction, ContextMenuSpec } from './context-menu'
import type { ConsoleStore } from './state'
import type { Lead, Order } from './types'
import { agentLocator, copyText } from './ui'
import { verbs, type Verb } from './words'
import { tr } from './lang'

type Item = Omit<ContextAction, 'apart'>
/** 每组之间隔开，空的组不占位置。 */
const grouped = (...groups: Item[][]): ContextAction[] => groups.filter((g) => g.length).flatMap((g, at) => g.map((item, i) => ({ ...item, apart: at > 0 && i === 0 })))

const copying = (c: ConsoleStore, id: string, label: string, text: string, said: string): Item => ({
  id, label, icon: 'copy',
  run: () => { void copyText(text).then((ok) => c.say(ok ? { text: said } : { text: tr`复制失败，请重试`, fail: true })) },
})

export function orderContextMenu(c: ConsoleStore, o: Order): ContextMenuSpec {
  const disabled = !!c.busy()[o.id]
  const act = (name: Verb): Item => ({ id: name, label: nameOf(o, name), icon: name === 'cancel' || name === 'drop' ? 'ban' : name === 'close' ? 'check' : undefined, danger: name === 'cancel' || name === 'drop', disabled, run: () => { void c.press(o, name) } })
  const route = () => { const d = c.detail(); return d?.id === o.id ? d.facts.find((f) => f.name === tr`页面`)?.value : undefined }
  return {
    title: o.title,
    meta: [o.label, o.app, o.person].filter(Boolean).join(' · '),
    items: grouped(
      [
        ...(c.currentId() === o.id ? [] : [{ id: 'open', label: tr`打开`, icon: 'right', run: () => c.open(o.id) }]),
        { id: 'pick', label: c.picks()?.includes(o.id) ? tr`取消选中` : tr`选中`, icon: 'merge', run: () => c.flip(o.id) },
      ],
      o.idea ? (o.can.includes('develop') ? [{ ...act('develop'), icon: 'play' }] : []) : answersOf(o, c.faultOf(o)).map((a) => ({
        id: `answer:${a.name}`, label: a.name, icon: 'href' in a ? 'right' : 'node' in a ? 'gear' : 'play', disabled: !('href' in a) && disabled,
        run: () => { void c.answer(o, a) },
      })),
      [copying(c, 'copy', tr`复制标题`, o.title, tr`已复制标题`), copying(c, 'agent', tr`复制给本地 Agent`, agentLocator({ id: o.id, app: o.app, title: o.title, route: route() }), tr`已复制，可粘贴给 Agent`)],
      menuOf(o).flatMap((name) => (name === 'end' ? (['close', 'drop'] as const).filter((v) => o.can.includes(v)) : [name])).map(act),
    ),
  }
}

export const leadContextMenu = (c: ConsoleStore, lead: Lead): ContextMenuSpec => ({
  title: lead.title,
  meta: [tr(lead.kind), lead.app].join(' · '),
  items: grouped(
    [
      ...(lead.linkedWorkOrderId ? [{ id: 'open-linked', label: tr`查看工单`, icon: 'right', run: () => c.open(lead.linkedWorkOrderId!) }] : []),
      { id: 'confirm', label: tr`创建工单`, icon: 'plus', run: () => { void c.review(lead, 'confirm') } },
    ],
    [copying(c, 'copy', tr`复制标题`, lead.title, tr`已复制标题`), ...(lead.rawTitle ? [copying(c, 'raw', tr`复制报错原文`, lead.rawTitle, tr`已复制报错原文`)] : [])],
    lead.kind === '报错'
      ? [
          { id: 'mute-7d', label: tr`静音 7 天`, icon: 'ban', run: () => { void c.review(lead, 'dismiss', '7d') } },
          { id: 'mute-release', label: tr`本版本静音`, icon: 'ban', run: () => { void c.review(lead, 'dismiss', 'release') } },
          { id: 'mute-forever', label: tr`永久静音`, icon: 'ban', danger: true, run: () => { void c.review(lead, 'dismiss', 'forever') } },
        ]
      : [{ id: 'drop', label: verbs.drop.name, icon: 'ban', danger: true, run: () => { void c.review(lead, 'dismiss') } }],
  ),
})
