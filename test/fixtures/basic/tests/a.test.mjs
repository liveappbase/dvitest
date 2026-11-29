import { describe, expect, it, test } from 'vitest'

describe('suite a', () => {
  it('passes', () => { expect(1 + 1).toBe(2) })
  it('fails', () => { expect(1 + 1).toBe(3) })
  it.skip('is skipped', () => {})
  it.todo('is todo')
  test.each([[1, 2], [2, 4], [3, 7]])('double %i is %i', (a, b) => { expect(a * 2).toBe(b) })
})
