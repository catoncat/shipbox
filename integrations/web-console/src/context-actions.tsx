import type { WorkOrderAction } from '@shipbox/daemon/client'
import type { ContextAction, ContextMenuSpec } from './context-menu'
import { menuFor, menuForNeed, verbFor, type ConsoleStore } from './state'
import { accept, askToSplit, verbs } from './words'
import type { Fault, Lead, Need, Order } from './types'
import { agentLocator, copyText } from './ui'
import { isPhoneLayout } from './viewport'
import { tr } from './lang'

const destructiveActions = new Set<WorkOrderAction>(['cancel', 'drop'])

async function copyWithNotice(c: ConsoleStore, text: string, okText: string) {
  const ok = await copyText(text)
  c.say(ok ? { text: okText } : { text: tr`复制失败，请重试`, fail: true })
}

function faultResumeLabel(f: Fault): string {
  if (f.state === 'waiting') return tr`立即重试`
  return f.orders.length - f.apart.length > 1 ? tr`全部恢复` : tr`恢复`
}

function canResumeFault(f: Fault): boolean {
  return f.apart.length < f.orders.length && f.state !== 'trying' && f.state !== 'resuming'
}

export function orderContextMenu(
  c: ConsoleStore,
  order: Order,
  opts?: { picks?: readonly string[]; onPick?: (id: string) => void },
): ContextMenuSpec {
  const items: ContextAction[] = []
  const busy = Boolean(c.busy()[order.id])
  const fault = order.fault ? c.faults().find((f) => f.id === order.fault) : undefined

  if (c.currentId() !== order.id) {
    items.push({ id: 'open', label: tr`打开详情`, icon: 'right', run: () => c.open(order.id) })
  }
  if (opts?.onPick && !isPhoneLayout()) {
    const picked = Boolean(opts.picks?.includes(order.id))
    items.push({
      id: 'pick',
      label: picked ? tr`取消选择` : tr`选中`,
      icon: 'check',
      run: () => opts.onPick!(order.id),
    })
  }
  if (order.advised && order.can.includes('note')) {
    items.push({
      id: 'accept',
      label: accept,
      icon: 'check',
      disabled: busy,
      apart: items.length > 0,
      run: () => { void c.run(order.id, 'note', accept) },
    })
  }
  if (fault && canResumeFault(fault)) {
    items.push({
      id: 'recover',
      label: faultResumeLabel(fault),
      icon: 'redo',
      apart: items.length > 0 && !order.advised,
      run: () => { void c.recover(fault) },
    })
  }

  const actions = menuFor(order)
  const normal = actions.filter((a) => !destructiveActions.has(a))
  const danger = actions.filter((a) => destructiveActions.has(a))

  let needActionDivider = items.length > 0 && !order.advised && !(fault && canResumeFault(fault))
  for (const name of normal) {
    items.push({
      id: `act:${name}`,
      label: verbFor(order, name),
      icon: verbs[name].icon,
      disabled: busy,
      apart: needActionDivider,
      run: () => { void c.run(order.id, name) },
    })
    needActionDivider = false
    if (name === 'run' && !order.can.includes('split') && !order.round && !order.parent) {
      items.push({
        id: 'act:ask-split',
        label: tr`生成拆分方案`,
        icon: 'split',
        disabled: busy,
        run: () => { void c.run(order.id, 'note', askToSplit) },
      })
    }
  }

  items.push({
    id: 'copy-title',
    label: tr`复制标题`,
    icon: 'copy',
    apart: items.length > 0,
    run: () => { void copyWithNotice(c, order.title, tr`已复制标题`) },
  })
  items.push({
    id: 'copy-agent',
    label: tr`复制给本地 Agent`,
    icon: 'copy',
    run: () => {
      const route = c.detail()?.id === order.id ? c.detail()?.facts.find((f) => f.name === tr`页面`)?.value : undefined
      void copyWithNotice(c, agentLocator({ id: order.id, app: order.app, title: order.title, route }), tr`已复制，可粘贴给 Agent`)
    },
  })

  danger.forEach((name, idx) => {
    items.push({
      id: `act:${name}`,
      label: verbFor(order, name),
      icon: verbs[name].icon,
      danger: true,
      disabled: busy,
      apart: idx === 0,
      run: () => { void c.run(order.id, name) },
    })
  })

  return {
    title: order.title,
    meta: [order.label, order.app, order.person].filter(Boolean).join(' · '),
    items,
  }
}

