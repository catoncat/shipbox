import { describe, expect, test } from 'bun:test'
import { clampMenuPosition, shouldIgnoreContextTrigger } from '../src/context-menu-logic'

describe('clampMenuPosition', () => {
  test('opens down-right when there is enough space', () => {
    expect(clampMenuPosition(120, 140, 240, 260, 1280, 800)).toEqual({
      left: 120,
      top: 140,
      originX: 'left',
      originY: 'top',
    })
  })

  test('flips left and up near bottom-right viewport edge', () => {
    expect(clampMenuPosition(1200, 720, 240, 260, 1280, 800)).toEqual({
      left: 960,
      top: 460,
      originX: 'right',
      originY: 'bottom',
    })
  })

  test('clamps inside padding when menu is larger than remaining space on both sides', () => {
    expect(clampMenuPosition(100, 60, 240, 500, 300, 400)).toEqual({
      left: 8,
      top: 8,
      originX: 'right',
      originY: 'bottom',
    })
  })
})

function mockElement(matches: readonly string[]): Element {
  return {
    closest(selector: string) {
      const parts = selector.split(',').map((s) => s.trim())
      return parts.some((p) => matches.includes(p)) ? ({} as Element) : null
    },
  } as unknown as Element
}

describe('shouldIgnoreContextTrigger', () => {
  test('longpress ignores selectable title text and interactive controls', () => {
    expect(shouldIgnoreContextTrigger(mockElement(['[data-selectable-text]']), '', 'longpress')).toBe(true)
    expect(shouldIgnoreContextTrigger(mockElement(['button']), '', 'longpress')).toBe(true)
    expect(shouldIgnoreContextTrigger(mockElement(['input']), '', 'longpress')).toBe(true)
    expect(shouldIgnoreContextTrigger(mockElement([]), '', 'longpress')).toBe(false)
  })

  test('contextmenu preserves native menu when right-clicking selected title text or inputs', () => {
    expect(shouldIgnoreContextTrigger(mockElement(['[data-selectable-text]']), 'selected', 'contextmenu', true)).toBe(true)
    expect(shouldIgnoreContextTrigger(mockElement(['[data-selectable-text]']), 'selected', 'contextmenu', false)).toBe(false)
    expect(shouldIgnoreContextTrigger(mockElement(['[data-selectable-text]']), '', 'contextmenu', true)).toBe(false)
    expect(shouldIgnoreContextTrigger(mockElement(['textarea']), '', 'contextmenu', false)).toBe(true)
  })
})
