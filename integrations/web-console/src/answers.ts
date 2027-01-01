// 工单等你时，可以直接点的答案。首页、详情和右键菜单用同一份，能不能做由守护进程决定。
import type { WorkOrderAction } from '@shipbox/daemon/client'
import { tr } from './lang'
import type { Fault, Order } from './types'
import { accept, stageAt, undoByAi, verbs, type Verb } from './words'

export type Answer = { name: string; main?: boolean } & (
  | { act: Verb; text?: string }
  | { href: string }
  /** 同一个原因停下的一起恢复。 */
  | { resume: Fault }
  /** 到流程页改这一环的设置。 */
  | { node: string; apps: string[] }
)

/** 恢复只对一部分工单有用时，剩下的要单独处理。 */
export const resumable = (f: Fault) => f.orders.length - f.apart.length

export const groupFor = (o: Order, fault?: Fault) =>
  !o.deliveryAction && fault && !(fault.state === 'stopped' && fault.orders.length === 1 && o.stage === stageAt.work) && !fault.apart.some((a) => a.id === o.id) ? fault : undefined

export function faultAnswers(f: Fault): Answer[] {
  if (f.state === 'trying' || f.state === 'resuming') return []
  const n = resumable(f)
  return [
    ...(n ? [{ name: f.state === 'waiting' ? tr`立即重试` : tr`重试`, main: f.state === 'stopped', resume: f }] : []),
    ...(f.fix ? [{ name: f.fix.name, main: !n, node: f.fix.node, apps: f.apps }] : []),
  ]
}

export function answersOf(o: Order, fault?: Fault): Answer[] {
  const can = (act: Verb) => o.can.includes(act)
  const pick = (act: Verb, name: string = verbs[act].name, more: { main?: boolean; text?: string } = {}): Answer[] => can(act) ? [{ name, act, ...more }] : []
  if (o.idea) return []
  const group = groupFor(o, fault)
  if (group) return faultAnswers(group)
  if (o.undoFailed) {
    const { conflict } = o.undoFailed
    const again = pick('undo', tr`重试`, { main: !conflict }), ai = pick('note', undoByAi.name, { main: conflict, text: undoByAi.said })
    return conflict ? [...ai, ...again] : [...again, ...ai]
  }
  if (o.state === 'done') return o.resolution === 'merged_only' ? pick('ship', undefined, { main: true }) : []
  if (o.state === 'customer') return pick('run', tr`跳过回复，开始处理`)
  if (o.state !== 'you') return []
  if (o.hand) return [...pick('handback', undefined, { main: true }), ...(o.hand.terminal ? [] : pick('takeover', o.hand.ended ? tr`重新打开窗口` : tr`切换到窗口`))]
  if (o.trouble) {
    const fix = fault?.fix ? [{ name: fault.fix.name, node: fault.fix.node, apps: fault.apps }] : []
    if (o.deliveryAction === 'batch') return []
    if (o.deliveryAction) return [...pick('ship', o.deliveryAction === 'verify' ? tr`核实上线` : tr`重试上线`, { main: true }), ...fix]
    if (o.stage === stageAt.deploy) return fix
    return [...pick('run', o.stage === stageAt.work ? tr`重新开发` : tr`重试`, { main: true }), ...fix]
  }
  if (o.gate === 'merge') return [...pick('ship', undefined, { main: true }), ...(o.review === null ? setting(o) : [])]
  if (o.review !== undefined) {
    return o.review?.kind === 'preview' && o.review.url ? [{ name: o.review.url.endsWith('#readme') ? tr`查看文档` : tr`查看改动`, href: o.review.url, main: true }] : []
  }
  if (o.gate && o.gate !== 'owner') return [...pick('run', undefined, { main: true }), ...setting(o)]
  if (o.quickReplies?.length && can('note')) return o.quickReplies.map((text, i) => ({ name: text, act: 'note', text, main: i === 0 }))
  if (o.advised) return pick('note', accept, { main: true, text: accept })
  return [...pick('split', undefined, { main: true }), ...(can('split') ? [] : pick('run', undefined, { main: true }))]
}
const setting = (o: Order): Answer[] => o.stop ? o.stop === 'daily' ? [{ name: tr`调整费用上限`, node: 'heal', apps: [o.app] }] : [] : [{ name: o.gate === 'merge' ? tr`自动上线设置` : tr`设为自动`, node: o.gate!, apps: [o.app] }]

/** 按钮上写什么。想法还没开工，关掉就是不要了。 */
export const nameOf = (o: Order, name: Verb) => (o.idea && name === 'drop' ? tr`关闭想法` : verbs[name].name)

/** 不常用的操作。返工、重试、继续都是发一句话，不在这里。 */
export type Item = Verb | 'end'
export function menuOf(o: Order): Item[] {
  const can = (act: WorkOrderAction) => o.can.includes(act)
  if (o.idea) return can('drop') ? ['drop'] : []
  if (o.state === 'done') return []
  return [
    ...(can('cancel') ? ['cancel' as const] : []),
    ...(can('takeover') && !o.hand ? ['takeover' as const] : []),
    ...(can('unsplit') ? ['unsplit' as const] : []),
    // 正在处理的要先停下，按下去时一起做。
    ...(can('to_requirement') || (can('cancel') && !o.parent && !o.split) ? ['to_requirement' as const] : []),
    ...(can('close') || can('drop') ? ['end' as const] : []),
  ]
}
