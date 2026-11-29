import { expect, it } from 'vitest'

it('leaves an unhandled rejection', async () => {
  Promise.reject(new Error('unhandled from the fixture'))
  await new Promise((r) => setTimeout(r, 20))
  expect(1).toBe(1)
})
