import { expect, it } from 'vitest'

it('inline passes', () => { expect(1).toBe(1) })
it('inline fails', () => { expect(1).toBe(2) })
