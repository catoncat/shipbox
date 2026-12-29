import { describe, expect, test } from 'bun:test'
import { defaultRoute, formatHash, parentRoute, parseHash, sameRoute } from '../src/router'

describe('web-console router', () => {
  test('parses empty and unknown hashes to the orders page', () => {
    expect(parseHash('')).toEqual(defaultRoute())
    expect(parseHash('#')).toEqual(defaultRoute())
    expect(parseHash('#/')).toEqual(defaultRoute())
    expect(parseHash('#/unknown/path')).toEqual(defaultRoute())
  })

  test('round-trips all places, subpages, order details, and query params', () => {
    const cases = [
      '#/orders',
      '#/orders?app=shipbox-console',
      '#/orders/leads',
      '#/orders/leads?app=demo',
      '#/orders/wo_789',
      '#/orders/leads/wo_456?app=demo',
      '#/ideas',
      '#/ideas/wo_need_1',
      '#/ideas/wo_need_1?app=demo',
      '#/stats',
      '#/stats/order/wo_999',
      '#/flow',
      '#/flow/fix',
      '#/flow/check/order/wo_321?app=demo',
      '#/setup',
      '#/setup/my-app',
    ]
    for (const hash of cases) {
      const parsed = parseHash(hash)
      expect(formatHash(parsed)).toBe(hash)
    }
  })

  test('links to the old pages open the page that took their place', () => {
    const moved = (hash: string) => formatHash(parseHash(hash))
    expect(moved('#/live')).toBe('#/orders')
    expect(moved('#/live/order/wo_1?app=demo')).toBe('#/orders/wo_1?app=demo')
    expect(moved('#/live/leads/order/wo_1')).toBe('#/orders/leads/wo_1')
    expect(moved('#/live/shipped/order/wo_1')).toBe('#/orders/wo_1')
    expect(moved('#/orders/wo_1?view=broken&app=demo')).toBe('#/orders/wo_1?app=demo')
    expect(moved('#/needs/wo_1')).toBe('#/ideas/wo_1')
  })

  test('computes parentRoute cleanly for nested overlays and subpages', () => {
    const stacked = parseHash('#/orders/leads/wo_1?app=demo')
    const step1 = parentRoute(stacked)!
    expect(formatHash(step1)).toBe('#/orders/leads?app=demo')
    const step2 = parentRoute(step1)!
    expect(formatHash(step2)).toBe('#/orders?app=demo')
    expect(parentRoute(step2)).toBeNull()

    expect(formatHash(parentRoute(parseHash('#/ideas/wo_n1'))!)).toBe('#/ideas')

    const flowNodeOrder = parseHash('#/flow/fix/order/wo_3')
    const flowNode = parentRoute(flowNodeOrder)!
    expect(formatHash(flowNode)).toBe('#/flow/fix')
    expect(formatHash(parentRoute(flowNode)!)).toBe('#/flow')
  })

  test('ignores an invalid flow node name', () => {
    const badNode = parseHash('#/flow/nonexistent')
    expect(badNode.node).toBe('fix')
    expect(badNode.nodeOpen).toBe(false)
    expect(formatHash(badNode)).toBe('#/flow')
  })

  test('encodes and decodes special characters in ids and app names', () => {
    const r = { ...defaultRoute(), place: 'orders' as const, orderId: 'wo/a b', app: 'my app' }
    const hash = formatHash(r)
    expect(sameRoute(parseHash(hash), r)).toBe(true)
    expect(parseHash(hash).orderId).toBe('wo/a b')
    expect(parseHash(hash).app).toBe('my app')
  })
})
