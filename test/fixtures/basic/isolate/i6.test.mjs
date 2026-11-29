import { expect, it } from 'vitest'

it('file 6 passes', async () => {
  await new Promise((r) => setTimeout(r, 30))
  expect(6).toBe(6)
})