export function needContextMenu(c: ConsoleStore, need: Need): ContextMenuSpec {
  const items: ContextAction[] = []
  const busy = Boolean(c.busy()[need.id])

  if (c.need()?.id !== need.id || !c.needOpen()) {
    items.push({ id: 'open', label: tr`打开详情`, icon: 'right', run: () => c.open(need.id) })
  }
  if (need.state === 'ask' && need.can.includes('note')) {
    items.push({
      id: 'accept',
      label: accept,
      icon: 'check',
      disabled: busy,
      apart: items.length > 0,
      run: () => { void c.run(need.id, 'note', accept) },
    })
  }
  if (need.state !== 'ask' && need.can.includes('develop')) {
    items.push({
      id: 'develop',
      label: verbs.develop.name,
      icon: verbs.develop.icon,
      disabled: busy,
      apart: items.length > 0,
      run: () => { void c.start(need) },
    })
  }

  const actions = menuForNeed(need)
  const normal = actions.filter((a) => !destructiveActions.has(a))
  const danger = actions.filter((a) => destructiveActions.has(a))

  normal.forEach((name, idx) => {
    items.push({
      id: `act:${name}`,
      label: verbs[name].name,
      icon: verbs[name].icon,
      disabled: busy,
      apart: idx === 0 && items.length > 0 && need.state === 'raw',
      run: () => { void c.run(need.id, name) },
    })
  })

  items.push({
    id: 'copy-title',
    label: tr`复制标题`,
    icon: 'copy',
    apart: items.length > 0,
    run: () => { void copyWithNotice(c, need.title, tr`已复制标题`) },
  })
  items.push({
    id: 'copy-agent',
    label: tr`复制给本地 Agent`,
    icon: 'copy',
    run: () => {
      void copyWithNotice(c, agentLocator({ id: need.id, app: need.app, title: need.title }), tr`已复制，可粘贴给 Agent`)
    },
  })

  danger.forEach((name, idx) => {
    items.push({
      id: `act:${name}`,
      label: verbs[name].name,
      icon: verbs[name].icon,
      danger: true,
      disabled: busy,
      apart: idx === 0,
      run: () => { void c.run(need.id, name) },
    })
  })

  return {
    title: need.title,
    meta: [need.app, need.from].filter(Boolean).join(' · '),
    items,
  }
}

export function faultContextMenu(c: ConsoleStore, fault: Fault, onToggleFilter: () => void, isFiltered: boolean): ContextMenuSpec {
  const items: ContextAction[] = [
    {
      id: 'filter',
      label: isFiltered ? tr`取消筛选` : tr`查看受影响工单`,
      icon: 'filter',
      run: onToggleFilter,
    },
  ]
  if (canResumeFault(fault)) {
    items.push({
      id: 'recover',
      label: faultResumeLabel(fault),
      icon: 'redo',
      apart: true,
      run: () => { void c.recover(fault) },
    })
  }
  if (fault.fix) {
    const fix = fault.fix
    items.push({
      id: 'fix',
      label: fix.name,
      icon: 'gear',
      apart: !canResumeFault(fault),
      run: () => c.inspect(fix.node, fault.apps),
    })
  }
  if (fault.error) {
    items.push({
      id: 'copy-error',
      label: tr`复制报错原文`,
      icon: 'copy',
      apart: true,
      run: () => { void copyWithNotice(c, fault.error, tr`已复制报错原文`) },
    })
  }
  return {
    title: fault.title,
    meta: tr`${fault.orders.length} 个工单`,
    items,
  }
}

export function leadContextMenu(c: ConsoleStore, lead: Lead): ContextMenuSpec {
  const items: ContextAction[] = []
  if (lead.kind === '线索') {
    items.push({
      id: 'confirm',
      label: tr`创建工单`,
      icon: 'plus',
      run: () => { void c.review(lead, 'confirm') },
    })
  } else {
    items.push({
      id: 'dismiss',
      label: tr`标为已处理`,
      icon: 'check',
      run: () => { void c.review(lead, 'dismiss') },
    })
  }
  items.push({
    id: 'copy-title',
    label: tr`复制标题`,
    icon: 'copy',
    apart: true,
    run: () => { void copyWithNotice(c, lead.title, tr`已复制标题`) },
  })
  if (lead.rawTitle) {
    const raw = lead.rawTitle
    items.push({
      id: 'copy-raw',
      label: tr`复制报错原文`,
      icon: 'copy',
      run: () => { void copyWithNotice(c, raw, tr`已复制报错原文`) },
    })
  }
  if (lead.kind === '线索') {
    items.push({
      id: 'drop',
      label: tr`关闭`,
      icon: 'ban',
      danger: true,
      apart: true,
      run: () => { void c.review(lead, 'dismiss') },
    })
  }
  return {
    title: lead.title,
    meta: [tr(lead.kind), lead.app].filter(Boolean).join(' · '),
    items,
  }
}
