import { expect, it } from 'vitest'

it('async pass', async () => {
  await new Promise((r) => setTimeout(r, 10))
  expect(1).toBe(1)
})
it.fails('expected failure', () => { expect(1).toBe(2) })
it('console', () => { console.log('hello from c') })
