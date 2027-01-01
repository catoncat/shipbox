import { createMemo, createSignal, flush, untrack } from 'solid-js'
import type { Order, Snapshot } from './types'
import type { Verb } from './words'

/** 合并和一起上线共享同一组选项，任一操作提交后都要等结果再改选。 */
export function createSelection(board: Snapshot, app: () => string, singleBusy: () => Readonly<Record<string, Verb | undefined>>) {
  const [picks, writePicks] = createSignal<string[]>()
  const [pickAction, setPickAction] = createSignal<'combine' | 'ship'>()
  const [batchError, setBatchError] = createSignal<string>()
  const selection = createMemo(() => {
    const ids = picks()
    if (!ids?.length) return []
    const byId = new Map(board.orders.map((o) => [o.id, o]))
    return ids.map((id) => byId.get(id)).filter((o): o is Order => !!o)
  })
  const canShipBatch = createMemo(() => {
    const list = selection(), project = list[0]?.app
    return list.length >= 2 && list.length === picks()?.length && (!app() || app() === project) &&
      board.batchApps.includes(project) && list.every((o) => o.app === project && !o.idea && o.readyToShip && !o.hand && o.state === 'you')
  })
  const busy = createMemo(() => {
    if (pickAction() !== 'ship') return singleBusy()
    const map = { ...singleBusy() }
    for (const id of picks() ?? []) map[id] = 'ship'
    return map
  })
  function setPicks(next: string[] | undefined) {
    if (untrack(pickAction)) return
    setBatchError(undefined)
    writePicks(next)
  }
  function flip(id: string) {
    const list = untrack(picks) ?? []
    setPicks(list.includes(id) ? list.filter((x) => x !== id) : [...list, id])
  }
  const pickBusy = () => !!pickAction() || selection().some((o) => !!singleBusy()[o.id])
  async function submit(action: 'combine' | 'ship', run: (ids: string[]) => Promise<boolean>) {
    const ids = untrack(picks)
    if (!ids || ids.length < 2 || ids.length !== untrack(selection).length || untrack(pickBusy)) return false
    if (action === 'ship' && !untrack(canShipBatch)) return false
    setPickAction(action)
    setBatchError(undefined)
    flush()
    try {
      const done = await run(ids)
      if (done) writePicks(undefined)
      return done
    } finally {
      setPickAction(undefined)
    }
  }
  return {
    controls: { picks, setPicks, flip, selection, busy, pickAction, pickBusy, batchError, canShipBatch },
    submit, setBatchError
  }
}
