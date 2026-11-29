import { describe, expect, it } from 'vitest'

it('setup file ran', () => { expect(globalThis.__fromSetup).toBe(42) })
describe.skip('skipped suite', () => { it('inner', () => {}) })
it('slow pass', async () => {
  await new Promise((r) => setTimeout(r, 20))
  expect(true).toBe(true)
})
