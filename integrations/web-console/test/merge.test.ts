import { expect, test } from 'bun:test'
import { planMerge } from '../src/merge-logic'
import type { Order } from '../src/types'

const order = (id: string, more: Partial<Order> = {}): Order => ({
  id, title: id, app: 'app-a', source: '反馈', idea: false, stage: 2, state: 'you', label: '等你', now: '', trouble: false, advised: false,
  at: 1000, updatedAt: 1000, round: 0, live: false, seq: 0, split: false, can: ['run', 'drop'], stamp: '1', ...more,
})
const idea = (id: string, more: Partial<Order> = {}) => order(id, { idea: true, state: 'done', source: '想法', ...more })
const done = (id: string) => order(id, { state: 'done', resolution: 'deployed' })

test('keeps the order that would lose the most work, and takes in the rest', () => {
  const running = order('running', { state: 'ai', live: true })
  const tried = order('tried', { round: 2 })
  expect(planMerge([order('new'), tried, idea('idea')], false)).toMatchObject({ into: tried, from: ['new', 'idea'], quoted: 0, issue: undefined })
  expect(planMerge([tried, running], false)).toMatchObject({ into: running, from: ['tried'] })
})

test('saving for later keeps an idea, and cannot take in an order the AI is changing', () => {
  const kept = idea('idea')
  expect(planMerge([order('new', { round: 3 }), kept], true)).toMatchObject({ into: kept, from: ['new'], issue: undefined })
  expect(planMerge([order('running', { live: true }), kept], true).issue).toBeDefined()
})

test('finished orders are quoted, and a new one is needed when nothing else is picked', () => {
  const kept = order('open')
  expect(planMerge([done('a'), kept], false)).toMatchObject({ into: kept, from: ['a'], quoted: 1, issue: undefined })
  expect(planMerge([done('a'), done('b')], false)).toMatchObject({ into: undefined, from: ['a', 'b'], quoted: 2, issue: undefined })
})

test('says why some picks cannot become one order', () => {
  const issue = (...picked: Order[]) => planMerge(picked, false).issue
  expect(issue(order('a'))).toBeDefined()
  expect(issue(order('a'), order('b', { app: 'app-b' }))).toBeDefined()
  expect(issue(order('a'), order('b', { split: true }))).toBeDefined()
  expect(issue(order('a'), order('b', { parent: 'p' }))).toBeDefined()
  expect(issue(order('a'), order('b', { hand: { ended: false } }))).toBeDefined()
  expect(issue(order('a', { live: true }), order('b', { live: true }))).toBeDefined()
})
