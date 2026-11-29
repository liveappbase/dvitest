import { expect, it } from 'vitest'

it('b passes', () => { expect(2).toBe(2) })
it('b fails', () => { expect(2).toBe(3) })
