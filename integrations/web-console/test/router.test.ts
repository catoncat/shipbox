import { describe, expect, test } from 'bun:test'
import { defaultRoute, formatHash, parentRoute, parseHash, sameRoute } from '../src/router'

describe('web-console router', () => {
  test('parses empty and unknown hashes to default live route', () => {
    expect(parseHash('')).toEqual(defaultRoute())
    expect(parseHash('#')).toEqual(defaultRoute())
    expect(parseHash('#/')).toEqual(defaultRoute())
    expect(parseHash('#/unknown/path')).toEqual(defaultRoute())
  })

  test('round-trips all places, subpages, order details, and query params', () => {
    const cases = [
      '#/live',
      '#/live?app=shipbox-console',
      '#/live/leads',
      '#/live/leads?app=demo',
      '#/live/order/wo_123',
      '#/live/leads/order/wo_456?app=demo',
      '#/orders',
      '#/orders?view=going',
      '#/orders?view=done&app=demo',
      '#/orders/wo_789?view=broken&app=demo',
      '#/needs',
      '#/needs/wo_need_1',
      '#/needs/wo_need_1?app=demo',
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

  test('maps legacy #/live/shipped hashes to the done orders view', () => {
    expect(formatHash(parseHash('#/live/shipped?app=demo'))).toBe('#/orders?view=done&app=demo')
    expect(formatHash(parseHash('#/live/shipped/order/wo_456?app=demo'))).toBe('#/orders/wo_456?view=done&app=demo')
  })

  test('computes parentRoute cleanly for nested overlays and subpages', () => {
    const stacked = parseHash('#/live/leads/order/wo_1?app=demo')
    const step1 = parentRoute(stacked)!
    expect(formatHash(step1)).toBe('#/live/leads?app=demo')
    const step2 = parentRoute(step1)!
    expect(formatHash(step2)).toBe('#/live?app=demo')
    expect(parentRoute(step2)).toBeNull()

    const orderOnOrders = parseHash('#/orders/wo_2?view=done')
    expect(formatHash(parentRoute(orderOnOrders)!)).toBe('#/orders?view=done')

    const needDetail = parseHash('#/needs/wo_n1')
    expect(formatHash(parentRoute(needDetail)!)).toBe('#/needs')

    const flowNodeOrder = parseHash('#/flow/fix/order/wo_3')
    const flowNode = parentRoute(flowNodeOrder)!
    expect(formatHash(flowNode)).toBe('#/flow/fix')
    expect(formatHash(parentRoute(flowNode)!)).toBe('#/flow')
  })

  test('ignores invalid view or flow node names safely', () => {
    const badView = parseHash('#/orders?view=nonexistent')
    expect(badView.orderView).toBe('all')
    expect(formatHash(badView)).toBe('#/orders')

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
