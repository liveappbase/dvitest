import { expect, it } from 'vitest'

it('file 2 passes', async () => {
  await new Promise((r) => setTimeout(r, 30))
  expect(2).toBe(2)
})
