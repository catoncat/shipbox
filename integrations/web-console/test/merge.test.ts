import { expect, test } from 'bun:test'
import { analyzeMergeSelection, canChooseAsPrimary, mergeBlockReason } from '../src/merge-logic'
import type { Order } from '../src/types'

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: 'wo_1',
    title: '工单 1',
    app: 'app-a',
    source: '反馈',
    stage: 2,
    state: 'held',
    label: '待处理',
    now: '',
    at: 1000,
    updatedAt: 1000,
    reportedAt: 1000,
    round: 0,
    live: false,
    seq: 0,
    split: false,
    advised: false,
    can: ['run', 'drop'],
    stamp: '1',
    ...overrides,
  }
}

test('identifies eligible orders and picks default primary', () => {
  const o1 = makeOrder({ id: 'wo_1', round: 0 })
  const o2 = makeOrder({ id: 'wo_2', round: 2 })
  const a = analyzeMergeSelection([o1, o2])
  expect(a.canConfirm).toBe(true)
  expect(a.blocked).toEqual([])
  expect(a.defaultPrimaryId).toBe('wo_2')
  expect(canChooseAsPrimary(o1, a)).toBe(true)
  expect(canChooseAsPrimary(o2, a)).toBe(true)
})

test('locks primary to the single running order when one live order is selected', () => {
  const live = makeOrder({ id: 'wo_live', state: 'run', live: true, stage: 3 })
  const idle = makeOrder({ id: 'wo_idle', state: 'held', live: false })
  const a = analyzeMergeSelection([idle, live])
  expect(a.canConfirm).toBe(true)
  expect(a.defaultPrimaryId).toBe('wo_live')
  expect(canChooseAsPrimary(live, a)).toBe(true)
  expect(canChooseAsPrimary(idle, a)).toBe(false)
})

test('blocks multiple live orders, different apps, terminal, split, manual, and verifying orders', () => {
  expect(mergeBlockReason(makeOrder({ state: 'done' }))).toBeDefined()
  expect(mergeBlockReason(makeOrder({ split: true }))).toBeDefined()
  expect(mergeBlockReason(makeOrder({ parent: 'wo_p' }))).toBeDefined()
  expect(mergeBlockReason(makeOrder({ state: 'hand' }))).toBeDefined()
  expect(mergeBlockReason(makeOrder({ state: 'run', live: true, stage: 4 }))).toBeDefined()

  const diffApps = analyzeMergeSelection([makeOrder({ id: 'a', app: 'app-a' }), makeOrder({ id: 'b', app: 'app-b' })])
  expect(diffApps.canConfirm).toBe(false)
  expect(diffApps.differentApps).toBe(true)

  const twoLive = analyzeMergeSelection([
    makeOrder({ id: 'l1', state: 'run', live: true, stage: 3 }),
    makeOrder({ id: 'l2', state: 'run', live: true, stage: 3 }),
  ])
  expect(twoLive.canConfirm).toBe(false)
  expect(twoLive.multipleLive).toBe(true)
})
