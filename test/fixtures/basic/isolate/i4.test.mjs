import { expect, it } from 'vitest'

it('file 4 passes', async () => {
  await new Promise((r) => setTimeout(r, 30))
  expect(4).toBe(4)
})
