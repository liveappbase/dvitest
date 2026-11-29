import { expect, it } from 'vitest'

it('file 5 passes', async () => {
  await new Promise((r) => setTimeout(r, 30))
  expect(5).toBe(5)
})
