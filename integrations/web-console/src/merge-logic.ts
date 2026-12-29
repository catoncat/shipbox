import { stages } from './words'
import type { Order } from './types'
import { tr } from './lang'

export interface BlockedMergeItem {
  readonly order: Order
  readonly reason: string
}

export interface MergeAnalysis {
  readonly eligible: Order[]
  readonly blocked: BlockedMergeItem[]
  readonly differentApps: boolean
  readonly liveOrders: Order[]
  readonly multipleLive: boolean
  readonly defaultPrimaryId: string
  readonly issue?: string
  readonly canConfirm: boolean
}

const VERIFY_STAGE = stages.indexOf(tr`检查`)

/** 判断单个工单是否允许参与合并（对齐守护进程规则，避免误操作）。 */
export function mergeBlockReason(order: Order): string | undefined {
  if (order.state === 'done') return tr`已结束的工单不能合并`
  if (order.split || order.parent) return tr`已拆分或子工单不支持合并`
  if (order.state === 'hand') return tr`人工接管中的工单不能合并`
  if (order.live && order.stage >= VERIFY_STAGE) return tr`处理中的工单不能被合并`
  return undefined
}

export function analyzeMergeSelection(orders: readonly Order[]): MergeAnalysis {
  const eligible: Order[] = []
  const blocked: BlockedMergeItem[] = []
  for (const order of orders) {
    const reason = mergeBlockReason(order)
    if (reason) blocked.push({ order, reason })
    else eligible.push(order)
  }

  const apps = new Set(eligible.map((o) => o.app))
  const differentApps = apps.size > 1
  const liveOrders = eligible.filter((o) => o.live)
  const multipleLive = liveOrders.length > 1

  const defaultPrimary = liveOrders[0]
    ?? eligible.find((o) => o.round > 0)
    ?? eligible[0]
  const defaultPrimaryId = defaultPrimary?.id ?? ''

  let issue: string | undefined
  if (blocked.length > 0) issue = tr`包含不可合并的工单，请先移除`
  else if (differentApps) issue = tr`只能合并同一项目的工单`
  else if (multipleLive) issue = tr`同时只能包含一个处理中的工单`
  else if (eligible.length < 2) issue = tr`至少保留两个可合并工单`

  return {
    eligible,
    blocked,
    differentApps,
    liveOrders,
    multipleLive,
    defaultPrimaryId,
    issue,
    canConfirm: !issue && eligible.length >= 2,
  }
}

export function canChooseAsPrimary(order: Order, analysis: MergeAnalysis): boolean {
  if (analysis.liveOrders.length === 1) return order.id === analysis.liveOrders[0]!.id
  return analysis.eligible.some((o) => o.id === order.id)
}
