import { expect, it } from 'vitest'

it('file 1 passes', async () => {
  await new Promise((r) => setTimeout(r, 30))
  expect(1).toBe(1)
})
