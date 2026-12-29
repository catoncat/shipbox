import type { Order } from './types'
import { tr } from './lang'

/** 选中的几条合成一单时，哪一条留下，其余怎么处理。最后能不能合，由守护进程决定。 */
export interface MergePlan {
  app: string
  /** 留下的那一条。选的都是已完成的工单时没有，要新建一条。 */
  into?: Order
  from: string[]
  /** 已完成的只作参考，自己不变。 */
  quoted: number
  /** 不能合的原因。 */
  issue?: string
}

const finished = (o: Order) => o.state === 'done' && !o.idea

export function planMerge(picked: readonly Order[], later: boolean): MergePlan {
  const open = picked.filter((o) => !finished(o))
  const running = open.filter((o) => o.live)
  // AI 正在改的那一条要留下，不然做到一半的改动会丢。先记成想法时，已有的想法优先留下。
  const into = running[0] ?? (later ? open.find((o) => o.idea) : open.filter((o) => !o.idea).sort((a, b) => b.round - a.round)[0]) ?? open[0]
  const issue = picked.length < 2 ? tr`至少选两条`
    : new Set(picked.map((o) => o.app)).size > 1 ? tr`不同项目的不能合起来`
      : open.some((o) => o.split || o.parent) ? tr`拆分过的工单不能合起来`
        : open.some((o) => o.hand) ? tr`你在处理的工单要先交还 AI`
          : running.length > 1 || (later && running.length) ? tr`AI 正在处理其中几个，稍后再合`
            : undefined
  return { app: picked[0]?.app ?? '', into, from: picked.filter((o) => o !== into).map((o) => o.id), quoted: picked.length - open.length, issue }
}
