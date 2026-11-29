import { expect, it } from 'vitest'

it('file 3 passes', async () => {
  await new Promise((r) => setTimeout(r, 30))
  expect(3).toBe(3)
})
